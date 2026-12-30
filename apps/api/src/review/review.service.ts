import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import {
  REVIEW_STATUS,
  reviewSuggestionsSchema,
  type ReviewApprove,
  type ReviewDetail,
  type ReviewItemView,
  type ReviewStatus,
  type ReviewSuggestions,
} from '@paperless-starfruit/shared';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { reviewItem, type ReviewItem } from '../db/schema';
import { ConnectionService } from '../connection/connection.service';
import { SettingsService } from '../settings/settings.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { mergeTagIds } from '../taxonomy/tags';
import { AuditService } from '../audit/audit.service';
import type { PaperlessClient } from '../paperless/paperless.client';
import { PaperlessError } from '../paperless/paperless.error';
import type { PaperlessDocument } from '../paperless/paperless.schemas';

/** Per-id outcome for a bulk action. */
export interface BulkResult {
  id: number;
  ok: boolean;
  error?: string;
}

const MAX_PREVIEW_CHARS = 8_000;

const norm = (s: string) => s.trim().toLowerCase();

/**
 * The human-review queue: creation (M3), and listing + approve/edit/reject
 * (M4). Approving resolves the user-confirmed names to ids (creating any that
 * are missing), merges them with the document's existing tags and writes the
 * change back to paperless, dropping the trigger tag in the same PATCH.
 */
@Injectable()
export class ReviewService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly connection: ConnectionService,
    private readonly settings: SettingsService,
    private readonly taxonomy: TaxonomyService,
    private readonly audit: AuditService,
  ) {}

  create(jobId: number, documentId: number, suggestions: ReviewSuggestions): void {
    this.db
      .insert(reviewItem)
      .values({ jobId, documentId, suggestions, status: REVIEW_STATUS.PENDING })
      .run();
  }

  /** Is this document already awaiting review? Guards the poller against churn. */
  hasPending(documentId: number): boolean {
    return (
      this.db
        .select({ id: reviewItem.id })
        .from(reviewItem)
        .where(
          and(eq(reviewItem.documentId, documentId), eq(reviewItem.status, REVIEW_STATUS.PENDING)),
        )
        .limit(1)
        .all().length > 0
    );
  }

  list(status: ReviewStatus = REVIEW_STATUS.PENDING): ReviewItemView[] {
    return this.db
      .select()
      .from(reviewItem)
      .where(eq(reviewItem.status, status))
      .orderBy(desc(reviewItem.id))
      .all()
      .map(toView);
  }

  async get(id: number): Promise<ReviewDetail> {
    const row = this.require(id);
    const client = this.connection.getClient();
    let documentContent: string | null = null;
    let documentMissing = false;
    let inboxTagNames: string[] = [];
    if (client) {
      try {
        const doc = await client.getDocument(row.documentId);
        documentContent = (doc.content ?? '').slice(0, MAX_PREVIEW_CHARS) || null;
        inboxTagNames = await this.inboxTagsToRemove(client, doc);
      } catch (err) {
        // Live data is best-effort: the item itself must stay viewable.
        documentMissing = isNotFound(err);
      }
    }
    return { ...toView(row), documentContent, documentMissing, inboxTagNames };
  }

  async approve(id: number, payload: ReviewApprove): Promise<void> {
    const row = this.require(id);
    this.assertPending(row);
    const client = this.requireClient();
    await this.rethrow(() => this.applyApproval(client, row, payload));
    this.markStatus(id, REVIEW_STATUS.APPROVED);
    // No prompt/output here: the LLM run was already audited as 'review-queued'
    // for this doc. Recording the approval payload too would be unreachable in the
    // history UI (hasDetail keys on prompt/output) and inconsistent with bulkApprove.
    this.audit.record({ jobId: row.jobId, documentId: row.documentId, decision: 'approved' });
  }

  async reject(id: number): Promise<void> {
    const row = this.require(id);
    this.assertPending(row);
    const client = this.requireClient();
    await this.rethrow(async () => {
      const doc = await this.findDocument(client, row.documentId);
      // Deleted in paperless: nothing to untag, just let the item leave the queue.
      if (!doc) return;
      const triggerTagId = await this.taxonomy.resolveTriggerTag(client);
      const tags = doc.tags.filter((t) => t !== triggerTagId);
      if (tags.length !== doc.tags.length) await client.patchDocument(doc.id, { tags });
    });
    this.markStatus(id, REVIEW_STATUS.REJECTED);
    this.audit.record({ jobId: row.jobId, documentId: row.documentId, decision: 'rejected' });
  }

  /** Approve several items using their suggested values as-is. */
  async bulkApprove(ids: number[]): Promise<BulkResult[]> {
    const client = this.requireClient();
    const results: BulkResult[] = [];
    for (const id of ids) {
      try {
        const row = this.require(id);
        this.assertPending(row);
        await this.applyApproval(client, row, suggestionToApproval(toSuggestions(row)));
        this.markStatus(id, REVIEW_STATUS.APPROVED);
        this.audit.record({ jobId: row.jobId, documentId: row.documentId, decision: 'approved' });
        results.push({ id, ok: true });
      } catch (err) {
        results.push({ id, ok: false, error: err instanceof Error ? err.message : 'failed' });
      }
    }
    return results;
  }

  private async applyApproval(
    client: PaperlessClient,
    row: ReviewItem,
    /** Without `removeTagNames` (bulk approve), paperless's inbox setting decides. */
    payload: Omit<ReviewApprove, 'removeTagNames'> & { removeTagNames?: string[] },
  ): Promise<void> {
    const doc = await this.findDocument(client, row.documentId);
    if (!doc) {
      throw new NotFoundException(
        `Document ${row.documentId} no longer exists in paperless. Reject this review to dismiss it.`,
      );
    }
    const triggerTagId = await this.taxonomy.resolveTriggerTag(client);
    const blacklist = this.settings.get().correspondentBlacklist;

    const removeNames = new Set(
      (payload.removeTagNames ?? (await this.inboxTagsToRemove(client, doc))).map(norm),
    );
    const removeIds = removeNames.size
      ? (await this.taxonomy.getSnapshot(client)).tags
          .filter((t) => removeNames.has(norm(t.name)))
          .map((t) => t.id)
      : [];

    // The user explicitly confirmed these, so create-if-missing regardless of
    // the autonomous create-new-tags setting.
    const resolvedTags = await this.taxonomy.resolveTags(
      client,
      payload.tagNames.filter((name) => !removeNames.has(norm(name))),
      { create: true },
    );
    const correspondent = payload.correspondentName
      ? await this.taxonomy.resolveCorrespondent(client, payload.correspondentName, {
          create: true,
          blacklist,
        })
      : null;
    const documentType = payload.documentTypeName
      ? await this.taxonomy.resolveDocumentType(client, payload.documentTypeName, { create: true })
      : null;

    const addIds = resolvedTags.map((t) => t.id).filter((x): x is number => x != null);
    const patch = {
      title: payload.title,
      tags: mergeTagIds(doc.tags, addIds, [triggerTagId, ...removeIds]),
      ...(documentType?.id != null ? { document_type: documentType.id } : {}),
      ...(correspondent?.id != null ? { correspondent: correspondent.id } : {}),
      // Date-only: a UTC-midnight datetime shifts a day on UTC-behind servers.
      ...(payload.date ? { created: payload.date } : {}),
    };
    await client.patchDocument(doc.id, patch);
  }

  /**
   * Names of the document's inbox tags that saving should take off, following
   * paperless's own "remove inbox tags on save" setting. An unreadable setting
   * (e.g. a token without UI-settings permission) counts as off.
   */
  private async inboxTagsToRemove(
    client: PaperlessClient,
    doc: PaperlessDocument,
  ): Promise<string[]> {
    const { tags } = await this.taxonomy.getSnapshot(client);
    const inbox = tags.filter((t) => t.is_inbox_tag && doc.tags.includes(t.id));
    if (inbox.length === 0) return [];
    const enabled = await client.removesInboxTagsOnSave().catch(() => false);
    return enabled ? inbox.map((t) => t.name) : [];
  }

  /** The live document, or null when it was deleted in paperless. */
  private async findDocument(
    client: PaperlessClient,
    id: number,
  ): Promise<PaperlessDocument | null> {
    try {
      return await client.getDocument(id);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /** Surface paperless failures as readable errors instead of blank 500s. */
  private async rethrow<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PaperlessError) throw new BadGatewayException(err.message);
      throw err;
    }
  }

  private require(id: number): ReviewItem {
    const row = this.db.select().from(reviewItem).where(eq(reviewItem.id, id)).all()[0];
    if (!row) throw new NotFoundException(`Review item ${id} not found`);
    return row;
  }

  private assertPending(row: ReviewItem): void {
    if (row.status !== REVIEW_STATUS.PENDING) {
      throw new BadRequestException(`Review item ${row.id} is already ${row.status}.`);
    }
  }

  private requireClient(): PaperlessClient {
    const client = this.connection.getClient();
    if (!client) throw new BadRequestException('No paperless connection is configured.');
    return client;
  }

  private markStatus(id: number, status: ReviewStatus): void {
    this.db.update(reviewItem).set({ status }).where(eq(reviewItem.id, id)).run();
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof PaperlessError && err.status === 404;
}

function toSuggestions(row: ReviewItem): ReviewSuggestions {
  return reviewSuggestionsSchema.parse(row.suggestions);
}

function toView(row: ReviewItem): ReviewItemView {
  return {
    id: row.id,
    documentId: row.documentId,
    status: row.status as ReviewStatus,
    createdAt: Math.floor(row.createdAt.getTime() / 1000),
    suggestions: toSuggestions(row),
  };
}

/** Derive an approve payload from the stored suggestions (bulk approve path). */
function suggestionToApproval(s: ReviewSuggestions): Omit<ReviewApprove, 'removeTagNames'> {
  return {
    title: s.title,
    tagNames: s.tags.map((t) => t.name),
    documentTypeName: s.documentType?.name ?? null,
    correspondentName: s.correspondent?.name ?? null,
    date: s.date,
  };
}
