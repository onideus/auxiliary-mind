import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import type { ChildProcess } from "node:child_process";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { runScriptSync, spawnServer, stopServer } from "./helpers/spawn-server.js";
import { listMigrationFiles } from "../db/migrate.js";

/**
 * Integration: what the real server does with its database at startup and
 * after it. Most of it needs Postgres in the same way as the other gated
 * suites; the last block does not.
 */

const TEST_PORT = 3186;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const TEST_DIR = join(process.cwd(), "data", "test-startup");
const PRELOAD = join(TEST_DIR, "preload.mjs");

const PG_DATABASE = "auxmind_test_startup";
/** Does not exist when a server starts; created while it runs. */
const PG_DATABASE_LATE = "auxmind_test_startup_late";
const PG_CONNECTION = {
  host: process.env.PGHOST ?? "localhost",
  port: parseInt(process.env.PGPORT ?? "5432"),
  user: process.env.PGUSER ?? "auxmind",
  password: process.env.PGPASSWORD ?? "test",
};
const PG_ENV = {
  PGHOST: PG_CONNECTION.host,
  PGPORT: String(PG_CONNECTION.port),
  PGUSER: PG_CONNECTION.user,
  PGPASSWORD: PG_CONNECTION.password,
};

const NEWER = "999_from_a_newer_version.sql";
const { files: SHIPPED } = await listMigrationFiles();
const LAST_SHIPPED = SHIPPED[SHIPPED.length - 1];

async function sql<T extends pg.QueryResultRow>(
  database: string,
  text: string,
  params?: unknown[]
): Promise<T[]> {
  const client = new pg.Client({ ...PG_CONNECTION, database });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

async function recreateDatabase(name: string): Promise<void> {
  await sql("postgres", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await sql("postgres", `CREATE DATABASE ${name}`);
}

const pgAvailable = await recreateDatabase(PG_DATABASE).then(
  () => true,
  () => false
);
if (!pgAvailable) {
  console.log("NOTICE: PostgreSQL not available; the database part of the startup suite is SKIPPED");
}

// Loaded into a server before its own code: shortens the waits between
// migration attempts (whole minutes) and logs each of them.
const PRELOAD_SOURCE = `
import pg from "pg";
if (process.env.TEST_PG_DEFAULT_PORT) pg.defaults.port = Number(process.env.TEST_PG_DEFAULT_PORT);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(ms >= 60_000 && ms <= 900_000 && ms % 60_000 === 0)) return realSetTimeout(fn, ms, ...args);
  console.log("[test] next attempt in " + ms);
  return realSetTimeout(fn, 300, ...args);
};
`;
const WITH_PRELOAD = { NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD).href}` };
const ATTEMPTS = /\[test\] next attempt in/g;

interface RunningServer {
  proc: ChildProcess;
  output: () => string;
  /** Resolves with the exit code, also when the process is already gone. */
  exited: Promise<number | null>;
}

const started: RunningServer[] = [];

function start(env: NodeJS.ProcessEnv, cwd?: string): RunningServer {
  const proc = spawnServer(
    {
      ...process.env,
      MCP_PORT: String(TEST_PORT),
      DATA_DIR: join(TEST_DIR, "data"),
      EMBEDDING_URL: "http://127.0.0.1:1",
      ...env,
    },
    cwd
  );
  let output = "";
  proc.stdout?.on("data", (chunk) => (output += chunk));
  proc.stderr?.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
  const server = { proc, output: () => output, exited };
  started.push(server);
  return server;
}

async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}. Server output:\n${started.at(-1)?.output()}`);
}

const isListening = () =>
  fetch(`${BASE_URL}/health`).then(
    (res) => res.ok,
    () => false
  );

async function ready(): Promise<{ http: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE_URL}/health/ready`);
  return { http: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function listTasks(): Promise<Record<string, unknown>> {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_tasks", arguments: {} },
    }),
  });
  const line = (await res.text()).split("\n").find((l) => l.startsWith("data:"));
  const reply = JSON.parse(line!.slice(5)) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(reply.result.content[0].text) as Record<string, unknown>;
}

beforeAll(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
  await mkdir(TEST_DIR, { recursive: true });
  await writeFile(PRELOAD, PRELOAD_SOURCE);
});

afterAll(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

describe.skipIf(!pgAvailable)("a running server and its database", { timeout: 60_000 }, () => {
  let server: RunningServer;

  beforeAll(async () => {
    server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE });
    await until("the server", isListening);
  }, 60_000);
  afterAll(() => stopServer(server?.proc));

  it("logs that the database is ready", () => {
    expect(server.output()).toContain(`[startup] Database ready (${SHIPPED.length} migrations).`);
  });

  it("reports the state of the database at the time of the request", async () => {
    const expectReady = async (http: number, status: string, database: string) => {
      const answer = await ready();
      expect(answer).toEqual({
        http,
        body: { status, writable: true, database, uptime: expect.any(Number) },
      });
    };
    await expectReady(200, "ok", "ok");

    await sql(PG_DATABASE, "DELETE FROM _migrations WHERE filename = $1", [LAST_SHIPPED]);
    await expectReady(503, "degraded", "migrations_pending");

    await sql(PG_DATABASE, "INSERT INTO _migrations (filename) VALUES ($1)", [NEWER]);
    await expectReady(503, "degraded", "newer_than_server");

    await sql(PG_DATABASE, "DELETE FROM _migrations WHERE filename = $1", [NEWER]);
    await sql(PG_DATABASE, "INSERT INTO _migrations (filename) VALUES ($1)", [LAST_SHIPPED]);
    await expectReady(200, "ok", "ok");
  });

  it("is not ready when the data folder is gone", async () => {
    const dataDir = join(TEST_DIR, "data");
    await rm(dataDir, { recursive: true });
    try {
      expect(await ready()).toMatchObject({
        http: 503,
        body: { status: "degraded", writable: false, database: "ok" },
      });
    } finally {
      await mkdir(dataDir, { recursive: true });
    }
  });

  it("answers the ready check while the database keeps it waiting", async () => {
    const lock = new pg.Client({ ...PG_CONNECTION, database: PG_DATABASE });
    await lock.connect();
    try {
      await lock.query("BEGIN; LOCK TABLE _migrations");
      // The limit is 2 seconds; without one there is no answer at all.
      const res = await fetch(`${BASE_URL}/health/ready`, { signal: AbortSignal.timeout(15_000) });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ database: "unavailable" });
    } finally {
      await lock.end();
    }
  });

  it("survives the loss of its pooled connections, with one warning for each", async () => {
    const warnings = () => server.output().match(/\[db\] Lost a database connection: /g)?.length ?? 0;
    // Several at once, so that the pool holds more than one connection.
    await Promise.all(Array.from({ length: 5 }, listTasks));
    const ended = await sql(
      PG_DATABASE,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
    );
    expect(ended.length).toBeGreaterThan(0);

    await until("the warnings", () => warnings() >= ended.length || server.proc.exitCode !== null);
    // Time for a second warning about the same connection to arrive.
    await new Promise((r) => setTimeout(r, 500));
    expect(server.proc.exitCode).toBeNull();
    expect(warnings()).toBe(ended.length);

    const reply = await listTasks();
    expect(reply.error).toBeUndefined();
    expect(reply.tasks).toEqual([]);
  });

  it("does not report ready while the database refuses writes", async () => {
    const setReadOnly = async (value: "on" | "off") => {
      await sql("postgres", `ALTER DATABASE ${PG_DATABASE} SET default_transaction_read_only = ${value}`);
      await sql(
        "postgres",
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1",
        [PG_DATABASE]
      );
    };
    await setReadOnly("on");
    try {
      await until("503", async () => (await ready()).http === 503);
      // The first answer can still be about the ended connections.
      expect((await ready()).body).toMatchObject({ status: "degraded", database: "unavailable" });
    } finally {
      await setReadOnly("off");
    }
    await until("200", async () => (await ready()).http === 200);
  });
});

describe.skipIf(!pgAvailable)("a connection lost inside a transaction", () => {
  it("rejects the transaction and leaves the process and the pool working", () => {
    const result = runScriptSync("src/__tests__/helpers/lose-connection-in-transaction.ts", [], {
      ...process.env,
      ...PG_ENV,
      PGDATABASE: PG_DATABASE,
    });
    expect(result.stderr).toMatch(/^\[db\] Lost a database connection: .+\n$/);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ transaction: "rejected", answer: 42 });
  }, 45_000);
});

describe.skipIf(!pgAvailable)("a migration that fails", { timeout: 60_000 }, () => {
  afterEach(() => stopServer(started.at(-1)?.proc));

  it("is named, is not recorded, and is applied by a later attempt", async () => {
    await recreateDatabase(PG_DATABASE_LATE);
    // 003_entities.sql creates an index of this name.
    await sql(PG_DATABASE_LATE, "CREATE TABLE in_the_way (scope TEXT)");
    await sql(PG_DATABASE_LATE, "CREATE INDEX idx_entities_scope ON in_the_way (scope)");
    const server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE_LATE, ...WITH_PRELOAD });
    await until("the server", isListening);

    expect(server.output()).toContain("[startup] Migration 003_entities.sql failed: ");
    const names = await sql<{ filename: string }>(PG_DATABASE_LATE, "SELECT filename FROM _migrations ORDER BY 1");
    expect(names.map((r) => r.filename)).toEqual(SHIPPED.slice(0, 2));
    expect(await ready()).toMatchObject({ http: 503, body: { database: "migrations_pending" } });
    expect(server.output()).not.toContain("[index-queue] Queued items");

    await sql(PG_DATABASE_LATE, "DROP TABLE in_the_way");
    await until("the migrations", () => server.output().includes("[startup] Database ready ("));
    await until("the index queue check", () => server.output().includes("[index-queue] Queued items"));
    expect(await ready()).toMatchObject({ http: 200, body: { database: "ok" } });
  });
});

describe.skipIf(!pgAvailable)("a database from a newer version", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    // Recorded as a newer version leaves it, and with a shipped migration
    // missing, so that a server that applies before it checks is caught.
    await sql(
      PG_DATABASE,
      "CREATE TABLE IF NOT EXISTS _migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
    );
    await sql(PG_DATABASE, "INSERT INTO _migrations (filename) VALUES ($1)", [NEWER]);
    await sql(PG_DATABASE, "DELETE FROM _migrations WHERE filename = $1", [LAST_SHIPPED]);
  });
  afterEach(() => stopServer(started.at(-1)?.proc));

  const recordedNames = async (database: string) =>
    (await sql<{ filename: string }>(database, "SELECT filename FROM _migrations")).map((r) => r.filename);

  it("stops the start, with a message that says how to go back", async () => {
    const server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE });
    await until("the exit", async () => server.proc.exitCode !== null || (await isListening()));
    expect(await isListening()).toBe(false);
    expect(await server.exited).toBe(1);

    const output = server.output();
    expect(output).toContain("[startup] Not starting:");
    expect(output).toContain("[startup] This start changed no data.");
    expect(output).toContain(NEWER);
    expect(output).toContain("docs/upgrading.md");
    expect(output).not.toMatch(/^\s+at /m);
    // Nothing was applied, reconciled or served.
    expect(output).not.toMatch(/\[migrate\]|\[index-queue\]|running on/);
    const names = await recordedNames(PG_DATABASE);
    expect(names).toContain(NEWER);
    expect(names).not.toContain(LAST_SHIPPED);
  });

  it("stops a running server when the database only becomes reachable later", async () => {
    await sql("postgres", `DROP DATABASE IF EXISTS ${PG_DATABASE_LATE} WITH (FORCE)`);
    const server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE_LATE, ...WITH_PRELOAD });
    await until("the server", isListening);
    expect(server.output()).toContain("[startup] Cannot use the database: ");
    expect((await ready()).body.database).toBe("unavailable");

    // A copy, so that the first attempt that connects finds the records in it.
    await sql("postgres", `CREATE DATABASE ${PG_DATABASE_LATE} TEMPLATE ${PG_DATABASE}`);
    await until("the exit", () => server.proc.exitCode !== null);
    expect(await server.exited).toBe(1);

    const output = server.output();
    expect(output).toContain("[startup] Stopping:");
    expect(output).toContain("[startup] This server was already running.");
    expect(output).not.toContain("changed no data");
    expect(output).toContain("[shutdown] ");
    // No attempt was scheduled after the message.
    expect(output.slice(output.indexOf("[startup] Stopping:"))).not.toMatch(ATTEMPTS);
    expect(await recordedNames(PG_DATABASE_LATE)).not.toContain(LAST_SHIPPED);
  });

  it("stops even while a query hangs", async () => {
    await recreateDatabase(PG_DATABASE_LATE);
    const connect = async () => {
      const client = new pg.Client({ ...PG_CONNECTION, database: PG_DATABASE_LATE });
      client.on("error", () => {});
      await client.connect();
      return client;
    };
    const [migrationsLock, tasksLock] = [await connect(), await connect()];
    try {
      await migrationsLock.query("CREATE TABLE _migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())");
      await migrationsLock.query("INSERT INTO _migrations (filename) VALUES ($1)", [NEWER]);
      await migrationsLock.query("CREATE TABLE tasks (id INT)");
      await migrationsLock.query("BEGIN; LOCK TABLE _migrations");
      await tasksLock.query("BEGIN; LOCK TABLE tasks");

      // Unreachable at the start, then reachable with both tables locked: the
      // next attempt waits until the tool call is waiting too.
      await sql("postgres", `ALTER DATABASE ${PG_DATABASE_LATE} ALLOW_CONNECTIONS false`);
      const server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE_LATE, ...WITH_PRELOAD });
      await until("the server", isListening);
      await sql("postgres", `ALTER DATABASE ${PG_DATABASE_LATE} ALLOW_CONNECTIONS true`);
      listTasks().catch(() => {});
      await until("the hanging query", async () => {
        const waiting = await sql(
          "postgres",
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = $1 AND wait_event_type = 'Lock' AND query ~ 'FROM tasks'`,
          [PG_DATABASE_LATE]
        );
        return waiting.length > 0;
      });
      await migrationsLock.query("COMMIT");

      await until("the exit", () => server.proc.exitCode !== null);
      expect(server.proc.exitCode).toBe(1);
      expect(server.output()).toContain("[startup] Stopping:");
    } finally {
      await Promise.all([migrationsLock.end(), tasksLock.end()]);
    }
  });

  it("does not stop a running server when the late database is an ordinary one", async () => {
    await sql("postgres", `DROP DATABASE IF EXISTS ${PG_DATABASE_LATE} WITH (FORCE)`);
    const server = start({ ...PG_ENV, PGDATABASE: PG_DATABASE_LATE, ...WITH_PRELOAD });
    await until("the server", isListening);
    await sql("postgres", `CREATE DATABASE ${PG_DATABASE_LATE}`);
    await until("the migrations", () => server.output().includes("[startup] Database ready ("));
    expect((await ready()).body).toMatchObject({ status: "ok", database: "ok" });
  });
});

describe("a server without a database", { timeout: 60_000 }, () => {
  /** A copy of the source tree that lacks the migration files. No .env either. */
  const INCOMPLETE = join(TEST_DIR, "incomplete");

  beforeAll(async () => {
    await cp("src", join(INCOMPLETE, "src"), {
      recursive: true,
      filter: (path) => !["__tests__", "migrations"].includes(basename(path)),
    });
    await cp("package.json", join(INCOMPLETE, "package.json"));
  });
  afterEach(() => stopServer(started.at(-1)?.proc));

  it("keeps running on a build without migration files, and does not try again", async () => {
    const server = start({ PGHOST: "127.0.0.1", PGPORT: "1", ...WITH_PRELOAD }, INCOMPLETE);
    await until("the server", isListening);
    await new Promise((r) => setTimeout(r, 1_000));

    expect(server.proc.exitCode).toBeNull();
    expect(server.output().match(/No migration files found/g)).toHaveLength(1);
    expect(server.output()).not.toMatch(ATTEMPTS);
    expect(await ready()).toMatchObject({ http: 503, body: { database: "unavailable" } });
  });

  it("says once that no database is configured, however often it tries again", async () => {
    await cp("src/db/migrations", join(INCOMPLETE, "src", "db", "migrations"), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...WITH_PRELOAD };
    // Never a developer's own database on the default address.
    env.TEST_PG_DEFAULT_PORT = "1";
    for (const name of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]) env[name] = undefined;
    const server = start(env, INCOMPLETE);
    await until("the server", isListening);
    await until("three more attempts", () => (server.output().match(ATTEMPTS)?.length ?? 0) >= 4);

    expect(server.output().match(/\[startup\] No database configured\./g)).toHaveLength(1);
    expect(server.output()).not.toMatch(/Cannot use the database|Migrations failed again/);
    expect(await ready()).toMatchObject({ http: 200, body: { status: "ok", database: "not_configured" } });
  });
});
