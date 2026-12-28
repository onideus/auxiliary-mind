import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Hono } from "hono";
import { EmbeddingStub } from "./helpers/embedding-stub.js";
import { runScriptSync } from "./helpers/spawn-server.js";

/**
 * Integration: the search index queue from save to index (src/embeddings/queue.ts).
 *
 * The tools run in this process through an in-memory MCP client, /sync/push
 * through a Hono app, and the queue is worked on by calling the drain. A local
 * HTTP server stands in for the embedding server. Two tests start the real
 * server, because they are about a process that stops or starts.
 *
 * Requires a running PostgreSQL instance with pgvector. Skips otherwise. All
 * content is fictional.
 */

const PG_DATABASE = "auxmind_test_index_queue";
const PG_USER = process.env.PGUSER ?? "auxmind";
const PG_PASSWORD = process.env.PGPASSWORD ?? "test";
const PG_HOST = process.env.PGHOST ?? "localhost";
const PG_PORT = process.env.PGPORT ?? "5432";
const TEST_DATA_DIR = join(process.cwd(), "data", "test-index-queue");
const HANDOFFS_DIR = join(TEST_DATA_DIR, "handoffs");
const SERVER_PORT = 3187;
const BEARER = "index-queue-test-token";

async function checkPostgres(): Promise<boolean> {
  try {
    const pg = await import("pg");
    const admin = new pg.default.Client({
      host: PG_HOST,
      port: parseInt(PG_PORT),
      user: PG_USER,
      password: PG_PASSWORD,
      database: "postgres",
    });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${PG_DATABASE}`);
    await admin.end();
    return true;
  } catch {
    return false;
  }
}

const pgAvailable = await checkPostgres();
if (!pgAvailable) console.log("  NOTICE: PostgreSQL not available, index queue suite SKIPPED");

type Kind = "task" | "note" | "artifact" | "handoff";
type TableKind = Exclude<Kind, "handoff">;
const TABLES: Record<TableKind, string> = { task: "tasks", note: "notes", artifact: "artifacts" };
const TABLE_KINDS = Object.keys(TABLES) as TableKind[];

interface PendingRow {
  id: number;
  content_type: string;
  content_id: string;
  generation: string;
  retry_count: number;
  item_failures: number;
  last_error: string | null;
}

let stub: EmbeddingStub;
let db: typeof import("../db/client.js");
let queue: typeof import("../embeddings/queue.js");
let indexer: typeof import("../embeddings/indexer.js");
let handoffTools: typeof import("../tools/handoff.js");
let mutableConfig: {
  embeddingTimeoutMs: number;
  embeddingDimensions: number;
  retentionCount: number;
};
let client: Client;
let app: Hono;

const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.query<T>(text, params)).rows;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Long enough for a worker to finish after its embedding request was answered. */
const settle = () => sleep(300);

async function waitFor(what: string, condition: () => Promise<boolean> | boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(20);
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text);
}

async function saved(name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(name, args);
  expect(result.error, `${name}: ${result.message}`).toBeUndefined();
  return result;
}

interface PushOp {
  entity_type: TableKind;
  entity_id: string;
  op: "insert" | "update" | "delete";
  payload?: Record<string, unknown>;
}

async function push(...ops: PushOp[]): Promise<Array<{ status: string; error?: string }>> {
  const res = await app.request("/sync/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${BEARER}` },
    body: JSON.stringify({ ops: ops.map((op) => ({ op_uuid: randomUUID(), ...op })) }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Array<{ status: string; error?: string }> }).results;
}

async function pushApplied(...ops: PushOp[]): Promise<void> {
  for (const result of await push(...ops)) {
    expect(result.status, result.error).toBe("applied");
  }
}

/** Save an item without indexing it: a push only queues. */
async function pushItem(kind: TableKind, title: string): Promise<string> {
  const id = randomUUID();
  await pushApplied({ entity_type: kind, entity_id: id, op: "insert", payload: { title } });
  return id;
}

/** An item as an older version left it: in its table, neither indexed nor queued. */
async function insertRaw(kind: TableKind, title: string): Promise<string> {
  const values =
    kind === "note"
      ? "(title, content, scope) VALUES ($1, '', 'shared')"
      : kind === "task"
        ? "(title, scope) VALUES ($1, 'shared')"
        : "(title, artifact_type, scope) VALUES ($1, 'research', 'shared')";
  const [row] = await sql<{ id: string }>(
    `INSERT INTO ${TABLES[kind]} ${values} RETURNING id`,
    [title]
  );
  return row.id;
}

const pendingRow = async (id: string): Promise<PendingRow | undefined> =>
  (await sql<PendingRow & Record<string, unknown>>(
    "SELECT * FROM pending_embeddings WHERE content_id = $1",
    [id]
  ))[0];

const queuedIds = async () =>
  (await sql<{ content_id: string }>("SELECT content_id FROM pending_embeddings")).map(
    (r) => r.content_id
  );

/** The indexed text of an item, all chunks of a handoff joined; undefined when not indexed. */
async function indexedText(id: string): Promise<string | undefined> {
  const rows = await sql<{ content_text: string }>(
    `SELECT content_text FROM embeddings WHERE split_part(content_id, '#', 1) = $1 ORDER BY content_id`,
    [id]
  );
  return rows.length > 0 ? rows.map((r) => r.content_text).join("\n") : undefined;
}

const isIndexed = async (id: string, fragment: string) =>
  ((await indexedText(id)) ?? "").includes(fragment) && (await pendingRow(id)) === undefined;

async function itemExists(kind: TableKind, id: string): Promise<boolean> {
  return (await sql(`SELECT 1 FROM ${TABLES[kind]} WHERE id = $1`, [id])).length === 1;
}

const indexNow = async () => {
  await queue.drainQueue();
  expect(await queuedIds()).toEqual([]);
};

function handoffArgs(text: string) {
  return {
    operational_state: { focus: "high" },
    active_context: {
      session_meta: { label: "2026-01-01-v01" },
      conversation_arc: "Reviewed the widget rollout.",
      research_notes: `${text} ${"Background reading on queue depth and retry budgets. ".repeat(8)}`,
    },
    tone_notes: "Be terse.",
  };
}

/** The same handoff as a stored file: the server adds these two fields, and refuses them as arguments. */
function handoffBody(text: string) {
  return { ...handoffArgs(text), stored_at: "2026-01-01T10:00:00.000Z", schema_version: "1.3" };
}

async function writeHandoffFile(name: string, content: unknown): Promise<string> {
  await mkdir(HANDOFFS_DIR, { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content);
  await writeFile(join(HANDOFFS_DIR, name), text, "utf-8");
  return name;
}

const isCompacted = async (name: string) =>
  JSON.parse(await readFile(join(HANDOFFS_DIR, name), "utf-8"))._compacted === true;

/** Run statements for the length of one test body, and undo them whatever happens. */
async function withSql(setup: string, undo: string, body: () => Promise<void>): Promise<void> {
  await db.query(setup);
  try {
    await body();
  } finally {
    await db.query(undo);
  }
}

const REFUSE_FUNCTION = `
  CREATE OR REPLACE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'refused by the test'; END $$;`;

describe.skipIf(!pgAvailable)("search index queue", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    stub = await EmbeddingStub.start();
    // Configure env BEFORE importing modules that read config on load.
    Object.assign(process.env, {
      PGHOST: PG_HOST,
      PGPORT: PG_PORT,
      PGUSER: PG_USER,
      PGPASSWORD: PG_PASSWORD,
      PGDATABASE: PG_DATABASE,
      DATA_DIR: TEST_DATA_DIR,
      EMBEDDING_URL: stub.url,
      SYNC_BEARER_TOKEN: BEARER,
      COMPACTION_MODE: "archive",
    });
    await rm(TEST_DATA_DIR, { recursive: true, force: true });

    db = await import("../db/client.js");
    queue = await import("../embeddings/queue.js");
    indexer = await import("../embeddings/indexer.js");
    handoffTools = await import("../tools/handoff.js");
    mutableConfig = (await import("../config.js")).config as typeof mutableConfig;
    await (await import("../db/migrate.js")).runMigrations();

    app = new Hono();
    (await import("../sync/routes.js")).registerSyncRoutes(app);

    const server = (await import("../mcp-server.js")).createMcpServer();
    client = new Client({ name: "index-queue-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  }, 60_000);

  beforeEach(async () => {
    // Let what the last test started end before the tables are emptied. The
    // stub is reset last, so nothing left over is answered healthily.
    stub.answerAll({ status: 503 });
    stub.release("", { status: 503 });
    await queue.drainQueue();
    await db.query(
      "TRUNCATE tasks, notes, artifacts, embeddings, pending_embeddings, changes, sync_op_log CASCADE"
    );
    await rm(HANDOFFS_DIR, { recursive: true, force: true });
    await mkdir(HANDOFFS_DIR, { recursive: true });
    stub.reset();
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await stub?.close();
    await db?.pool.end();
    await rm(TEST_DATA_DIR, { recursive: true, force: true });
  });

  /** One item of each table kind, saved through its create tool. */
  async function createThroughTools(text = "first wording"): Promise<Record<TableKind, string>> {
    const task = await saved("create_task", { title: `Task ${text}`, scope: "work" });
    const note = await saved("create_note", { title: "Note", content: text, scope: "work" });
    const artifact = await saved("create_artifact", {
      title: "Artifact",
      artifact_type: "research",
      content: text,
      scope: "work",
    });
    return { task: task.id, note: note.id, artifact: artifact.id };
  }

  describe("a save and its queue row", () => {
    it("every create and edit through the tools has queued the item when the call returns", async () => {
      stub.answerAll("hold");
      const ids = await createThroughTools();
      for (const kind of TABLE_KINDS) {
        expect(await pendingRow(ids[kind]), kind).toMatchObject({ content_type: kind, generation: "1" });
      }

      const edits = [{ old_str: "wording", new_str: "phrase" }];
      const calls: Array<[string, Record<string, unknown>]> = [
        ["update_task", { id: ids.task, title: "Task second wording" }],
        ["update_note", { id: ids.note, content: "second wording" }],
        ["edit_note", { id: ids.note, edits }],
        ["append_note", { id: ids.note, content: "one more line" }],
        ["update_artifact", { id: ids.artifact, content: "second wording" }],
        ["edit_artifact", { id: ids.artifact, edits }],
      ];
      for (const [tool, args] of calls) {
        const before = await pendingRow(String(args.id));
        await saved(tool, args);
        const after = await pendingRow(String(args.id));
        expect(Number(after?.generation), tool).toBe(Number(before?.generation) + 1);
        expect(after?.id, tool).toBe(before?.id);
      }
    });

    it("a save that fails at commit leaves no queue row", async () => {
      for (const [kind, tool, args] of [
        ["task", "create_task", { title: "Task", scope: "work" }],
        ["note", "create_note", { title: "Note", content: "text", scope: "work" }],
        ["artifact", "create_artifact", { title: "A", artifact_type: "research", content: "x", scope: "work" }],
      ] as const) {
        const table = TABLES[kind];
        await withSql(
          `${REFUSE_FUNCTION}
           CREATE CONSTRAINT TRIGGER test_refuse_commit AFTER INSERT ON ${table}
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_refuse();`,
          `DROP TRIGGER test_refuse_commit ON ${table}`,
          async () => {
            const result = await callTool(tool, args);
            expect(result, tool).toMatchObject({ error: true, message: "refused by the test" });
          }
        );
        expect(await queuedIds(), tool).toEqual([]);
      }
    });

    it("a queue row that is refused leaves no item", async () => {
      await withSql(
        `${REFUSE_FUNCTION}
         CREATE TRIGGER test_refuse_queue BEFORE INSERT ON pending_embeddings
           FOR EACH ROW EXECUTE FUNCTION test_refuse();`,
        "DROP TRIGGER test_refuse_queue ON pending_embeddings",
        async () => {
          const results = [
            await callTool("create_task", { title: "Task", scope: "work" }),
            await callTool("create_note", { title: "Note", content: "text", scope: "work" }),
            await callTool("create_artifact", {
              title: "A",
              artifact_type: "research",
              content: "x",
              scope: "work",
            }),
          ];
          for (const result of results) expect(result.error).toBe(true);
          for (const kind of TABLE_KINDS) {
            const [pushed] = await push({
              entity_type: kind,
              entity_id: randomUUID(),
              op: "insert",
              payload: { title: "Pushed" },
            });
            expect(pushed.status, kind).toBe("error");
          }
        }
      );
      for (const table of Object.values(TABLES)) {
        expect(await sql(`SELECT id FROM ${table}`), table).toEqual([]);
      }
    });

    it("every kind of item is indexed right after the save", async () => {
      const ids = await createThroughTools();
      const handoff = await saved("create_handoff", handoffArgs("The first handoff."));
      const patched = await saved("update_handoff", { tone_notes: "Patched tone." });

      await waitFor("an empty queue", async () => (await queuedIds()).length === 0);
      for (const kind of TABLE_KINDS) {
        expect(await indexedText(ids[kind]), kind).toContain("first wording");
      }
      expect(await indexedText(handoff.filename)).toContain("The first handoff.");
      expect(await indexedText(patched.filename)).toContain("Patched tone.");
    });

    it("on a database at migration 013 saves succeed and wait in the queue", async () => {
      const migration = await readFile(
        join(process.cwd(), "src/db/migrations/014_pending_embeddings_generation.sql"),
        "utf-8"
      );
      await withSql(
        `ALTER TABLE pending_embeddings
           DROP COLUMN generation, DROP COLUMN item_failures, DROP COLUMN last_attempt_at`,
        migration,
        async () => {
          const ids = await createThroughTools();
          await saved("update_task", { id: ids.task, title: "Task second wording" });
          const handoff = await saved("create_handoff", handoffArgs("Saved on an old schema."));
          const pushed = await pushItem("note", "Pushed on an old schema");
          const expected = [...Object.values(ids), handoff.filename, pushed].sort();
          expect((await queuedIds()).sort()).toEqual(expected);

          const drain = await queue.drainPendingEmbeddings();
          expect(drain).toMatchObject({ processed: 0, errors: 0, dropped: 0, failures: [] });
          expect(drain.select_error).toContain("generation");
          expect((await queuedIds()).sort()).toEqual(expected);
          expect(stub.received).toEqual([]);
        }
      );
      await indexNow();
    });
  });

  describe("/sync/push", () => {
    it("queues a task insert and an artifact insert once and sends nothing to the embedding server", async () => {
      const ids = [await pushItem("task", "Pushed task"), await pushItem("artifact", "Pushed artifact")];
      for (const id of ids) expect(await pendingRow(id)).toMatchObject({ generation: "1" });
      expect(await queuedIds()).toHaveLength(2);
      await settle();
      expect(stub.received).toEqual([]);
    });

    it("queues an update that changes indexed text, not an artifact update of scope alone", async () => {
      const task = await pushItem("task", "Pushed task");
      const artifact = await pushItem("artifact", "Pushed artifact");
      await indexNow();

      await pushApplied(
        { entity_type: "artifact", entity_id: artifact, op: "update", payload: { scope: "work" } }
      );
      expect(await queuedIds()).toEqual([]);

      await pushApplied(
        { entity_type: "task", entity_id: task, op: "update", payload: { title: "Renamed task" } },
        { entity_type: "artifact", entity_id: artifact, op: "update", payload: { tags: ["new"] } }
      );
      expect((await queuedIds()).sort()).toEqual([task, artifact].sort());
    });
  });

  describe("an edit and the text in the index", () => {
    it("a refused edit keeps its queue row and the old text until it can be indexed", async () => {
      const { id } = await saved("create_note", { title: "Note", content: "old wording", scope: "work" });
      await waitFor("the first text", () => isIndexed(id, "old wording"));

      stub.answerFor("new wording", { status: 413, body: "too long\0really" });
      await saved("update_note", { id, content: "new wording" });
      await waitFor("the failure", async () => (await pendingRow(id))?.retry_count === 1);
      expect((await pendingRow(id))?.last_error).toBe("Embedding server error (413): too longreally");
      expect(await indexedText(id)).toContain("old wording");

      stub.answerFor("new wording", "healthy");
      await indexNow();
      expect(await indexedText(id)).toContain("new wording");
      expect(await indexedText(id)).not.toContain("old wording");
    });

    it("the second of two edits wins when the first embedding finishes last", async () => {
      const id = await pushItem("note", "Plan");
      await indexNow();

      stub.answerFor("edit one", "hold");
      await saved("update_note", { id, content: "edit one" });
      await waitFor("the first request", () => stub.countReceived("edit one") === 1);
      await saved("update_note", { id, content: "edit two" });
      await waitFor("the second text", () => isIndexed(id, "edit two"));

      stub.release("edit one");
      await settle();
      expect(await isIndexed(id, "edit two")).toBe(true);
    });

    it("an older text is not stored while a newer one waits", async () => {
      const id = await pushItem("note", "Plan");
      await indexNow();

      stub.answerFor("edit one", "hold");
      stub.answerFor("edit two", { status: 500 });
      await saved("update_note", { id, content: "edit one" });
      await waitFor("the first request", () => stub.countReceived("edit one") === 1);
      await saved("update_note", { id, content: "edit two" });
      await waitFor("the second failure", async () => (await pendingRow(id))?.retry_count === 1);

      stub.release("edit one");
      await settle();
      expect(await indexedText(id)).not.toContain("edit one");
      expect(await pendingRow(id)).toMatchObject({ generation: "2" });

      stub.answerFor("edit two", "healthy");
      await indexNow();
      expect(await indexedText(id)).toContain("edit two");
    });

    it("a slow failure does not undo what a newer save reset", async () => {
      const id = await pushItem("note", "Plan");
      await indexNow();

      stub.answerAll("hold");
      await saved("update_note", { id, content: "edit one" });
      await waitFor("the first request", () => stub.countReceived("edit one") === 1);
      await saved("update_note", { id, content: "edit two" });

      stub.release("edit one", { status: 500 });
      await settle();
      expect(await pendingRow(id)).toMatchObject({ generation: "2", retry_count: 0, last_error: null });
    });

    it("a worker does not touch the row of the same item that was indexed and queued anew", async () => {
      const id = await pushItem("note", "text one");
      const rename = (title: string) =>
        pushApplied({ entity_type: "note", entity_id: id, op: "update", payload: { title } });
      const first = await pendingRow(id);

      stub.answerFor("text one", "hold");
      const worker = queue.processQueued("note", id);
      await waitFor("the request", () => stub.countReceived("text one") === 1);
      await rename("text two");
      await indexNow();
      await rename("text three");
      // Only the row id tells the new row from the one the worker read.
      const anew = await pendingRow(id);
      expect(anew?.generation).toBe(first?.generation);
      expect(anew?.id).not.toBe(first?.id);

      stub.release("text one");
      await worker;
      expect(await indexedText(id)).toBe("text two");
      expect(await pendingRow(id)).toEqual(anew);
    });

    it("an item that has no text any more leaves the index and the queue", async () => {
      const id = await pushItem("note", "Soon blank");
      await indexNow();
      await pushApplied({ entity_type: "note", entity_id: id, op: "update", payload: { title: " " } });
      expect(await queue.drainPendingEmbeddings()).toMatchObject({ processed: 1, errors: 0 });
      expect(await indexedText(id)).toBeUndefined();
      expect(await queuedIds()).toEqual([]);
    });

    for (const [ending, answer] of [
      ["succeeds", "healthy"],
      ["fails", { status: 500 }],
    ] as const) {
      it(`a worker whose embedding ${ending} leaves another item's row with the same id alone`, async () => {
        const worked = await pushItem("task", "Item being embedded");
        const other = await insertRaw("task", "Item that took over the id");
        const { id } = (await pendingRow(worked))!;

        stub.answerFor("being embedded", "hold");
        const worker = queue.processQueued("task", worked);
        await waitFor("the request", () => stub.countReceived("being embedded") === 1);
        await db.query("DELETE FROM pending_embeddings WHERE id = $1", [id]);
        await db.query(
          "INSERT INTO pending_embeddings (id, content_type, content_id) VALUES ($1, 'task', $2)",
          [id, other]
        );

        stub.release("being embedded", answer);
        await worker;
        expect(await pendingRow(other)).toMatchObject({ id, generation: "1", retry_count: 0, last_error: null });
        expect(await indexedText(worked)).toBeUndefined();
      });
    }
  });

  describe("deletes", () => {
    /** An item that has an index row and is queued again. */
    async function indexedAndQueued(kind: TableKind): Promise<string> {
      const id = await pushItem(kind, `Doomed ${kind}`);
      await indexNow();
      await db.query("INSERT INTO pending_embeddings (content_type, content_id) VALUES ($1, $2)", [
        kind,
        id,
      ]);
      expect(await indexedText(id)).toContain(`Doomed ${kind}`);
      return id;
    }

    const deletes: Array<[string, TableKind, (id: string) => Promise<{ failed: boolean }>]> = [
      [
        "delete_note",
        "note",
        async (id) => ({ failed: (await callTool("delete_note", { id: id.toUpperCase() })).error === true }),
      ],
      ...TABLE_KINDS.map((kind): (typeof deletes)[number] => [
        `a pushed ${kind} delete`,
        kind,
        async (id) => {
          const [res] = await push({ entity_type: kind, entity_id: id.toUpperCase(), op: "delete" });
          return { failed: res.status === "error" };
        },
      ]),
    ];

    for (const [name, kind, remove] of deletes) {
      it(`${name} (upper-case id) removes the index row and the queue row`, async () => {
        const id = await indexedAndQueued(kind);
        expect((await remove(id)).failed).toBe(false);
        expect(await itemExists(kind, id)).toBe(false);
        expect(await indexedText(id)).toBeUndefined();
        expect(await pendingRow(id)).toBeUndefined();
      });

      it(`${name} fails, and the item stays, when its index row cannot be removed`, async () => {
        const id = await indexedAndQueued(kind);
        await withSql(
          `${REFUSE_FUNCTION}
           CREATE TRIGGER test_refuse_delete BEFORE DELETE ON embeddings
             FOR EACH ROW EXECUTE FUNCTION test_refuse();`,
          "DROP TRIGGER test_refuse_delete ON embeddings",
          async () => expect((await remove(id)).failed).toBe(true)
        );
        expect(await itemExists(kind, id)).toBe(true);
        expect(await pendingRow(id)).toBeDefined();
      });

      it(`${name} while the item is being embedded leaves nothing in the index`, async () => {
        const id = await pushItem(kind, `Doomed ${kind}`);
        stub.answerAll("hold");
        const worker = queue.processQueued(kind, id);
        await waitFor("the request", () => stub.countReceived("Doomed") === 1);
        expect((await remove(id)).failed).toBe(false);
        stub.release();
        await worker;
        expect(await indexedText(id)).toBeUndefined();
        expect(await queuedIds()).toEqual([]);
      });
    }
  });

  describe("handoffs", () => {
    it("one with neither an index row nor a queue row is queued, and compacted only once indexed", async () => {
      const name = await writeHandoffFile("h1.json", handoffBody("Original prose."));

      for (const call of ["first", "second"]) {
        await handoffTools.compactPreviousHandoff(name);
        expect(await isCompacted(name), call).toBe(false);
        expect(await queuedIds(), call).toEqual([name]);
      }

      await indexNow();
      expect(await indexedText(name)).toContain("Original prose.");

      await handoffTools.compactPreviousHandoff(name);
      expect(await isCompacted(name)).toBe(true);
      expect(await indexedText(name)).toContain("Original prose.");
      expect(await queuedIds()).toEqual([]);
    });

    it("one that the database refused is queued by the next round, also without an embedding server", async () => {
      let filename = "";
      await withSql(
        "ALTER TABLE pending_embeddings RENAME TO pending_embeddings_away",
        "ALTER TABLE pending_embeddings_away RENAME TO pending_embeddings",
        async () => {
          const result = await saved("create_handoff", handoffArgs("Saved during an outage."));
          expect(result.success).toBe(true);
          filename = result.filename;
        }
      );
      expect(await queuedIds()).toEqual([]);

      stub.answerAll("down");
      await queue.workQueueOnce();
      expect(await queuedIds()).toEqual([filename]);

      stub.answerAll("healthy");
      await queue.workQueueOnce();
      expect(await isIndexed(filename, "Saved during an outage.")).toBe(true);

      // The name is not tried again: a compacted file must not be re-indexed.
      await queue.workQueueOnce();
      expect(await queuedIds()).toEqual([]);
    });

    it("compact-history skips one that is neither indexed nor queued", async () => {
      const name = await writeHandoffFile("h1.json", handoffBody("Original prose."));
      await writeHandoffFile("h2.json", handoffBody("The latest one is never compacted."));

      const first = runScriptSync("scripts/compact-history.ts", [], process.env);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toMatch(/Skipped \(pending\): 1\n/);
      expect(await isCompacted(name)).toBe(false);
      expect(await queuedIds()).toEqual([]);

      await queue.enqueueHandoffEmbedding(name);
      await indexNow();
      const second = runScriptSync("scripts/compact-history.ts", [], process.env);
      expect(second.stdout).toMatch(/Skipped \(pending\): 0\n/);
      expect(await isCompacted(name)).toBe(true);
    }, 60_000);

    it("one that was refused but is indexed already is not queued again", async () => {
      const name = await writeHandoffFile("h1.json", handoffBody("Original prose."));
      await queue.enqueueHandoffEmbedding(name);
      await indexNow();
      await withSql(
        `${REFUSE_FUNCTION}
         CREATE TRIGGER test_refuse_queue BEFORE INSERT ON pending_embeddings
           FOR EACH ROW EXECUTE FUNCTION test_refuse();`,
        "DROP TRIGGER test_refuse_queue ON pending_embeddings",
        async () => expect(await queue.enqueueHandoffEmbedding(name)).toBe(false)
      );

      // Down, so that a row queued by mistake would still be there.
      stub.answerAll("down");
      await queue.workQueueOnce();
      expect(await queuedIds()).toEqual([]);
    });

    it("replaces all chunks when a handoff is indexed again", async () => {
      const name = await writeHandoffFile("h1.json", {
        a: "alpha ".repeat(300),
        b: "beta ".repeat(300),
        c: "gamma ".repeat(300),
      });
      await queue.enqueueHandoffEmbedding(name);
      await indexNow();
      const chunks = () => sql("SELECT 1 FROM embeddings WHERE content_type = 'handoff'");
      expect((await chunks()).length).toBeGreaterThan(1);

      await writeHandoffFile(name, { a: "short" });
      await queue.enqueueHandoffEmbedding(name);
      await indexNow();
      expect(await chunks()).toHaveLength(1);
      expect(await indexedText(name)).toBe("a: short");
    });

    it("one that retention removes while it is being embedded stays out of the index", async () => {
      stub.answerFor("Pruned prose.", "hold");
      const pruned = await saved("create_handoff", handoffArgs("Pruned prose."));
      await waitFor("the request", () => stub.countReceived("Pruned prose.") === 1);

      mutableConfig.retentionCount = 1;
      try {
        await saved("create_handoff", handoffArgs("Kept prose."));
      } finally {
        mutableConfig.retentionCount = 0;
      }
      stub.release("Pruned prose.");
      await settle();
      expect(await indexedText(pruned.filename)).toBeUndefined();
      expect(await pendingRow(pruned.filename)).toBeUndefined();
    });

    it("one that a bulk reindex left half indexed is completed before it is compacted", async () => {
      const handoff = {
        ...handoffBody("x"),
        active_context: { a: "alpha ".repeat(500), b: "beta ".repeat(500), c: "gamma ".repeat(500) },
      };
      const compactedInPart = { ...handoff, _compacted: true };
      const { indexHandoff } = await import("../embeddings/indexer.js");
      for (const [name, body] of [["h1.json", handoff], ["h2.json", compactedInPart]] as const) {
        await writeHandoffFile(name, body);
        await indexHandoff(name, body);
        // An older version stopped in the middle.
        await db.query(
          "DELETE FROM embeddings WHERE split_part(content_id, '#', 1) = $1 AND content_text LIKE '%gamma%'",
          [name]
        );
        expect(await indexedText(name)).toContain("alpha");
      }

      await handoffTools.compactPreviousHandoff("h1.json");
      expect(await isCompacted("h1.json")).toBe(false);
      expect(await queuedIds()).toEqual(["h1.json"]);

      // Reconcile finds it as well, and leaves the compacted one alone.
      await db.query("DELETE FROM pending_embeddings");
      await queue.reconcileIndexQueue();
      expect(await queuedIds()).toEqual(["h1.json"]);

      await indexNow();
      expect(await indexedText("h1.json")).toContain("gamma");
      await handoffTools.compactPreviousHandoff("h1.json");
      expect(await isCompacted("h1.json")).toBe(true);
    });

    it("one that does not parse stays queued", async () => {
      const name = await writeHandoffFile("broken.json", "{ not json");
      await queue.enqueueHandoffEmbedding(name);
      const drain = await queue.drainPendingEmbeddings();
      expect(drain).toMatchObject({ processed: 0, dropped: 0, errors: 1 });
      expect(await pendingRow(name)).toMatchObject({ retry_count: 1 });
    });

    it("stays queued while the handoffs directory is missing", async () => {
      await queue.enqueueHandoffEmbedding("h1.json");
      await rm(HANDOFFS_DIR, { recursive: true });
      const drain = await queue.drainPendingEmbeddings();
      expect(drain).toMatchObject({ processed: 0, dropped: 0 });
      expect(await queuedIds()).toEqual(["h1.json"]);
    });
  });

  describe("the drain", () => {
    it("an item that always gets a 500 does not keep the others from being indexed", async () => {
      stub.answerFor("Always failing", { status: 500 });
      const failing = await pushItem("note", "Always failing");
      const healthy = [await pushItem("note", "Healthy one"), await pushItem("task", "Healthy two")];

      for (let pass = 0; pass < 3; pass++) await queue.drainPendingEmbeddings();
      expect(await queuedIds()).toEqual([failing]);
      for (const id of healthy) expect(await indexedText(id)).toContain("Healthy");
    });

    it("a 4xx does not stop the pass", async () => {
      stub.answerFor("Refused", { status: 413 });
      const refused = await pushItem("note", "Refused");
      const healthy = await pushItem("note", "Healthy");
      const drain = await queue.drainPendingEmbeddings();
      expect(drain).toMatchObject({ processed: 1, errors: 1, dropped: 0, remaining: 1 });
      expect(await indexedText(healthy)).toContain("Healthy");
      expect(await queuedIds()).toEqual([refused]);
    });

    it("drainQueue ends when every row of a batch fails", async () => {
      stub.answerFor("Refused", { status: 413 });
      for (let i = 0; i < 3; i++) await pushItem("note", `Refused ${i}`);
      const drain = await queue.drainQueue();
      expect(drain).toMatchObject({ processed: 0, errors: 3, remaining: 3 });
      // Each item once, and one probe for all of them.
      expect(stub.countReceived("Refused")).toBe(3);
      expect(stub.received).toHaveLength(4);
    });

    it("drainQueue indexes more than two batches, and a second call joins the running one", async () => {
      const ops = Array.from({ length: 45 }, (_, i): PushOp => ({
        entity_type: "note",
        entity_id: randomUUID(),
        op: "insert",
        payload: { title: `Note ${i}` },
      }));
      await pushApplied(...ops);

      const first = queue.drainQueue();
      expect(queue.drainQueue()).toBe(first);
      expect(await first).toMatchObject({ processed: 45, errors: 0, remaining: 0 });
      expect(await queuedIds()).toEqual([]);

      const later = queue.drainQueue();
      expect(later).not.toBe(first);
      await later;
    });
  });

  describe("failures, the limit and the pause", () => {
    const pass = () => queue.drainPendingEmbeddings();
    const setRow = (id: string, assignments: string) =>
      db.query(`UPDATE pending_embeddings SET ${assignments} WHERE content_id = $1`, [id]);

    /** Whether drainQueue() works on an item whose last attempt was `minutes` ago. */
    async function takenAfter(id: string, minutes: number, assignments: string): Promise<boolean> {
      await setRow(id, `${assignments}, last_attempt_at = now() - interval '${minutes} minutes'`);
      const before = await pendingRow(id);
      await queue.drainQueue();
      return (await pendingRow(id))?.retry_count !== before!.retry_count;
    }

    it("a server that fails for every text is never held against the item", async () => {
      const id = await pushItem("note", "Waiting");
      stub.answerAll({ status: 424 });
      for (let i = 0; i < 10; i++) await pass();
      for (const answer of [{ status: 429 }, { status: 500 }, { vectorLength: 3 }]) {
        stub.answerAll(answer);
        await pass();
      }
      expect(await pendingRow(id)).toMatchObject({ item_failures: 0, retry_count: 13 });
      expect((await pendingRow(id))?.last_error).toMatch(/\b3\b.*EMBEDDING_DIMENSIONS.*\b768\b/);

      stub.answerAll("healthy");
      await pass();
      expect(await isIndexed(id, "Waiting")).toBe(true);
    });

    it("names an item once when it gives up on it", async () => {
      stub.answerFor("Refused", { status: 413, body: "input is\ntoo long" });
      const id = await pushItem("note", "Refused");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const named = () => warn.mock.calls.map(String).filter((line) => line.includes(id));
      try {
        for (let i = 0; i < 4; i++) await pass();
        expect(named()).toEqual([]);
        for (let i = 0; i < 3; i++) await pass();
        expect(named()).toHaveLength(1);
        expect(named()[0]).toMatch(/Giving up on note .*\(413\): input is too long/);
      } finally {
        warn.mockRestore();
      }
    });

    it("a server failure ends the round after one request, and the log says at which item and why", async () => {
      stub.answerAll({ status: 500, body: "out of memory" });
      const first = await pushItem("note", "First");
      await pushItem("note", "Second");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await queue.drainQueue();
        expect(log.mock.calls.map(String).join()).toMatch(
          new RegExp(`stopped at note ${first}: .*\\(500\\): out of memory`)
        );
      } finally {
        log.mockRestore();
      }
      expect(stub.received).toHaveLength(1);
    });

    it("an outage uses up no attempts", async () => {
      const id = await pushItem("note", "Waiting");
      stub.answerAll("down");
      await queue.workQueueOnce();
      expect(await pendingRow(id)).toMatchObject({ retry_count: 0 });
    });

    /** What get_latest_handoff says about the index. */
    async function indexStatus(): Promise<any> {
      await writeHandoffFile("h1.json", handoffBody("Any."));
      return (await callTool("get_latest_handoff", {})).embedding_status;
    }

    it("vectors of a wrong length are reported until an item can be stored again", async () => {
      await pushItem("note", "Before");
      await indexNow();
      const before = await indexStatus();
      expect(before).not.toHaveProperty("error");

      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      stub.answerFor("After", { vectorLength: 3 });
      await pushItem("note", "After");
      await sleep(5);
      await pass();
      await pass();
      expect(error).toHaveBeenCalledTimes(1);
      error.mockRestore();
      const status = await indexStatus();
      expect(status.error).toMatch(/\b3\b.*EMBEDDING_DIMENSIONS.*\b768\b/);
      // The refused vectors do not count as a success.
      expect(status.last_success).toBe(before.last_success);
      const { index_notice } = await callTool("search_context", { query: "anything" });
      expect(index_notice).toMatch(/Nothing can be indexed at the moment.*EMBEDDING_DIMENSIONS/);

      stub.answerFor("After", "healthy");
      await pass();
      expect(await indexStatus()).not.toHaveProperty("error");
    });

    it("checkVectorLength says what is wrong, and nothing about a server that is down", async () => {
      expect(await queue.checkVectorLength()).toBeNull();
      stub.answerAll({ status: 500 });
      expect(await queue.checkVectorLength()).toBeNull();
      stub.answerAll({ vectorLength: 3 });
      expect(await queue.checkVectorLength()).toMatch(/\b3\b.*EMBEDDING_DIMENSIONS.*\b768\b/);
    });

    it("a refused item counts as its own failure when the server embeds other text", async () => {
      stub.answerFor("Refused 424", { status: 424 });
      stub.answerFor("Refused 413", { status: 413 });
      const refused = [await pushItem("note", "Refused 424"), await pushItem("note", "Refused 413")];
      const healthy = await pushItem("note", "Healthy");
      await pass();
      for (const id of refused) {
        expect(await pendingRow(id)).toMatchObject({ item_failures: 1, retry_count: 1 });
      }
      expect(await isIndexed(healthy, "Healthy")).toBe(true);
    });

    it("401, 403, 404, 408 and 429 are the server's failure, also for one item", async () => {
      const id = await pushItem("note", "Refused");
      for (const status of [401, 403, 404, 408, 429]) {
        stub.answerFor("Refused", { status });
        await pass();
        expect((await pendingRow(id))?.item_failures, String(status)).toBe(0);
      }
      expect(await pendingRow(id)).toMatchObject({ retry_count: 5 });
    });

    it("a setting that disagrees with the index column is not held against the item", async () => {
      const id = await pushItem("note", "Waiting");
      stub.answerAll({ vectorLength: 3 });
      mutableConfig.embeddingDimensions = 3;
      try {
        await pass();
      } finally {
        mutableConfig.embeddingDimensions = 768;
      }
      expect(await pendingRow(id)).toMatchObject({ item_failures: 0, retry_count: 1 });
      expect((await pendingRow(id))?.last_error).toBe("expected 768 dimensions, not 3");
      expect((await indexStatus()).error).toMatch(/EMBEDDING_DIMENSIONS is 3.*expected 768/);
      stub.answerAll("healthy");
      await indexNow();
    });

    it("text that the database cannot store fails five times, then once a day", async () => {
      const bad = await writeHandoffFile("h1.json", { a: "nul \0 inside" });
      await queue.enqueueHandoffEmbedding(bad);
      const healthy = await pushItem("note", "Healthy");
      await pass();
      expect(await isIndexed(healthy, "Healthy")).toBe(true);
      expect(await pendingRow(bad)).toMatchObject({ item_failures: 1 });

      for (let i = 0; i < 4; i++) await pass();
      expect(await pendingRow(bad)).toMatchObject({ item_failures: queue.MAX_ITEM_FAILURES });
      const status = async () => (await callTool("get_latest_handoff", {})).embedding_status;
      expect(await status()).toMatchObject({ pending_count: 1, stuck_count: 1 });

      expect(await takenAfter(bad, 23 * 60, "retry_count = 5")).toBe(false);
      expect(await takenAfter(bad, 25 * 60, "retry_count = 5")).toBe(true);
      expect(await pendingRow(bad)).toMatchObject({ item_failures: 6 });
      expect(await status()).toMatchObject({ pending_count: 1, stuck_count: 1 });
    });

    it("a handoff file that does not parse counts as the item's own failure", async () => {
      const name = await writeHandoffFile("broken.json", "{ not json");
      await queue.enqueueHandoffEmbedding(name);
      await pass();
      expect(await pendingRow(name)).toMatchObject({ item_failures: 1 });
    });

    it("a stuck note is worked on again after it is saved", async () => {
      const id = await pushItem("note", "Too long");
      await setRow(id, "item_failures = 5, retry_count = 5, last_attempt_at = now()");
      await queue.drainQueue();
      expect(stub.received).toEqual([]);

      await pushApplied({ entity_type: "note", entity_id: id, op: "update", payload: { title: "Shorter" } });
      await indexNow();
      expect(await isIndexed(id, "Shorter")).toBe(true);
    });

    it("an item that always gets a 500 does not hold up one that failed before", async () => {
      stub.answerFor("Always failing", { status: 500 });
      await pushItem("note", "Always failing");
      const recovered = await pushItem("note", "Recovered");
      await setRow(recovered, "item_failures = 1, retry_count = 1");
      for (let i = 0; i < 3; i++) await pass();
      expect(await isIndexed(recovered, "Recovered")).toBe(true);
    });

    it("drainQueue waits longer after each failure, up to an hour; the script's drain does not", async () => {
      stub.answerAll({ status: 500 });
      const id = await pushItem("note", "Failing");
      expect(await takenAfter(id, 7, "retry_count = 3")).toBe(false);
      expect(await takenAfter(id, 9, "retry_count = 3")).toBe(true);
      expect(await takenAfter(id, 59, "retry_count = 50")).toBe(false);
      expect(await takenAfter(id, 61, "retry_count = 50")).toBe(true);

      // Failed before last_attempt_at was recorded.
      await setRow(id, "retry_count = 3, last_attempt_at = NULL");
      await queue.drainQueue();
      expect(await pendingRow(id)).toMatchObject({ retry_count: 4 });
      await setRow(id, "item_failures = 5, retry_count = 5, last_attempt_at = NULL");
      await queue.drainQueue();
      expect(await pendingRow(id)).toMatchObject({ retry_count: 6 });

      stub.answerAll("healthy");
      const others = [await pushItem("note", "Long paused"), await pushItem("note", "Stuck")];
      await setRow(others[0], "retry_count = 50, last_attempt_at = now()");
      await setRow(others[1], "retry_count = 5, item_failures = 5, last_attempt_at = now()");
      await pass();
      expect(await queuedIds()).toEqual([]);
    });

    it("an item that always gets a 500 is tried three times in a row, and again after a save", async () => {
      stub.answerAll({ status: 500 });
      const id = await pushItem("note", "Failing");
      for (let i = 0; i < 5; i++) await queue.drainQueue();
      expect(stub.countReceived("Failing")).toBe(3);

      await pushApplied({ entity_type: "note", entity_id: id, op: "update", payload: { title: "Failing again" } });
      await queue.drainQueue();
      expect(stub.countReceived("Failing again")).toBe(1);
    });

    it("queued handoffs do not fill the batch while their directory is missing", async () => {
      await queue.enqueueHandoffEmbedding("h1.json");
      const note = await pushItem("note", "Waiting");
      await rm(HANDOFFS_DIR, { recursive: true });
      const drain = await queue.drainPendingEmbeddings(1);
      expect(drain).toMatchObject({ processed: 1, errors: 0, remaining: 1 });
      expect(await isIndexed(note, "Waiting")).toBe(true);
      expect(await pendingRow("h1.json")).toMatchObject({ retry_count: 0 });
    });
  });

  describe("a round of queue work", () => {
    it("is quiet about waiting handoffs while the database is down", async () => {
      const name = await writeHandoffFile("h1.json", handoffBody("Saved without a database."));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const down = vi.spyOn(db.pool, "query").mockRejectedValue(new Error("connect ECONNREFUSED") as never);
      try {
        await queue.enqueueHandoffEmbedding(name);
        expect(warn).toHaveBeenCalledTimes(1);
        await queue.workQueueOnce();
        await queue.workQueueOnce();
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        down.mockRestore();
        warn.mockRestore();
      }
      await queue.workQueueOnce();
      expect(await isIndexed(name, "Saved without a database.")).toBe(true);
    });

    /** Tick quickly while `body` runs. */
    async function withTimer(body: () => Promise<void>): Promise<void> {
      const timer = queue.startQueueTimer(20);
      try {
        await body();
      } finally {
        timer.stop();
      }
    }

    it("does not contact the embedding server when no row is ready", async () => {
      const id = await pushItem("note", "Paused");
      await db.query("UPDATE pending_embeddings SET retry_count = 3, last_attempt_at = now()");
      const fetched = vi.spyOn(globalThis, "fetch");
      try {
        await queue.workQueueOnce();
        expect(fetched).not.toHaveBeenCalled();
        await db.query("UPDATE pending_embeddings SET retry_count = 0");
        await queue.workQueueOnce();
        expect(await isIndexed(id, "Paused")).toBe(true);
      } finally {
        fetched.mockRestore();
      }
    });

    it("is not started by the timer while the last one is still running", async () => {
      await pushItem("note", "Slow");
      stub.answerAll("hold");
      const fetched = vi.spyOn(globalThis, "fetch");
      try {
        await withTimer(async () => {
          await waitFor("the request", () => stub.countReceived("Slow") === 1);
          const calls = fetched.mock.calls.length;
          await settle();
          expect(fetched.mock.calls.length).toBe(calls);
          stub.release();
          await waitFor("an empty queue", async () => (await queuedIds()).length === 0);

          stub.answerAll("healthy");
          const later = await pushItem("note", "Later");
          await waitFor("the next item", () => isIndexed(later, "Later"));
        });
      } finally {
        fetched.mockRestore();
      }
    });
  });

  describe("the bulk reindex", () => {
    const setStuck = () =>
      db.query("UPDATE pending_embeddings SET item_failures = 5, retry_count = 5, last_attempt_at = now()");
    const BULK = {
      task: () => indexer.indexAllTasks(),
      note: () => indexer.indexAllNotes(),
      artifact: () => indexer.indexAllArtifacts(),
    };
    const oneIndexed = { indexed: 1, queued: 0, failed: 0 };

    for (const kind of TABLE_KINDS) {
      it(`a ${kind} edited while it runs ends up with the new text`, async () => {
        const id = await pushItem(kind, "Old wording");
        await indexNow();
        stub.answerFor("Old wording", "hold");
        const bulk = BULK[kind]();
        await waitFor("the request", () => stub.countReceived("Old wording") === 2);
        await pushApplied({ entity_type: kind, entity_id: id, op: "update", payload: { title: "New wording" } });
        await indexNow();

        stub.release();
        expect(await bulk).toEqual(oneIndexed);
        await indexNow();
        expect(await isIndexed(id, "New wording")).toBe(true);
      });

      it(`a ${kind} deleted while it runs has no index row`, async () => {
        const id = await pushItem(kind, "Doomed");
        stub.answerAll("hold");
        const bulk = BULK[kind]();
        await waitFor("the request", () => stub.countReceived("Doomed") === 1);
        await pushApplied({ entity_type: kind, entity_id: id, op: "delete" });
        stub.release();
        expect(await bulk).toEqual(oneIndexed);
        expect(await indexedText(id)).toBeUndefined();
      });
    }

    it("clears stuck rows whose items it could index", async () => {
      const note = await pushItem("note", "Accepted now");
      const handoff = await writeHandoffFile("h1.json", handoffBody("Accepted now."));
      await queue.enqueueHandoffEmbedding(handoff);
      await setStuck();
      expect(await BULK.note()).toEqual(oneIndexed);
      expect(await indexer.indexAllHandoffs()).toEqual({ indexed: 1, skipped: 0, queued: 0, errors: 0 });
      expect(await isIndexed(note, "Accepted now")).toBe(true);
      expect(await isIndexed(handoff, "Accepted now.")).toBe(true);
    });

    it("keeps the row of a save that comes between the check and the delete", async () => {
      const id = await pushItem("note", "Saved again");
      await setStuck();
      const original = db.pool.query.bind(db.pool) as (...args: unknown[]) => Promise<unknown>;
      let replaced = 0;
      const spy = vi.spyOn(db.pool, "query").mockImplementation((async (...args: unknown[]) => {
        if (String(args[0]).startsWith("DELETE FROM pending_embeddings") && replaced++ === 0) {
          // The worker indexed the item, and a new save queued it again.
          await original("DELETE FROM pending_embeddings WHERE content_id = $1", [id]);
          await original(queue.ENQUEUE, ["note", id]);
        }
        return original(...args);
      }) as never);
      try {
        expect(await BULK.note()).toEqual(oneIndexed);
      } finally {
        spy.mockRestore();
      }
      expect(replaced).toBe(1);
      expect(await pendingRow(id)).toMatchObject({ generation: "1", item_failures: 0 });
    });

    it("leaves the queue row of an artifact that has lost its text to the worker", async () => {
      const id = await pushItem("artifact", "Some text");
      await indexNow();
      await db.query("UPDATE artifacts SET title = '', artifact_type = ' ' WHERE id = $1", [id]);
      await db.query(queue.ENQUEUE, ["artifact", id]);
      await BULK.artifact();
      await indexNow();
      expect(await indexedText(id)).toBeUndefined();
    });
  });

  describe("compacted handoffs", () => {
    const NAME = "h1.json";
    const ARCHIVED = join(HANDOFFS_DIR, "archive", NAME);
    const SUMMARY = "Only the summary is left.";
    const compactedFile = () =>
      writeHandoffFile(NAME, {
        active_context: { compacted_summary: SUMMARY },
        stored_at: "2026-01-01T10:00:00.000Z",
        _compacted: true,
      });

    /** Put a text into the index as the file's rows, without touching the file afterwards. */
    async function indexAs(content: unknown): Promise<void> {
      await writeHandoffFile(NAME, content);
      await queue.enqueueHandoffEmbedding(NAME);
      await indexNow();
    }
    const archive = async (content: unknown) => {
      await mkdir(join(HANDOFFS_DIR, "archive"), { recursive: true });
      await writeFile(ARCHIVED, typeof content === "string" ? content : JSON.stringify(content), "utf-8");
    };
    const indexRows = () =>
      sql("SELECT content_id, content_text, metadata, updated_at FROM embeddings ORDER BY content_id");

    /** Both ways to index a file. Each starts with the file queued. */
    const ways = {
      "the drain": async () => {
        const { processed, errors } = await queue.drainPendingEmbeddings();
        return { indexed: processed, skipped: 0, errors };
      },
      "indexAllHandoffs": async () => {
        const { indexed, skipped, errors } = await indexer.indexAllHandoffs();
        return { indexed, skipped, errors };
      },
    };

    for (const answer of [{ status: 413 }, { status: 500 }]) {
      it(`a reindex with a chunk that gets a ${answer.status} keeps all rows and queues the file`, async () => {
        const original = {
          ...handoffBody("x"),
          active_context: { a: "alpha ".repeat(500), b: "beta ".repeat(500), c: "gamma ".repeat(500) },
        };
        await indexAs(original);
        await compactedFile();
        await archive(original);
        const before = await indexRows();
        expect(before.length).toBeGreaterThan(2);

        stub.answerFor("gamma", answer);
        const { indexed, queued, errors } = await indexer.indexAllHandoffs();
        expect({ indexed, unfinished: queued + errors }).toEqual({ indexed: 0, unfinished: 1 });
        expect(await indexRows()).toEqual(before);
        expect(await queuedIds()).toEqual([NAME]);
      });
    }

    it("a reindex removes the chunks that a shorter text no longer has", async () => {
      await indexAs({ a: "alpha ".repeat(500), b: "beta ".repeat(500) });
      await writeHandoffFile(NAME, { a: "short" });
      expect(await indexer.indexAllHandoffs()).toMatchObject({ indexed: 1 });
      expect(await indexRows()).toHaveLength(1);
      expect(await indexedText(NAME)).toBe("a: short");
    });

    it("a reindex leaves the queue row of a handoff without text to the worker", async () => {
      await indexAs(handoffBody("Some text."));
      await writeHandoffFile(NAME, {});
      await queue.enqueueHandoffEmbedding(NAME);
      await indexer.indexAllHandoffs();
      await indexNow();
      expect(await indexedText(NAME)).toBeUndefined();
    });

    for (const [way, run] of Object.entries(ways)) {
      it(`${way} indexes the archived original, also over the summary`, async () => {
        for (const before of ["nothing", "the summary"]) {
          await db.query("TRUNCATE embeddings");
          await compactedFile();
          if (before === "the summary") {
            await rm(ARCHIVED, { force: true });
            await indexAs(JSON.parse(await readFile(join(HANDOFFS_DIR, NAME), "utf-8")));
            expect(await indexedText(NAME)).toContain(SUMMARY);
          }
          await archive(handoffBody("The original prose."));
          await queue.enqueueHandoffEmbedding(NAME);

          expect(await run(), before).toEqual({ indexed: 1, skipped: 0, errors: 0 });
          expect(await isIndexed(NAME, "The original prose."), before).toBe(true);
          expect(await indexedText(NAME)).not.toContain(SUMMARY);
          expect((await indexRows())[0].metadata).toMatchObject({ source_file: NAME, chunk_index: 0 });
        }
      });

      for (const [what, copy] of [
        ["no copy", undefined],
        ["a copy that does not parse", "{ not json"],
        ["a copy that is compacted itself", { active_context: "Summary too.", _compacted: true }],
      ] as const) {
        it(`${way} keeps the rows of a file with ${what}`, async () => {
          await indexAs(handoffBody("The original prose."));
          await compactedFile();
          if (copy !== undefined) await archive(copy);
          await queue.enqueueHandoffEmbedding(NAME);
          const before = await indexRows();

          const kept = way === "the drain" ? { indexed: 1, skipped: 0 } : { indexed: 0, skipped: 1 };
          expect(await run()).toEqual({ ...kept, errors: 0 });
          expect(await indexRows()).toEqual(before);
          expect(await queuedIds()).toEqual([]);
        });
      }

      it(`${way} indexes the summary when there is neither a copy nor a row`, async () => {
        await compactedFile();
        await queue.enqueueHandoffEmbedding(NAME);
        expect(await run()).toEqual({ indexed: 1, skipped: 0, errors: 0 });
        expect(await isIndexed(NAME, SUMMARY)).toBe(true);
      });

      it(`${way} fails, and changes nothing, when the copy cannot be read`, async () => {
        await indexAs(handoffBody("The original prose."));
        await compactedFile();
        await mkdir(ARCHIVED, { recursive: true });
        await queue.enqueueHandoffEmbedding(NAME);
        const before = await indexRows();

        expect(await run()).toEqual({ indexed: 0, skipped: 0, errors: 1 });
        expect(await indexRows()).toEqual(before);
        expect(await pendingRow(NAME)).toMatchObject({
          item_failures: 0,
          retry_count: way === "the drain" ? 1 : 0,
        });
      });
    }
  });

  describe("reconcile", () => {
    it("queues what is neither indexed nor queued, and nothing the second time", async () => {
      const indexed = await pushItem("note", "Already indexed");
      await indexNow();
      const task = await insertRaw("task", "Never indexed");
      const artifact = await insertRaw("artifact", "Never indexed");
      await db.query(
        "INSERT INTO artifacts (title, artifact_type, scope, content) VALUES ('', ' ', 'work', E' \\n')"
      );
      const handoff = await writeHandoffFile("h1.json", handoffBody("Never indexed."));
      await writeHandoffFile("h2.json", { ...handoffBody("Gone."), _compacted: true });
      await writeHandoffFile(".tmp-h3.json", handoffBody("Half written."));
      await writeHandoffFile("h4.json", "{ not json");
      await writeHandoffFile("h5.json", {});

      await queue.reconcileIndexQueue();
      expect((await queuedIds()).sort()).toEqual([task, artifact, handoff].sort());

      await indexNow();
      expect(await indexedText(indexed)).toContain("Already indexed");
      for (const id of [task, artifact, handoff]) {
        expect(await indexedText(id)).toContain("Never indexed");
      }

      await queue.reconcileIndexQueue();
      expect(await queuedIds()).toEqual([]);
    });

    it("queues an item whose index row is older than the item, once", async () => {
      const edited = await pushItem("note", "Old wording");
      const superseded = await pushItem("note", "Old decision");
      const untouched = await pushItem("note", "Untouched");
      await indexNow();
      // As an older version left it: changed, and nothing queued.
      await db.query("UPDATE notes SET title = 'New wording' WHERE id = $1", [edited]);
      await saved("supersede_note", { id: superseded, superseded_by: untouched });
      expect(await queuedIds()).toEqual([]);

      await queue.reconcileIndexQueue();
      expect((await queuedIds()).sort()).toEqual([edited, superseded].sort());
      await indexNow();
      expect(await indexedText(edited)).toBe("New wording");

      await queue.reconcileIndexQueue();
      expect(await queuedIds()).toEqual([]);
    });

    it("does not queue a handoff that is indexed while reconcile reads the files", async () => {
      const name = await writeHandoffFile("h1.json", handoffBody("Indexed meanwhile."));
      const { indexHandoff } = await import("../embeddings/indexer.js");
      const poolQuery = db.pool.query.bind(db.pool) as (...args: unknown[]) => unknown;
      let indexedMeanwhile = false;
      const spy = vi.spyOn(db.pool, "query").mockImplementation((async (...args: unknown[]) => {
        // The last statement of reconcile, after the names have been compared.
        if (String(args[0]).includes("unnest(") && !indexedMeanwhile) {
          indexedMeanwhile = true;
          await indexHandoff(name, handoffBody("Indexed meanwhile."));
        }
        return poolQuery(...args);
      }) as never);
      try {
        await queue.reconcileIndexQueue();
      } finally {
        spy.mockRestore();
      }
      expect(indexedMeanwhile).toBe(true);
      expect(await queuedIds()).toEqual([]);
    });

    it("leaves the row of an item that is queued already as it is", async () => {
      const id = await pushItem("task", "Waiting");
      await db.query("UPDATE pending_embeddings SET retry_count = 2");
      await queue.reconcileIndexQueue();
      expect(await pendingRow(id)).toMatchObject({ generation: "1", retry_count: 2 });
    });

    it("works before the first handoff has created the directory", async () => {
      await rm(HANDOFFS_DIR, { recursive: true });
      const task = await insertRaw("task", "Never indexed");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await queue.reconcileIndexQueue();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
      expect(await queuedIds()).toEqual([task]);
    });
  });

  describe("search_context and an index that is behind", () => {
    const QUERY = "widget rollout";
    /** The stub's vectors for QUERY and for this title are close to each other. */
    const TITLE = "Findable A";

    async function search(args: Record<string, unknown> = {}): Promise<{ response: any; ms: number }> {
      const started = Date.now();
      const response = await callTool("search_context", { query: QUERY, ...args });
      expect(response.error, response.message).toBeUndefined();
      return { response, ms: Date.now() - started };
    }
    const noResults = { content_types: ["artifact"] };
    const makeStuck = (id: string) =>
      db.query(
        "UPDATE pending_embeddings SET item_failures = 5, retry_count = 5, last_attempt_at = now() WHERE content_id = $1",
        [id]
      );

    it("says nothing when the queue is empty", async () => {
      await pushItem("note", TITLE);
      await indexNow();
      for (const [args, total] of [[{}, 1], [noResults, 0]] as const) {
        const { response } = await search(args);
        expect(response.total).toBe(total);
        expect(response).not.toHaveProperty("index_status");
        expect(response).not.toHaveProperty("index_notice");
      }
    });

    it("finds an item that was still queued when the search began", async () => {
      const id = await pushItem("note", TITLE);
      const { response } = await search();
      expect(response.results.map((r: { content_id: string }) => r.content_id)).toEqual([id]);
      expect(response).not.toHaveProperty("index_status");
      expect(response).not.toHaveProperty("index_notice");
    });

    it("counts a stuck item and says what that means, also when nothing is found", async () => {
      await pushItem("note", TITLE);
      await indexNow();
      await makeStuck(await pushItem("note", "Stuck"));
      for (const [args, total] of [[{}, 1], [noResults, 0]] as const) {
        const { response } = await search(args);
        expect(response.total).toBe(total);
        expect(response.index_status).toEqual({ pending: 1, stuck: 1 });
        expect(response.index_notice).toContain("1 saved item has failed to be indexed several times");
        expect(response.index_notice).not.toContain("not indexed yet");
      }
    });

    it("does not return the old text of a stuck item without a warning", async () => {
      const id = await pushItem("note", TITLE);
      await indexNow();
      stub.answerFor("Too long", { status: 413 });
      await pushApplied({ entity_type: "note", entity_id: id, op: "update", payload: { title: "Too long" } });
      for (let i = 0; i < 5; i++) await queue.drainPendingEmbeddings();

      const { response } = await search();
      expect(response.results[0]).toMatchObject({ content_id: id, content_text: TITLE });
      expect(response.index_status).toEqual({ pending: 1, stuck: 1 });
      expect(response.index_notice).toContain("shown with older text");
    });

    it("queues and indexes a handoff that the database refused before", async () => {
      let filename = "";
      await withSql(
        "ALTER TABLE pending_embeddings RENAME TO pending_embeddings_away",
        "ALTER TABLE pending_embeddings_away RENAME TO pending_embeddings",
        async () => {
          filename = (await saved("create_handoff", handoffBody("Saved during an outage."))).filename;
        }
      );
      const { response } = await search();
      expect(response).not.toHaveProperty("index_status");
      expect(await isIndexed(filename, "Saved during an outage.")).toBe(true);
    });

    it("waits a moment for a slow item, then says that the index is behind", async () => {
      await makeStuck(await pushItem("note", "Stuck"));
      await pushItem("note", "Held");
      stub.answerFor("Held", "hold");
      const { response, ms } = await search();
      expect(response.index_status).toEqual({ pending: 2, stuck: 1 });
      expect(response.index_notice).toContain("not indexed yet");
      expect(ms).toBeGreaterThanOrEqual(1_450);
      expect(ms).toBeLessThan(5_000);
    });

    it("does not wait for a paused item, nor for a queue that is too long", async () => {
      const paused = await pushItem("note", "Held");
      await db.query("UPDATE pending_embeddings SET retry_count = 3, last_attempt_at = now()");
      stub.answerFor("Held", "hold");
      const first = await search();
      expect(first.response.index_status).toEqual({ pending: 1, stuck: 0 });
      expect(first.response.index_notice).toBeDefined();
      expect(first.ms).toBeLessThan(1_400);
      expect(stub.countReceived("Held")).toBe(0);

      await db.query("DELETE FROM pending_embeddings WHERE content_id = $1", [paused]);
      for (let i = 0; i < 21; i++) await pushItem("note", "Held");
      const second = await search();
      expect(second.response.index_status).toEqual({ pending: 21, stuck: 0 });
      expect(second.ms).toBeLessThan(1_400);
      // The work goes on after the answer.
      await waitFor("the first request", () => stub.countReceived("Held") === 1);
    });

    it("answers as usual when the queue cannot be read", async () => {
      await pushItem("note", TITLE);
      await indexNow();
      await withSql(
        "ALTER TABLE pending_embeddings RENAME TO pending_embeddings_away",
        "ALTER TABLE pending_embeddings_away RENAME TO pending_embeddings",
        async () => {
          const { response } = await search();
          expect(response.total).toBe(1);
          expect(response).not.toHaveProperty("index_status");
          await writeHandoffFile("h1.json", handoffBody("Any."));
          expect((await callTool("get_latest_handoff", {})).embedding_status).toMatchObject({
            pending_count: null,
            stuck_count: null,
          });
        }
      );
    });

    it("gives up on its own question after ten seconds", async () => {
      expect(mutableConfig.embeddingTimeoutMs).toBe(30_000);
      stub.answerAll("hang");
      const started = Date.now();
      const result = await callTool("search_context", { query: QUERY });
      expect(result).toMatchObject({ error: true, code: "SEARCH_ERROR" });
      expect(Date.now() - started).toBeGreaterThan(9_000);
      expect(Date.now() - started).toBeLessThan(15_000);
    });
  });

  it("search_context returns an error when the embedding server does not answer in time", async () => {
    const saved = mutableConfig.embeddingTimeoutMs;
    mutableConfig.embeddingTimeoutMs = 300;
    try {
      stub.answerAll("hang");
      const started = Date.now();
      const result = await callTool("search_context", { query: "anything" });
      expect(result).toMatchObject({ error: true, code: "SEARCH_ERROR" });
      expect(result.message).toContain("timeout");
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      mutableConfig.embeddingTimeoutMs = saved;
    }
  });

  describe("the server process", () => {
    let proc: ChildProcess | undefined;

    /** Started without a wrapper process, so that SIGKILL reaches the server itself. */
    function startServer(env: Record<string, string> = {}): void {
      proc = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MCP_PORT: String(SERVER_PORT),
          EMBEDDING_DRAIN_INTERVAL_MS: "0",
          ...env,
        },
        stdio: "ignore",
      });
    }

    async function killServer(): Promise<void> {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = new Promise((resolve) => proc!.once("exit", resolve));
      proc.kill("SIGKILL");
      await exited;
    }

    const portOpen = () =>
      new Promise<boolean>((resolve) => {
        const socket = connect(SERVER_PORT, "127.0.0.1");
        socket.once("connect", () => (socket.destroy(), resolve(true)));
        socket.once("error", () => resolve(false));
      });

    const listening = () => waitFor("the server to listen", portOpen, 25_000);

    afterEach(killServer);

    it("indexes an item whose first process was killed before the embedding came back", async () => {
      expect(await portOpen()).toBe(false);
      stub.answerAll("hold");
      startServer();
      await listening();
      const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: { title: "Note", content: "saved before the crash", scope: "work" },
          },
        }),
      });
      expect(await res.text()).toContain("version");
      await waitFor("the request", () => stub.countReceived("before the crash") === 1);
      await killServer();
      expect(await portOpen()).toBe(false);

      const [{ id }] = await sql<{ id: string }>("SELECT id FROM notes");
      expect(await indexedText(id)).toBeUndefined();
      // Neither indexed nor queued: found only if startup reconciles.
      const missed = await insertRaw("task", "Missed by an older version");

      stub.reset();
      startServer();
      await waitFor("the note in the index", () => isIndexed(id, "saved before the crash"), 25_000);
      await waitFor("the missed task", () => isIndexed(missed, "Missed by an older version"));
    }, 60_000);

    it("works on a queued item that nothing announces, on a timer", async () => {
      startServer({ EMBEDDING_DRAIN_INTERVAL_MS: "300" });
      await listening();
      const id = await insertRaw("note", "Saved behind the server's back");
      await db.query("INSERT INTO pending_embeddings (content_type, content_id) VALUES ('note', $1)", [id]);
      await waitFor("the note in the index", () => isIndexed(id, "behind the server's back"));
    }, 60_000);

    it("listens while items are queued and the embedding server hangs", async () => {
      const id = await pushItem("note", "Waiting for a slow server");
      stub.answerAll("hang");
      startServer({ EMBEDDING_TIMEOUT_MS: "4000" });
      await listening();
      await waitFor("the request", () => stub.countReceived("slow server") === 1);
      expect(await pendingRow(id)).toMatchObject({ retry_count: 0 });
      // EMBEDDING_TIMEOUT_MS ends the call, and the item stays queued.
      await waitFor("the timeout", async () => (await pendingRow(id))?.retry_count === 1);
      expect((await pendingRow(id))?.last_error).toContain("timeout");
    }, 60_000);
  });
});
