/**
 * Run by startup.test.ts in a process of its own: ends the backend of a client
 * that is checked out in withTransaction, between two queries, and prints what
 * happened to the transaction and to a query after it. If the loss ends the
 * process, nothing is printed and the exit code is not 0.
 */
import { withTransaction } from "../../db/changes.js";
import { pool, query } from "../../db/client.js";

let transaction = "committed";
try {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const lost = new Promise((resolve) => client.once("end", resolve));
    await query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
    await lost;
    await client.query("SELECT 1");
  });
} catch {
  transaction = "rejected";
}
const { rows } = await query<{ answer: number }>("SELECT 42 AS answer");
console.log(JSON.stringify({ transaction, answer: rows[0].answer }));
await pool.end();
