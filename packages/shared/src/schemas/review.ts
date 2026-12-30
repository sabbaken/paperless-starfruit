import { z } from 'zod';

/**
 * A suggested tag/correspondent resolved against the paperless taxonomy.
 * `id` is null when no existing entity matched. `isNew` then means "will be
 * created on apply" (in review mode creation is deferred until the user approves).
 */
export const resolvedTagSchema = z.object({
  id: z.number().int().nullable(),
  name: z.string(),
  isNew: z.boolean(),
});
export type ResolvedTag = z.infer<typeof resolvedTagSchema>;

export const resolvedCorrespondentSchema = resolvedTagSchema;
export type ResolvedCorrespondent = z.infer<typeof resolvedCorrespondentSchema>;
export const resolvedDocumentTypeSchema = resolvedTagSchema;
export type ResolvedDocumentType = z.infer<typeof resolvedDocumentTypeSchema>;

/** The document's metadata before processing, the left-hand side of the diff. */
export const reviewCurrentSchema = z.object({
  title: z.string(),
  tagNames: z.array(z.string()),
  // Defaults keep review items created by older releases readable.
  documentTypeName: z.string().nullable().default(null),
  correspondentName: z.string().nullable(),
  date: z.string().nullable(),
});

/**
 * What the pipeline produced for one document, persisted on the review_item so
 * the Review UI can render a current-vs-suggested diff and let the user edit
 * before applying.
 */
export const reviewSuggestionsSchema = z.object({
  title: z.string(),
  tags: z.array(resolvedTagSchema),
  documentType: resolvedDocumentTypeSchema.nullable().default(null),
  correspondent: resolvedCorrespondentSchema.nullable(),
  date: z.string().nullable(),
  current: reviewCurrentSchema,
});
export type ReviewSuggestions = z.infer<typeof reviewSuggestionsSchema>;

export const reviewStatusSchema = z.enum(['pending', 'approved', 'rejected']);

/** A review item as listed in the queue (suggestions inlined: they're small). */
export const reviewItemSchema = z.object({
  id: z.number().int(),
  documentId: z.number().int(),
  status: reviewStatusSchema,
  createdAt: z.number().int(),
  suggestions: reviewSuggestionsSchema,
});
export type ReviewItemView = z.infer<typeof reviewItemSchema>;

/** A single item plus live data about the document. */
export const reviewDetailSchema = reviewItemSchema.extend({
  documentContent: z.string().nullable(),
  /** The document was deleted in paperless: the item can only be dismissed. */
  documentMissing: z.boolean(),
  /**
   * Inbox tags on the document that approval removes by default. Empty unless
   * paperless's own "remove inbox tags on save" setting is on.
   */
  inboxTagNames: z.array(z.string()),
});
export type ReviewDetail = z.infer<typeof reviewDetailSchema>;

/**
 * The user-confirmed values to apply. `tagNames` are merged with the document's
 * existing (non-trigger) tags, minus `removeTagNames`; an empty/blank correspondent or date leaves that
 * field unchanged.
 */
export const reviewApproveSchema = z.object({
  title: z.string().min(1),
  tagNames: z.array(z.string()),
  /** Tags already on the document to take off; wins over `tagNames`. */
  removeTagNames: z.array(z.string()).default([]),
  documentTypeName: z.string().nullable().default(null),
  correspondentName: z.string().nullable(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
    .nullable(),
});
export type ReviewApprove = z.infer<typeof reviewApproveSchema>;

export const reviewBulkApproveSchema = z.object({
  ids: z.array(z.number().int()).min(1),
});
export type ReviewBulkApprove = z.infer<typeof reviewBulkApproveSchema>;
