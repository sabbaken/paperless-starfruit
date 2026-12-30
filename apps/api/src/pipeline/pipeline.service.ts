import { Injectable, Logger } from '@nestjs/common';
import {
  EXTRACTION_SCHEMA_DESCRIPTION,
  EXTRACTION_SCHEMA_NAME,
  PROMPT_KEY,
  PROVIDER_KIND,
  extractionSchema,
  normalizeDocumentDate,
  type Extraction,
  type ResolvedTag,
  type ReviewSuggestions,
} from '@paperless-starfruit/shared';
import type { Job } from '../db/schema';
import type { DocumentPatch, PaperlessClient } from '../paperless/paperless.client';
import type { PaperlessDocument } from '../paperless/paperless.schemas';
import { ConnectionService } from '../connection/connection.service';
import { ProviderService } from '../providers/provider.service';
import { LlmService, type LlmUsage } from '../providers/llm.service';
import { OcrService } from '../providers/ocr.service';
import { buildLanguageModel, type ResolvedProvider } from '../providers/model.factory';
import { SettingsService } from '../settings/settings.service';
import { HiddenTagsService } from '../taxonomy/hidden-tags.service';
import { TagCommentsService } from '../taxonomy/tag-comments.service';
import { DocumentTypeCommentsService } from '../taxonomy/document-type-comments.service';
import { HiddenDocumentTypesService } from '../taxonomy/hidden-document-types.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { mergeTagIds } from '../taxonomy/tags';
import { ReviewService } from '../review/review.service';
import { QueueService } from '../queue/queue.service';
import { AuditService } from '../audit/audit.service';
import { buildExtractionFilePart, visualMode } from './attachment';
import { configFingerprint, contentHash, hiddenTagsDigest, tagHintsDigest } from './fingerprint';
import { DeferJobError } from './defer-job.error';
import { PromptsService } from '../prompts/prompts.service';
import { extractionVars, ocrVars } from '../prompts/render';

export type Decision = 'auto-applied' | 'review-queued' | 'ocr-only' | 'skipped';

export interface ProcessResult {
  contentHash: string;
  /** Total tokens for the run, or null when no LLM call happened (skip). */
  cost: number | null;
  decision: Decision;
}

/**
 * Per-document orchestration (§6). Pure-ish: it reads/writes paperless, the review
 * queue and the audit log, and returns the content hash + cost for the worker to
 * record on the job. It does not touch job lifecycle.
 */
@Injectable()
export class PipelineService {
  private readonly logger = new Logger(PipelineService.name);

  /**
   * Last successful OCR per document, so a failure in a *later* step (LLM call,
   * tag creation, the re-index-heavy PATCH) doesn't re-download and re-bill OCR
   * when the worker retries the job. Keyed by document id + OCR provider/model;
   * evicted once the job settles. Bounded by in-flight docs (worker concurrency
   * is 1) and lost on restart: at most one re-OCR, never a permanent leak of work.
   */
  private readonly ocrCache = new Map<number, { key: string; text: string; usage?: LlmUsage }>();

  constructor(
    private readonly connection: ConnectionService,
    private readonly providers: ProviderService,
    private readonly settings: SettingsService,
    private readonly llm: LlmService,
    private readonly ocr: OcrService,
    private readonly taxonomy: TaxonomyService,
    private readonly tagComments: TagCommentsService,
    private readonly hiddenTags: HiddenTagsService,
    private readonly documentTypeComments: DocumentTypeCommentsService,
    private readonly hiddenDocumentTypes: HiddenDocumentTypesService,
    private readonly review: ReviewService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly prompts: PromptsService,
  ) {}

  async process(job: Job, signal?: AbortSignal): Promise<ProcessResult> {
    const client = this.connection.getClient();
    if (!client) throw new Error('No paperless connection is configured.');

    // Worker concurrency is 1, so any cached OCR for another document belongs to
    // a job that already settled (or died mid-flight). Drop it: without this the
    // cache keeps every terminally-failed document's text until restart.
    for (const id of this.ocrCache.keys()) {
      if (id !== job.documentId) this.ocrCache.delete(id);
    }

    const settings = this.settings.get();
    // `null` = extraction is off (OCR-only mode); no LLM model is required then.
    const provider = settings.extractionEnabled
      ? this.resolveProvider(settings.llmProviderId, settings.llmModel, 'LLM')
      : null;

    const doc = await client.getDocument(job.documentId);
    const triggerTagId = await this.taxonomy.resolveTriggerTag(client);

    // --- Step 2: page-based cost gates. `page_count` comes straight from paperless;
    // when it's unknown (null) no gate applies: we can't prove the file is oversized. ---
    const pageCount = doc.page_count ?? null;
    const overLimit = (limit: number | null) =>
      limit != null && pageCount != null && pageCount > limit;

    // The extraction limit is the OUTER gate: a document too large to extract gets
    // neither OCR nor extraction. We leave whatever paperless already recognised,
    // drop the trigger tag so it isn't re-polled, and record the skip. Re-tagging it
    // (or raising the limit) is the explicit "process me anyway" signal. With
    // extraction off the gate doesn't apply; only the OCR limit governs then.
    if (settings.extractionEnabled && overLimit(settings.extractMaxPages)) {
      await this.dropTriggerTags(client, doc, triggerTagId);
      this.audit.record({ jobId: job.id, documentId: job.documentId, decision: 'skipped' });
      // A previous attempt may have OCR'd before the limit was lowered; the
      // gate settles the job, so honour the cache's evict-on-settle contract.
      this.ocrCache.delete(job.documentId);
      this.logger.log(
        `job ${job.id} (doc ${job.documentId}) skipped: ${pageCount} pages over the extraction limit (${settings.extractMaxPages})`,
      );
      // A sentinel hash that can never equal a real completion's hash (those are
      // `<version>|llm:…|ocr:…`). Raising the limit and re-tagging must reprocess;
      // it must not look "already done". The page gate itself suppresses redundant
      // reruns while the document is still oversized.
      return {
        contentHash: contentHash(String(pageCount), 'skipped:oversized'),
        cost: null,
        decision: 'skipped',
      };
    }

    // --- Step 3: OCR. Run it only when enabled, an OCR model is selected, AND the
    // document is within the OCR page limit; otherwise reuse paperless's existing
    // Tesseract text (free). ---
    const ocrModelSelected = settings.ocrProviderId != null && !!settings.ocrModel;
    if (settings.extractionEnabled && settings.ocrEnabled && !ocrModelSelected) {
      // Don't fail the job over a missing model; degrade to paperless's text and
      // say so. The Processing UI also disables the OCR controls until a model is set.
      this.logger.warn(
        `job ${job.id} (doc ${job.documentId}): OCR is on but no OCR model is selected; using paperless's existing text. Pick an OCR model in Settings → Processing.`,
      );
    }
    // Not const: an original that turns out to be too big to send flips this
    // back off once we've downloaded it and can finally see its size.
    let runOcr = settings.ocrEnabled && ocrModelSelected && !overLimit(settings.ocrMaxPages);

    // The one gate that measures bytes rather than pages. Page counts are a poor
    // proxy for size (20 pages of 600-dpi colour is routinely 100+ MB), and
    // paperless reports no page count at all for image originals and older
    // imports, which switches both page gates off entirely. Null = no limit.
    const attachMaxBytes = settings.attachMaxMb != null ? settings.attachMaxMb * 1024 * 1024 : null;
    const overAttachLimit = (data: Buffer) =>
      attachMaxBytes != null && data.byteLength > attachMaxBytes;

    // Anthropic's prompt cache is scoped to one API key and one model, and a
    // cache write costs 1.25× the normal input price. Mark the document block
    // as cacheable only when this run's OCR and extraction calls share both:
    // the one pairing where extraction actually re-reads (at ~10%) what OCR
    // just wrote. Any other combination would pay the write surcharge on every
    // call with zero reads.
    const cacheDocument =
      provider != null &&
      provider.kind === PROVIDER_KIND.ANTHROPIC &&
      runOcr &&
      settings.ocrProviderId === settings.llmProviderId &&
      settings.ocrModel === settings.llmModel;

    // OCR-only mode with no runnable OCR step: nothing this pipeline can do.
    // Over the page limit that mirrors the extraction gate above (skip + drop
    // the trigger tag; raising the limit and re-tagging reprocesses). Anything
    // else is a config dead end: fail the job loudly (it goes terminal and
    // shows on the dashboard) instead of silently un-tagging documents.
    if (!settings.extractionEnabled && !runOcr) {
      if (settings.ocrEnabled && ocrModelSelected) {
        await this.dropTriggerTags(client, doc, triggerTagId);
        this.audit.record({ jobId: job.id, documentId: job.documentId, decision: 'skipped' });
        // As above: a prior attempt's cached OCR must not outlive the settled job.
        this.ocrCache.delete(job.documentId);
        this.logger.log(
          `job ${job.id} (doc ${job.documentId}) skipped: ${pageCount} pages over the OCR limit (${settings.ocrMaxPages}) and extraction is off`,
        );
        return {
          contentHash: contentHash(String(pageCount), 'skipped:oversized'),
          cost: null,
          decision: 'skipped',
        };
      }
      const fix = !settings.ocrEnabled ? 'enable OCR' : 'select an OCR model';
      throw new Error(
        `Extraction is disabled and OCR cannot run; ${fix} in Settings → Processing, or re-enable extraction.`,
      );
    }
    const existing = (doc.content ?? '').trim();
    let ocrProvider: ResolvedProvider | null = null;
    let ocrUsage: LlmUsage | undefined;
    // Null until some step produces text; the fallback below fills it in.
    let text: string | null = null;
    // The original file, downloaded at most once per run: the OCR step pulls it
    // first and the extraction attachment below reuses those bytes.
    let original: { data: Buffer; contentType: string | null } | null = null;
    /** Set to its size once we find the original is too big to send anywhere. */
    let oversizedMb: string | null = null;

    if (runOcr) {
      ocrProvider = this.resolveProvider(settings.ocrProviderId, settings.ocrModel, 'OCR');
      const ocrKey = `${ocrProvider.kind}/${ocrProvider.model}`;
      const cached = this.ocrCache.get(job.documentId);
      if (cached?.key === ocrKey) {
        // A previous attempt already OCR'd this exact document+config and then
        // failed downstream; reuse it instead of paying for OCR again.
        text = cached.text;
        ocrUsage = cached.usage;
      } else {
        original = await client.downloadOriginal(job.documentId);
        if (overAttachLimit(original.data)) {
          // First point in the run where the file's real size is knowable. A
          // provider would reject it anyway, so don't spend the memory or the
          // round-trip: no OCR, no attachment, extraction from text alone.
          oversizedMb = asMb(original.data);
          runOcr = false;
          ocrProvider = null;
          this.logger.warn(
            `job ${job.id} (doc ${job.documentId}): original is ${oversizedMb} MB, over the ${settings.attachMaxMb} MB attachment limit; skipping OCR and the extraction attachment`,
          );
        } else {
          const ocrPrompt = this.prompts.render(
            PROMPT_KEY.OCR,
            ocrVars({ language: settings.language, filename: doc.original_file_name ?? null }),
          );
          const result = await this.ocr.ocr(
            ocrProvider,
            { data: original.data, contentType: original.contentType },
            { language: settings.language, prompt: ocrPrompt, cacheDocument, signal },
          );
          text = result.text.trim();
          ocrUsage = result.usage;
          // The original IS present (we just downloaded it), so empty OCR means the
          // page is blank/unreadable: a real failure, not a "not ready yet" defer.
          // Failing consumes attempts and eventually goes terminal, instead of
          // re-OCR'ing (and re-billing) the same blank page every poll.
          if (!text)
            throw new Error('OCR produced no text. The document may be blank or unreadable.');
          this.ocrCache.set(job.documentId, { key: ocrKey, text, usage: ocrUsage });
        }
      }
    }

    if (text == null) {
      text = existing;
      if (!text) {
        // The original is in hand and simply too large: a real failure, so
        // attempts run out instead of re-downloading it on every poll forever.
        if (oversizedMb) {
          throw new Error(
            `The original is ${oversizedMb} MB, over the ${settings.attachMaxMb} MB attachment limit, and paperless has no text for it. Raise the limit in Settings → Processing, or let paperless OCR the document first.`,
          );
        }
        // Not a failure: paperless likely hasn't OCR'd it yet. Defer so we don't
        // burn every attempt back-to-back before the text exists (see worker). Point
        // at whichever knob is actually blocking OCR so the message isn't misleading.
        const fix = !settings.ocrEnabled
          ? 'enable OCR'
          : !ocrModelSelected
            ? 'select an OCR model'
            : 'raise the OCR page limit';
        throw new DeferJobError(
          `Document has no text yet; ${fix} or wait for paperless to OCR it.`,
        );
      }
    }

    // --- Step 4: fingerprint (post-OCR text + full config) + skip check. ---
    // Tag hints shape the extraction prompt, so they're part of the fingerprint
    // (only while extraction runs): editing a hint and re-tagging a document
    // must re-run it, not skip-as-identical.
    const tagHints = provider ? this.tagComments.map() : new Map<number, string>();
    const documentTypeHints = provider
      ? this.documentTypeComments.map()
      : new Map<number, string>();
    // Tags the AI must never know about: kept out of the offered taxonomy AND
    // the document's current tags below, and stripped from suggestions after
    // extraction. Loaded once so the prompt and the reconciliation agree even
    // if the set is edited mid-run.
    const hiddenTagIds = provider ? this.hiddenTags.ids() : new Set<number>();
    const hiddenDocumentTypeIds = provider ? this.hiddenDocumentTypes.ids() : new Set<number>();
    // How much of the original the extraction model gets to see (full/trimmed/
    // none). The OCR page limit does double duty as the threshold: both gates
    // exist to keep oversized files away from vision models, and an original
    // already found to be over the BYTE limit reaches the model in no form at
    // all. Part of the fingerprint: changing what the model looks at must
    // reprocess rather than skip-as-identical.
    const visual = !provider
      ? null
      : oversizedMb
        ? 'none'
        : visualMode({ kind: provider.kind, pageCount, maxFullPages: settings.ocrMaxPages });
    const fingerprint = configFingerprint({
      llm: provider ? { kind: provider.kind, model: provider.model } : null,
      ocr: ocrProvider ? { kind: ocrProvider.kind, model: ocrProvider.model } : null,
      hintsDigest: tagHintsDigest(tagHints),
      documentTypeHintsDigest: tagHintsDigest(documentTypeHints),
      hiddenDigest: hiddenTagsDigest(hiddenTagIds),
      hiddenDocumentTypesDigest: hiddenTagsDigest(hiddenDocumentTypeIds),
      creationPolicy: provider
        ? {
            tags: settings.createNewTags,
            documentTypes: settings.createNewDocumentTypes,
            correspondents: settings.createNewCorrespondents,
          }
        : null,
      visual,
      attachMaxMb: settings.attachMaxMb,
    });
    const hash = contentHash(text, fingerprint);

    // Skip a byte-for-byte-identical rerun (same text + same config fingerprint):
    // an identical result was already produced, so clear the trigger tag so the
    // document isn't re-polled forever. The completed run wrote this OCR text
    // back then, but paperless's `content` may have drifted since (paperless
    // re-OCR, manual edit); restore it in the same PATCH, or an explicit re-tag
    // would bill OCR and change nothing. No pending review item can exist at
    // this point (the poller's pending-check guards against re-enqueuing one).
    // We still report any OCR tokens we just spent computing the hash.
    if (this.queue.hasCompletedWithHash(job.documentId, hash)) {
      const tags = doc.tags.filter((id) => id !== triggerTagId);
      const patch: DocumentPatch = {};
      if (runOcr && text !== existing) patch.content = text;
      if (tags.length !== doc.tags.length) patch.tags = tags;
      if (Object.keys(patch).length > 0) await client.patchDocument(doc.id, patch);
      this.audit.record({ jobId: job.id, documentId: job.documentId, decision: 'skipped' });
      this.ocrCache.delete(job.documentId);
      return { contentHash: hash, cost: ocrUsage?.totalTokens ?? null, decision: 'skipped' };
    }

    // OCR text replaces the document's `content`; it is not a reviewable suggestion.
    // Write it back only when it actually changed, to avoid a needless re-index PATCH.
    const ocrChanged = runOcr && text !== existing;

    // OCR-only mode: the run is complete once the text is written back. Fold the
    // content write-back and the trigger-tag drop into a single PATCH (one
    // re-index), the same way applyAuto folds them into the metadata PATCH.
    if (!provider) {
      const tags = doc.tags.filter((id) => id !== triggerTagId);
      const patch: DocumentPatch = {};
      if (ocrChanged) patch.content = text;
      if (tags.length !== doc.tags.length) patch.tags = tags;
      if (Object.keys(patch).length > 0) await client.patchDocument(doc.id, patch);
      const cost = ocrUsage?.totalTokens ?? null;
      this.audit.record({
        jobId: job.id,
        documentId: job.documentId,
        tokensCost: cost,
        decision: 'ocr-only',
      });
      this.ocrCache.delete(job.documentId);
      return { contentHash: hash, cost, decision: 'ocr-only' };
    }

    const snap = await this.taxonomy.getSnapshot(client);
    const isTrigger = (id: number) => id === triggerTagId;
    const isHidden = (id: number) => hiddenTagIds.has(id);
    const tagName = (id: number) => snap.tags.find((t) => t.id === id)?.name;
    const prompt = this.prompts.render(
      PROMPT_KEY.EXTRACTION,
      extractionVars({
        content: text,
        language: settings.language,
        allTags: snap.tags
          .filter((t) => !isTrigger(t.id) && !isHidden(t.id))
          .map((t) => ({ name: t.name, comment: tagHints.get(t.id) ?? null })),
        allDocumentTypes: snap.documentTypes
          .filter((type) => !hiddenDocumentTypeIds.has(type.id))
          .map((type) => ({
            name: type.name,
            comment: documentTypeHints.get(type.id) ?? null,
          })),
        allCorrespondents: snap.correspondents.map((c) => c.name),
        // The prompt reflects the user's intent (the raw setting), not the
        // auto-gated `create` below, so in review mode the model still proposes
        // new tags/correspondents the human can approve.
        allowNewTags: settings.createNewTags,
        allowNewDocumentTypes: settings.createNewDocumentTypes,
        allowNewCorrespondents: settings.createNewCorrespondents,
        currentTitle: doc.title,
        currentTags: doc.tags
          .filter((id) => !isTrigger(id) && !isHidden(id))
          .map(tagName)
          .filter((n): n is string => !!n),
        currentDocumentType:
          snap.documentTypes.find((type) => type.id === doc.document_type)?.name ?? null,
        currentCorrespondent:
          snap.correspondents.find((c) => c.id === doc.correspondent)?.name ?? null,
        created: doc.created ? doc.created.slice(0, 10) : null,
        filename: doc.original_file_name ?? null,
      }),
    );

    // Attach the original document as visual evidence (layout, letterhead,
    // signatures) alongside the OCR text. Reuse the bytes the OCR step already
    // downloaded; when OCR was skipped or served from the retry cache, download
    // them now. Long documents attach only their first and last pages (built
    // from `visual`); providers that can't take the file fall back to text-only.
    let filePart: Record<string, unknown> | null = null;
    if (visual && visual !== 'none') {
      original ??= await client.downloadOriginal(job.documentId);
      filePart = await buildExtractionFilePart({
        data: original.data,
        contentType: original.contentType,
        kind: provider.kind,
        mode: visual,
        cacheDocument,
        maxBytes: attachMaxBytes,
      });
      if (!filePart) {
        this.logger.debug(
          `job ${job.id} (doc ${job.documentId}): original not attachable for ${provider.kind} (unsupported type, unparseable PDF, or over the ${settings.attachMaxMb} MB limit); extracting from text only`,
        );
      }
    }

    const { object: extraction, usage } = await this.llm.generateStructured<Extraction>({
      model: buildLanguageModel(provider),
      schema: extractionSchema,
      schemaName: EXTRACTION_SCHEMA_NAME,
      schemaDescription: EXTRACTION_SCHEMA_DESCRIPTION,
      prompt,
      fileParts: filePart ? [filePart] : undefined,
      abortSignal: signal,
    });
    // A document that shows only a month/year (monthly invoices, statements)
    // yields a partial date; pad it to the first of that period so paperless's
    // day-granular `created` is set instead of defaulting to today. This flows
    // into the auto-apply PATCH, the review suggestion and the audit alike.
    extraction.date = normalizeDocumentDate(extraction.date);

    // Total cost for the run = extraction tokens + any vision-LLM OCR tokens.
    // Page-billed OCR (Mistral) carries no token usage, so it adds nothing here.
    const cost = usage.totalTokens + (ocrUsage?.totalTokens ?? 0);

    // A single trigger tag drives the pipeline; the auto-apply setting alone
    // decides whether to write immediately or queue the suggestion for review.
    const isAuto = settings.autoApply;
    // Only create new entities without a human gate (auto mode), and only the
    // kinds the user opted into; tags and correspondents are gated separately.
    const createTags = isAuto && settings.createNewTags;
    const createDocumentTypes = isAuto && settings.createNewDocumentTypes;
    const createCorrespondents = isAuto && settings.createNewCorrespondents;

    // The model never saw hidden tags, but it can still guess one's name from
    // the document itself (e.g. "Inbox"), and reconciliation would match it to
    // the real tag. Drop such suggestions outright, mirroring the
    // correspondent blacklist.
    const norm = (s: string) => s.trim().toLowerCase();
    const hiddenNames = new Set(snap.tags.filter((t) => isHidden(t.id)).map((t) => norm(t.name)));
    const suggestedTags = extraction.tags.filter((name) => !hiddenNames.has(norm(name)));
    const hiddenDocumentTypeNames = new Set(
      snap.documentTypes
        .filter((type) => hiddenDocumentTypeIds.has(type.id))
        .map((type) => norm(type.name)),
    );
    const suggestedDocumentType =
      extraction.documentType && !hiddenDocumentTypeNames.has(norm(extraction.documentType))
        ? extraction.documentType
        : null;

    // Resolve against the same snapshot the prompt was rendered from: a Tags-page
    // edit during the (long) LLM call must not shift the ground under this job:
    // e.g. a rename would otherwise re-create the old name as a duplicate tag.
    //
    // The prompt asks the model not to invent names when creation is off, but
    // models do it anyway. Drop unknown names here, or review mode would offer
    // them and create them on approval.
    const allowed = (entity: ResolvedTag | null, mayCreate: boolean) =>
      entity && (entity.id != null || mayCreate) ? entity : null;
    const resolvedTags = (
      await this.taxonomy.resolveTags(client, suggestedTags, {
        create: createTags,
        snapshot: snap,
      })
    ).filter((tag) => allowed(tag, settings.createNewTags));
    const resolvedCorrespondent = allowed(
      await this.taxonomy.resolveCorrespondent(client, extraction.correspondent, {
        create: createCorrespondents,
        blacklist: settings.correspondentBlacklist,
        snapshot: snap,
      }),
      settings.createNewCorrespondents,
    );
    const resolvedDocumentType = allowed(
      await this.taxonomy.resolveDocumentType(client, suggestedDocumentType, {
        create: createDocumentTypes,
        snapshot: snap,
      }),
      settings.createNewDocumentTypes,
    );

    const auditBase = {
      jobId: job.id,
      documentId: job.documentId,
      prompt,
      rawOutput: JSON.stringify(extraction),
      result: extraction,
      tokensCost: cost,
    };

    if (isAuto) {
      // Fold the OCR write-back into the single metadata PATCH (one re-index).
      await this.applyAuto(
        client,
        doc,
        { extraction, resolvedTags, resolvedCorrespondent, resolvedDocumentType },
        triggerTagId,
        ocrChanged ? text : undefined,
      );
      this.audit.record({ ...auditBase, decision: 'auto-applied' });
      this.ocrCache.delete(job.documentId);
      return { contentHash: hash, cost, decision: 'auto-applied' };
    }

    // Review mode: the metadata waits on approval, but the OCR text is not a
    // reviewable suggestion; write it back now so the review preview shows it.
    if (ocrChanged) await client.patchDocument(doc.id, { content: text });

    const suggestions: ReviewSuggestions = {
      title: extraction.title,
      tags: resolvedTags,
      documentType: resolvedDocumentType,
      correspondent: resolvedCorrespondent,
      date: extraction.date,
      current: {
        title: doc.title,
        tagNames: await this.taxonomy.tagNames(
          client,
          doc.tags.filter((id) => !isTrigger(id)),
        ),
        documentTypeName: await this.taxonomy.documentTypeName(client, doc.document_type),
        correspondentName: await this.taxonomy.correspondentName(client, doc.correspondent),
        date: doc.created ? doc.created.slice(0, 10) : null,
      },
    };
    this.review.create(job.id, job.documentId, suggestions);
    this.audit.record({ ...auditBase, decision: 'review-queued' });
    this.ocrCache.delete(job.documentId);
    return { contentHash: hash, cost, decision: 'review-queued' };
  }

  private resolveProvider(
    providerId: number | null,
    model: string | null,
    role: 'LLM' | 'OCR',
  ): ResolvedProvider {
    if (providerId == null || !model) {
      throw new Error(
        role === 'OCR'
          ? 'OCR is on but no OCR model is selected. Choose one in Settings → Processing, or turn OCR off.'
          : 'No LLM model selected. Choose one in Settings → Processing.',
      );
    }
    const credential = this.providers.getCredential(providerId);
    if (!credential) {
      throw new Error(`The selected ${role} provider no longer exists. Pick another in Settings.`);
    }
    return { ...credential, model };
  }

  private async applyAuto(
    client: PaperlessClient,
    doc: PaperlessDocument,
    s: {
      extraction: Extraction;
      resolvedTags: ResolvedTag[];
      resolvedCorrespondent: ResolvedTag | null;
      resolvedDocumentType: ResolvedTag | null;
    },
    triggerTagId: number,
    /** New OCR text to write back in the same PATCH, when it changed. */
    content?: string,
  ): Promise<void> {
    const addIds = s.resolvedTags.map((t) => t.id).filter((id): id is number => id != null);
    const patch: DocumentPatch = {
      title: s.extraction.title,
      // Merge suggested tags with the current ones and drop the trigger tag in
      // the same PATCH: tag-replace semantics, never a blind overwrite.
      tags: mergeTagIds(doc.tags, addIds, [triggerTagId]),
    };
    if (s.resolvedCorrespondent?.id != null) patch.correspondent = s.resolvedCorrespondent.id;
    if (s.resolvedDocumentType?.id != null) {
      patch.document_type = s.resolvedDocumentType.id;
    }
    // Send a date-only value: a UTC-midnight datetime would render a day early
    // on UTC-behind servers (paperless stores `created` in the server timezone).
    if (s.extraction.date) patch.created = s.extraction.date;
    if (content !== undefined) patch.content = content;
    await client.patchDocument(doc.id, patch);
  }

  private async dropTriggerTags(
    client: PaperlessClient,
    doc: PaperlessDocument,
    triggerTagId: number,
  ): Promise<void> {
    const tags = doc.tags.filter((id) => id !== triggerTagId);
    if (tags.length !== doc.tags.length) await client.patchDocument(doc.id, { tags });
  }
}

/** Size for the oversized-original log and error lines; the limit is in MB. */
function asMb(data: Buffer): string {
  return (data.byteLength / 1024 / 1024).toFixed(1);
}
