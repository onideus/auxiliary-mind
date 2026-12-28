import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { appendChange } from "../db/changes.js";
import { baseUpdatedAtIsStale } from "../db/updated-at.js";
import { enqueueEmbeddingInTx, removeFromIndexInTx } from "../embeddings/queue.js";

/**
 * Shared artifact write path.
 *
 * The MCP artifact tools (src/tools/artifacts.ts) and the /sync/push applier
 * (src/sync/routes.ts) both write `artifacts`. The write rules live here,
 * once, so the two paths cannot drift.
 *
 * Division of labour:
 *   - This module owns the row lock, the preconditions (expected_status,
 *     base_updated_at), status transitions, the content lock, content_hash,
 *     artifact_type normalisation, the change-log row and the index queue row.
 *   - Callers own the transaction (`withTransaction` for MCP, the dedupe
 *     claim transaction for sync), input checks that need no row (UUID shape,
 *     dependency existence, "no updates"), and everything after the commit
 *     (indexing the queued item, response shaping).
 *
 * Every helper takes the caller's PoolClient and MUST be called inside an
 * open transaction: SELECT ... FOR UPDATE is transaction-scoped.
 *
 * `edit_artifact` keeps its own locked read and UPDATE in the tool module; it
 * shares LOCKED_STATUSES and computeContentHash.
 */

// ── Types ────────────────────────────────────────────────────────────

export type ArtifactStatus = "draft" | "ready" | "executing" | "completed" | "superseded";
export type ArtifactScope = "work" | "personal" | "shared";

export interface ArtifactRow {
  id: string;
  title: string;
  artifact_type: string;
  content: string | null;
  pointer: Record<string, unknown> | null;
  status: string;
  scope: string;
  tags: string[];
  dependencies: string[];
  execution_order: number | null;
  related_task_ids: string[];
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/** Fields a caller may set on insert. */
export interface ArtifactInsert {
  title: string;
  artifact_type: string;
  content?: string | null;
  pointer?: Record<string, unknown> | null;
  status?: ArtifactStatus;
  scope: ArtifactScope;
  tags?: string[];
  dependencies?: string[];
  execution_order?: number | null;
  related_task_ids?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Fields a caller may change on update. `undefined` = leave alone; `null`
 * clears a nullable column. `metadata` merges top-level keys; every other
 * field replaces the stored value.
 */
export type ArtifactPatch = Partial<ArtifactInsert>;

export interface ArtifactPreconditions {
  /** The row's status must equal this. Enforced whenever present. */
  expectedStatus?: string;
  /** The row's updated_at must match this instant (sync only). */
  baseUpdatedAt?: string;
}

/**
 * Why a write did not apply. `current` is the row as stored, so the caller
 * can hand it back. `validation` is a refused value, not a state conflict.
 */
export type ArtifactWriteConflict =
  | { kind: "not_found" }
  | { kind: "stale_base"; current: ArtifactRow }
  | { kind: "status_conflict"; current: ArtifactRow }
  | { kind: "invalid_status_transition"; current: ArtifactRow }
  | { kind: "cannot_modify_locked_artifact"; current: ArtifactRow }
  | { kind: "content_hash_mismatch"; current: ArtifactRow }
  | { kind: "validation"; message: string };

export type ArtifactWriteResult<T> =
  | { ok: true; value: T }
  | { ok: false; conflict: ArtifactWriteConflict };

/** Error code for a conflict, the same on both paths. */
export function artifactConflictCode(conflict: ArtifactWriteConflict): string {
  switch (conflict.kind) {
    case "not_found":
      return "NOT_FOUND";
    case "stale_base":
      return "STALE_BASE";
    case "status_conflict":
      return "STATUS_CONFLICT";
    case "invalid_status_transition":
      return "INVALID_STATUS_TRANSITION";
    case "cannot_modify_locked_artifact":
      return "CANNOT_MODIFY_LOCKED_ARTIFACT";
    case "content_hash_mismatch":
      return "CONTENT_HASH_MISMATCH";
    case "validation":
      return "VALIDATION_ERROR";
  }
}

// ── Rules ────────────────────────────────────────────────────────────

/** Statuses in which content is immutable. */
export const LOCKED_STATUSES: ReadonlySet<string> = new Set(["ready", "executing", "completed"]);

/**
 * Allowed status transitions. Any status may move to 'superseded'
 * (tombstone-style retirement).
 */
export const STATUS_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  draft: ["ready", "superseded"],
  ready: ["executing", "draft", "superseded"],
  executing: ["completed", "ready", "superseded"],
  completed: ["superseded"],
  superseded: [],
};

export function isValidStatusTransition(from: string, to: string): boolean {
  if (from === to) return true;
  const allowed = STATUS_TRANSITIONS[from];
  return Boolean(allowed && allowed.includes(to));
}

export function computeContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Trimmed and lowercased. An empty result is not a valid type. */
export function normaliseArtifactType(artifactType: string): string {
  return artifactType.trim().toLowerCase();
}

/** Empty and whitespace-only content count as no content. */
function hasText(content: string | null | undefined): content is string {
  return typeof content === "string" && content.trim().length > 0;
}

/** The stored content_hash; a value that is not a string counts as none. */
function storedContentHash(row: ArtifactRow): string | undefined {
  const hash = row.metadata?.content_hash;
  return typeof hash === "string" ? hash : undefined;
}

/** content_hash is server-computed: a caller-supplied one is always dropped. */
function withoutContentHash(metadata: Record<string, unknown>): Record<string, unknown> {
  const { content_hash: _dropped, ...rest } = metadata;
  return rest;
}

const BLANK_TYPE: ArtifactWriteConflict = {
  kind: "validation",
  message: "artifact_type must not be blank",
};

type HashChange = { kind: "keep" } | { kind: "set"; hash: string } | { kind: "remove" };

function hashOf(content: string | null): HashChange {
  return hasText(content) ? { kind: "set", hash: computeContentHash(content) } : { kind: "remove" };
}

/**
 * What an update does to the stored content_hash, or "mismatch" when the
 * write must be refused.
 *
 * A locked row's hash is evidence of what was approved, so a hash that does
 * not match the content is never silently replaced. A `ready` row with such a
 * hash refuses the write, because the next step is to run it; two moves stay
 * open: draft (stores the hash of the current content, for a new review) and
 * superseded. An `executing` or `completed` row takes the write and keeps the
 * hash: refusing would protect nothing and lose the record of the run.
 */
function planHash(current: ArtifactRow, patch: ArtifactPatch): HashChange | "mismatch" {
  const stored = storedContentHash(current);

  if (LOCKED_STATUSES.has(current.status)) {
    // The content of a locked row never changes here, so the stored content
    // is also the content after the write.
    if (!hasText(current.content)) return { kind: "keep" };
    const actual = computeContentHash(current.content);
    if (stored === undefined) return { kind: "set", hash: actual };
    if (stored === actual) return { kind: "keep" };
    if (current.status !== "ready" || patch.status === "superseded") return { kind: "keep" };
    if (patch.status === "draft") return { kind: "set", hash: actual };
    return "mismatch";
  }

  // A superseded row may carry a hash that was kept on purpose (above): only
  // a content write replaces it.
  if (current.status === "superseded" && stored !== undefined && patch.content === undefined) {
    return { kind: "keep" };
  }
  return hashOf(patch.content !== undefined ? patch.content : current.content);
}

// ── Writes ───────────────────────────────────────────────────────────

/** Columns an update writes as given; artifact_type and metadata are derived. */
const PATCHABLE_COLUMNS: ReadonlyArray<{
  column: Exclude<keyof ArtifactPatch, "metadata">;
  cast?: string;
}> = [
  { column: "title" },
  { column: "artifact_type" },
  { column: "content" },
  { column: "pointer", cast: "::jsonb" },
  { column: "status" },
  { column: "scope" },
  { column: "tags" },
  { column: "dependencies", cast: "::uuid[]" },
  { column: "execution_order" },
  { column: "related_task_ids", cast: "::uuid[]" },
];

/** Insert an artifact and its change-log row. `id` lets sync supply the client's UUID. */
export async function insertArtifactInTx(
  client: PoolClient,
  fields: ArtifactInsert,
  opts: { id?: string } = {}
): Promise<ArtifactWriteResult<{ row: ArtifactRow; seq: string }>> {
  const artifactType = normaliseArtifactType(fields.artifact_type);
  if (artifactType.length === 0) return { ok: false, conflict: BLANK_TYPE };

  const metadata = withoutContentHash(fields.metadata ?? {});
  if (hasText(fields.content)) metadata.content_hash = computeContentHash(fields.content);

  const res = await client.query<ArtifactRow>(
    `INSERT INTO artifacts (
       title, artifact_type, content, pointer, status, scope,
       tags, dependencies, execution_order, related_task_ids, metadata, id
     )
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::uuid[], $9, $10::uuid[], $11::jsonb,
             COALESCE($12::uuid, gen_random_uuid()))
     RETURNING *`,
    [
      fields.title,
      artifactType,
      fields.content ?? null,
      fields.pointer ? JSON.stringify(fields.pointer) : null,
      fields.status ?? "draft",
      fields.scope,
      fields.tags ?? [],
      fields.dependencies ?? [],
      fields.execution_order ?? null,
      fields.related_task_ids ?? [],
      JSON.stringify(metadata),
      opts.id ?? null,
    ]
  );
  const row = res.rows[0];
  await enqueueEmbeddingInTx(client, "artifact", row.id);
  const change = await appendChange(client, "artifact", row.id, "insert");
  return { ok: true, value: { row, seq: change.seq } };
}

/**
 * Update an artifact under a row lock. Every check uses the locked row, in
 * this order: it exists, base_updated_at, expected_status, (an empty patch
 * returns here), the transition, the content lock, the stored hash, content
 * or pointer remains, artifact_type. A refusal writes nothing.
 *
 * `seq` is absent when the patch was empty: nothing was written or logged.
 */
export async function updateArtifactInTx(
  client: PoolClient,
  id: string,
  patch: ArtifactPatch,
  pre: ArtifactPreconditions = {}
): Promise<ArtifactWriteResult<{ row: ArtifactRow; seq?: string }>> {
  const locked = await client.query<ArtifactRow>(
    "SELECT * FROM artifacts WHERE id = $1 FOR UPDATE",
    [id]
  );
  if (locked.rows.length === 0) return { ok: false, conflict: { kind: "not_found" } };
  const current = locked.rows[0];

  if (
    pre.baseUpdatedAt !== undefined &&
    baseUpdatedAtIsStale(current.updated_at, pre.baseUpdatedAt)
  ) {
    return { ok: false, conflict: { kind: "stale_base", current } };
  }
  if (pre.expectedStatus !== undefined && current.status !== pre.expectedStatus) {
    return { ok: false, conflict: { kind: "status_conflict", current } };
  }

  const changedColumns = PATCHABLE_COLUMNS.filter(({ column }) => patch[column] !== undefined);
  if (changedColumns.length === 0 && patch.metadata === undefined) {
    return { ok: true, value: { row: current } };
  }

  if (patch.status !== undefined && !isValidStatusTransition(current.status, patch.status)) {
    return { ok: false, conflict: { kind: "invalid_status_transition", current } };
  }
  if (patch.content !== undefined && LOCKED_STATUSES.has(current.status)) {
    return { ok: false, conflict: { kind: "cannot_modify_locked_artifact", current } };
  }
  const hash = planHash(current, patch);
  if (hash === "mismatch") {
    return { ok: false, conflict: { kind: "content_hash_mismatch", current } };
  }
  // Judged only when the write touches either field: a row that never had
  // content or a pointer can still be edited and retired.
  if (patch.content !== undefined || patch.pointer !== undefined) {
    const nextContent = patch.content !== undefined ? patch.content : current.content;
    const nextPointer = patch.pointer !== undefined ? patch.pointer : current.pointer;
    if (!hasText(nextContent) && !nextPointer) {
      return {
        ok: false,
        conflict: {
          kind: "validation",
          message: "Artifact must retain either 'content' or 'pointer' after update",
        },
      };
    }
  }
  const artifactType =
    patch.artifact_type !== undefined ? normaliseArtifactType(patch.artifact_type) : undefined;
  if (artifactType === "") return { ok: false, conflict: BLANK_TYPE };

  const sets: string[] = [];
  const params: unknown[] = [];
  for (const { column, cast } of changedColumns) {
    let value: unknown = patch[column];
    if (column === "artifact_type") value = artifactType;
    if (column === "pointer") value = patch.pointer ? JSON.stringify(patch.pointer) : null;
    params.push(value);
    sets.push(`${column} = $${params.length}${cast ?? ""}`);
  }
  if (patch.metadata !== undefined || hash.kind !== "keep") {
    const merge = withoutContentHash(patch.metadata ?? {});
    if (hash.kind === "set") merge.content_hash = hash.hash;
    params.push(JSON.stringify(merge));
    const stored = "COALESCE(metadata, '{}'::jsonb)";
    const base = hash.kind === "remove" ? `(${stored} - 'content_hash')` : stored;
    sets.push(`metadata = ${base} || $${params.length}::jsonb`);
  }

  const upd = await client.query<ArtifactRow>(
    `UPDATE artifacts SET ${sets.join(", ")} WHERE id = $${params.length + 1} RETURNING *`,
    [...params, current.id]
  );
  // The fields that go into the index text.
  if (
    patch.title !== undefined ||
    patch.content !== undefined ||
    patch.tags !== undefined ||
    patch.artifact_type !== undefined
  ) {
    await enqueueEmbeddingInTx(client, "artifact", current.id);
  }
  const change = await appendChange(client, "artifact", current.id, "update");
  return { ok: true, value: { row: upd.rows[0], seq: change.seq } };
}

/**
 * Delete an artifact unless its status is locked, take it out of the index and
 * its queue, and log the tombstone.
 * Deleting a row that does not exist is a no-op, not a conflict, so replays
 * stay harmless; the tombstone is still logged so pullers can reconcile.
 */
export async function deleteArtifactInTx(
  client: PoolClient,
  id: string
): Promise<ArtifactWriteResult<{ seq: string }>> {
  const locked = await client.query<ArtifactRow>(
    "SELECT * FROM artifacts WHERE id = $1 FOR UPDATE",
    [id]
  );
  const current = locked.rows[0];
  if (current && LOCKED_STATUSES.has(current.status)) {
    return { ok: false, conflict: { kind: "cannot_modify_locked_artifact", current } };
  }
  if (current) await client.query("DELETE FROM artifacts WHERE id = $1", [current.id]);
  await removeFromIndexInTx(client, "artifact", current?.id ?? id);
  const change = await appendChange(client, "artifact", current?.id ?? id, "delete");
  return { ok: true, value: { seq: change.seq } };
}
