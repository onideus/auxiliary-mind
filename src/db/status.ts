import { queryWithTimeout } from "./client.js";
import { errorText } from "./error-text.js";
import {
  DatabaseNewerError,
  isDatabaseInUse,
  listMigrationFiles,
  MigrationFailedError,
  NoMigrationFilesError,
  unknownMigrations,
} from "./migrate.js";

/**
 * What the server says about its database: in the log at startup and after each
 * later attempt, and in the ready check.
 */

const PG_VARIABLES = ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"];

/**
 * Whether the environment names a database. This only decides how a failure is
 * described: the server tries to connect either way, because a local database
 * on the default address needs no setting.
 */
export function isDatabaseConfigured(env: NodeJS.ProcessEnv): boolean {
  return PG_VARIABLES.some((name) => (env[name] ?? "") !== "");
}

/** Whether an unreachable database is a problem, and not just one that was never set up. */
export function isDatabaseExpected(): boolean {
  return isDatabaseConfigured(process.env) || isDatabaseInUse();
}

/** An SQL error, other than one that refuses the connection itself. */
function databaseAnswered(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  // 08 connection, 28 login, 3D no such database, 53 no room, 57 shutting down
  return typeof code === "string" && /^(?!08|28|3D|53|57)\d[0-9A-Z]{4}$/.test(code);
}

export interface StartupProblem {
  level: "info" | "warn" | "error";
  text: string;
}

export function databaseReadyMessage(migrations: number): string {
  return `[startup] Database ready (${migrations} migrations).`;
}

/** The log line for a failed attempt to bring the database up to date. */
export function describeStartupProblem(err: unknown, configured: boolean): StartupProblem {
  if (err instanceof NoMigrationFilesError) {
    return {
      level: "error",
      text:
        "[startup] No migration files found: this build is incomplete. " +
        "Handoffs work; tasks, notes, artifacts and search may not.",
    };
  }
  if (err instanceof MigrationFailedError) {
    return {
      level: "error",
      text:
        `[startup] Migration ${err.file} failed: ${errorText(err.cause)}. ` +
        "Tools that need it will not work. Trying again in the background.",
    };
  }
  if (!configured && !databaseAnswered(err)) {
    return {
      level: "info",
      text:
        "[startup] No database configured. " +
        "Handoffs work; tasks, notes, artifacts and search need PostgreSQL.",
    };
  }
  return {
    level: "warn",
    text:
      `[startup] Cannot use the database: ${errorText(err)}. ` +
      "Handoffs work; tasks, notes, artifacts and search do not. Trying again in the background.",
  };
}

/** A problem that another attempt by this process cannot solve. */
export function isFinalStartupError(err: unknown): boolean {
  return err instanceof DatabaseNewerError || err instanceof NoMigrationFilesError;
}

const UPGRADING_URL = "https://github.com/onideus/auxiliary-mind/blob/main/docs/upgrading.md";
const MAX_NAMES = 5;

/**
 * Why the server stops on a newer database. "starting": nothing has run yet,
 * but an earlier run may have written to the database before a restart policy
 * started this one, so the message speaks only of this start.
 * "running": the database was reachable only after the server had started, so
 * tools may have written to it before the check.
 */
export function newerDatabaseMessage(
  unknown: string[],
  version: string,
  when: "starting" | "running"
): string {
  const names = unknown.slice(0, MAX_NAMES).join(", ");
  const more = unknown.length > MAX_NAMES ? ` and ${unknown.length - MAX_NAMES} more` : "";
  const goBack = "Run the newer version again, or restore the backup you made before upgrading.";
  return [
    `${when === "starting" ? "Not starting" : "Stopping"}: this database was used by a newer version of Auxiliary Mind.`,
    `It has ${unknown.length} migration(s) that version ${version} does not know: ${names}${more}`,
    ...(when === "starting"
      ? [`This start changed no data. ${goBack}`]
      : [
          "This server was already running. Anything saved since the database came back " +
            `was written by version ${version}; check it before you rely on it.`,
          goBack,
        ]),
    `How to: ${UPGRADING_URL}`,
  ]
    .map((line) => `[startup] ${line}`)
    .join("\n");
}

export type DatabaseState =
  | "ok"
  | "not_configured"
  | "unavailable"
  | "migrations_pending"
  | "newer_than_server";

const STATE_QUERY_TIMEOUT_MS = 2_000;

let running: Promise<DatabaseState> | undefined;

/**
 * The state of the database now. Calls that overlap share one query, so that
 * polling cannot use up the pool; a settled answer is not kept. Never rejects.
 */
export function getDatabaseState(): Promise<DatabaseState> {
  running ??= readDatabaseState().finally(() => {
    running = undefined;
  });
  return running;
}

async function readDatabaseState(): Promise<DatabaseState> {
  let shipped: string[];
  try {
    shipped = (await listMigrationFiles()).files;
  } catch {
    return "unavailable";
  }
  let rows: Array<{ filename: string; read_only: string }>;
  try {
    ({ rows } = await queryWithTimeout<{ filename: string; read_only: string }>(
      "SELECT filename, current_setting('transaction_read_only') AS read_only FROM _migrations",
      STATE_QUERY_TIMEOUT_MS
    ));
  } catch (err) {
    // Whatever answers on the default address may belong to something else, and
    // must not keep a server that only stores handoffs from being ready.
    if (!isDatabaseExpected()) return "not_configured";
    return (err as { code?: unknown } | null)?.code === "42P01" ? "migrations_pending" : "unavailable";
  }
  const recorded = new Set(rows.map((r) => r.filename));
  if (unknownMigrations(recorded, shipped).length > 0) return "newer_than_server";
  // A standby, or a database set to read-only: every save would fail.
  if (rows[0]?.read_only === "on") return "unavailable";
  return shipped.every((name) => recorded.has(name)) ? "ok" : "migrations_pending";
}
