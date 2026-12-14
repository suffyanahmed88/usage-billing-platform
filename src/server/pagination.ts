import { z } from 'zod';

/**
 * Keyset pagination, newest first. IDs are UUIDv7, which sort by creation time, so the last ID of a
 * page is a stable cursor and deep pages cost the same as the first.
 */
export const pageRequestSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});
export type PageRequest = z.infer<typeof pageRequestSchema>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Expects `limit + 1` rows: the extra row only shows that another page exists. */
export function toPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}
