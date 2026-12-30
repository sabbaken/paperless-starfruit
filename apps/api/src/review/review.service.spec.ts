import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewSuggestions } from '@paperless-starfruit/shared';
import { createTestDb } from '../../test/db';
import { job } from '../db/schema';
import type { ConnectionService } from '../connection/connection.service';
import type { SettingsService } from '../settings/settings.service';
import type { TaxonomyService } from '../taxonomy/taxonomy.service';
import type { AuditService } from '../audit/audit.service';
import { PaperlessError } from '../paperless/paperless.error';
import { ReviewService } from './review.service';

const TRIGGER_TAG = 100;

const SUGGESTIONS: ReviewSuggestions = {
  title: 'ACME Invoice',
  tags: [
    { id: 7, name: 'invoice', isNew: false },
    { id: null, name: 'acme', isNew: true },
  ],
  documentType: { id: 8, name: 'Invoice', isNew: false },
  correspondent: { id: 3, name: 'ACME', isNew: false },
  date: '2024-03-02',
  current: {
    title: 'scan_0001',
    tagNames: ['Old'],
    documentTypeName: null,
    correspondentName: null,
    date: '2024-01-01',
  },
};

const APPROVAL = {
  title: 'T',
  tagNames: [],
  removeTagNames: [],
  documentTypeName: null,
  correspondentName: null,
  date: null,
};

function makeReview(blacklist: string[] = []) {
  const db = createTestDb();
  const doc = {
    id: 5,
    title: 'scan_0001',
    content: 'document preview text',
    tags: [9, TRIGGER_TAG],
    document_type: null,
    correspondent: null,
    created: '2024-01-01T00:00:00Z',
  };
  const client = {
    getDocument: vi.fn().mockResolvedValue(doc),
    patchDocument: vi.fn().mockResolvedValue(doc),
    removesInboxTagsOnSave: vi.fn().mockResolvedValue(false),
  };
  const connection = { getClient: () => client } as unknown as ConnectionService;
  const settings = {
    get: () => ({ correspondentBlacklist: blacklist }),
  } as unknown as SettingsService;
  const taxonomy = {
    resolveTriggerTag: vi.fn().mockResolvedValue(TRIGGER_TAG),
    getSnapshot: vi.fn().mockResolvedValue({
      tags: [
        { id: 9, name: 'Inbox', is_inbox_tag: true },
        { id: 7, name: 'invoice', is_inbox_tag: false },
      ],
      documentTypes: [],
      correspondents: [],
    }),
    // Input-aware: map each requested name to a stable id.
    resolveTags: vi.fn((_client: unknown, names: string[]) =>
      Promise.resolve(
        names.map((name) => ({
          id: name === 'invoice' ? 7 : name === 'acme' ? 55 : 999,
          name,
          isNew: name === 'acme',
        })),
      ),
    ),
    resolveCorrespondent: vi.fn().mockResolvedValue({ id: 3, name: 'ACME', isNew: false }),
    resolveDocumentType: vi.fn().mockResolvedValue({
      id: 8,
      name: 'Invoice',
      isNew: false,
    }),
  } as unknown as TaxonomyService;
  const audit = { record: vi.fn() } as unknown as AuditService & {
    record: ReturnType<typeof vi.fn>;
  };

  const service = new ReviewService(db, connection, settings, taxonomy, audit);
  // review_item.jobId is an FK → a real job row must exist first.
  const [jobRow] = db.insert(job).values({ documentId: 5 }).returning().all();
  service.create(jobRow.id, 5, SUGGESTIONS);
  const id = service.list()[0].id;
  return { service, client, taxonomy, audit, id };
}

describe('ReviewService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists pending items with parsed suggestions', () => {
    const { service, id } = makeReview();
    const list = service.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, documentId: 5, status: 'pending' });
    expect(list[0].suggestions.title).toBe('ACME Invoice');
  });

  it('returns a detail with a document preview', async () => {
    const { service, id } = makeReview();
    const detail = await service.get(id);
    expect(detail.documentContent).toBe('document preview text');
  });

  it('approves: merges tags, sets correspondent + date, drops the trigger tag', async () => {
    const { service, client, audit, id } = makeReview();

    await service.approve(id, {
      title: 'ACME Invoice',
      tagNames: ['invoice', 'acme'],
      removeTagNames: [],
      documentTypeName: 'Invoice',
      correspondentName: 'ACME',
      date: '2024-03-02',
    });

    expect(client.patchDocument).toHaveBeenCalledOnce();
    const [docId, patch] = client.patchDocument.mock.calls[0];
    expect(docId).toBe(5);
    expect(patch).toEqual({
      title: 'ACME Invoice',
      tags: [9, 7, 55], // keeps 9, drops trigger 100, adds resolved 7 + 55
      document_type: 8,
      correspondent: 3,
      created: '2024-03-02', // date-only: no UTC-midnight day shift
    });
    expect(service.list('pending')).toHaveLength(0);
    expect(service.list('approved')).toHaveLength(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approved' }));
  });

  it('leaves correspondent + date unchanged when omitted', async () => {
    const { service, client, id } = makeReview();
    await service.approve(id, APPROVAL);
    const [, patch] = client.patchDocument.mock.calls[0];
    expect(patch).not.toHaveProperty('correspondent');
    expect(patch).not.toHaveProperty('created');
    expect(patch.tags).toEqual([9]); // trigger removed, nothing added
  });

  it('refuses to approve an item that is not pending', async () => {
    const { service, id } = makeReview();
    await service.approve(id, APPROVAL);
    await expect(service.approve(id, APPROVAL)).rejects.toThrow(/already approved/i);
  });

  it('rejects: removes the trigger tag and marks rejected', async () => {
    const { service, client, audit, id } = makeReview();
    await service.reject(id);
    expect(client.patchDocument).toHaveBeenCalledWith(5, { tags: [9] });
    expect(service.list('rejected')).toHaveLength(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ decision: 'rejected' }));
  });

  it('bulk-approves using stored suggestions', async () => {
    const { service, id } = makeReview();
    const results = await service.bulkApprove([id]);
    expect(results).toEqual([{ id, ok: true }]);
    expect(service.list('pending')).toHaveLength(0);
  });

  it('removes the existing tags the user took off', async () => {
    const { service, client, id } = makeReview();
    await service.approve(id, { ...APPROVAL, tagNames: ['invoice'], removeTagNames: ['Inbox'] });
    expect(client.patchDocument.mock.calls[0][1].tags).toEqual([7]);
  });

  it("follows paperless's remove-inbox-tags setting in the detail and in bulk approve", async () => {
    const { service, client, id } = makeReview();
    expect((await service.get(id)).inboxTagNames).toEqual([]);

    client.removesInboxTagsOnSave.mockResolvedValue(true);
    expect((await service.get(id)).inboxTagNames).toEqual(['Inbox']);
    await service.bulkApprove([id]);
    expect(client.patchDocument.mock.calls[0][1].tags).toEqual([7, 55]);
  });

  it('keeps an inbox tag the user chose to keep, even when the setting is on', async () => {
    const { service, client, id } = makeReview();
    client.removesInboxTagsOnSave.mockResolvedValue(true);
    await service.approve(id, APPROVAL);
    expect(client.patchDocument.mock.calls[0][1].tags).toEqual([9]);
  });

  it('treats an unreadable inbox setting as off', async () => {
    const { service, client, id } = makeReview();
    client.removesInboxTagsOnSave.mockRejectedValue(new PaperlessError('forbidden', 403));
    expect(await service.get(id)).toMatchObject({ inboxTagNames: [], documentMissing: false });
  });

  it('explains a failed approve and allows rejecting when the document was deleted', async () => {
    const { service, client, id } = makeReview();
    client.getDocument.mockRejectedValue(new PaperlessError('not found', 404));

    expect((await service.get(id)).documentMissing).toBe(true);
    await expect(service.approve(id, APPROVAL)).rejects.toThrow(/no longer exists/i);
    expect(service.list('pending')).toHaveLength(1);

    await service.reject(id);
    expect(client.patchDocument).not.toHaveBeenCalled();
    expect(service.list('rejected')).toHaveLength(1);
  });

  it('keeps the item pending when paperless is unreachable on reject', async () => {
    const { service, client, id } = makeReview();
    client.getDocument.mockRejectedValue(new PaperlessError('Could not reach paperless'));
    await expect(service.reject(id)).rejects.toThrow(/could not reach/i);
    expect(service.list('pending')).toHaveLength(1);
  });

  it('reports per-item failure in bulk approve without aborting the batch', async () => {
    const { service } = makeReview();
    const results = await service.bulkApprove([9999]); // no such item
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/not found/i);
  });
});
