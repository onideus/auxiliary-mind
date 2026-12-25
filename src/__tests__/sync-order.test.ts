import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import pg from "pg";
import type { PoolClient } from "pg";
import type { EntityType } from "../db/changes.js";

/**
 * GET /sync/changes: a client that follows `next_cursor` gets every change.
 *
 * Runs in process: the sync routes on a bare Hono app, and `appendChange`
 * called directly, so that a test decides when each write commits. Uses its
 * own database, "auxmind_test_sync_order", created if missing and wiped on
 * start.
 *
 * Requires a running PostgreSQL instance (see tasks.test.ts for setup); the
 * suite is skipped when it is unreachable.
 */

const PG_DATABASE = "auxmind_test_sync_order";
const PG_USER = process.env.PGUSER ?? "auxmind";
const PG_PASSWORD = process.env.PGPASSWORD ?? "test";
const PG_HOST = process.env.PGHOST ?? "localhost";
const PG_PORT = process.env.PGPORT ?? "5432";
const TOKEN = "sync-order-test-token";

// The pool and the config read the environment when they are imported, so it
// must be final before the dynamic imports below.
process.env.PGDATABASE = PG_DATABASE;
process.env.PGHOST = PG_HOST;
process.env.PGPORT = PG_PORT;
process.env.PGUSER = PG_USER;
process.env.PGPASSWORD = PG_PASSWORD;
process.env.SYNC_BEARER_TOKEN = TOKEN;
process.env.SYNC_CHANGES_MAX_LIMIT = "500";

const { getClient, pool, query } = await import("../db/client.js");
const { CHANGE_LOG_LOCK, appendChange, withTransaction } = await import("../db/changes.js");
const { runMigrations } = await import("../db/migrate.js");
const { registerSyncRoutes } = await import("../sync/routes.js");

async function checkPostgres(): Promise<boolean> {
  const connection = {
    host: PG_HOST,
    port: parseInt(PG_PORT),
    user: PG_USER,
    password: PG_PASSWORD,
  };
  try {
    const admin = new pg.Client({ ...connection, database: "postgres" });
    await admin.connect();
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [PG_DATABASE]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${PG_DATABASE}`);
    }
    await admin.end();

    const client = new pg.Client({ ...connection, database: PG_DATABASE });
    await client.connect();
    await client.query("DROP SCHEMA public CASCADE");
    await client.query("CREATE SCHEMA public");
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const pgAvailable = await checkPostgres();

if (!pgAvailable) {
  console.log("\n" + "=".repeat(60));
  console.log("  NOTICE: PostgreSQL not available");
  console.log("  Sync order suite will be SKIPPED");
  console.log("=".repeat(60) + "\n");
}

afterAll(async () => {
  await pool.end();
});

// ── Helpers ──────────────────────────────────────────────────────────

const app = new Hono();
registerSyncRoutes(app);

interface ChangesPage {
  changes: { seq: string; entity_id: string }[];
  next_cursor: string;
  has_more: boolean;
}

/** A sync client: it keeps a cursor and the ids it received, in order. */
class Puller {
  cursor = "0";
  received: string[] = [];

  /** Pull until `has_more` is false. */
  async pull(limit = 100): Promise<void> {
    for (;;) {
      const res = await app.request(`/sync/changes?cursor=${this.cursor}&limit=${limit}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      const page = (await res.json()) as ChangesPage;
      this.received.push(...page.changes.map((c) => c.entity_id));
      this.cursor = page.next_cursor;
      if (!page.has_more) return;
    }
  }
}

async function emptyLog(): Promise<void> {
  await query("TRUNCATE changes RESTART IDENTITY CASCADE");
}

// Transactions that a test holds open. Closed after each test, also when it
// fails, because one that stays open would block the TRUNCATE of the next.
const openTransactions = new Set<PoolClient>();

async function begin(): Promise<PoolClient> {
  const client = await getClient();
  openTransactions.add(client);
  await client.query("BEGIN");
  return client;
}

async function end(client: PoolClient, how: "COMMIT" | "ROLLBACK" = "COMMIT"): Promise<void> {
  await client.query(how);
  openTransactions.delete(client);
  client.release();
}

/** One write in a transaction of its own. */
async function write(id: string, type: EntityType = "handoff"): Promise<void> {
  await withTransaction((client) => appendChange(client, type, id, "insert"));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── Tests ────────────────────────────────────────────────────────────

describe.skipIf(!pgAvailable)("GET /sync/changes delivers every change", () => {
  beforeAll(async () => {
    await runMigrations();
  });

  // 1,005 rows, because sorted as text 1000 comes before 999.
  describe("one writer, 1,005 rows", () => {
    const written = Array.from({ length: 1005 }, (_, i) => `one-writer-${i + 1}.json`);

    beforeAll(async () => {
      await emptyLog();
      for (const id of written) await write(id);
    }, 60_000);

    it.each([3, 7, 100, 500])(
      "page size %i: nothing missed, in the order written",
      async (limit) => {
        const client = new Puller();
        await client.pull(limit);
        const received = new Set(client.received);
        expect(written.filter((id) => !received.has(id)).length, "rows missed").toBe(0);
        expect(client.received).toEqual(written);
      },
      60_000
    );
  });

  describe("writes that overlap", () => {
    beforeEach(emptyLog);

    afterEach(async () => {
      for (const client of openTransactions) await end(client, "ROLLBACK");
    });

    describe.each<{ type: EntityType; first: string; second: string }>([
      { type: "handoff", first: "first.json", second: "second.json" },
      ...(["note", "task", "artifact"] as const).map((type) => ({
        type,
        first: "00000000-0000-4000-8000-000000000001",
        second: "00000000-0000-4000-8000-000000000002",
      })),
    ])("$type", ({ type, first, second }) => {
      it("delivers both when the client pulls between two commits", async () => {
        await write("earlier.json");
        const client = new Puller();
        await client.pull();

        const a = await begin();
        const b = await begin();
        await appendChange(a, type, first, "insert");
        await appendChange(b, type, second, "delete");
        await end(b);
        await client.pull();
        await end(a);
        await client.pull();

        expect(client.received).toEqual(["earlier.json", first, second]);
      });

      it("delivers both when the transaction that began first appends last", async () => {
        await write("earlier.json");
        const client = new Puller();
        await client.pull();

        const a = await begin();
        const b = await begin();
        // Gives b the lower transaction id, although its change comes second.
        await b.query("SELECT pg_current_xact_id()");
        await appendChange(a, type, first, "insert");
        await appendChange(b, type, second, "delete");
        await end(b);
        await client.pull();
        await end(a);
        await client.pull();

        expect(client.received).toEqual(["earlier.json", first, second]);
      });
    });

    it("delivers the first two rows of an empty log", async () => {
      const client = new Puller();
      const a = await begin();
      const b = await begin();
      await appendChange(a, "handoff", "a.json", "insert");
      await appendChange(b, "handoff", "b.json", "insert");
      await end(b);
      await client.pull();
      await end(a);
      await client.pull();

      expect(client.received).toEqual(["a.json", "b.json"]);
    });

    it("a rolled-back write and an open transaction without a change hold nothing back", async () => {
      const idle = await begin();
      await idle.query("SELECT pg_current_xact_id()");
      const undone = await begin();
      await appendChange(undone, "handoff", "undone.json", "insert");
      await end(undone, "ROLLBACK");
      await write("kept.json");

      const client = new Puller();
      await client.pull();

      expect(client.received).toEqual(["kept.json"]);
    });

    it("an open transaction with a change makes no other write or pull wait", async () => {
      const a = await begin();
      await appendChange(a, "handoff", "a.json", "insert");

      // Both must finish while a is open; waiting for it would time out.
      await write("b.json");
      await new Puller().pull();

      await end(a);
    });

    it("delivers the rows below an open writer while it is open", async () => {
      for (const id of ["one.json", "two.json", "three.json"]) await write(id);
      const a = await begin();
      await appendChange(a, "handoff", "a.json", "insert");
      await write("b.json");

      const client = new Puller();
      await client.pull();

      expect(client.received).toEqual(["one.json", "two.json", "three.json"]);
    });

    it("two writers that announce the same number do not wait for each other", async () => {
      await write("one.json");
      const a = await begin();
      await a.query("SELECT pg_advisory_xact_lock_shared($1, 1)", [CHANGE_LOG_LOCK]);

      // Announces 1 as well; waiting for a would time out.
      await write("two.json");
    });

    it("locks of another database or with another first key hold nothing back", async () => {
      await write("one.json");
      const otherKey = await begin();
      await otherKey.query("SELECT pg_advisory_xact_lock_shared(1, 0)");
      const otherDatabase = new pg.Client({
        host: PG_HOST,
        port: parseInt(PG_PORT),
        user: PG_USER,
        password: PG_PASSWORD,
        database: "postgres",
      });
      await otherDatabase.connect();
      try {
        await otherDatabase.query("SELECT pg_advisory_lock_shared($1, 0)", [CHANGE_LOG_LOCK]);
        const client = new Puller();
        await client.pull();
        expect(client.received).toEqual(["one.json"]);
      } finally {
        await otherDatabase.end();
      }
    });

    it("logs one warning when a writer stays open for a minute", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const now = vi.spyOn(Date, "now");
      try {
        await write("one.json");
        const start = Date.now();
        const a = await begin();
        await appendChange(a, "handoff", "a.json", "insert");
        const client = new Puller();
        const pullAt = async (seconds: number) => {
          now.mockReturnValue(start + seconds * 1000);
          await client.pull();
        };

        await pullAt(0);
        await pullAt(59);
        expect(warn).not.toHaveBeenCalled();
        await pullAt(60);
        await pullAt(200);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain("no change after 1:");

        // The next long hold starts from zero and is logged again.
        await end(a);
        await pullAt(201);
        const b = await begin();
        await appendChange(b, "handoff", "b.json", "insert");
        await pullAt(202);
        await pullAt(261);
        expect(warn).toHaveBeenCalledTimes(1);
        await pullAt(262);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
        warn.mockRestore();
      }
    });

    // readChangesAfter runs three queries. These tests write in between, which
    // is what fixes their order.
    describe.each([1, 2])("a write right after query %i of a pull", (position) => {
      /** Pull until done; `act` runs once, after the query at `position`. */
      async function pullAndAct(client: Puller, act: () => Promise<void>): Promise<void> {
        const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
        let queries = 0;
        const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
          const result = await original(...args);
          if (++queries === position) await act();
          return result;
        }) as never);
        try {
          await client.pull();
        } finally {
          spy.mockRestore();
        }
        expect(queries).toBeGreaterThanOrEqual(3);
      }

      it("one appends and stays open, another commits after it", async () => {
        const client = new Puller();
        let a: PoolClient | undefined;
        await pullAndAct(client, async () => {
          a = await begin();
          await appendChange(a, "handoff", "a.json", "insert");
          await write("b.json");
        });
        await end(a!);
        await client.pull();

        expect(client.received).toEqual(["a.json", "b.json"]);
      });

      it("one that was open before the pull commits", async () => {
        const client = new Puller();
        const a = await begin();
        await appendChange(a, "handoff", "a.json", "insert");
        await write("b.json");
        await pullAndAct(client, () => end(a));
        await client.pull();

        expect(client.received).toEqual(["a.json", "b.json"]);
      });
    });

    it("three writers and a client that never pauses: every id exactly once", async () => {
      const written: string[] = [];
      let writing = true;

      const writer = async (name: string) => {
        for (let i = 0; i < 150; i++) {
          const ids = [`${name}-${i}.json`];
          if (i % 3 === 0) ids.push(`${name}-${i}-more.json`);
          await withTransaction(async (client) => {
            for (const id of ids) await appendChange(client, "handoff", id, "insert");
            await sleep(Math.random() * 8);
          });
          written.push(...ids);
        }
      };

      const client = new Puller();
      const reader = (async () => {
        while (writing) await client.pull(7);
      })();
      try {
        await Promise.all([writer("x"), writer("y"), writer("z")]);
      } finally {
        writing = false;
        await reader;
      }
      await client.pull(7);

      expect(written).toHaveLength(600);
      expect([...client.received].sort()).toEqual([...written].sort());
    }, 60_000);
  });
});
