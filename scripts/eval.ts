#!/usr/bin/env tsx
/**
 * eval — measure how well the search tools find what they should.
 *
 * Talks to a real server over /mcp and scores its replies against a set of
 * questions with known answers. How to run it, what the metrics mean and the
 * rules for changing the set or the baseline are in eval/README.md.
 *
 *   npm run eval                                         synthetic set
 *   npm run eval -- --mode keyword --compare eval/baseline.keyword.json
 *   npm run eval -- --mode wiring --compare eval/baseline.wiring.json
 *   npm run eval -- --set local --url http://localhost:3100/mcp
 *
 * Synthetic set: runs against a server and a database made for this run and
 * removed afterwards. Local set: only calls the search tools of the server at
 * --url; nothing from the set or a reply is printed or written to the report.
 *
 * Exit codes: 0 measured, 1 a drop against --compare, 2 could not measure or clean up.
 *
 * Nothing from src/ is imported except the spawn helper, so this survives a
 * rewrite of search. Tool names and reply shapes live in eval/adapter.ts.
 */

import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import dotenv from "dotenv";
import pg from "pg";

import { spawnServer, stopServer, TSX_CLI } from "../src/__tests__/helpers/spawn-server.js";
import {
  chooseTools,
  printableCode,
  searchKeyword,
  searchMain,
  UnmeasuredError,
  type SearchTools,
} from "./eval/adapter.js";
import {
  COLUMNS,
  findDrops,
  incomparable,
  METRICS,
  REPORT_FORMAT,
  scoreCase,
  totalScores,
  type CaseReport,
  type CaseScore,
  type EvalCase,
  type Report,
} from "./eval/score.js";
import { STAND_IN_DIMENSIONS, startStandIn, type StandIn } from "./eval/stand-in.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SYNTHETIC_SET = join(ROOT, "eval", "golden.synthetic.json");
const LOCAL_SET = join("data", "eval", "golden.json");

const USAGE = `Usage: npm run eval -- [--mode keyword|wiring|full] [--out <file>] [--compare <report>]
       npm run eval -- --set local --url <server>/mcp [--out <file>] [--compare <report>]`;

// ── Arguments ────────────────────────────────────────────────────

interface Options {
  set: "synthetic" | "local";
  mode: "keyword" | "wiring" | "full" | "live";
  url?: string;
  out?: string;
  compare?: string;
}

function usageError(message: string): UnmeasuredError {
  return new UnmeasuredError(`${message}\n${USAGE}`);
}

function parseOptions(argv: string[]): Options {
  let values: { set?: string; mode?: string; url?: string; out?: string; compare?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        set: { type: "string" },
        mode: { type: "string" },
        url: { type: "string" },
        out: { type: "string" },
        compare: { type: "string" },
      },
    }));
  } catch (err) {
    throw usageError((err as Error).message);
  }
  const { set = "synthetic", mode, url, out, compare } = values;

  if (set === "local") {
    if (mode !== undefined) throw usageError("--set local takes no --mode: the server at --url decides");
    if (url === undefined || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      throw usageError("--set local needs --url with the http(s) address of a server's /mcp");
    }
    return { set, mode: "live", url, out, compare };
  }
  if (set !== "synthetic") throw usageError("--set must be synthetic or local");
  if (url !== undefined) throw usageError("--url only goes with --set local: the synthetic set starts its own server");
  if (mode !== undefined && mode !== "keyword" && mode !== "wiring" && mode !== "full") {
    throw usageError("--mode must be keyword, wiring or full");
  }
  if (mode === "full" && !process.env.EMBEDDING_URL) throw usageError("--mode full needs EMBEDDING_URL");
  return { set, mode: mode ?? (process.env.EMBEDDING_URL ? "full" : "keyword"), out, compare };
}

// ── The sets ─────────────────────────────────────────────────────

interface Doc {
  key: string;
  type: "note" | "task" | "artifact" | "handoff";
  title: string;
  text: string;
  scope: string;
  superseded_by?: string;
  valid_until?: string;
  /** Handoffs only. */
  content?: Record<string, unknown>;
}

interface GoldenSet {
  sha256: string;
  cases: EvalCase[];
  docs: Doc[];
  aliases: Record<string, string>;
}

const CREATED_AT = "2026-01-05T09:00:00.000Z";

/** A UUID that depends only on the record's key. */
function docUuid(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A handoff's id is its file name. */
function docId(doc: Doc): string {
  const uuid = docUuid(doc.key);
  return doc.type === "handoff" ? `${CREATED_AT.replace(/[:.]/g, "-")}-${uuid.slice(0, 8)}.json` : uuid;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function loadSynthetic(): GoldenSet {
  const bytes = readFileSync(SYNTHETIC_SET);
  const parsed = JSON.parse(bytes.toString("utf8")) as {
    aliases: Record<string, string>;
    docs: Doc[];
    cases: Array<Omit<EvalCase, "forbid"> & { forbid?: string[] }>;
  };
  const refs = new Map(parsed.docs.map((doc) => [doc.key, `${doc.type}:${docId(doc)}`]));
  const toRef = (key: string): string => {
    const ref = refs.get(key);
    if (!ref) throw new UnmeasuredError(`the synthetic set names an unknown record: ${key}`);
    return ref;
  };
  return {
    sha256: sha256(bytes),
    docs: parsed.docs,
    aliases: parsed.aliases,
    cases: parsed.cases.map((testCase) => ({
      ...testCase,
      expect: testCase.expect.map(toRef),
      forbid: (testCase.forbid ?? []).map(toRef),
    })),
  };
}

const LOCAL_FIELDS = new Set(["id", "query", "expect", "forbid", "answer", "scope"]);
const LOCAL_REF =
  /^(handoff:\S+|(note|task|artifact):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Read an owner's own set. It holds private text, so no error message may quote it. */
function loadLocal(): GoldenSet {
  let bytes: Buffer;
  try {
    bytes = readFileSync(LOCAL_SET);
  } catch {
    throw new UnmeasuredError(`cannot read ${LOCAL_SET} (see eval/README.md for its format)`);
  }
  let parsed: { cases?: unknown } | null;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    // JSON.parse quotes the text around the error.
    throw new UnmeasuredError(`${LOCAL_SET} is not valid JSON`);
  }
  const listed = parsed?.cases;
  if (!Array.isArray(listed) || listed.length === 0) throw new UnmeasuredError(`${LOCAL_SET} has no "cases" list`);

  const seen = new Set<string>();
  const cases = listed.map((entry: unknown, i): EvalCase => {
    const bad = (what: string) => new UnmeasuredError(`${LOCAL_SET}, case number ${i + 1}: ${what}`);
    if (typeof entry !== "object" || entry === null) throw bad("is not an object");
    if (Object.keys(entry).some((field) => !LOCAL_FIELDS.has(field))) {
      throw bad(`has a field other than ${[...LOCAL_FIELDS].join(", ")}`);
    }
    const { id, query, expect, forbid = [], answer, scope } = entry as Record<string, unknown>;
    const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
    const isRefs = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((ref) => typeof ref === "string" && LOCAL_REF.test(ref));

    // The id is printed and written to the report, so it must not be able to say anything.
    if (typeof id !== "string" || !/^q\d+$/.test(id)) throw bad("the id must be q and a number, such as q1");
    if (seen.has(id)) throw bad("the id is used twice");
    seen.add(id);
    if (!isText(query)) throw bad("needs a query");
    if (!isRefs(expect) || !isRefs(forbid)) {
      throw bad('expect and forbid are lists of "note:<uuid>", "task:<uuid>", "artifact:<uuid>" or "handoff:<file name>"');
    }
    if (answer !== undefined && (!isText(answer) || expect.length === 0)) {
      throw bad("an answer must be a text, and needs an expected record");
    }
    if (scope !== undefined && !isText(scope)) throw bad("the scope must be a text");
    return { id, kind: "local", query, expect, forbid, answer, scope };
  });
  return { sha256: sha256(bytes), cases, docs: [], aliases: {} };
}

function loadBaseline(path: string): Report {
  let report: Report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new UnmeasuredError("the file given to --compare is missing or is not JSON");
  }
  if (typeof report?.format !== "number" || !Array.isArray(report.cases) || !report.totals) {
    throw new UnmeasuredError("the file given to --compare is not a report of this command");
  }
  return report;
}

// ── Clean-up ─────────────────────────────────────────────────────

const cleanUpSteps: Array<() => Promise<unknown>> = [];
let cleaning: Promise<void> | undefined;
let leftBehind = false;

/** Register before starting the thing to be removed. Throws once clean-up has begun. */
function onCleanUp(step: () => Promise<unknown>): void {
  if (cleaning) throw new UnmeasuredError("interrupted");
  cleanUpSteps.push(step);
}

/** Undo everything, last step first. Runs once, however often it is called. */
function cleanUp(): Promise<void> {
  cleaning ??= (async () => {
    for (const step of cleanUpSteps.reverse()) {
      try {
        await step();
      } catch (err) {
        leftBehind = true;
        console.error(`[eval] clean-up: ${(err as Error).message}`);
      }
    }
  })();
  return cleaning;
}

// ── The throwaway server ─────────────────────────────────────────

interface Sandbox {
  dir: string;
  database: string;
  port: number;
  mode: Options["mode"];
  /** Replaces the embedding server of the caller's environment. */
  embeddingUrl?: string;
}

/**
 * The whole environment of the throwaway server (and of reindex). Built from a
 * short list so that nothing else on this machine can change the result. A
 * server setting that search needs, such as one that turns on an optional tool
 * group, goes here.
 */
function serverEnv({ dir, database, port, mode, embeddingUrl }: Sandbox): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot"];
  const prefixes = mode === "full" ? /^(PG|EMBEDDING_|RERANKER_|ENTITY_GRAPH_)/ : /^PG/;
  const passed = Object.entries(process.env).filter(([name]) => names.includes(name) || prefixes.test(name));
  return {
    ...Object.fromEntries(passed),
    ...(embeddingUrl ? { EMBEDDING_URL: embeddingUrl } : {}),
    ...(mode === "wiring" ? { EMBEDDING_DIMENSIONS: String(STAND_IN_DIMENSIONS) } : {}),
    PGDATABASE: database,
    MCP_PORT: String(port),
    DATA_DIR: dir,
    SEARCH_ALIAS_PATH: join(dir, "search-aliases.json"),
    LEGACY_TOOL_NAMES: "false",
    // Neither file exists: the checkout's own .env and entity seed stay out.
    DOTENV_PATH: join(dir, "no.env"),
    ENTITY_SEED_PATH: join(dir, "no-entities.json"),
  };
}

async function withDatabase<T>(database: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ database, connectionTimeoutMillis: 5_000 });
  client.on("error", () => {}); // A lost connection also rejects the running query.
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Run a statement that needs a connection to some other, existing database. */
async function runAsAdmin(sql: string): Promise<void> {
  const run = (client: pg.Client) => client.query(sql);
  try {
    await withDatabase(process.env.PGDATABASE || "postgres", run);
  } catch (err) {
    const missing = (err as { code?: string }).code === "3D000";
    if (!missing) throw err;
    await withDatabase("postgres", run);
  }
}

async function createDatabase(): Promise<string> {
  const database = `auxmind_eval_${process.pid}_${randomBytes(4).toString("hex")}`;
  let creating: Promise<void> | undefined;
  onCleanUp(async () => {
    // An interrupt can arrive while CREATE DATABASE is still running.
    const created = await creating?.then(
      () => true,
      (err: { code?: string }) => (err.code === "42P04" ? "taken" : false)
    );
    if (created === "taken") return; // Another database has the name: not ours to drop.
    await runAsAdmin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch((err: Error) => {
      if (created) throw new Error(`could not drop the database ${database}: ${err.message}`);
    });
  });
  creating = runAsAdmin(`CREATE DATABASE ${database}`);
  try {
    await creating;
  } catch (err) {
    throw new UnmeasuredError(
      `cannot create a database on the Postgres server that the PG* variables name: ${(err as Error).message || (err as { code?: string }).code}`
    );
  }
  // A connection pooler can open one fixed database whatever name it is asked for.
  // Then the server would migrate that database, and the records would go into it.
  const reached = await withDatabase(database, async (client) => {
    const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
    return rows[0]?.name;
  });
  if (reached !== database) {
    throw new UnmeasuredError(
      "the PG* variables lead to a proxy that opens another database than the one asked for; connect to Postgres directly"
    );
  }
  return database;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** Keep the end of a process's error output, to show when it fails. */
function keepErrors(child: ChildProcess): () => string {
  let tail = "";
  child.stderr?.on("data", (chunk) => {
    tail = (tail + String(chunk)).slice(-2_000);
  });
  return () => (tail ? `\n${tail.trim()}` : "");
}

const hasExited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

async function startServer(env: NodeJS.ProcessEnv): Promise<string> {
  let server: ChildProcess | undefined;
  onCleanUp(() => stopServer(server));
  server = spawnServer(env);
  const errors = keepErrors(server);
  const base = `http://127.0.0.1:${env.MCP_PORT}`;
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; ) {
    if (hasExited(server)) break;
    const healthy = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) }).then(
      (res) => res.ok,
      () => false
    );
    if (healthy) return `${base}/mcp`;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new UnmeasuredError(`the server did not start${errors()}`);
}

/** The server has run its migrations by now; it only warns when they fail, and then this fails. */
async function insertRecords(database: string, docs: Doc[]): Promise<void> {
  await withDatabase(database, async (client) => {
    await client.query("BEGIN");
    // A superseded note comes before the note that replaces it.
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    for (const doc of docs) {
      const id = docUuid(doc.key);
      if (doc.type === "note") {
        const successor = doc.superseded_by ? docUuid(doc.superseded_by) : null;
        await client.query(
          `INSERT INTO notes (id, title, content, scope, status, superseded_by, superseded_at, valid_until, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            id,
            doc.title,
            doc.text,
            doc.scope,
            successor ? "superseded" : "active",
            successor,
            successor ? CREATED_AT : null,
            doc.valid_until ?? null,
            CREATED_AT,
          ]
        );
      } else if (doc.type === "task") {
        await client.query("INSERT INTO tasks (id, title, context, scope, created_at) VALUES ($1, $2, $3, $4, $5)", [
          id,
          doc.title,
          doc.text,
          doc.scope,
          CREATED_AT,
        ]);
      } else if (doc.type === "artifact") {
        await client.query(
          "INSERT INTO artifacts (id, title, artifact_type, content, scope, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
          [id, doc.title, "research", doc.text, doc.scope, CREATED_AT]
        );
      }
    }
    await client.query("COMMIT");
  }).catch((err: Error) => {
    throw new UnmeasuredError(`cannot insert the records: ${err.message}`);
  });
}

/** Fill the semantic index through the operator script, as a deployment does. */
async function reindex(env: NodeJS.ProcessEnv): Promise<void> {
  let child: ChildProcess | undefined;
  onCleanUp(() => stopServer(child));
  const args = ["scripts/reindex.ts", "--types", "note,task,artifact,handoff", "--include-handoffs"];
  child = spawn(process.execPath, [TSX_CLI, ...args], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
  const errors = keepErrors(child);
  const code = await new Promise((resolve) => {
    child?.once("error", resolve);
    child?.once("close", resolve);
  });
  if (code !== 0) throw new UnmeasuredError(`reindex failed; is the embedding server running?${errors()}`);
}

/** Start a server that holds exactly the records of the set. Returns its /mcp address. */
async function startSandbox(set: GoldenSet, mode: Options["mode"]): Promise<string> {
  const database = await createDatabase();

  let dir: string | undefined;
  onCleanUp(async () => dir && rmSync(dir, { recursive: true, force: true }));
  dir = mkdtempSync(join(tmpdir(), "auxmind-eval-"));
  mkdirSync(join(dir, "handoffs"));
  writeFileSync(join(dir, "search-aliases.json"), JSON.stringify(set.aliases));
  for (const doc of set.docs.filter(({ type }) => type === "handoff")) {
    writeFileSync(join(dir, "handoffs", docId(doc)), JSON.stringify({ stored_at: CREATED_AT, ...doc.content }));
  }

  // Nothing listens on port 1, so keyword mode never uses an embedding server that happens to run.
  let embeddingUrl = mode === "keyword" ? "http://127.0.0.1:1" : undefined;
  if (mode === "wiring") {
    let standIn: StandIn | undefined;
    onCleanUp(async () => standIn?.close());
    standIn = await startStandIn();
    embeddingUrl = standIn.url;
  }

  const env = serverEnv({ dir, database, port: await freePort(), mode, embeddingUrl });
  const url = await startServer(env);
  await insertRecords(database, set.docs);
  if (mode !== "keyword") await reindex(env);
  return url;
}

// ── Measuring ────────────────────────────────────────────────────

async function measure(url: string, cases: EvalCase[], mode: Options["mode"]) {
  const token = mode === "live" ? process.env.EVAL_BEARER_TOKEN : undefined;
  const client = new Client({ name: "auxmind-eval", version: "1.0.0" });
  try {
    let tools: SearchTools;
    try {
      const requestInit = token ? { headers: { Authorization: `Bearer ${token}` } } : {};
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit }));
      tools = chooseTools((await client.listTools()).tools);
    } catch (err) {
      if (err instanceof UnmeasuredError) throw err;
      const { code, cause } = err as { code?: unknown; cause?: { code?: unknown } };
      throw new UnmeasuredError(`cannot list the tools of the server (${printableCode(code ?? cause?.code)})`);
    }

    let mainAvailable = true;
    const reports: CaseReport[] = [];
    for (const testCase of cases) {
      let main: CaseScore | null = null;
      if (mainAvailable) {
        const found = await searchMain(client, tools, testCase);
        if (found) {
          main = scoreCase(testCase, [found]);
        } else if (mode === "full" || mode === "wiring" || reports.length > 0) {
          throw new UnmeasuredError(`${tools.main.name} is unavailable: the server cannot reach its embedding server`);
        } else {
          mainAvailable = false;
        }
      }
      const keyword =
        tools.keyword.length > 0 ? scoreCase(testCase, await searchKeyword(client, tools, testCase)) : null;
      reports.push({ id: testCase.id, kind: testCase.kind, main, keyword });
    }
    if (!mainAvailable && tools.keyword.length === 0) throw new UnmeasuredError("no search tool is available");
    return { tools, reports };
  } finally {
    await client.close().catch(() => {});
  }
}

function embeddingModel(mode: Options["mode"]): string | null {
  if (mode === "wiring") return "stand-in";
  return mode === "full" ? process.env.EMBEDDING_MODEL || "server default" : null;
}

function buildReport(options: Options, set: GoldenSet, { tools, reports }: Awaited<ReturnType<typeof measure>>): Report {
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const total = (column: (typeof COLUMNS)[number]) => {
    const scores = reports.map((report) => report[column]).filter((score) => score !== null);
    return scores.length > 0 ? totalScores(scores) : null;
  };
  return {
    format: REPORT_FORMAT,
    set: options.set,
    set_sha256: set.sha256,
    mode: options.mode,
    commit: git.status === 0 ? git.stdout.trim() : null,
    measured_at: new Date().toISOString(),
    tools: { main: tools.main.name, keyword: tools.keyword.map(({ name }) => name) },
    embedding_model: embeddingModel(options.mode),
    totals: { main: total("main"), keyword: total("keyword") },
    cases: reports,
  };
}

// ── Printing ─────────────────────────────────────────────────────

function describeScore(score: CaseScore | null): string {
  if (!score) return "-";
  const parts: string[] = [];
  if (score.ranks.length > 0) parts.push(`rank ${score.ranks.map((rank) => rank ?? "none").join(",")}`);
  if (score.no_record !== null) parts.push(score.no_record ? "nothing returned" : "RETURNED SOMETHING");
  if (score.clean === false) parts.push("FORBIDDEN RECORD SHOWN");
  if (score.answer_shown === false) parts.push("ANSWER NOT SHOWN");
  return parts.join(", ");
}

function printReport({ set, mode, tools, totals, cases }: Report): void {
  const row = (label: string, main: string, keyword: string) =>
    console.log(`${label.padEnd(32)}${main.padEnd(40)}${keyword}`.trimEnd());
  const total = (value: number | null) => (value === null ? "-" : value.toFixed(4));

  console.log(`set ${set}, mode ${mode}, ${cases.length} cases`);
  console.log(`main: ${tools.main}`);
  console.log(`keyword: ${tools.keyword.join(", ") || "no tool"}\n`);
  row("", "main", "keyword");
  for (const metric of METRICS) {
    const [main, keyword] = COLUMNS.map((column) => {
      const scores = totals[column];
      return scores ? total(scores[metric]) : "unavailable";
    });
    row(metric, main, keyword);
  }
  console.log("");
  for (const { id, kind, main, keyword } of cases) {
    row(`${id} (${kind})`, describeScore(main), describeScore(keyword));
  }
}

// ── Main ─────────────────────────────────────────────────────────

async function run(options: Options): Promise<number> {
  const set = options.set === "local" ? loadLocal() : loadSynthetic();
  const baseline = options.compare === undefined ? null : loadBaseline(options.compare);
  if (baseline) {
    const reason = incomparable(baseline, {
      format: REPORT_FORMAT,
      set: options.set,
      mode: options.mode,
      set_sha256: set.sha256,
    });
    if (reason) throw new UnmeasuredError(`cannot compare: ${reason}`);
  }

  const url = options.url ?? (await startSandbox(set, options.mode));
  const report = buildReport(options, set, await measure(url, set.cases, options.mode));
  printReport(report);
  if (options.out !== undefined) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!baseline) return 0;

  if (baseline.embedding_model !== report.embedding_model) {
    console.log("\nnote: the baseline was measured with a different embedding model");
  }
  const drops = findDrops(baseline, report);
  console.log(drops.length === 0 ? "\nno drop" : `\nDROP\n${drops.map((drop) => `  ${drop}`).join("\n")}`);
  return drops.length === 0 ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  let local = false;
  try {
    dotenv.config({ quiet: true });
    const options = parseOptions(argv);
    local = options.set === "local";
    return await run(options);
  } catch (err) {
    // After an interrupt every open call fails; that is not worth a message.
    if (!cleaning) {
      const known = err instanceof UnmeasuredError || !local;
      const message = known ? (err as Error).message : printableCode((err as { code?: unknown } | null)?.code);
      console.error(`[eval] could not measure: ${message}`);
    }
    return 2;
  } finally {
    await cleanUp();
  }
}

async function abort(reason: string): Promise<void> {
  if (!cleaning) console.error(`[eval] ${reason}, cleaning up`);
  await cleanUp();
  process.exit(2);
}

// SIGHUP: the terminal was closed.
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
const WORKER = "AUXMIND_EVAL_WORKER";

// Stays 2 unless a run gets to its end.
process.exitCode = 2;

if (process.env[WORKER] === undefined) {
  // tsx kills its child outright when the child is too busy to confirm a signal
  // within 60 ms, and the database would stay behind. So the work runs in a
  // second process, which cleans up when it is told to or when this one is gone.
  const worker = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
    env: { ...process.env, [WORKER]: "1" },
  });
  for (const signal of SIGNALS) process.on(signal, () => worker.kill(signal));
  worker.once("exit", (code) => {
    process.exitCode = code ?? 2;
  });
} else {
  // `on`, not `once`: a Ctrl-C arrives more than once, and with `once` the second
  // one would end the process before the database is dropped.
  for (const signal of SIGNALS) process.on(signal, () => void abort(`${signal} received`));
  process.on("disconnect", () => void abort("the command was killed"));
  process.on("uncaughtException", (err: { code?: unknown } | null) => {
    void abort(`unexpected error (${printableCode(err?.code)})`);
  });

  const code = await main(process.argv.slice(2));
  process.exitCode = leftBehind ? 2 : code;
  // Only the channel to the first process still keeps this one alive.
  process.removeAllListeners("disconnect");
  if (process.connected) process.disconnect?.();
}
