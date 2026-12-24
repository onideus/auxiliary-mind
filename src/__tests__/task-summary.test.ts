import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { ChildProcess } from "node:child_process";
import { spawnServer, stopServer } from "./helpers/spawn-server.js";
import { rm, mkdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * task_summary integration tests (src/tools/task-summary.ts).
 *
 * computeDynamicTaskSummary builds the task_summary that the four handoff
 * tools attach to their responses when Postgres is available. When it returns
 * null (Postgres down / query failure), the tools report task_summary: null
 * and task_summary_available: false — never zero counts. That side is covered
 * by server.test.ts, handoff-nav.test.ts and database-unavailable.test.ts.
 *
 * Requires a running PostgreSQL instance. See tasks.test.ts for setup.
 * If Postgres is not available, the gated suite is skipped gracefully
 * via describe.skipIf at module load (top-level await). Do NOT use
 * it.skipIf with a flag assigned in beforeAll — Vitest resolves skipIf
 * predicates during test collection, which runs before beforeAll.
 *
 * Uses a dedicated database (auxmind_test_task_summary) so count assertions
 * can be exact without interference from the other Postgres-gated suites
 * that run in parallel.
 */

const TEST_PORT = 3191;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const TEST_DATA_DIR = join(process.cwd(), "data", "test-task-summary");

const PG_DATABASE = "auxmind_test_task_summary";
const PG_USER = process.env.PGUSER ?? "auxmind";
const PG_PASSWORD = process.env.PGPASSWORD ?? "test";
const PG_HOST = process.env.PGHOST ?? "localhost";
const PG_PORT = process.env.PGPORT ?? "5432";

let serverProcess: ChildProcess;

async function waitForServer(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not start within ${timeoutMs}ms`);
}

async function parseSseResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No data line in SSE response. Body:\n${text}`);
  return JSON.parse(dataLine.slice(5).trim());
}

function jsonrpc(method: string, params?: Record<string, unknown>, id = 1) {
  return { jsonrpc: "2.0", method, ...(params ? { params } : {}), id };
}

async function mcpPost(body: unknown) {
  return fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json",
    },
    body: JSON.stringify(body),
  });
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await mcpPost(jsonrpc("tools/call", { name, arguments: args }));
  expect(res.status).toBe(200);
  const data = (await parseSseResponse(res)) as any;
  return JSON.parse(data.result.content[0].text);
}

async function checkPostgres(): Promise<boolean> {
  try {
    const pg = await import("pg");

    // Ensure the test database exists — connect to default 'postgres' first.
    const admin = new pg.default.Client({
      host: PG_HOST,
      port: parseInt(PG_PORT),
      user: PG_USER,
      password: PG_PASSWORD,
      database: "postgres",
    });
    await admin.connect();
    const exists = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [PG_DATABASE]
    );
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${PG_DATABASE}`);
    }
    await admin.end();

    const client = new pg.default.Client({
      host: PG_HOST,
      port: parseInt(PG_PORT),
      user: PG_USER,
      password: PG_PASSWORD,
      database: PG_DATABASE,
    });
    await client.connect();

    // Clean slate for test isolation. Drop the whole schema rather than
    // individual tables: dropping _migrations makes the server re-apply all
    // migrations, and any table left over from a previous run would abort
    // the migration runner with "already exists".
    await client.query("DROP SCHEMA public CASCADE");
    await client.query("CREATE SCHEMA public");

    await client.end();
    return true;
  } catch {
    return false;
  }
}

// Module-level probe — runs once during test collection, BEFORE describe/it
// predicates are evaluated. Top-level await is required so the probe
// completes before Vitest resolves skipIf.
const pgAvailable = await checkPostgres();

if (!pgAvailable) {
  console.log("\n" + "=".repeat(60));
  console.log("  NOTICE: PostgreSQL not available");
  console.log("  Task Summary suite will be SKIPPED");
  console.log("  See CONTRIBUTING.md for setup instructions");
  console.log("=".repeat(60) + "\n");
}

// ─────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────

describe.skipIf(!pgAvailable)("Task Summary", () => {
  beforeAll(async () => {
    await rm(TEST_DATA_DIR, { recursive: true, force: true });
    await mkdir(TEST_DATA_DIR, { recursive: true });

    serverProcess = spawnServer({
      ...process.env,
      MCP_PORT: String(TEST_PORT),
      DATA_DIR: TEST_DATA_DIR,
      PGHOST: PG_HOST,
      PGPORT: PG_PORT,
      PGUSER: PG_USER,
      PGPASSWORD: PG_PASSWORD,
      PGDATABASE: PG_DATABASE,
    });

    // Uncomment for debugging:
    // serverProcess.stderr?.on("data", (d) => process.stderr.write(d));
    // serverProcess.stdout?.on("data", (d) => process.stdout.write(d));

    await waitForServer(BASE_URL);
  }, 20_000);

  afterAll(async () => {
    if (serverProcess) {
      await stopServer(serverProcess);
    }
    await rm(TEST_DATA_DIR, { recursive: true, force: true });
  });

  describe("empty state", () => {
    it("returns the enriched shape with zero counts and empty arrays when no tasks exist", async () => {
      await callTool("create_handoff", { tone_notes: "empty summary test" });

      const result = await callTool("get_latest_handoff", {});
      const ts = result.task_summary;

      expect(ts.open_count).toBe(0);
      expect(ts.blocked_count).toBe(0);
      expect(ts.completed_count).toBe(0);
      expect(ts.critical_items).toEqual([]);
      expect(ts.due_this_week).toEqual([]);
      expect(ts.recently_completed).toEqual([]);
      expect(ts.blocked_items).toEqual([]);
      expect(ts.overdue).toEqual([]);
      expect(ts.overdue_count).toBe(0);
      expect(ts.as_of_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(ts.as_of_timezone).toBe("UTC");
      expect(result.task_summary_available).toBe(true);
    });
  });

  describe("populated summary", () => {
    // IDs captured by the seeding test and asserted on by later tests.
    let critical: any;
    let dueSoon: any;
    let blocked: any;
    let completed: any;

    it("computes counts and item arrays from the tasks table", async () => {
      // Seed a known mix: 4 open (one critical, one due soon, one blocked,
      // one plain), 1 completed, 1 cancelled, 1 deferred.
      await callTool("create_task", {
        title: "Plain open task",
        scope: "work",
      });
      critical = await callTool("create_task", {
        title: "Critical task with far-future due date",
        scope: "work",
        priority: "critical",
        due_date: "2099-01-15",
      });
      const threeDaysOut = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      dueSoon = await callTool("create_task", {
        title: "Due within the week",
        scope: "work",
        due_date: threeDaysOut,
      });
      blocked = await callTool("create_task", {
        title: "Blocked open task",
        scope: "work",
        blocked_reason: "Waiting on vendor",
      });
      completed = await callTool("create_task", {
        title: "Completed task",
        scope: "work",
      });
      await callTool("update_task", { id: completed.id, action: "complete" });

      const cancelled = await callTool("create_task", {
        title: "Cancelled task",
        scope: "work",
      });
      await callTool("update_task", { id: cancelled.id, action: "cancel" });
      const deferred = await callTool("create_task", {
        title: "Deferred task",
        scope: "work",
      });
      await callTool("update_task", { id: deferred.id, action: "defer" });

      // Store a handoff with NO tasks arrays — proves the summary comes from
      // Postgres, not from the handoff content.
      await callTool("create_handoff", { tone_notes: "populated summary test" });
      const result = await callTool("get_latest_handoff", {});
      const ts = result.task_summary;

      // Exact counts — dedicated database, no other suites write here.
      // Cancelled and deferred tasks count toward neither open nor completed.
      expect(ts.open_count).toBe(4);
      expect(ts.blocked_count).toBe(1);
      expect(ts.completed_count).toBe(1);

      // Critical item surfaced with its due date
      expect(ts.critical_items.length).toBe(1);
      expect(ts.critical_items[0].id).toBe(critical.id);
      expect(ts.critical_items[0].title).toBe(
        "Critical task with far-future due date"
      );

      // Due this week contains only the task due within 7 days
      expect(ts.due_this_week.length).toBe(1);
      expect(ts.due_this_week[0].id).toBe(dueSoon.id);
      expect(ts.due_this_week[0].due_date).toBeDefined();

      // Blocked item surfaced with its reason
      expect(ts.blocked_items.length).toBe(1);
      expect(ts.blocked_items[0].id).toBe(blocked.id);
      expect(ts.blocked_items[0].blocked_reason).toBe("Waiting on vendor");

      // Recently completed surfaced with completed_at
      expect(ts.recently_completed.length).toBe(1);
      expect(ts.recently_completed[0].id).toBe(completed.id);
      expect(ts.recently_completed[0].completed_at).toBeDefined();

      // Cancelled/deferred ids appear in no item array
      const allItemIds = [
        ...ts.critical_items,
        ...ts.due_this_week,
        ...ts.recently_completed,
        ...ts.blocked_items,
      ].map((i: any) => i.id);
      expect(allItemIds).not.toContain(cancelled.id);
      expect(allItemIds).not.toContain(deferred.id);
    });

    it("create_handoff task_summary reflects the tasks table, not deprecated handoff arrays", async () => {
      // Since schema 1.3, legacy task arrays are accepted on input but
      // dropped, and create_handoff's task_summary comes from the Postgres
      // tasks table. The table currently holds 4 open tasks — the deprecated
      // array claiming a single open task must not influence the summary.
      const result = await callTool("create_handoff", {
        tone_notes: "store summary source test",
        tasks: { open: ["only-one"], completed: [], blocked: [] },
      });
      expect(result.success).toBe(true);
      expect(result.task_summary.open_count).toBe(4);
      expect(result.task_summary.blocked_count).toBe(1);
      expect(result.task_summary.completed_count).toBe(1);
    });

    it("get_latest_handoff prefers the dynamic Postgres summary over handoff arrays", async () => {
      // The latest handoff (stored above) was sent with a deprecated array
      // claiming 1 open task; Postgres says 4.
      const result = await callTool("get_latest_handoff", {});
      const ts = result.task_summary;
      expect(ts.open_count).toBe(4);
      expect(ts.blocked_count).toBe(1);
      expect(ts.completed_count).toBe(1);
      expect(Array.isArray(ts.critical_items)).toBe(true);
    });

    it("get_handoff attaches the same dynamic summary to historical handoffs", async () => {
      const list = await callTool("list_handoffs", { limit: 1 });
      expect(list.handoffs.length).toBe(1);

      const result = await callTool("get_handoff", {
        filename: list.handoffs[0].filename,
      });
      expect(result.error).toBeUndefined();
      const ts = result.task_summary;
      expect(ts.open_count).toBe(4);
      expect(Array.isArray(ts.blocked_items)).toBe(true);
      expect(ts.blocked_items[0].blocked_reason).toBe("Waiting on vendor");
    });

    it("due_this_week excludes past-due and far-future tasks", async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const thirtyDaysOut = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const pastDue = await callTool("create_task", {
        title: "Past due task",
        scope: "work",
        due_date: yesterday,
      });
      const farOut = await callTool("create_task", {
        title: "Far future task",
        scope: "work",
        due_date: thirtyDaysOut,
      });

      await callTool("create_handoff", { tone_notes: "due window test" });
      const result = await callTool("get_latest_handoff", {});
      const ts = result.task_summary;

      const dueIds = ts.due_this_week.map((i: any) => i.id);
      expect(dueIds).not.toContain(pastDue.id);
      expect(dueIds).not.toContain(farOut.id);
      expect(dueIds).toContain(dueSoon.id);
    });

    it("caps critical_items at 5, ordered by due_date ascending with NULLS LAST", async () => {
      // Add 6 more critical tasks: 3 dated before the existing 2099 one,
      // 3 with no due date. Total open criticals = 7 → capped to 5.
      const dated: any[] = [];
      for (const date of ["2098-01-01", "2098-01-02", "2098-01-03"]) {
        dated.push(
          await callTool("create_task", {
            title: `Critical dated ${date}`,
            scope: "work",
            priority: "critical",
            due_date: date,
          })
        );
      }
      for (let i = 0; i < 3; i++) {
        await callTool("create_task", {
          title: `Critical undated ${i}`,
          scope: "work",
          priority: "critical",
        });
      }

      await callTool("create_handoff", { tone_notes: "critical cap test" });
      const result = await callTool("get_latest_handoff", {});
      const items = result.task_summary.critical_items;

      expect(items.length).toBe(5);
      // First four are the dated criticals in ascending due_date order
      expect(items.slice(0, 4).map((i: any) => i.id)).toEqual([
        dated[0].id,
        dated[1].id,
        dated[2].id,
        critical.id,
      ]);
      // Fifth slot is one of the undated criticals (NULLS LAST)
      expect(items[4].due_date).toBeNull();
    });
  });

  describe("due and overdue dates", () => {
    // UTC+14 and UTC-12: their dates always differ, at any time of day.
    const EAST = "Pacific/Kiritimati";
    const WEST = "Etc/GMT+12";

    const todayIn = (timeZone: string): string =>
      new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());

    const addDays = (date: string, days: number): string =>
      new Date(Date.parse(`${date}T00:00:00Z`) + days * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);

    const ids = (items: Array<{ id: string }>): string[] => items.map((i) => i.id);

    /**
     * Run an attempt that depends on today's date in the given zones. If one
     * of those dates changed while it ran, run the whole attempt once more
     * with the new dates; the result of the first run is then discarded.
     */
    async function withStableDates<T>(
      zones: string[],
      attempt: (today: Record<string, string>) => Promise<T>
    ): Promise<T> {
      const dates = () => Object.fromEntries(zones.map((z) => [z, todayIn(z)]));
      const before = dates();
      const result = await attempt(before);
      const after = dates();
      return zones.every((z) => before[z] === after[z]) ? result : attempt(after);
    }

    const createDue = (title: string, due_date: string) =>
      callTool("create_task", { title, scope: "work", due_date });

    /** Store a handoff in this timezone and return the summary it reports. */
    async function summaryIn(timezone: string) {
      await callTool("create_handoff", { tone_notes: "due date test", timezone });
      return (await callTool("get_latest_handoff", {})).task_summary;
    }

    it("due_this_week runs from today through seven days ahead, and overdue is everything before", async () => {
      const r = await withStableDates(["UTC"], async (today) => {
        const before = await summaryIn("UTC");
        const inSeven = await createDue("Due in seven days", addDays(today.UTC, 7));
        const inEight = await createDue("Due in eight days", addDays(today.UTC, 8));
        const dueToday = await createDue("Due today", today.UTC);
        const dueTodayToo = await createDue("Due today, created later", today.UTC);
        const yesterday = await createDue("Due yesterday", addDays(today.UTC, -1));
        const after = await summaryIn("UTC");
        return { today, before, after, inSeven, inEight, dueToday, dueTodayToo, yesterday };
      });

      const due = ids(r.after.due_this_week);
      const overdue = ids(r.after.overdue);
      expect(r.after.as_of_date).toBe(r.today.UTC);
      expect(r.after.as_of_timezone).toBe("UTC");

      expect(due).toContain(r.dueToday.id);
      expect(due).toContain(r.inSeven.id);
      // Ordered by due date, then by creation time.
      expect(due.indexOf(r.dueToday.id)).toBeLessThan(due.indexOf(r.dueTodayToo.id));
      expect(due.indexOf(r.dueTodayToo.id)).toBeLessThan(due.indexOf(r.inSeven.id));

      expect(overdue).toContain(r.yesterday.id);
      expect(due).not.toContain(r.yesterday.id);
      for (const task of [r.dueToday, r.dueTodayToo, r.inSeven]) {
        expect(overdue).not.toContain(task.id);
      }
      expect(due).not.toContain(r.inEight.id);
      expect(overdue).not.toContain(r.inEight.id);

      // An earlier test leaves an overdue task behind, so compare readings.
      expect(r.after.overdue_count).toBe(r.before.overdue_count + 1);
      const item = r.after.overdue.find((i: any) => i.id === r.yesterday.id);
      expect(Object.keys(item).sort()).toEqual(["due_date", "id", "title"]);
    });

    it("all four tools take today from the timezone of the handoff they return", async () => {
      const r = await withStableDates([EAST, WEST], async (today) => {
        const earlier = [today[EAST], today[WEST]].sort()[0];
        const task = await createDue("Due on the earlier of two dates", earlier);
        const responses: Array<{ label: string; zone: string; response: any }> = [];
        for (const [zone, other] of [[EAST, WEST], [WEST, EAST]]) {
          const add = (tool: string, expectedZone: string, response: any) =>
            responses.push({ label: `${tool}, stored in ${zone}`, zone: expectedZone, response });
          const created = await callTool("create_handoff", { tone_notes: "zones", timezone: zone });
          add("create_handoff", zone, created);
          add("get_latest_handoff", zone, await callTool("get_latest_handoff", {}));
          add("update_handoff", other, await callTool("update_handoff", { timezone: other }));
          add("get_handoff", zone, await callTool("get_handoff", { filename: created.filename }));
        }
        return { today, task, responses };
      });

      expect(r.responses).toHaveLength(8);
      for (const { label, zone, response } of r.responses) {
        const ts = response.task_summary;
        expect(ts.as_of_timezone, label).toBe(zone);
        expect(ts.as_of_date, label).toBe(r.today[zone]);
        // The task is due today in the west, where the date is still the
        // earlier one, and already overdue in the east.
        expect(ids(ts.due_this_week).includes(r.task.id), label).toBe(zone === WEST);
        expect(ids(ts.overdue).includes(r.task.id), label).toBe(zone === EAST);
      }
    });

    it("an invalid timezone gives a normal summary dated in UTC", async () => {
      const { today, result } = await withStableDates(["UTC"], async (today) => {
        await callTool("create_handoff", { tone_notes: "bad zone", timezone: "Not/AZone" });
        return { today, result: await callTool("get_latest_handoff", {}) };
      });

      expect(result.task_summary_available).toBe(true);
      expect(result.task_summary.open_count).toBeGreaterThan(0);
      expect(result.task_summary.as_of_date).toBe(today.UTC);
      expect(result.task_summary.as_of_timezone).toBe("UTC");
      expect(result.same_calendar_day).toBe(false);
    });

    it("completed, deferred and cancelled tasks are never overdue", async () => {
      const r = await withStableDates(["UTC"], async (today) => {
        const before = await summaryIn("UTC");
        const yesterday = addDays(today.UTC, -1);
        const open = await createDue("Past due, still open", yesterday);
        const closed: string[] = [];
        for (const action of ["complete", "defer", "cancel"]) {
          const task = await createDue(`Past due, then ${action}`, yesterday);
          await callTool("update_task", { id: task.id, action });
          closed.push(task.id);
        }
        return { before, after: await summaryIn("UTC"), open, closed };
      });

      const overdue = ids(r.after.overdue);
      expect(overdue).toContain(r.open.id);
      for (const id of r.closed) expect(overdue).not.toContain(id);
      expect(r.after.overdue_count).toBe(r.before.overdue_count + 1);
    });

    it("all four tools return task_summary_available: true", async () => {
      const created = await callTool("create_handoff", { tone_notes: "available" });
      const responses = {
        create_handoff: created,
        get_latest_handoff: await callTool("get_latest_handoff", {}),
        update_handoff: await callTool("update_handoff", { tone_notes: "still available" }),
        get_handoff: await callTool("get_handoff", { filename: created.filename }),
      };
      for (const [tool, response] of Object.entries(responses)) {
        expect(response.task_summary_available, tool).toBe(true);
        expect(response.task_summary, tool).not.toBeNull();
      }
    });

    // Last in this block: these tasks push all others off the overdue list.
    it("lists the ten oldest overdue tasks and counts them all", async () => {
      const months = [7, 2, 12, 5, 1, 9, 4, 11, 3, 8, 6, 10];
      let created = new Map<number, string>();
      const r = await withStableDates(["UTC"], async () => {
        // Clears what a discarded first attempt left behind.
        for (const id of created.values()) await callTool("update_task", { id, action: "cancel" });
        created = new Map();
        const before = await summaryIn("UTC");
        for (const month of months) {
          const date = `2000-${String(month).padStart(2, "0")}-15`;
          created.set(month, (await createDue(`Overdue since ${date}`, date)).id);
        }
        return { before, after: await summaryIn("UTC") };
      });

      const oldestTen = Array.from({ length: 10 }, (_, i) => created.get(i + 1));
      expect(ids(r.after.overdue)).toEqual(oldestTen);
      expect(r.after.overdue_count).toBe(r.before.overdue_count + 12);
    });
  });

  describe("graceful degradation contract", () => {
    it("a computed task_summary exposes the three numeric counts", async () => {
      // computeDynamicTaskSummary returns null when its Postgres queries
      // fail, and get_latest_handoff passes that null on: there is no fallback
      // to the handoff's own tasks arrays. With Postgres up, as here, the
      // counts are numbers and come from the tasks table.
      // (Killing Postgres mid-test is not feasible here — the null path
      // itself is exercised by the unit-level test below.)
      await callTool("create_handoff", {
        tone_notes: "degradation contract test",
        tasks: { open: ["a"], completed: [], blocked: [] },
      });
      const result = await callTool("get_latest_handoff", {});
      const ts = result.task_summary;
      expect(ts).toBeDefined();
      expect(ts).not.toBeNull();
      expect(typeof ts.open_count).toBe("number");
      expect(typeof ts.blocked_count).toBe("number");
      expect(typeof ts.completed_count).toBe("number");
    });
  });
});

// ─────────────────────────────────────────────────────────────────
// Unit-level degradation test — no running Postgres required.
//
// Declared last so its env mutation cannot leak into the spawned server
// (the gated suite's beforeAll runs before this describe executes; tests
// within a file run sequentially).
// ─────────────────────────────────────────────────────────────────

describe("computeDynamicTaskSummary — graceful degradation", () => {
  it("returns null when Postgres is unreachable", async () => {
    const saved = {
      PGHOST: process.env.PGHOST,
      PGPORT: process.env.PGPORT,
      PGUSER: process.env.PGUSER,
      PGPASSWORD: process.env.PGPASSWORD,
      PGDATABASE: process.env.PGDATABASE,
    };
    // Point the in-process pg.Pool at a port nothing listens on. The pool
    // singleton in src/db/client.ts resolves connection params from env at
    // connect time, so this must be set before the first query.
    process.env.PGHOST = "127.0.0.1";
    process.env.PGPORT = "1";
    process.env.PGUSER = "nobody";
    process.env.PGPASSWORD = "wrong";
    process.env.PGDATABASE = "does_not_exist";
    try {
      const { computeDynamicTaskSummary } = await import(
        "../tools/task-summary.js"
      );
      const result = await computeDynamicTaskSummary();
      expect(result).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 15_000);
});
