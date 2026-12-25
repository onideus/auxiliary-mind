#!/usr/bin/env tsx
/**
 * reindex — rebuild the semantic search index (operator script).
 *
 * Re-embeds every task, note and artifact (and, only on explicit request,
 * every handoff file) into the `embeddings` table. This used to be the
 * `reindex` MCP tool; it is an operator action, not something a model should
 * trigger mid-conversation, so it now runs from a source checkout like
 * `export` and `import`. The production image ships `dist/` only (no
 * `scripts/`, no tsx), so run it from a checkout pointed at the deployment.
 *
 * Order of work:
 *   1. When handoffs are requested: check that DATA_DIR/handoffs is a readable
 *      directory holding at least one *.json file. Otherwise exit 1, before
 *      any network or database access.
 *   2. Check the embedding server's /health. Unreachable → exit 1, before the
 *      database is touched. The same when a short test text comes back as a
 *      vector that does not have EMBEDDING_DIMENSIONS numbers.
 *   3. Check the database (`SELECT 1`). Unreachable → exit 1, before any
 *      drain or index work.
 *   4. Drain `pending_embeddings` (one batch: the items that failed least often
 *      first, oldest first among those), so items queued during an outage are
 *      not re-processed by the full pass below. The drain never touches handoff
 *      rows from this script, whatever the flags: they are excluded in its
 *      select, so they are neither read nor deleted.
 *   5. Re-embed the selected types and print the counts. The server may keep
 *      running: an item that changes meanwhile is queued again, and counts as
 *      indexed.
 *
 * Why the drain skips handoff rows, and why DATA_DIR matters: the drain reads
 * a queued handoff from DATA_DIR/handoffs/<file> and deletes the row when the
 * file is not there ("source missing"). This script runs from a checkout, where
 * DATA_DIR defaults to ./data (or whatever the checkout's .env says), so a
 * wrong DATA_DIR would delete queued handoff rows — and a queued row is what
 * stops compaction of a handoff that was never embedded. With
 * --include-handoffs every file on disk is re-embedded anyway; leftover queued
 * handoff rows are drained later by the server, which has the right DATA_DIR.
 * Handoff files are read only when handoffs are requested.
 *
 * Handoffs are skipped unless asked for twice, because of DATA_DIR: the files
 * there replace what the index holds under the same names, so it must be the
 * deployment's directory. Compacted files are safe to reindex: the archived
 * original (DATA_DIR/handoffs/archive/) is indexed, and where there is none, the
 * rows that the index already has are left alone and the file is counted as
 * skipped. Those rows are then the only copy of the text;
 * scripts/rehydrate-handoffs.ts can write it to a file.
 *
 * Usage:
 *   npm run reindex                                      # tasks, notes, artifacts
 *   npm run reindex -- --types note,artifact             # a subset
 *   npm run reindex -- --types handoff --include-handoffs
 *
 * Exit codes:
 *   0  Every item of every requested type was embedded, and the drain left no
 *      failed row behind. Rows the drain dropped because their source no longer
 *      exists (normal when something is deleted before the next drain) are
 *      printed as warnings and do not fail the run.
 *   1  Any of:
 *        - handoffs requested and DATA_DIR/handoffs is missing, unreadable or
 *          holds no *.json file (checked before any network or database access);
 *        - the embedding server is unreachable, or returns vectors of another
 *          length than EMBEDDING_DIMENSIONS (before any database access);
 *        - the database is unreachable (before any drain or index work);
 *        - the drain could not read pending_embeddings, or a queued row failed
 *          to embed (each is printed with content_type, content_id and error);
 *        - for any requested type, an item was queued instead of embedded
 *          (the embedding server failed mid-run) or failed outright (a 4xx
 *          from the embedding server, a database error, an enqueue that
 *          failed); for handoffs, any queued file or error;
 *        - a step threw.
 *      The JSON summary then has `success: false` and a `failures` list.
 *   2  Usage error (including `--types handoff` without `--include-handoffs`),
 *      refused before any file, database or embedding-server access.
 *
 * The drain also takes rows that the server leaves alone for now because they
 * failed before. A row that keeps failing stays queued and fails every run. The
 * server tries it at least once a day, so it goes away by itself once its item
 * can be embedded, for example after the input limit of the embedding server
 * was raised. To clear it by hand after reading its last_error:
 *   DELETE FROM pending_embeddings WHERE content_type = '<type>' AND content_id = '<id>';
 * As long as the item is not indexed, the row comes back at the next server
 * start: the server queues every item that is neither indexed nor queued.
 *
 * Environment (must point at the deployment, not at compose-internal names;
 * a checkout's .env is loaded and can set any of these):
 *   EMBEDDING_URL   The embedding server, e.g. http://localhost:<port> using the
 *                   host port your compose file publishes for it.
 *   PG*             Standard Postgres env vars (host/port/user/password/database),
 *                   e.g. PGHOST=localhost with the host port your compose file
 *                   publishes for Postgres.
 *   DATA_DIR        Root data dir (default: ./data). Must be the deployment's
 *                   data directory when reindexing handoffs: they are read from
 *                   DATA_DIR/handoffs, and only then.
 */

import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { config } from "../src/config.js";
import { pool, query } from "../src/db/client.js";
import { isEmbeddingAvailable } from "../src/embeddings/client.js";
import { checkVectorLength } from "../src/embeddings/queue.js";
import {
  drainPendingEmbeddings,
  indexAllHandoffs,
  indexAllTasks,
  indexAllNotes,
  indexAllArtifacts,
  type DrainOptions,
  type DrainResult,
  type IndexAllResult,
} from "../src/embeddings/indexer.js";

export const REINDEX_TYPES = ["handoff", "task", "note", "artifact"] as const;
export type ReindexType = (typeof REINDEX_TYPES)[number];

/** What a run without --types reindexes. Handoffs are deliberately absent. */
export const DEFAULT_TYPES: ReindexType[] = ["task", "note", "artifact"];

export const HANDOFF_WARNING =
  "Reindexing handoffs is refused without --include-handoffs.\n" +
  "Handoffs are read from DATA_DIR/handoffs, and the files there replace what the index holds\n" +
  "under the same names. In a checkout DATA_DIR defaults to ./data: point it at the deployment's\n" +
  "data directory, then re-run with --types handoff --include-handoffs.\n" +
  "Compacted files are safe: their archived original is indexed, and where there is none, the\n" +
  "pre-compaction chunk text in the index is left alone. It is then the only copy;\n" +
  "npm run rehydrate-handoffs writes it to a file.";

const USAGE =
  "Usage: npm run reindex -- [--types task,note,artifact,handoff] [--include-handoffs]\n" +
  "  With no flags: reindexes tasks, notes and artifacts; skips handoffs.\n" +
  "  Handoffs need BOTH --types including 'handoff' AND --include-handoffs.";

export type ParsedArgs =
  | { ok: true; help: boolean; types: ReindexType[] }
  | { ok: false; message: string };

export function parseReindexArgs(argv: string[]): ParsedArgs {
  let typesArg: string | undefined;
  let includeHandoffs = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ok: true, help: true, types: [] };
    if (arg === "--include-handoffs") {
      includeHandoffs = true;
    } else if (arg === "--types") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "--types needs a value, e.g. --types task,note" };
      }
      typesArg = next;
      i++;
    } else if (arg.startsWith("--types=")) {
      typesArg = arg.slice("--types=".length);
    } else {
      return { ok: false, message: `Unknown argument: ${arg}` };
    }
  }

  let types: ReindexType[];
  if (typesArg === undefined) {
    types = [...DEFAULT_TYPES];
  } else {
    const requested = typesArg.split(",").map((t) => t.trim()).filter(Boolean);
    if (requested.length === 0) {
      return { ok: false, message: "--types needs at least one of: " + REINDEX_TYPES.join(", ") };
    }
    const unknown = requested.filter((t) => !(REINDEX_TYPES as readonly string[]).includes(t));
    if (unknown.length > 0) {
      return {
        ok: false,
        message: `Unknown type(s): ${unknown.join(", ")}. Valid: ${REINDEX_TYPES.join(", ")}`,
      };
    }
    types = REINDEX_TYPES.filter((t) => requested.includes(t));
  }

  if (types.includes("handoff") && !includeHandoffs) {
    return { ok: false, message: HANDOFF_WARNING };
  }
  if (includeHandoffs && !types.includes("handoff")) {
    return {
      ok: false,
      message: "--include-handoffs only applies together with --types including 'handoff'.",
    };
  }
  return { ok: true, help: false, types };
}

/** Everything run() touches outside itself, injectable for tests. */
export interface ReindexDeps {
  /** Is DATA_DIR/handoffs a readable directory with at least one *.json file? */
  checkHandoffsDir: () => Promise<{ ok: boolean; path: string; reason?: string }>;
  isEmbeddingAvailable: () => Promise<boolean>;
  /** What is wrong with the length of the server's vectors, or null. */
  checkVectorLength: () => Promise<string | null>;
  /** `SELECT 1` against the configured database. */
  checkDatabase: () => Promise<{ ok: boolean; reason?: string }>;
  drainPendingEmbeddings: (opts: DrainOptions) => Promise<DrainResult>;
  indexAllHandoffs: () => Promise<{ indexed: number; skipped: number; queued: number; errors: number }>;
  indexAllTasks: () => Promise<IndexAllResult>;
  indexAllNotes: () => Promise<IndexAllResult>;
  indexAllArtifacts: () => Promise<IndexAllResult>;
  log: (line: string) => void;
  error: (line: string) => void;
}

/** config.dataDir is read once at import, so this is the path the indexer will use. */
async function checkHandoffsDir(): Promise<{ ok: boolean; path: string; reason?: string }> {
  const path = resolve(config.dataDir, "handoffs");
  try {
    if (!(await stat(path)).isDirectory()) {
      return { ok: false, path, reason: "is not a directory" };
    }
  } catch (err) {
    return { ok: false, path, reason: `does not exist or cannot be read (${(err as Error).message})` };
  }
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch (err) {
    return { ok: false, path, reason: `cannot be read (${(err as Error).message})` };
  }
  if (!entries.some((f) => f.endsWith(".json"))) {
    return { ok: false, path, reason: "holds no *.json handoff files" };
  }
  return { ok: true, path };
}

async function checkDatabase(): Promise<{ ok: boolean; reason?: string }> {
  try {
    await query("SELECT 1");
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

const defaultDeps: ReindexDeps = {
  checkHandoffsDir,
  isEmbeddingAvailable,
  checkVectorLength,
  checkDatabase,
  drainPendingEmbeddings: (opts) => drainPendingEmbeddings(undefined, opts),
  indexAllHandoffs,
  indexAllTasks,
  indexAllNotes,
  indexAllArtifacts,
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

/** Run a reindex. Resolves to the process exit code; never calls process.exit. */
export async function runReindex(argv: string[], deps: ReindexDeps = defaultDeps): Promise<number> {
  const parsed = parseReindexArgs(argv);
  if (!parsed.ok) {
    deps.error(`[reindex] ${parsed.message}`);
    deps.error(USAGE);
    return 2;
  }
  if (parsed.help) {
    deps.log(USAGE);
    return 0;
  }
  const { types } = parsed;
  if (!types.includes("handoff")) {
    deps.log(
      "[reindex] Skipping handoffs (reindex them only with --types handoff --include-handoffs, " +
        "after npm run audit-compaction)."
    );
  } else {
    // Before any network or database access: a wrong DATA_DIR here would
    // "reindex" nothing and report it as done.
    const dir = await deps.checkHandoffsDir();
    if (!dir.ok) {
      deps.error(
        `[reindex] Handoff directory ${dir.path} ${dir.reason ?? "is not usable"}. ` +
          "DATA_DIR must point at the deployment's data directory (the one holding handoffs/); " +
          "a checkout's .env can set it."
      );
      return 1;
    }
  }

  // Embedding server first: no point opening database connections otherwise.
  if (!(await deps.isEmbeddingAvailable())) {
    deps.error(
      "[reindex] Embedding server is not available (EMBEDDING_URL/health). Cannot reindex. " +
        "Point EMBEDDING_URL at the host port your compose file publishes for it."
    );
    return 1;
  }

  const vectorProblem = await deps.checkVectorLength();
  if (vectorProblem !== null) {
    deps.error(
      `[reindex] ${vectorProblem}. Cannot reindex. ` +
        "Set EMBEDDING_DIMENSIONS to the length that the embedding server returns, here and for the server."
    );
    return 1;
  }

  const db = await deps.checkDatabase();
  if (!db.ok) {
    deps.error(
      `[reindex] Database is not reachable (${db.reason ?? "SELECT 1 failed"}). Cannot reindex. ` +
        "Point PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE at the deployment's Postgres " +
        "(e.g. PGHOST=localhost with the host port your compose file publishes for it)."
    );
    return 1;
  }

  const results: Record<string, unknown> = {};
  const failures: string[] = [];

  // Drain the pending queue first so recovered items aren't re-processed by
  // the full reindex below. Never handoff rows: see the header.
  const drained = await deps.drainPendingEmbeddings({ skipHandoffs: true });
  results.pending_drain = {
    processed: drained.processed,
    remaining: drained.remaining,
    errors: drained.errors,
    dropped: drained.dropped,
  };
  deps.log(
    `[reindex] pending_embeddings drained (handoff rows left for the server): ` +
      `processed=${drained.processed} remaining=${drained.remaining} errors=${drained.errors} ` +
      `dropped=${drained.dropped}`
  );
  if (drained.select_error !== undefined) {
    deps.error(`[reindex] Could not read pending_embeddings: ${drained.select_error}`);
    failures.push(`pending_drain: could not read pending_embeddings (${drained.select_error})`);
  }
  if (drained.dropped > 0) {
    deps.error(
      `[reindex] warning: the drain dropped ${drained.dropped} queued row(s) whose source no longer exists.`
    );
  }
  for (const row of drained.failures) {
    deps.error(
      `[reindex] pending_embeddings row failed and stays queued: ` +
        `content_type=${row.content_type} content_id=${row.content_id} last_error=${row.error}`
    );
  }
  const drainFailed = drained.errors - drained.dropped;
  if (drainFailed > 0) {
    failures.push(`pending_drain: ${drainFailed} queued row(s) failed to embed and stay queued`);
    deps.error(
      "[reindex] To clear a row that keeps failing: " +
        "DELETE FROM pending_embeddings WHERE content_type = '<type>' AND content_id = '<id>';"
    );
  }

  if (types.includes("handoff")) {
    const handoffs = await deps.indexAllHandoffs();
    results.handoffs = handoffs;
    deps.log(
      `[reindex] handoffs: indexed=${handoffs.indexed} skipped=${handoffs.skipped} ` +
        `queued=${handoffs.queued} errors=${handoffs.errors}`
    );
    if (handoffs.queued + handoffs.errors > 0) {
      failures.push(`handoffs: queued=${handoffs.queued} errors=${handoffs.errors}`);
    }
  }
  const tables: Array<[ReindexType, string, () => Promise<IndexAllResult>]> = [
    ["task", "tasks", deps.indexAllTasks],
    ["note", "notes", deps.indexAllNotes],
    ["artifact", "artifacts", deps.indexAllArtifacts],
  ];
  for (const [type, label, indexAll] of tables) {
    if (!types.includes(type)) continue;
    const counts = await indexAll();
    results[label] = { indexed: counts.indexed, queued: counts.queued, failed: counts.failed };
    deps.log(
      `[reindex] ${label}: indexed=${counts.indexed} queued=${counts.queued} failed=${counts.failed}`
    );
    if (counts.queued + counts.failed > 0) {
      failures.push(`${label}: queued=${counts.queued} failed=${counts.failed}`);
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) deps.error(`[reindex] FAILED ${failure}`);
    deps.log(JSON.stringify({ success: false, reindexed: results, failures }, null, 2));
    return 1;
  }
  deps.log(JSON.stringify({ success: true, reindexed: results }, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReindex(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error("[reindex] Fatal:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
