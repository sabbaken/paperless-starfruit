import { z } from 'zod';

/** A paperless correspondent, as offered by the review picker. */
export const correspondentViewSchema = z.object({
  id: z.number().int(),
  name: z.string(),
});
export type CorrespondentView = z.infer<typeof correspondentViewSchema>;
