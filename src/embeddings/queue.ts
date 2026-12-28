import { readFile, readdir, access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { config } from "../config.js";
import { query } from "../db/client.js";
import { withTransaction } from "../db/changes.js";
import { ARCHIVE_DIRNAME } from "../storage/json-store.js";
import { COMPACTED_FLAG } from "../tools/compaction.js";
import { generateEmbedding, getLastEmbeddingSuccess, isEmbeddingAvailable } from "./client.js";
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

/** An error message for a log line. */
const inLog = (err: unknown): string => messageOf(err).replace(/\s+/g, " ").slice(0, 200);

const handoffsDir = () => join(config.dataDir, "handoffs");

// ── Failures ──────────────────────────────────────────────────

/** What a worker was doing when an error came up. */
type Stage = "embedding" | "database" | "file";

/** Client errors that say nothing about the text: a wrong URL, key or model, or a busy server. */
const SERVER_4XX = new Set([401, 403, 404, 408, 429]);

/** The embedding server returned a vector that does not fit the index. */
class VectorLengthError extends Error {}

/** pgvector's answer to a vector that does not fit the column. */
const PGVECTOR_LENGTH = /^expected \d+ dimensions, not \d+$/;

/** SQLSTATE classes that are about the data: data exception, constraint violation, limit exceeded. */
const DATA_SQLSTATE_CLASSES = new Set(["22", "23", "54"]);

/**
 * Whether an error is about the item itself, so that the next item may well
 * succeed. Everything else is a server failure, which would hit every item.
 */
function isItemFailure(stage: Stage, err: unknown): boolean {
  switch (stage) {
    case "embedding": {
      // The message of generateEmbedding(); the status is not available otherwise.
      const status = Number(/^Embedding server error \((\d{3})\)/.exec(messageOf(err))?.[1]);
      return status >= 400 && status < 500 && !SERVER_4XX.has(status);
    }
    case "database": {
      // pgvector reports a wrong dimension in class 22 too, but there the
      // setting and the column disagree, whatever the item.
      if (PGVECTOR_LENGTH.test(messageOf(err))) return false;
      const code = (err as { code?: unknown } | undefined)?.code;
      return typeof code === "string" && DATA_SQLSTATE_CLASSES.has(code.slice(0, 2));
    }
    case "file":
      return err instanceof SyntaxError;
  }
}

/**
 * An item with this many failures of its own is stuck: it stays queued, is
 * counted and reported, and is tried once a day.
 */
export const MAX_ITEM_FAILURES = 5;

/**
 * The rows that the server works on by itself. A stuck row waits a day after
 * its last attempt. Any row that has failed three times waits longer after each
 * further failure, up to an hour. Rows that failed before last_attempt_at was
 * recorded do not have one.
 */
const READY = `(
  (item_failures < ${MAX_ITEM_FAILURES}
    OR last_attempt_at IS NULL OR last_attempt_at <= now() - interval '24 hours')
  AND (retry_count < 3 OR last_attempt_at IS NULL
    OR last_attempt_at <= now() - make_interval(mins => LEAST(2 ^ LEAST(retry_count, 10), 60)::int))
)`;

// ── Queueing ──────────────────────────────────────────────────

/** Queue an item, or mark its row as standing for a newer text. */
export const ENQUEUE = `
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
  if (unqueuedHandoffs.size === 0) return;
  // Asked first, and quietly: without a database this runs every minute for
  // good, and each name would log its failure again.
  try {
    await query("SELECT 1");
  } catch {
    return;
  }
  for (const filename of [...unqueuedHandoffs]) {
    // Taken out first, so that two rounds at once do not both queue it. A
    // failure puts it back.
    if (!unqueuedHandoffs.delete(filename)) continue;
    // A refusal can also be a lost answer to an insert that did happen. Such a
    // file may be indexed by now, and there is nothing left to do for it.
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

export interface QueueCounts {
  /** Every queued row. */
  pending: number;
  /** Those that have failed MAX_ITEM_FAILURES times or more through their own fault. */
  stuck: number;
  /** Those that the server would work on now. */
  ready: number;
}

/** Throws when the queue cannot be read, also when migration 014 is missing. */
export async function countQueue(): Promise<QueueCounts> {
  const result = await query<{ pending: number; stuck: number; ready: number }>(
    `SELECT count(*)::int AS pending,
            count(*) FILTER (WHERE item_failures >= ${MAX_ITEM_FAILURES})::int AS stuck,
            count(*) FILTER (WHERE ${READY})::int AS ready
     FROM pending_embeddings`
  );
  return result.rows[0];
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

/** The embedding of a text for the index. */
const embedDocument = (text: string): Promise<number[]> =>
  // Prepend nomic search_document prefix for indexing
  generateEmbedding(`search_document: ${text}`);

/** Embed one entry; resolves to the parameters of UPSERT_INDEX_ROW. */
export async function embedEntry(contentType: string, entry: IndexEntry): Promise<unknown[]> {
  return indexRowParams(contentType, entry, await embedDocument(entry.text));
}

function indexRowParams(contentType: string, entry: IndexEntry, embedding: number[]): unknown[] {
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

/**
 * Why nothing can be indexed at the moment, whatever the item: vectors have
 * another length than the index. Set by the last item that failed for this
 * reason, until one is stored again.
 */
let indexError: { message: string; lastSuccess: string | null } | null = null;

/**
 * For the status in responses. `lastSuccess` is that of the last vector before
 * the trouble began: the client counts every vector as a success.
 */
export const getIndexError = () => indexError;

function noteIndexError(error: unknown, lastSuccess: string | null): void {
  let message = messageOf(error);
  if (PGVECTOR_LENGTH.test(message)) {
    message =
      `EMBEDDING_DIMENSIONS is ${config.embeddingDimensions}, but the search index has vectors ` +
      `of another length (${message})`;
  } else if (!(error instanceof VectorLengthError)) {
    return;
  }
  if (!indexError) console.error(`[index-queue] Nothing can be indexed: ${message}`);
  indexError = { message, lastSuccess: indexError ? indexError.lastSuccess : lastSuccess };
}

/**
 * Embed a short text to see whether its vector fits the index: resolves to what
 * is wrong, or to null. A server that does not answer is not reported here.
 */
export async function checkVectorLength(): Promise<string | null> {
  try {
    await embedChecked(PROBE_TEXT);
  } catch (err) {
    if (err instanceof VectorLengthError) return err.message;
  }
  return null;
}

/**
 * Like embedDocument(), but refuses a vector that does not fit the index. The
 * only place that says how long a vector has to be.
 */
async function embedChecked(text: string): Promise<number[]> {
  const embedding: unknown = await embedDocument(text);
  const length = Array.isArray(embedding)
    ? embedding.filter((n) => typeof n === "number").length
    : 0;
  if (length !== config.embeddingDimensions) {
    throw new VectorLengthError(
      `The embedding server returned a vector of ${length} numbers, but EMBEDDING_DIMENSIONS is ` +
        `${config.embeddingDimensions}`
    );
  }
  return embedding as number[];
}

const PROBE_TEXT = "index probe";

/** What the items of one pass share. */
interface Pass {
  /** The embedding server has embedded the probe text. */
  probed: boolean;
}

/**
 * Whether the embedding server embeds a short fixed text. A misconfigured
 * server can refuse everything with a 400, and that must not count against
 * every item in the queue. One success is enough for a pass.
 */
async function embedsProbe(pass: Pass): Promise<boolean> {
  if (pass.probed) return true;
  try {
    await embedChecked(PROBE_TEXT);
    pass.probed = true;
  } catch {
    // The caller records the item's own error.
  }
  return pass.probed;
}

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

/** Parameters: id, content type, content id, generation. */
export const DELETE_SAME_ROW = `DELETE FROM pending_embeddings WHERE ${SAME_ROW}`;

type Outcome =
  | { kind: "indexed" }
  /** The row changed or went away while it was being worked on. */
  | { kind: "superseded" }
  /** Nothing to index any more; the queue row was deleted. */
  | { kind: "dropped" }
  /** The row stays queued. A server failure would hit the next item too. */
  | { kind: "failed"; error: unknown; blame: "item" | "server" };

/** What to index for a queued item, or why there is nothing left to index. */
type Source =
  | {
      entries: IndexEntry[];
      /** Only the summary of a compacted handoff: never replaces index rows. */
      summaryOnly?: boolean;
    }
  | { gone: string };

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

export interface HandoffForIndex {
  handoff: Record<string, unknown>;
  /**
   * The file is compacted and its original text is not on disk. What the index
   * holds for it may be the only copy, so this must never replace index rows.
   */
  summaryOnly: boolean;
}

/**
 * Read a handoff file for indexing: the file itself, or for a compacted one the
 * original from the archive. The only place that decides which text of a
 * handoff goes into the index. Throws when a file cannot be read or parsed.
 */
export async function loadHandoffForIndex(filename: string): Promise<HandoffForIndex> {
  const handoff = JSON.parse(await readFile(join(handoffsDir(), filename), "utf-8")) as Record<
    string,
    unknown
  >;
  if (handoff?.[COMPACTED_FLAG] !== true) return { handoff, summaryOnly: false };

  try {
    const original = JSON.parse(
      await readFile(join(handoffsDir(), ARCHIVE_DIRNAME, filename), "utf-8")
    ) as Record<string, unknown> | null;
    if (original && typeof original === "object" && original[COMPACTED_FLAG] !== true) {
      return { handoff: original, summaryOnly: false };
    }
  } catch (err) {
    // No copy, or not a usable one. Any other error may be gone next time, and
    // going on with the summary would then lose the original text.
    if ((err as { code?: string }).code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  return { handoff, summaryOnly: true };
}

/** Finds a row when the index holds any text of the handoff file $1. */
export const FIND_HANDOFF_ROWS = `
  SELECT 1 FROM embeddings
  WHERE content_type = 'handoff' AND split_part(content_id, '#', 1) = $1
  LIMIT 1`;

async function loadHandoff(filename: string): Promise<Source> {
  let loaded: HandoffForIndex;
  try {
    loaded = await loadHandoffForIndex(filename);
  } catch (err) {
    // The file is gone only if the directory is there without it. A data
    // directory that is not mounted looks the same for a single file, and
    // dropping the row then would lose the item.
    if ((err as { code?: string }).code === "ENOENT" && (await handoffsDirReadable())) {
      return SOURCE_MISSING;
    }
    throw err;
  }
  return {
    entries: handoffIndexEntries(filename, loaded.handoff),
    summaryOnly: loaded.summaryOnly,
  };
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
async function processItem(contentType: string, contentId: string, pass: Pass): Promise<Outcome> {
  let row: QueueRow | undefined;
  // Where an error comes from decides what it means. Loading a handoff reads a
  // file; everything else that is not embedding is SQL.
  let stage: Stage = "database";
  const lastSuccess = getLastEmbeddingSuccess();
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

    if (row.content_type === "handoff") stage = "file";
    const source = await loadSource(row);
    stage = "database";
    if ("gone" in source) {
      const deleted = await query(DELETE_SAME_ROW, sameRow(row));
      if (deleted.rowCount === 0) return { kind: "superseded" };
      console.warn(
        `[index-queue] Dropped pending ${row.content_type} ${row.content_id} — ${source.gone}`
      );
      return { kind: "dropped" };
    }

    stage = "embedding";
    const indexRows: unknown[][] = [];
    for (const entry of source.entries) {
      indexRows.push(indexRowParams(row.content_type, entry, await embedChecked(entry.text)));
    }
    stage = "database";
    const stored = await storeIndexRows(row, indexRows, source.summaryOnly);
    if (stored && indexRows.length > 0) indexError = null;
    return { kind: stored ? "indexed" : "superseded" };
  } catch (error) {
    noteIndexError(error, lastSuccess);
    const ofItem =
      isItemFailure(stage, error) && (stage !== "embedding" || (await embedsProbe(pass)));
    if (row && !(await recordFailure(row, error, ofItem))) return { kind: "superseded" };
    return { kind: "failed", error, blame: ofItem ? "item" : "server" };
  }
}

/** Resolves to false, with nothing written, when the queue row is no longer the same. */
async function storeIndexRows(
  row: QueueRow,
  indexRows: unknown[][],
  summaryOnly = false
): Promise<boolean> {
  // Only `client` in here: query() would write outside the transaction and take
  // a second connection from a small pool.
  return withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT 1 FROM pending_embeddings WHERE ${SAME_ROW} FOR UPDATE`,
      sameRow(row)
    );
    if (locked.rowCount === 0) return false;

    // Looked up here and not before the lock, where a bulk reindex or another
    // worker could still have stored the original text afterwards.
    if (summaryOnly && (await client.query(FIND_HANDOFF_ROWS, [row.content_id])).rowCount !== 0) {
      await client.query(DELETE_SAME_ROW, sameRow(row));
      return true;
    }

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
    await client.query(DELETE_SAME_ROW, sameRow(row));
    return true;
  });
}

/** Resolves to false when the queue row is no longer the same. Never throws. */
async function recordFailure(row: QueueRow, error: unknown, ofItem: boolean): Promise<boolean> {
  try {
    const updated = await query<{ item_failures: number }>(
      `UPDATE pending_embeddings
       SET retry_count = retry_count + 1, last_error = $5,
           item_failures = item_failures + $6, last_attempt_at = now()
       WHERE ${SAME_ROW}
       RETURNING item_failures`,
      // Postgres refuses NUL in text, and the failure would go unrecorded.
      [...sameRow(row), messageOf(error).replaceAll("\0", "").slice(0, 1000), ofItem ? 1 : 0]
    );
    if (ofItem && updated.rows[0]?.item_failures === MAX_ITEM_FAILURES) {
      console.warn(
        `[index-queue] Giving up on ${row.content_type} ${row.content_id} after ` +
          `${MAX_ITEM_FAILURES} failures; from now on it is tried once a day: ${inLog(error)}`
      );
    }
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
  const outcome = await processItem(contentType, contentId, { probed: false });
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

let unreadableDirLogged = false;

/** For a drain: false, and logged once, while queued handoffs cannot be read. */
async function canReadHandoffs(): Promise<boolean> {
  const readable = await handoffsDirReadable();
  if (!readable && !unreadableDirLogged) {
    console.warn(
      `[index-queue] ${handoffsDir()} is not readable; queued handoffs wait until it is.`
    );
  }
  unreadableDirLogged = !readable;
  return readable;
}

/** One batch, plus whether another one is worth trying right away. */
async function drainBatch(
  batchSize: number,
  opts: DrainOptions & { onlyReady?: boolean }
): Promise<{ result: DrainResult; goOn: boolean; stoppedAt?: string }> {
  const skipHandoffs = opts.skipHandoffs === true;
  // Left out in the select like skipped ones, so that they do not fill the batch.
  const withHandoffs = !skipHandoffs && (await canReadHandoffs());
  const conditions = [
    ...(withHandoffs ? [] : ["content_type <> 'handoff'"]),
    ...(opts.onlyReady ? [READY] : []),
  ];
  const result: DrainResult = { processed: 0, remaining: 0, errors: 0, dropped: 0, failures: [] };

  let batch: Array<Pick<QueueRow, "content_type" | "content_id">>;
  try {
    // `generation` is named so that a database without migration 014 fails
    // here, before anything is touched. Items that failed before come last, so
    // one that fails every time does not hold up the rest.
    const selected = await query<QueueRow & Record<string, unknown>>(
      `SELECT id, generation, content_type, content_id
       FROM pending_embeddings
       ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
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

  let progress = false;
  let stoppedAt: string | undefined;
  const pass: Pass = { probed: false };
  for (const { content_type, content_id } of batch) {
    const outcome = await processItem(content_type, content_id, pass);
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
    // The next item would fail the same way — no point hammering a server this cycle.
    if (outcome.blame === "server") {
      stoppedAt = `${content_type} ${content_id}: ${inLog(outcome.error)}`;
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
  return { result, goOn: progress && stoppedAt === undefined, stoppedAt };
}

/**
 * Work on one batch of queued items: the ones that failed least often first,
 * oldest first among those. An indexed item leaves the queue. A failed one
 * stays, with its counters and last_error updated; if the failure is not the
 * item's own, the pass ends there. An item that was saved again or deleted
 * while it was being worked on is not counted. This takes every queued item,
 * also the ones that drainQueue() leaves out for now.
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
 * Work on the rows that are ready (see READY) until none is left, a failure
 * stops the pass, or a whole batch fails. One at a time per process: a caller that comes while a drain is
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
  let stoppedAt: string | undefined;
  try {
    for (let goOn = true; goOn; ) {
      const batch = await drainBatch(DRAIN_BATCH_SIZE, { onlyReady: true });
      total.processed += batch.result.processed;
      total.errors += batch.result.errors;
      total.dropped += batch.result.dropped;
      total.failures.push(...batch.result.failures);
      total.remaining = batch.result.remaining;
      if (batch.result.select_error !== undefined) total.select_error = batch.result.select_error;
      goOn = batch.goOn;
      stoppedAt = batch.stoppedAt;
    }
    if (total.processed > 0 || total.errors > 0) {
      console.log(
        `[index-queue] Drained pending embeddings: processed=${total.processed}, ` +
          `remaining=${total.remaining}, errors=${total.errors}, dropped=${total.dropped}` +
          (stoppedAt === undefined ? "" : `; stopped at ${stoppedAt}`)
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
 * a row is ready and that server is available. Never throws.
 */
export async function workQueueOnce(): Promise<void> {
  try {
    await retryUnqueuedHandoffs();
    if ((await hasReadyRows()) && (await isEmbeddingAvailable())) await drainQueue();
  } catch (err) {
    console.warn(`[index-queue] Queue work failed: ${messageOf(err)}`);
  }
}

/** False also when the queue cannot be read: there is nothing to work on then. */
async function hasReadyRows(): Promise<boolean> {
  try {
    return (await countQueue()).ready > 0;
  } catch (err) {
    // An outage is not logged: this runs every minute, and nothing is lost.
    if (isMissingColumn(err)) logMissingColumnsOnce();
    return false;
  }
}

/** A search waits this long for queued items, and only for a queue it can finish. */
const SEARCH_WAIT_MS = 1_500;
const SEARCH_WAIT_MAX_READY = 20;

/**
 * For a search that is about to read the index: start a round of queue work if
 * there is any to do, give a short queue a moment to finish, and resolve to
 * what is still queued, or to null when that cannot be read. Never throws.
 */
export async function catchUpBeforeSearch(): Promise<QueueCounts | null> {
  const count = () => countQueue().catch(() => null);
  const before = await count();
  if (!before?.ready && unqueuedHandoffs.size === 0) return before;

  const work = workQueueOnce();
  if (!before || before.ready > SEARCH_WAIT_MAX_READY) return before;
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SEARCH_WAIT_MS);
  });
  await Promise.race([work, timeUp]);
  clearTimeout(timer);
  return count();
}

/**
 * Do a round of queue work every `intervalMs`, so that a queued item does not
 * wait for the next search or the next start. A tick is skipped while the last
 * one is still running.
 */
export function startQueueTimer(intervalMs: number): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void workQueueOnce().finally(() => {
      running = false;
    });
  }, intervalMs);
  // Never the reason that the process stays alive.
  timer.unref();
  return { stop: () => clearInterval(timer) };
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
 * not queue every save, and handoffs saved while the database was down. An item
 * whose index row is older than the item counts as not indexed. That also finds
 * items that changed without a change of text (status, scope), which are then
 * embedded once more. Best effort, never throws.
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
             AND e.updated_at >= t.updated_at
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
    `[index-queue] Queued items that were not in the index, or changed since: ${counts.join(", ")}; ` +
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
      // Left alone, as ever: without an archived original the index would only
      // get the summary. An import does queue such files, and the worker then
      // indexes the best text there is (loadHandoffForIndex).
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
