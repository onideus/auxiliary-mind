import { query } from "../db/client.js";

/**
 * The `pending_embeddings` queue: items whose text still has to go into the
 * search index.
 *
 * indexer.ts imports from this module, never the other way round.
 */

/**
 * Classify an embedding failure as TEI connectivity (transient) vs malformed-content (permanent).
 * Connectivity failures are worth queueing for later retry; malformed-content failures aren't.
 * Heuristic: TEI 4xx responses indicate bad request content; everything else (5xx, network error,
 * timeout, missing config) is treated as connectivity.
 */
export function isTeiConnectivityError(err: unknown): boolean {
  const msg = (err as Error | undefined)?.message ?? "";
  if (/Embedding server error \(4\d\d\)/.test(msg)) return false;
  return true;
}

/**
 * Check whether a specific (content_type, content_id) pair is queued for
 * pending embedding. Returns true on query failure — callers (compaction,
 * backfill) should treat an unknown state as "still pending" and skip,
 * rather than archive content whose embedding we can't confirm.
 */
export async function hasPendingEmbedding(
  contentType: "handoff" | "task" | "note" | "artifact",
  contentId: string
): Promise<boolean> {
  try {
    const result = await query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pending_embeddings
         WHERE content_type = $1 AND content_id = $2
       ) AS exists`,
      [contentType, contentId]
    );
    return Boolean(result.rows[0]?.exists);
  } catch (err) {
    console.warn(
      "[hasPendingEmbedding] Postgres check failed — assuming pending (conservative):",
      (err as Error).message
    );
    return true;
  }
}

/**
 * Count rows currently in the pending_embeddings queue.
 * Returns null when the count cannot be read (the table doesn't exist yet, or
 * Postgres is unavailable), so callers can tell "unknown" from an empty queue.
 * Logs nothing: callers decide what a failed count means.
 */
export async function getPendingEmbeddingsCount(): Promise<number | null> {
  try {
    const result = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pending_embeddings`
    );
    return Number(result.rows[0]?.count ?? 0);
  } catch {
    return null;
  }
}

/**
 * Count queued rows other than handoffs. Used for `remaining` when a drain runs with
 * `skipHandoffs`. Unlike getPendingEmbeddingsCount, returns 0 if the table doesn't exist
 * yet or Postgres is unavailable, and logs a warning so a failed count is not mistaken for
 * an empty queue.
 */
export async function getPendingNonHandoffCount(): Promise<number> {
  try {
    const result = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pending_embeddings WHERE content_type <> 'handoff'`
    );
    return Number(result.rows[0]?.count ?? 0);
  } catch (err) {
    console.warn(
      "[indexer] Could not count pending embeddings, reporting remaining=0:",
      (err as Error).message
    );
    return 0;
  }
}
