import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "./client.js";
import { errorText } from "./error-text.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** The build ships no migration file. Trying again cannot help. */
export class NoMigrationFilesError extends Error {
  constructor() {
    super("no migration files found: this build is incomplete");
    this.name = "NoMigrationFilesError";
  }
}

/** The database records migrations that this build does not ship. */
export class DatabaseNewerError extends Error {
  /** The unknown names, sorted. */
  readonly unknownMigrations: string[];

  constructor(unknownMigrations: string[]) {
    const sorted = [...unknownMigrations].sort();
    super(
      "this database was used by a newer version of Auxiliary Mind; " +
        `it has migrations that this version does not know: ${sorted.join(", ")}`
    );
    this.name = "DatabaseNewerError";
    this.unknownMigrations = sorted;
  }
}

/** Applying one file failed. `cause` is the original error. */
export class MigrationFailedError extends Error {
  readonly file: string;

  constructor(file: string, cause: unknown) {
    super(`migration ${file} failed: ${errorText(cause)}`, { cause });
    this.name = "MigrationFailedError";
    this.file = file;
  }
}

/**
 * The migration files that this build ships, sorted by name. Throws
 * NoMigrationFilesError when there is no folder, or no .sql file in it.
 */
export async function listMigrationFiles(): Promise<{ dir: string; files: string[] }> {
  // In compiled output, migrations dir is at dist/db/migrations
  // but SQL files aren't copied by tsc. We need to resolve from source.
  // Strategy: check compiled location first, fall back to src location.
  const candidates = [
    join(__dirname, "migrations"),
    join(__dirname, "..", "..", "src", "db", "migrations"),
  ];
  for (const dir of candidates) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const files = names.filter((f) => f.endsWith(".sql")).sort();
    if (files.length === 0) break;
    return { dir, files };
  }
  throw new NoMigrationFilesError();
}

/** Recorded names that are not among the shipped files. */
export function unknownMigrations(recorded: Iterable<string>, shipped: string[]): string[] {
  const known = new Set(shipped);
  return [...recorded].filter((name) => !known.has(name));
}

let databaseInUse = false;

/**
 * Whether this process has found a database that is its own: the tracking table
 * is there and holds nothing unknown. True for the rest of the process.
 */
export function isDatabaseInUse(): boolean {
  return databaseInUse;
}

/**
 * Apply the migrations that the database does not have yet, and return how
 * many this build ships. A database with a migration that this build does not
 * know is refused before anything is applied.
 */
export async function runMigrations(): Promise<number> {
  const { dir, files } = await listMigrationFiles();

  // Create migrations tracking table
  await query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  // Check which migrations have already been applied
  const applied = await query<{ filename: string }>(
    "SELECT filename FROM _migrations"
  );
  const appliedSet = new Set(applied.rows.map((r) => r.filename));

  const unknown = unknownMigrations(appliedSet, files);
  if (unknown.length > 0) throw new DatabaseNewerError(unknown);
  databaseInUse = true;

  for (const file of files) {
    if (appliedSet.has(file)) {
      console.log(`[migrate] Already applied: ${file}`);
      continue;
    }

    try {
      const sql = await readFile(join(dir, file), "utf-8");
      console.log(`[migrate] Applying: ${file}`);
      await query(sql);
      await query("INSERT INTO _migrations (filename) VALUES ($1)", [file]);
    } catch (err) {
      throw new MigrationFailedError(file, err);
    }
    console.log(`[migrate] Applied: ${file}`);
  }

  console.log("[migrate] All migrations complete");
  return files.length;
}
