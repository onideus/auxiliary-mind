import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Unit level: how the server names a database problem in the log and in the
 * ready check. The database client is mocked; no Postgres needed. The same
 * states on a running server are covered by startup.test.ts.
 */

type Rows = { rows: Array<{ filename: string; read_only: string }> };

const { queryWithTimeout } = vi.hoisted(() => ({
  queryWithTimeout: vi.fn<(text: string, timeoutMs: number) => Promise<Rows>>(),
}));

vi.mock("../db/client.js", () => ({
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  queryWithTimeout,
}));

import {
  DatabaseNewerError,
  listMigrationFiles,
  MigrationFailedError,
  NoMigrationFilesError,
} from "../db/migrate.js";
import {
  databaseReadyMessage,
  describeStartupProblem,
  getDatabaseState,
  isDatabaseConfigured,
  isFinalStartupError,
  newerDatabaseMessage,
} from "../db/status.js";

const { files: SHIPPED } = await listMigrationFiles();

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });
const recorded = (names: string[], read_only = "off"): Rows => ({
  rows: names.map((filename) => ({ filename, read_only })),
});

describe("isDatabaseConfigured", () => {
  it.each(["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"])("is true when %s is set", (name) => {
    expect(isDatabaseConfigured({ [name]: "x" })).toBe(true);
  });

  it("is false when none is set, or only to an empty value", () => {
    expect(isDatabaseConfigured({})).toBe(false);
    expect(isDatabaseConfigured({ PGHOST: "", PGPASSWORD: "", POSTGRES_DB: "x" })).toBe(false);
  });
});

describe("startup log lines", () => {
  it("says that the database is ready", () => {
    expect(databaseReadyMessage(14)).toBe("[startup] Database ready (14 migrations).");
  });

  it("says once and calmly that no database is configured", () => {
    expect(describeStartupProblem(withCode("connect refused", "ECONNREFUSED"), false)).toEqual({
      level: "info",
      text: "[startup] No database configured. Handoffs work; tasks, notes, artifacts and search need PostgreSQL.",
    });
  });

  it.each([
    ["refused", withCode("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED"), "connect ECONNREFUSED 127.0.0.1:1"],
    ["refused, with an empty message", withCode("", "ECONNREFUSED"), "ECONNREFUSED"],
    ["wrong password", withCode("password authentication failed", "28P01"), "password authentication failed"],
    ["no such database", withCode('database "x" does not exist', "3D000"), 'database "x" does not exist'],
  ])("warns when a configured database cannot be used: %s", (_case, err, reason) => {
    expect(describeStartupProblem(err, true)).toEqual({
      level: "warn",
      text:
        `[startup] Cannot use the database: ${reason}. Handoffs work; tasks, notes, artifacts ` +
        "and search do not. Trying again in the background.",
    });
  });

  it.each(["08006", "28P01", "3D000", "53300", "57P03"])(
    "counts a refused connection (%s) as no database when none is configured",
    (code) => {
      expect(describeStartupProblem(withCode("refused", code), false).level).toBe("info");
    }
  );

  it("does not say that nothing is configured when a database on the default address answered", () => {
    const problem = describeStartupProblem(withCode("permission denied for schema public", "42501"), false);
    expect(problem.level).toBe("warn");
    expect(problem.text).toContain("Cannot use the database: permission denied for schema public.");
  });

  it.each([true, false])("names the migration that failed (configured: %s)", (configured) => {
    const err = new MigrationFailedError("014_example.sql", withCode("", "42P07"));
    expect(describeStartupProblem(err, configured)).toEqual({
      level: "error",
      text:
        "[startup] Migration 014_example.sql failed: 42P07. Tools that need it will not work. " +
        "Trying again in the background.",
    });
  });

  it.each([true, false])("says that the build is incomplete, without a promise to try again (configured: %s)", (configured) => {
    expect(describeStartupProblem(new NoMigrationFilesError(), configured)).toEqual({
      level: "error",
      text:
        "[startup] No migration files found: this build is incomplete. " +
        "Handoffs work; tasks, notes, artifacts and search may not.",
    });
  });
});

describe("isFinalStartupError", () => {
  it("is true only for what another attempt cannot solve", () => {
    expect(isFinalStartupError(new DatabaseNewerError(["999_x.sql"]))).toBe(true);
    expect(isFinalStartupError(new NoMigrationFilesError())).toBe(true);
    expect(isFinalStartupError(new MigrationFailedError("014_example.sql", new Error("x")))).toBe(false);
    expect(isFinalStartupError(withCode("connect refused", "ECONNREFUSED"))).toBe(false);
  });
});

describe("newerDatabaseMessage", () => {
  const seven = ["1.sql", "2.sql", "3.sql", "4.sql", "5.sql", "6.sql", "7.sql"];
  const HOW_TO = "[startup] How to: https://github.com/onideus/auxiliary-mind/blob/main/docs/upgrading.md";

  it("says at startup only that this start changed no data", () => {
    expect(newerDatabaseMessage(["014_example.sql"], "1.0.0", "starting").split("\n")).toEqual([
      "[startup] Not starting: this database was used by a newer version of Auxiliary Mind.",
      "[startup] It has 1 migration(s) that version 1.0.0 does not know: 014_example.sql",
      "[startup] This start changed no data. Run the newer version again, or restore the backup you made before upgrading.",
      HOW_TO,
    ]);
  });

  it("says on a running server that it may have written to the database", () => {
    expect(newerDatabaseMessage(["014_example.sql"], "1.0.0", "running").split("\n")).toEqual([
      "[startup] Stopping: this database was used by a newer version of Auxiliary Mind.",
      "[startup] It has 1 migration(s) that version 1.0.0 does not know: 014_example.sql",
      "[startup] This server was already running. Anything saved since the database came back was written by version 1.0.0; check it before you rely on it.",
      "[startup] Run the newer version again, or restore the backup you made before upgrading.",
      HOW_TO,
    ]);
  });

  it.each(["starting", "running"] as const)("names five of seven migrations (%s)", (when) => {
    expect(newerDatabaseMessage(seven, "1.0.0", when)).toContain(
      "It has 7 migration(s) that version 1.0.0 does not know: 1.sql, 2.sql, 3.sql, 4.sql, 5.sql and 2 more\n"
    );
  });
});

describe("getDatabaseState", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    queryWithTimeout.mockReset();
    for (const name of ["PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]) delete process.env[name];
    process.env.PGHOST = "db.example";
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  const UNKNOWN = "999_from_a_newer_version.sql";

  it.each([
    ["ok", SHIPPED],
    ["migrations_pending", SHIPPED.slice(0, -1)],
    ["migrations_pending", []],
    ["newer_than_server", [...SHIPPED, UNKNOWN]],
    ["newer_than_server", [...SHIPPED.slice(0, -1), UNKNOWN]],
  ])("is %s for the recorded migrations (case %#)", async (state, names) => {
    queryWithTimeout.mockResolvedValue(recorded(names));
    expect(await getDatabaseState()).toBe(state);
  });

  it("is migrations_pending when the _migrations table does not exist", async () => {
    queryWithTimeout.mockRejectedValue(withCode('relation "_migrations" does not exist', "42P01"));
    expect(await getDatabaseState()).toBe("migrations_pending");
  });

  it("is unavailable when a configured database cannot be reached or does not answer", async () => {
    queryWithTimeout.mockRejectedValueOnce(withCode("", "ECONNREFUSED"));
    expect(await getDatabaseState()).toBe("unavailable");
    queryWithTimeout.mockRejectedValueOnce(new Error("Query read timeout"));
    expect(await getDatabaseState()).toBe("unavailable");
  });

  it("is unavailable when the database refuses writes, and newer_than_server if that applies too", async () => {
    queryWithTimeout.mockResolvedValueOnce(recorded(SHIPPED, "on"));
    expect(await getDatabaseState()).toBe("unavailable");
    queryWithTimeout.mockResolvedValueOnce(recorded([...SHIPPED, UNKNOWN], "on"));
    expect(await getDatabaseState()).toBe("newer_than_server");
  });

  // The last three: a Postgres on the default address that belongs to something else.
  it.each(["ECONNREFUSED", "42P01", "42501", "42703"])(
    "is not_configured when nothing is configured and no database was ever used (%s)",
    async (code) => {
      delete process.env.PGHOST;
      queryWithTimeout.mockRejectedValueOnce(withCode("", code));
      expect(await getDatabaseState()).toBe("not_configured");
    }
  );

  it.each([
    ["ECONNREFUSED", "unavailable"],
    ["42P01", "migrations_pending"],
  ])("does not call a database unconfigured that this process has used (%s)", async (code, state) => {
    delete process.env.PGHOST;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.resetModules();
    // Fresh modules: the use is remembered for the life of the process.
    const { runMigrations } = await import("../db/migrate.js");
    const status = await import("../db/status.js");
    expect(status.isDatabaseExpected()).toBe(false);
    await runMigrations();
    expect(status.isDatabaseExpected()).toBe(true);
    queryWithTimeout.mockRejectedValueOnce(withCode("", code));
    expect(await status.getDatabaseState()).toBe(state);
    vi.restoreAllMocks();
  });

  it("runs one query with a time limit for calls that overlap, and a new one afterwards", async () => {
    let answer!: (rows: Rows) => void;
    queryWithTimeout.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const both = Promise.all([getDatabaseState(), getDatabaseState()]);
    await vi.waitFor(() => expect(queryWithTimeout).toHaveBeenCalled());
    answer(recorded(SHIPPED));
    expect(await both).toEqual(["ok", "ok"]);
    expect(queryWithTimeout).toHaveBeenCalledTimes(1);
    expect(queryWithTimeout).toHaveBeenCalledWith(expect.any(String), 2_000);

    queryWithTimeout.mockResolvedValueOnce(recorded([]));
    expect(await getDatabaseState()).toBe("migrations_pending");
    expect(queryWithTimeout).toHaveBeenCalledTimes(2);
  });
});
