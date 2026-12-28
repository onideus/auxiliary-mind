/**
 * Is the client's claimed `base_updated_at` stale against the row's current
 * updated_at? The driver hands back a Date; clients echo the ISO string they
 * received in a snapshot, so compare against toISOString() with a plain
 * string-equality fallback. Shared by the task and artifact update paths
 * (notes compare through src/notes/store.ts, which also accepts the same
 * instant written differently).
 */
export function baseUpdatedAtIsStale(currentUpdatedAt: unknown, claimed: string): boolean {
  const iso = (currentUpdatedAt as { toISOString?: () => string } | null)?.toISOString?.();
  return iso !== claimed && String(currentUpdatedAt) !== claimed;
}
