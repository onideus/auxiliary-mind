import pg from "pg";
import { errorText } from "./error-text.js";

const { Pool } = pg;

export const pool = new Pool({
  max: 5,
  connectionTimeoutMillis: 3_000, // fail fast when Postgres is unavailable
});

// pg reports a lost connection as an "error" event, and an "error" event
// without a listener ends the process. The pool listens only while a client is
// idle, so each client needs a listener of its own for the time it is checked
// out. One loss can raise several events; only the first is logged.
pool.on("connect", (client) => {
  let reported = false;
  client.on("error", (err) => {
    if (reported) return;
    reported = true;
    console.warn(`[db] Lost a database connection: ${errorText(err)}`);
  });
});
// The pool repeats the error of an idle client, which is logged above. Without
// this listener the repeat would end the process.
pool.on("error", () => {});

export async function query<T extends pg.QueryResultRow = Record<string, unknown>>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params);
}

/** Like query(), but fails when the answer takes longer than `timeoutMs`. */
export async function queryWithTimeout<T extends pg.QueryResultRow = Record<string, unknown>>(
  text: string,
  timeoutMs: number
): Promise<pg.QueryResult<T>> {
  // pg honours query_timeout per query; @types/pg declares it only for the client.
  const request: pg.QueryConfig & { query_timeout: number } = { text, query_timeout: timeoutMs };
  return pool.query<T>(request);
}

export async function getClient(): Promise<pg.PoolClient> {
  return pool.connect();
}
