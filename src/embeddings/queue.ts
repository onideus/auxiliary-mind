import { readFile, readdir, access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { config } from "../config.js";
import { query } from "../db/client.js";
import { withTransaction } from "../db/changes.js";
import { COMPACTED_FLAG } from "../tools/compaction.js";
import { generateEmbedding, isEmbeddingAvailable } from "./client.js";
import {
  artifactIndexEntry,
  extractHandoffText,
  handoffIndexEntries,
  noteIndexEntry,
  taskIndexEntry,
  type ArtifactSource,
  type IndexEntry,
  type NoteSource,
  type TaskSource,
} from "./text.js";

/**
 * The `pending_embeddings` queue: items whose current text is not in the
 * search index yet.
 *
 * Every save that changes indexed text writes the item's queue row in the
 * save's own transaction. The row goes away only in the transaction that
 * writes the index rows for the text it stands for, so an item that still
 * needs indexing always has a row, whatever happens to the process or to the
 * embedding server in between.
 *
 * indexer.ts (the bulk reindex) imports from this module, never the other way
 * round. Every INSERT INTO pending_embeddings of the server is in this file.
 */

export type QueuedContentType = "handoff" | "task" | "note" | "artifact";

/** Postgres: undefined_column. Here it means that migration 014 is missing. */
const UNDEFINED_COLUMN = "42703";

function isMissingColumn(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === UNDEFINED_COLUMN;
}

function messageOf(err: unknown): string {
  return (err as Error | undefined)?.message ?? "unknown error";
}

const handoffsDir = () => join(config.dataDir, "handoffs");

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

// ── Queueing ──────────────────────────────────────────────────

/** Queue an item, or mark its row as standing for a newer text. */
const ENQUEUE = `
  INSERT INTO pending_embeddings (content_type, content_id)
  VALUES ($1, $2)
  ON CONFLICT (content_type, content_id) DO UPDATE SET
    generation = pending_embeddings.generation + 1,
    retry_count = 0, item_failures = 0, last_error = NULL, last_attempt_at = NULL`;

/**
 * Queue an item unless it is queued already. For the scripts, and for a
 * database that does not have the columns of migration 014 yet.
 */
export const ENQUEUE_IF_ABSENT = `
  INSERT INTO pending_embeddings (content_type, content_id)
  VALUES ($1, $2)
  ON CONFLICT (content_type, content_id) DO NOTHING`;

/**
 * Queue an item in the caller's transaction. Throws on failure, so the item
 * and its queue row commit or roll back together. Pass the id that Postgres
 * returned, never the caller's argument: content_id is TEXT, and an upper-case
 * UUID would be a different row.
 */
export async function enqueueEmbeddingInTx(
  client: PoolClient,
  contentType: QueuedContentType,
  contentId: string
): Promise<void> {
  // The server keeps serving when the startup migrations fail, so the columns
  // may be missing. That must not fail the save.
  await client.query("SAVEPOINT enqueue_embedding");
  try {
    await client.query(ENQUEUE, [contentType, contentId]);
  } catch (err) {
    if (!isMissingColumn(err)) throw err;
    await client.query("ROLLBACK TO SAVEPOINT enqueue_embedding");
    await client.query(ENQUEUE_IF_ABSENT, [contentType, contentId]);
  }
  await client.query("RELEASE SAVEPOINT enqueue_embedding");
}

/** Handoffs that the database refused to queue; workQueueOnce() tries them again. */
const unqueuedHandoffs = new Set<string>();

/**
 * Queue a handoff file. Handoffs are files and must save without a database,
 * so this never throws: it resolves to whether the file is queued, and keeps
 * the name in memory when it is not.
 */
export async function enqueueHandoffEmbedding(filename: string): Promise<boolean> {
  try {
    try {
      await query(ENQUEUE, ["handoff", filename]);
    } catch (err) {
      if (!isMissingColumn(err)) throw err;
      await query(ENQUEUE_IF_ABSENT, ["handoff", filename]);
    }
    unqueuedHandoffs.delete(filename);
    return true;
  } catch (err) {
    unqueuedHandoffs.add(filename);
    console.warn(`[index-queue] Could not queue handoff ${filename}: ${messageOf(err)}`);
    return false;
  }
}

async function retryUnqueuedHandoffs(): Promise<void> {
  for (const filename of [...unqueuedHandoffs]) {
    // Taken out first, so that two rounds at once do not both queue it. A
    // failure puts it back.
    if (!unqueuedHandoffs.delete(filename)) continue;
    // A refusal can also be a lost answer to an insert that did happen. Such a
    // file may be indexed and compacted by now; indexing it again would store
    // the summary over the original text.
    if (await isHandoffIndexed(filename)) continue;
    // The database is still refusing: no point in waiting for it once per name.
    if (!(await enqueueHandoffEmbedding(filename))) return;
  }
}

/**
 * Remove a deleted item from the queue and then from the index, in the
 * delete's transaction. The order matters: a worker locks the queue row before
 * it writes index rows, so by the time the queue row is gone the worker has
 * either committed, and its index row is removed here, or it finds no row and
 * writes nothing.
 */
export async function removeFromIndexInTx(
  client: PoolClient,
  contentType: QueuedContentType,
  contentId: string
): Promise<void> {
  await client.query(
    "DELETE FROM pending_embeddings WHERE content_type = $1 AND content_id = $2",
    [contentType, contentId]
  );
  await client.query("DELETE FROM embeddings WHERE content_type = $1 AND content_id = $2", [
    contentType,
    contentId,
  ]);
}

/**
 * Remove a deleted item's index row once more after the delete has committed.
 * Best effort, never throws. A bulk reindex does not go through the queue and
 * can have written the row while the delete was running.
 */
export async function removeIndexRowBestEffort(
  contentType: QueuedContentType,
  contentId: string
): Promise<void> {
  try {
    await query("DELETE FROM embeddings WHERE content_type = $1 AND content_id = $2", [
      contentType,
      contentId,
    ]);
  } catch (err) {
    console.warn(
      `[index-queue] Could not remove the index row of deleted ${contentType} ${contentId}: ${messageOf(err)}`
    );
  }
}

// ── Reading the queue ─────────────────────────────────────────

/**
 * Check whether a specific (content_type, content_id) pair is queued for
 * pending embedding. Returns true on query failure — callers (compaction,
 * backfill) should treat an unknown state as "still pending" and skip,
 * rather than archive content whose embedding we can't confirm.
 */
export async function hasPendingEmbedding(
  contentType: QueuedContentType,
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
 * The handoffs whose text is all in the index. A bulk reindex writes chunk by
 * chunk, so one that was interrupted leaves fewer rows than total_chunks. A
 * row without total_chunks is a whole handoff, from before chunking.
 */
const INDEXED_HANDOFFS = `
  SELECT split_part(content_id, '#', 1) AS filename
  FROM embeddings WHERE content_type = 'handoff'
  GROUP BY 1
  HAVING count(*) >= COALESCE(max((metadata->>'total_chunks')::int), 1)`;

/**
 * Whether the index holds the whole text of a handoff. Returns false on query
 * failure: compaction must not rewrite a file whose text may not be indexed.
 */
export async function isHandoffIndexed(filename: string): Promise<boolean> {
  try {
    const result = await query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM (${INDEXED_HANDOFFS}) i WHERE i.filename = $1
       ) AS exists`,
      [filename]
    );
    return Boolean(result.rows[0]?.exists);
  } catch (err) {
    console.warn(
      "[isHandoffIndexed] Postgres check failed — assuming not indexed (conservative):",
      messageOf(err)
    );
    return false;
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
async function getPendingNonHandoffCount(): Promise<number> {
  try {
    const result = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pending_embeddings WHERE content_type <> 'handoff'`
    );
    return Number(result.rows[0]?.count ?? 0);
  } catch (err) {
    console.warn(
      "[index-queue] Could not count pending embeddings, reporting remaining=0:",
      (err as Error).message
    );
    return 0;
  }
}

// ── Processing one item ───────────────────────────────────────

/** Embed one entry; resolves to the parameters of UPSERT_INDEX_ROW. */
export async function embedEntry(contentType: string, entry: IndexEntry): Promise<unknown[]> {
  // Prepend nomic search_document prefix for indexing
  const embedding = await generateEmbedding(`search_document: ${entry.text}`);
  return [
    contentType,
    entry.contentId,
    entry.text,
    `[${embedding.join(",")}]`,
    JSON.stringify(entry.metadata),
  ];
}

export const UPSERT_INDEX_ROW = `
  INSERT INTO embeddings (content_type, content_id, content_text, embedding, metadata)
  VALUES ($1, $2, $3, $4::vector, $5::jsonb)
  ON CONFLICT (content_type, content_id) DO UPDATE SET
    content_text = EXCLUDED.content_text,
    embedding = EXCLUDED.embedding,
    metadata = EXCLUDED.metadata,
    updated_at = now()`;

interface QueueRow {
  id: number;
  content_type: string;
  content_id: string;
  /** BIGINT, which node-postgres returns as a string. */
  generation: string;
}

/**
 * The queue row that a worker read, and no other. By the time the worker acts,
 * the item may have been queued again (generation), the row may have been
 * removed and the item queued anew (id), or an import may have restarted the
 * ids (type and content id). If this matches nothing, a newer save or a delete
 * owns the item, and the worker writes nothing.
 */
const SAME_ROW = "id = $1 AND content_type = $2 AND content_id = $3 AND generation = $4";
const sameRow = (row: QueueRow): unknown[] => [
  row.id,
  row.content_type,
  row.content_id,
  row.generation,
];

type Outcome =
  | { kind: "indexed" }
  /** The row changed or went away while it was being worked on. */
  | { kind: "superseded" }
  /** Nothing to index any more; the queue row was deleted. */
  | { kind: "dropped" }
  /** The row stays queued. */
  | { kind: "failed"; error: unknown };

/** What to index for a queued item, or why there is nothing left to index. */
type Source = { entries: IndexEntry[] } | { gone: string };

const withText = (entry: IndexEntry): Source => ({ entries: entry.text.trim() ? [entry] : [] });
const SOURCE_MISSING: Source = { gone: "source missing" };

async function loadSource(row: QueueRow): Promise<Source> {
  switch (row.content_type) {
    case "handoff":
      return loadHandoff(row.content_id);
    case "task": {
      const res = await query<TaskSource & Record<string, unknown>>(
        `SELECT id, title, context, scope, tags, status, created_at
         FROM tasks WHERE id = $1`,
        [row.content_id]
      );
      return res.rows[0] ? withText(taskIndexEntry(res.rows[0])) : SOURCE_MISSING;
    }
    case "note": {
      const res = await query<NoteSource & { id: string }>(
        `SELECT id, title, content, domain, tags, scope, created_at
         FROM notes WHERE id = $1`,
        [row.content_id]
      );
      const note = res.rows[0];
      return note ? withText(noteIndexEntry(note.id, note)) : SOURCE_MISSING;
    }
    case "artifact": {
      const res = await query<ArtifactSource & { id: string }>(
        `SELECT id, title, content, artifact_type, tags, status, scope, created_at
         FROM artifacts WHERE id = $1`,
        [row.content_id]
      );
      const artifact = res.rows[0];
      return artifact ? withText(artifactIndexEntry(artifact.id, artifact)) : SOURCE_MISSING;
    }
    default:
      // Drop it, so that the queue can drain.
      return { gone: "unsupported content_type" };
  }
}

async function loadHandoff(filename: string): Promise<Source> {
  let raw: string;
  try {
    raw = await readFile(join(handoffsDir(), filename), "utf-8");
  } catch (err) {
    // The file is gone only if the directory is there without it. A data
    // directory that is not mounted looks the same for a single file, and
    // dropping the row then would lose the item.
    if ((err as { code?: string }).code === "ENOENT" && (await handoffsDirReadable())) {
      return SOURCE_MISSING;
    }
    throw err;
  }
  return { entries: handoffIndexEntries(filename, JSON.parse(raw) as Record<string, unknown>) };
}

async function handoffsDirReadable(): Promise<boolean> {
  try {
    await access(handoffsDir(), constants.R_OK | constants.X_OK);
    return (await stat(handoffsDir())).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Index one queued item: read its queue row, load and embed its current text
 * with no transaction open, then store the result and remove the queue row in
 * one transaction, provided the row is still the one that was read. Never
 * throws.
 */
async function processItem(contentType: string, contentId: string): Promise<Outcome> {
  let row: QueueRow | undefined;
  try {
    // Read before the source is loaded. A save that commits after this read
    // raises the generation, so an older text can never pass for the newer one.
    const queued = await query<QueueRow & Record<string, unknown>>(
      `SELECT id, generation, content_type, content_id
       FROM pending_embeddings
       WHERE content_type = $1 AND content_id = $2`,
      [contentType, contentId]
    );
    row = queued.rows[0];
    if (!row) return { kind: "superseded" };

    const source = await loadSource(row);
    if ("gone" in source) {
      const deleted = await query(`DELETE FROM pending_embeddings WHERE ${SAME_ROW}`, sameRow(row));
      if (deleted.rowCount === 0) return { kind: "superseded" };
      console.warn(
        `[index-queue] Dropped pending ${row.content_type} ${row.content_id} — ${source.gone}`
      );
      return { kind: "dropped" };
    }

    const indexRows: unknown[][] = [];
    for (const entry of source.entries) {
      indexRows.push(await embedEntry(row.content_type, entry));
    }
    return { kind: (await storeIndexRows(row, indexRows)) ? "indexed" : "superseded" };
  } catch (error) {
    if (row && !(await recordFailure(row, error))) return { kind: "superseded" };
    return { kind: "failed", error };
  }
}

/** Resolves to false, with nothing written, when the queue row is no longer the same. */
async function storeIndexRows(row: QueueRow, indexRows: unknown[][]): Promise<boolean> {
  // Only `client` in here: query() would write outside the transaction and take
  // a second connection from a small pool.
  return withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT 1 FROM pending_embeddings WHERE ${SAME_ROW} FOR UPDATE`,
      sameRow(row)
    );
    if (locked.rowCount === 0) return false;

    if (row.content_type === "handoff") {
      // The new text may have fewer chunks than the old one.
      await client.query(
        `DELETE FROM embeddings
         WHERE content_type = 'handoff' AND split_part(content_id, '#', 1) = $1`,
        [row.content_id]
      );
    } else if (indexRows.length === 0) {
      await client.query("DELETE FROM embeddings WHERE content_type = $1 AND content_id = $2", [
        row.content_type,
        row.content_id,
      ]);
    }
    for (const params of indexRows) await client.query(UPSERT_INDEX_ROW, params);
    await client.query(`DELETE FROM pending_embeddings WHERE ${SAME_ROW}`, sameRow(row));
    return true;
  });
}

/** Resolves to false when the queue row is no longer the same. Never throws. */
async function recordFailure(row: QueueRow, error: unknown): Promise<boolean> {
  try {
    const updated = await query(
      `UPDATE pending_embeddings
       SET retry_count = retry_count + 1, last_error = $5
       WHERE ${SAME_ROW}`,
      // Postgres refuses NUL in text, and the failure would go unrecorded.
      [...sameRow(row), messageOf(error).replaceAll("\0", "").slice(0, 1000)]
    );
    return updated.rowCount !== 0;
  } catch {
    // Best effort: the row is still queued.
    return true;
  }
}

let missingColumnsLogged = false;

function logMissingColumnsOnce(): void {
  if (missingColumnsLogged) return;
  missingColumnsLogged = true;
  console.warn(
    "[index-queue] pending_embeddings has no generation column (migration 014 is not applied). " +
      "Items are queued but not indexed until it is."
  );
}

/**
 * Index one item now, if it is queued. Call it after the save has committed,
 * without awaiting it. Never throws: whatever goes wrong, the item stays queued.
 */
export async function processQueued(
  contentType: QueuedContentType,
  contentId: string
): Promise<void> {
  const outcome = await processItem(contentType, contentId);
  if (outcome.kind !== "failed") return;
  if (isMissingColumn(outcome.error)) {
    logMissingColumnsOnce();
  } else {
    console.warn(
      `[index-queue] Could not index ${contentType} ${contentId}; it stays queued: ${messageOf(outcome.error)}`
    );
  }
}

// ── The drain ─────────────────────────────────────────────────

export interface DrainOptions {
  /**
   * Leave handoff rows alone: they are excluded in the select, so they are neither read,
   * re-embedded nor deleted, and do not use up the batch. `remaining` then counts
   * non-handoff rows only. For callers whose DATA_DIR may not be the deployment's
   * (scripts/reindex.ts); the server's own drains use the default.
   */
  skipHandoffs?: boolean;
}

export interface DrainResult {
  /** Rows re-embedded and removed from the queue. */
  processed: number;
  /** Rows still queued after this pass (non-handoff rows only under `skipHandoffs`). */
  remaining: number;
  /** Rows that were not embedded this pass, drops included. */
  errors: number;
  /**
   * Rows deleted without being embedded because there is nothing to embed: the source
   * file or row no longer exists (or the content_type is unsupported). Counted in
   * `errors` too, so `errors - dropped` is the number of rows that failed and stay queued.
   */
  dropped: number;
  /** The rows that failed to embed and stay queued (retry_count bumped), with the error. */
  failures: Array<{ content_type: string; content_id: string; error: string }>;
  /** Set when the queue itself could not be read (table missing, database unavailable). */
  select_error?: string;
}

/** One batch, plus whether another one is worth trying right away. */
async function drainBatch(
  batchSize: number,
  opts: DrainOptions
): Promise<{ result: DrainResult; goOn: boolean }> {
  const skipHandoffs = opts.skipHandoffs === true;
  const result: DrainResult = { processed: 0, remaining: 0, errors: 0, dropped: 0, failures: [] };

  let batch: Array<Pick<QueueRow, "content_type" | "content_id">>;
  try {
    // `generation` is named so that a database without migration 014 fails
    // here, before anything is touched. Items that failed before come last, so
    // one that fails every time does not hold up the rest.
    const selected = await query<QueueRow & Record<string, unknown>>(
      `SELECT id, generation, content_type, content_id
       FROM pending_embeddings
       ${skipHandoffs ? "WHERE content_type <> 'handoff'" : ""}
       ORDER BY retry_count ASC, created_at ASC, id ASC
       LIMIT $1`,
      [batchSize]
    );
    batch = selected.rows;
  } catch (err) {
    // Table or columns missing, or database unavailable — nothing to drain.
    if (isMissingColumn(err)) logMissingColumnsOnce();
    return { result: { ...result, select_error: messageOf(err) }, goOn: false };
  }

  if (batch.length === 0) {
    if (skipHandoffs) result.remaining = await getPendingNonHandoffCount();
    return { result, goOn: false };
  }

  let progress = false;
  let stopped = false;
  for (const { content_type, content_id } of batch) {
    const outcome = await processItem(content_type, content_id);
    if (outcome.kind !== "failed") {
      progress = true;
      if (outcome.kind === "indexed") result.processed++;
      if (outcome.kind === "dropped") {
        result.errors++;
        result.dropped++;
      }
      continue;
    }
    result.errors++;
    result.failures.push({ content_type, content_id, error: messageOf(outcome.error) });
    // If TEI connectivity failed, stop — no point hammering it this cycle.
    if (isTeiConnectivityError(outcome.error)) {
      stopped = true;
      break;
    }
  }

  if (skipHandoffs) {
    result.remaining = await getPendingNonHandoffCount();
  } else {
    const count = await getPendingEmbeddingsCount();
    if (count === null) {
      console.warn("[index-queue] Could not count pending embeddings, reporting remaining=0");
    }
    result.remaining = count ?? 0;
  }
  return { result, goOn: progress && !stopped };
}

/**
 * Work on one batch of queued items: the ones that failed least often first,
 * oldest first among those. An indexed item leaves the queue. A failed one
 * stays, with retry_count and last_error updated; if the embedding server seems
 * to be down, the pass ends there. An item that was saved again or deleted
 * while it was being worked on is not counted.
 */
export async function drainPendingEmbeddings(
  batchSize = 20,
  opts: DrainOptions = {}
): Promise<DrainResult> {
  return (await drainBatch(batchSize, opts)).result;
}

const DRAIN_BATCH_SIZE = 20;

let runningDrain: Promise<DrainResult> | null = null;

/**
 * Work on the queue until it is empty, a failure stops the pass, or a whole
 * batch fails. One at a time per process: a caller that comes while a drain is
 * running gets that drain's promise. Never throws. The counts are those of all
 * batches together.
 */
export function drainQueue(): Promise<DrainResult> {
  runningDrain ??= drainAllBatches().finally(() => {
    runningDrain = null;
  });
  return runningDrain;
}

async function drainAllBatches(): Promise<DrainResult> {
  const total: DrainResult = { processed: 0, remaining: 0, errors: 0, dropped: 0, failures: [] };
  try {
    for (let goOn = true; goOn; ) {
      const batch = await drainBatch(DRAIN_BATCH_SIZE, {});
      total.processed += batch.result.processed;
      total.errors += batch.result.errors;
      total.dropped += batch.result.dropped;
      total.failures.push(...batch.result.failures);
      total.remaining = batch.result.remaining;
      if (batch.result.select_error !== undefined) total.select_error = batch.result.select_error;
      goOn = batch.goOn;
    }
    if (total.processed > 0 || total.errors > 0) {
      console.log(
        `[index-queue] Drained pending embeddings: processed=${total.processed}, ` +
          `remaining=${total.remaining}, errors=${total.errors}, dropped=${total.dropped}`
      );
    }
  } catch (err) {
    console.warn(`[index-queue] Drain failed: ${messageOf(err)}`);
  }
  return total;
}

/**
 * One round of queue work: queue the handoffs that the database refused
 * earlier, whatever the state of the embedding server, then drain the queue if
 * that server is available. Never throws.
 */
export async function workQueueOnce(): Promise<void> {
  try {
    await retryUnqueuedHandoffs();
    if (await isEmbeddingAvailable()) await drainQueue();
  } catch (err) {
    console.warn(`[index-queue] Queue work failed: ${messageOf(err)}`);
  }
}

// ── Reconcile ─────────────────────────────────────────────────

/**
 * What an item of each table must contain to be worth queueing. An item with
 * no text never gets an index row, so it would be queued again at every start.
 */
const TABLE_TEXT = [
  { type: "task", table: "tasks", text: "concat_ws('', t.title, t.context)" },
  {
    type: "note",
    table: "notes",
    text: "concat_ws('', t.title, t.content, t.domain, array_to_string(t.tags, ''))",
  },
  {
    type: "artifact",
    table: "artifacts",
    text: "concat_ws('', t.title, t.content, t.artifact_type, array_to_string(t.tags, ''))",
  },
] as const;

/**
 * Queue what is neither indexed nor queued: items saved by a version that did
 * not queue every save, and handoffs saved while the database was down. Best
 * effort, never throws.
 */
export async function reconcileIndexQueue(): Promise<void> {
  const counts: string[] = [];
  for (const { type, table, text } of TABLE_TEXT) {
    try {
      const queued = await query(
        `INSERT INTO pending_embeddings (content_type, content_id)
         SELECT $1, t.id::text FROM ${table} t
         WHERE NOT EXISTS (
           SELECT 1 FROM embeddings e WHERE e.content_type = $1 AND e.content_id = t.id::text
         )
         AND ${text} ~ '[^[:space:]]'
         ON CONFLICT (content_type, content_id) DO NOTHING`,
        [type]
      );
      counts.push(`${type}=${queued.rowCount ?? 0}`);
    } catch (err) {
      counts.push(`${type}=unknown`);
      console.warn(`[index-queue] Could not reconcile ${table}: ${messageOf(err)}`);
    }
  }

  let compacted = 0;
  try {
    const handoffs = await reconcileHandoffs();
    counts.push(`handoff=${handoffs.queued}`);
    compacted = handoffs.compacted;
  } catch (err) {
    counts.push("handoff=unknown");
    console.warn(`[index-queue] Could not reconcile handoffs: ${messageOf(err)}`);
  }
  console.log(
    `[index-queue] Queued items that were not in the index: ${counts.join(", ")}; ` +
      `compacted handoffs not fully indexed, left alone: ${compacted}`
  );
}

async function reconcileHandoffs(): Promise<{ queued: number; compacted: number }> {
  let files: string[];
  try {
    files = (await readdir(handoffsDir())).filter(
      (f) => f.endsWith(".json") && !f.startsWith(".tmp-")
    );
  } catch (err) {
    // The directory is created with the first handoff.
    if ((err as { code?: string }).code === "ENOENT") return { queued: 0, compacted: 0 };
    throw err;
  }
  if (files.length === 0) return { queued: 0, compacted: 0 };

  const known = await query<{ filename: string }>(
    `${INDEXED_HANDOFFS}
     UNION
     SELECT content_id FROM pending_embeddings WHERE content_type = 'handoff'`
  );
  const knownNames = new Set(known.rows.map((r) => r.filename));

  let compacted = 0;
  const toQueue: string[] = [];
  for (const file of files.sort()) {
    if (knownNames.has(file)) continue;
    try {
      const handoff = JSON.parse(await readFile(join(handoffsDir(), file), "utf-8")) as Record<
        string,
        unknown
      >;
      // Indexing a compacted file would store its summary as if it were the
      // original text.
      if (handoff[COMPACTED_FLAG] === true) compacted++;
      else if (extractHandoffText(handoff).trim()) toQueue.push(file);
    } catch (err) {
      console.warn(`[index-queue] Handoff ${file} cannot be read, not queued: ${messageOf(err)}`);
    }
  }
  if (toQueue.length === 0) return { queued: 0, compacted };

  // Checked again in the statement: a handoff can have been indexed, and
  // compacted after that, since the names were read.
  const queued = await query(
    `INSERT INTO pending_embeddings (content_type, content_id)
     SELECT 'handoff', f.name FROM unnest($1::text[]) WITH ORDINALITY AS f(name, n)
     WHERE NOT EXISTS (
       SELECT 1 FROM (${INDEXED_HANDOFFS}) i WHERE i.filename = f.name
     )
     ORDER BY f.n
     ON CONFLICT (content_type, content_id) DO NOTHING`,
    [toQueue]
  );
  return { queued: queued.rowCount ?? 0, compacted };
}
