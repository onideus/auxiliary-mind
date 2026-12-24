import { query } from "../db/client.js";
import { config } from "../config.js";
import {
  artifactIndexEntry,
  chunkText,
  extractHandoffText,
  handoffIndexEntries,
  noteIndexEntry,
  taskIndexEntry,
  type ArtifactSource,
  type NoteSource,
} from "./text.js";
import {
  ENQUEUE_IF_ABSENT,
  UPSERT_INDEX_ROW,
  embedEntry,
  isTeiConnectivityError,
  type QueuedContentType,
} from "./queue.js";

// Re-export for existing consumers
export { extractHandoffText, chunkText } from "./text.js";
export {
  drainPendingEmbeddings,
  getPendingEmbeddingsCount,
  hasPendingEmbedding,
  isHandoffIndexed,
} from "./queue.js";
export type { DrainOptions, DrainResult } from "./queue.js";

/**
 * The bulk reindex behind scripts/reindex.ts. The server does not index items
 * through this module: a save queues the item, and queue.ts works on the queue.
 */

/**
 * Insert a pending embedding entry for later drain. Best-effort — tolerates missing table/DB.
 * Resolves to true when the item is queued (an ON CONFLICT no-op counts: it was already
 * queued) and false when the insert itself failed. Never throws.
 */
async function enqueuePending(
  contentType: QueuedContentType,
  contentId: string
): Promise<boolean> {
  try {
    await query(ENQUEUE_IF_ABSENT, [contentType, contentId]);
    console.log(`[indexer] Queued pending embedding: ${contentType} ${contentId}`);
    return true;
  } catch (err) {
    console.warn(
      `[indexer] Failed to enqueue pending embedding for ${contentType} ${contentId}: ${(err as Error).message}`
    );
    return false;
  }
}

/**
 * What a single-item index call did: embedded the item, queued it in pending_embeddings
 * after a connectivity error, or neither (the enqueue failed too). The bulk indexAll*
 * functions count it.
 */
export type IndexOutcome = "indexed" | "queued" | "lost";

/** Index a single piece of content. Upserts by content_type + content_id. */
export async function indexContent(
  contentType: string,
  contentId: string,
  text: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await query(UPSERT_INDEX_ROW, await embedEntry(contentType, { contentId, text, metadata }));
}

// ── Handoff indexing ──────────────────────────────────────────

/** Raw handoff indexing — throws on failure. */
async function indexHandoffRaw(
  filename: string,
  handoff: Record<string, unknown>
): Promise<void> {
  const entries = handoffIndexEntries(filename, handoff);
  if (entries.length === 0) return;

  // Delete any existing embeddings for this handoff (old single-row or old chunks)
  await query(
    `DELETE FROM embeddings WHERE content_type = 'handoff' AND (content_id = $1 OR content_id LIKE $2)`,
    [filename, `${filename}#%`]
  );

  for (const { contentId, text, metadata } of entries) {
    await indexContent("handoff", contentId, text, metadata);
  }
}

/** Index a handoff file with chunking. On TEI connectivity failure, queues for later drain. */
export async function indexHandoff(
  filename: string,
  handoff: Record<string, unknown>
): Promise<IndexOutcome> {
  try {
    await indexHandoffRaw(filename, handoff);
    return "indexed";
  } catch (err) {
    if (isTeiConnectivityError(err)) {
      return (await enqueuePending("handoff", filename)) ? "queued" : "lost";
    }
    throw err;
  }
}

/** Raw task indexing — throws on failure. */
async function indexTaskRaw(
  id: string,
  title: string,
  context: string | null,
  scope: string,
  tags: string[],
  status: string,
  createdAt?: Date | string | null
): Promise<void> {
  const { contentId, text, metadata } = taskIndexEntry({
    id,
    title,
    context,
    scope,
    tags,
    status,
    created_at: createdAt,
  });
  await indexContent("task", contentId, text, metadata);
}

/** Raw note indexing — throws on failure. */
async function indexNoteRaw(id: string, note: NoteSource): Promise<void> {
  const { contentId, text, metadata } = noteIndexEntry(id, note);
  await indexContent("note", contentId, text, metadata);
}

/** Index a single note. On TEI connectivity failure, queues for later drain. */
export async function indexNote(id: string, note: NoteSource): Promise<IndexOutcome> {
  try {
    await indexNoteRaw(id, note);
    return "indexed";
  } catch (err) {
    if (isTeiConnectivityError(err)) {
      return (await enqueuePending("note", id)) ? "queued" : "lost";
    }
    throw err;
  }
}

/** Raw artifact indexing — throws on failure. */
async function indexArtifactRaw(id: string, artifact: ArtifactSource): Promise<void> {
  const { contentId, text, metadata } = artifactIndexEntry(id, artifact);
  if (!text.trim()) return;
  await indexContent("artifact", contentId, text, metadata);
}

/** Index a single artifact. On TEI connectivity failure, queues for later drain. */
export async function indexArtifact(
  id: string,
  artifact: ArtifactSource
): Promise<IndexOutcome> {
  try {
    await indexArtifactRaw(id, artifact);
    return "indexed";
  } catch (err) {
    if (isTeiConnectivityError(err)) {
      return (await enqueuePending("artifact", id)) ? "queued" : "lost";
    }
    throw err;
  }
}

/** Index a single task. On TEI connectivity failure, queues for later drain. */
export async function indexTask(
  id: string,
  title: string,
  context: string | null,
  scope: string,
  tags: string[],
  status: string,
  createdAt?: Date | string | null
): Promise<IndexOutcome> {
  try {
    await indexTaskRaw(id, title, context, scope, tags, status, createdAt);
    return "indexed";
  } catch (err) {
    if (isTeiConnectivityError(err)) {
      return (await enqueuePending("task", id)) ? "queued" : "lost";
    }
    throw err;
  }
}

/** Per-item counts from a bulk index pass over one table. */
export interface IndexAllResult {
  /** Embedded and written to `embeddings`. */
  indexed: number;
  /** Queued in pending_embeddings after a connectivity error — not embedded yet. */
  queued: number;
  /** Neither embedded nor queued: indexing threw (e.g. a 4xx), or the enqueue failed. */
  failed: number;
}

/** Bulk index all existing handoff files. For initial backfill. */
export async function indexAllHandoffs(): Promise<{
  indexed: number;
  skipped: number;
  /** Queued in pending_embeddings after a connectivity error — not embedded yet. */
  queued: number;
  /** Files that threw, or whose enqueue failed after a connectivity error. */
  errors: number;
}> {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");

  const handoffsDir = join(config.dataDir, "handoffs");
  let files: string[];
  try {
    files = (await readdir(handoffsDir))
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    return { indexed: 0, skipped: 0, queued: 0, errors: 0 };
  }

  let indexed = 0,
    skipped = 0,
    queued = 0,
    errors = 0;

  for (const file of files) {
    try {
      const raw = await readFile(join(handoffsDir, file), "utf-8");
      const handoff = JSON.parse(raw);
      const text = extractHandoffText(handoff);
      const chunkCount = chunkText(text).length;
      const outcome = await indexHandoff(file, handoff);
      if (outcome === "indexed") {
        indexed++;
        console.log(`[indexer] Indexed handoff: ${file} (${chunkCount} chunks)`);
      } else if (outcome === "queued") {
        queued++;
      } else {
        errors++;
        console.error(`[indexer] Failed to index ${file}: not embedded and could not be queued`);
      }
    } catch (err) {
      errors++;
      console.error(
        `[indexer] Failed to index ${file}:`,
        (err as Error).message
      );
    }
  }

  return { indexed, skipped, queued, errors };
}

/** Count one bulk-pass item into `counts`; a thrown error is logged and counted as failed. */
async function countOutcome(
  counts: IndexAllResult,
  label: string,
  run: () => Promise<IndexOutcome>
): Promise<void> {
  try {
    const outcome = await run();
    if (outcome === "indexed") {
      counts.indexed++;
    } else if (outcome === "queued") {
      counts.queued++;
    } else {
      counts.failed++;
      console.error(`[indexer] Failed to index ${label}: not embedded and could not be queued`);
    }
  } catch (err) {
    counts.failed++;
    console.error(`[indexer] Failed to index ${label}:`, (err as Error).message);
  }
}

/** Bulk index all tasks from the tasks table. */
export async function indexAllTasks(): Promise<IndexAllResult> {
  const result = await query<{
    id: string;
    title: string;
    context: string | null;
    scope: string;
    tags: string[];
    status: string;
    created_at: Date;
  }>("SELECT id, title, context, scope, tags, status, created_at FROM tasks");

  const counts: IndexAllResult = { indexed: 0, queued: 0, failed: 0 };
  for (const row of result.rows) {
    await countOutcome(counts, `task ${row.id}`, () =>
      indexTask(
        row.id,
        row.title,
        row.context,
        row.scope,
        row.tags,
        row.status,
        row.created_at
      )
    );
  }

  return counts;
}

/** Bulk index all notes from the notes table. */
export async function indexAllNotes(): Promise<IndexAllResult> {
  const result = await query<{
    id: string;
    title: string;
    content: string;
    domain: string | null;
    tags: string[];
    scope: string;
    created_at: string;
  }>("SELECT id, title, content, domain, tags, scope, created_at FROM notes");

  const counts: IndexAllResult = { indexed: 0, queued: 0, failed: 0 };
  for (const row of result.rows) {
    await countOutcome(counts, `note ${row.id}`, () =>
      indexNote(row.id, {
        title: row.title,
        content: row.content,
        domain: row.domain,
        tags: row.tags,
        scope: row.scope,
        created_at: row.created_at,
      })
    );
  }

  return counts;
}

/** Bulk index all artifacts from the artifacts table. */
export async function indexAllArtifacts(): Promise<IndexAllResult> {
  const result = await query<{
    id: string;
    title: string;
    content: string | null;
    artifact_type: string;
    tags: string[];
    status: string;
    scope: string;
    created_at: string;
  }>(
    "SELECT id, title, content, artifact_type, tags, status, scope, created_at FROM artifacts"
  );

  const counts: IndexAllResult = { indexed: 0, queued: 0, failed: 0 };
  for (const row of result.rows) {
    await countOutcome(counts, `artifact ${row.id}`, () =>
      indexArtifact(row.id, {
        title: row.title,
        content: row.content,
        artifact_type: row.artifact_type,
        tags: row.tags,
        status: row.status,
        scope: row.scope,
        created_at: row.created_at,
      })
    );
  }

  return counts;
}
