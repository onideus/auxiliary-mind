import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Hono } from "hono";
import pg from "pg";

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

const { pool, query } = await import("../db/client.js");
const { appendChange, withTransaction } = await import("../db/changes.js");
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
      for (const id of written) {
        await withTransaction((client) => appendChange(client, "handoff", id, "insert"));
      }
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
});
