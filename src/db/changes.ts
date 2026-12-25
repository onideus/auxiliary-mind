import type { PoolClient } from "pg";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config.js";
import { getClient, query } from "./client.js";

/**
 * Sync change-log helpers.
 *
 * Every mutation to a synchronised entity (tasks, notes, artifacts, handoffs)
 * must record exactly one row in the `changes` table in the SAME transaction
 * as the mutation itself, through `appendChange`. The `seq` bigserial is the
 * cursor; `changed_at` is display-only.
 *
 * A number is handed out at the insert, not at the commit, so 101 can become
 * visible before 100. `appendChange` and `readChangesAfter` work together so
 * that a cursor still never passes a row that is not there yet: a writer
 * announces itself before it takes a number, and a pull stops short of every
 * writer that has not finished.
 *
 * Postgres-persisted primitives (tasks, notes, artifacts) use `withTransaction`
 * so the entity write and the change-log INSERT share one BEGIN/COMMIT.
 * Handoffs are file-based; there is no cross-store transaction to enforce, so
 * `appendChangeBestEffort` records the change row after the file write and
 * swallows DB errors to preserve the file-mode graceful-degradation guarantee.
 */

export type ChangeOp = "insert" | "update" | "delete";
export type EntityType = "task" | "note" | "artifact" | "handoff";

/** One row of the change log. `seq` is a bigint, passed on as text. */
export interface ChangeRow {
  seq: string;
  entity_type: string;
  entity_id: string;
  op: string;
  changed_at: string;
}

/**
 * First key of the advisory locks with which writers of the change log
 * announce themselves; the second key is a change number. (7013001 is the lock
 * of the note lifecycle.)
 */
export const CHANGE_LOG_LOCK = 7013002;

/** The highest change number handed out so far, 0 when there is none. */
const HIGHEST_SEQ_SQL = "CASE WHEN is_called THEN last_value ELSE 0 END";

/**
 * Append a single change-log row using the caller-provided client. MUST be
 * called from within an active transaction so a rollback undoes the log row
 * alongside the mutation.
 *
 * Before it takes a number it announces the highest one handed out so far, as
 * a statement of its own: `readChangesAfter` returns nothing above it until
 * this transaction has ended. The lock is shared and nobody takes it
 * exclusively, so nobody waits for it. Postgres drops it at commit or
 * rollback, after the rows have become visible.
 *
 * Every call takes one lock, and the lock table of Postgres is limited: with
 * default settings, some ten thousand calls in one transaction fill it and the
 * write fails. A bulk writer must split its work over several transactions.
 */
export async function appendChange(
  client: PoolClient,
  entityType: EntityType,
  entityId: string,
  op: ChangeOp
): Promise<{ seq: string; changed_at: string }> {
  await client.query(
    `SELECT pg_advisory_xact_lock_shared($1::int, (${HIGHEST_SEQ_SQL})::int)
       FROM changes_seq_seq`,
    [CHANGE_LOG_LOCK]
  );
  const res = await client.query<{ seq: string; changed_at: string }>(
    `INSERT INTO changes (entity_type, entity_id, op)
     VALUES ($1, $2, $3)
     RETURNING seq::text, changed_at`,
    [entityType, entityId, op]
  );
  return res.rows[0];
}

const LONG_HOLD_MS = 60_000;

/** The number at which pulls are held back, since when, and whether that was logged. */
let hold: { seq: string; since: number; logged: boolean } | null = null;

/**
 * Log once when a writer stays open for a minute or more: it holds back the
 * later changes for every client, and nothing else shows it.
 */
function watchHold(seq: string | null): void {
  if (seq === null) {
    hold = null;
  } else if (hold?.seq !== seq) {
    hold = { seq, since: Date.now(), logged: false };
  } else if (!hold.logged && Date.now() - hold.since >= LONG_HOLD_MS) {
    hold.logged = true;
    console.warn(
      `[changes] Sync clients get no change after ${seq}: a database transaction has been open for a minute or more. ` +
        `How to find it: "Sync foundation" in CLAUDE.md.`
    );
  }
}

/**
 * The changes after `cursor`, in the order of their numbers, without passing a
 * number whose writer has not finished. Rows that are held back come with a
 * later call.
 *
 * Three queries, each with its own snapshot. Do not reorder or combine them,
 * and do not run them in one transaction. A number not above the result of the
 * first was handed out before the second ran, and its writer had announced
 * itself before that. So at the second query that writer has either finished,
 * and the third sees its row, or still holds a lock below its number, and the
 * limit leaves the row out.
 *
 * A filter on `pg_snapshot_xmin` would not do: a transaction can get its id
 * early and its number late, so a finished row can lie above an open one.
 */
export async function readChangesAfter(cursor: string, limit: number): Promise<ChangeRow[]> {
  const highest = await query<{ seq: string }>(
    `SELECT (${HIGHEST_SEQ_SQL})::text AS seq FROM changes_seq_seq`
  );
  const announced = await query<{ seq: string | null }>(
    `SELECT min(objid::bigint)::text AS seq
       FROM pg_locks
      WHERE locktype = 'advisory'
        AND objsubid = 2
        AND granted
        AND classid = $1::int::oid
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [CHANGE_LOG_LOCK]
  );
  watchHold(announced.rows[0].seq);
  // LEAST ignores the NULL of "no writer is active". Sort by `changes.seq`: a
  // bare `seq` is the output column, which is text, and 1000 would come before
  // 999.
  const rows = await query<ChangeRow>(
    `SELECT seq::text, entity_type, entity_id, op, changed_at
       FROM changes
      WHERE seq > $1::bigint
        AND seq <= LEAST($2::bigint, $3::bigint)
      ORDER BY changes.seq ASC
      LIMIT $4`,
    [cursor, highest.rows[0].seq, announced.rows[0].seq, limit]
  );
  return rows.rows;
}

/**
 * Run `fn` inside a Postgres transaction. Commits on success, rolls back on
 * throw, always releases the client. Return value flows through unchanged.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getClient();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure is secondary — surface the original error.
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Best-effort change-log append for handoffs (file-mode). Never throws — a
 * Postgres outage must not fail the handoff write, which by design keeps
 * working under Tier-1 degradation.
 */
export async function appendChangeBestEffort(
  entityType: EntityType,
  entityId: string,
  op: ChangeOp
): Promise<void> {
  try {
    await withTransaction(async (client) => {
      await appendChange(client, entityType, entityId, op);
    });
  } catch (err) {
    console.warn(
      `[changes] Best-effort append failed for ${entityType}:${entityId}:${op}: ${(err as Error).message}`
    );
  }
}

/**
 * Reconcile handoff files on disk with the `changes` table.
 *
 * `appendChangeBestEffort` silently drops rows when Postgres is unavailable
 * (Tier-1 file-mode is the priority — a DB outage must never fail a handoff
 * write). Without a reconciler, any handoffs written during that window would
 * be invisible to `/sync/changes` forever after the DB recovers. This scans
 * the handoffs directory once at startup, diffs against the change log, and
 * inserts a single `insert` row per orphaned filename so pullers eventually
 * see them.
 *
 * Idempotent: filenames already present in `changes` are skipped. Safe to run
 * repeatedly. Handoff filenames are the entity_id for handoffs (a design
 * choice from migration 011).
 *
 * Best-effort: any Postgres or filesystem error logs a warning and returns
 * without throwing — the caller (server startup) must never fail on this.
 */
export async function backfillHandoffChanges(): Promise<{
  scanned: number;
  backfilled: number;
  skipped_reason?: string;
}> {
  const handoffsDir = join(config.dataDir, "handoffs");

  let files: string[];
  try {
    const entries = await readdir(handoffsDir);
    files = entries.filter(
      (f) => f.endsWith(".json") && !f.startsWith(".tmp-")
    );
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT") {
      return { scanned: 0, backfilled: 0, skipped_reason: "no handoffs dir" };
    }
    console.warn(
      `[changes] Handoff backfill skipped (readdir failed): ${(err as Error).message}`
    );
    return { scanned: 0, backfilled: 0, skipped_reason: "readdir failed" };
  }

  if (files.length === 0) {
    return { scanned: 0, backfilled: 0 };
  }

  let existingIds: Set<string>;
  try {
    const rows = await query<{ entity_id: string }>(
      `SELECT DISTINCT entity_id FROM changes WHERE entity_type = 'handoff'`
    );
    existingIds = new Set(rows.rows.map((r) => r.entity_id));
  } catch (err) {
    console.warn(
      `[changes] Handoff backfill skipped (DB unavailable): ${(err as Error).message}`
    );
    return {
      scanned: files.length,
      backfilled: 0,
      skipped_reason: "db unavailable",
    };
  }

  let backfilled = 0;
  const missing = files.filter((f) => !existingIds.has(f)).sort();
  for (const filename of missing) {
    try {
      await withTransaction(async (client) => {
        await appendChange(client, "handoff", filename, "insert");
      });
      backfilled++;
    } catch (err) {
      // Per-file failure is non-fatal — surface it and keep going. The next
      // startup pass will retry the still-missing files.
      console.warn(
        `[changes] Handoff backfill failed for ${filename}: ${(err as Error).message}`
      );
    }
  }
  return { scanned: files.length, backfilled };
}
