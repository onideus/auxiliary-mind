import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

import { TSX_CLI } from "../src/__tests__/helpers/spawn-server.js";
import { chooseTools, searchKeyword, searchMain, type ListedTool, type ToolCaller } from "./eval/adapter.js";
import {
  findDrops,
  incomparable,
  REPORT_FORMAT,
  scoreCase,
  totalScores,
  type CaseScore,
  type EvalCase,
  type Report,
  type ResultItem,
} from "./eval/score.js";
import { STAND_IN_DIMENSIONS, startStandIn, wordCountVector } from "./eval/stand-in.js";

/**
 * `npm run eval`: scoring, adapter and comparison as pure functions, then the
 * command itself as a process. The Postgres part is skipped when Postgres is
 * unreachable. All content is fictional.
 *
 * The committed baselines are not checked here: those are runs of their own
 * (`npm run eval -- --mode keyword --compare eval/baseline.keyword.json`, and
 * the same for `wiring`).
 */

const PROCESS_TIMEOUT = 60_000;
const POSTGRES_TIMEOUT = 120_000;

// ── Helpers ──────────────────────────────────────────────────────

function evalCase(over: Partial<EvalCase>): EvalCase {
  return { id: "q1", kind: "test", query: "lantern", expect: [], forbid: [], ...over };
}

function items(...refs: string[]): ResultItem[] {
  return refs.map((ref) => ({ ref, text: `text of ${ref}` }));
}

const FILLER = Array.from({ length: 10 }, (_, i) => `note:filler-${i}`);

interface ProcessResult {
  code: number | null;
  output: string;
}

/** Start the command. Asynchronous, so that an in-test HTTP server can answer it. */
function startEval(
  args: string[],
  options: { cwd?: string; checkout?: string; env?: NodeJS.ProcessEnv; detached?: boolean } = {}
) {
  const script = join(options.checkout ?? process.cwd(), "scripts/eval.ts");
  const child: ChildProcess = spawn(process.execPath, [TSX_CLI, script, ...args], {
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ...options.env },
    detached: options.detached ?? false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const done = new Promise<ProcessResult>((resolve) => child.once("close", (code) => resolve({ code, output })));
  return { child, done };
}

const runEval = (...params: Parameters<typeof startEval>) => startEval(...params).done;

async function listen(server: net.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// ── Scoring ──────────────────────────────────────────────────────

describe("eval scoring", () => {
  it("reports the position of each expected record and counts nothing past ten", () => {
    const testCase = evalCase({ expect: ["note:a", "note:b"] });
    expect(scoreCase(testCase, [items("note:x", "note:a", "note:b")]).ranks).toEqual([2, 3]);
    expect(scoreCase(testCase, [items(...FILLER.slice(0, 9), "note:a", "note:b")]).ranks).toEqual([10, null]);
  });

  it("takes the best position over several lists", () => {
    const lists = [items("note:x", "note:y", "task:a"), items("task:a")];
    expect(scoreCase(evalCase({ expect: ["task:a"] }), lists).ranks).toEqual([1]);
  });

  it("averages recall over the expected records and the reciprocal rank of the first one", () => {
    const testCase = evalCase({ expect: ["note:a", "note:b"] });
    const totals = totalScores([
      scoreCase(testCase, [items("note:x", "note:a", "note:y", "note:z", "note:w", "note:b")]),
      scoreCase(testCase, [items("note:b")]),
      scoreCase(testCase, [[]]),
    ]);
    expect(totals).toMatchObject({ recall_at_1: 0.1667, recall_at_5: 0.3333, recall_at_10: 0.5, mrr: 0.5 });
  });

  it("keeps cases that expect nothing out of recall and scores them on returning nothing", () => {
    const totals = totalScores([
      scoreCase(evalCase({ expect: ["note:a"] }), [items("note:a")]),
      scoreCase(evalCase({}), [[], []]),
      scoreCase(evalCase({}), [[], items("note:x")]),
    ]);
    expect(totals).toMatchObject({ recall_at_1: 1, mrr: 1, no_record: 0.5, clean: null, answer_shown: null });
  });

  it("flags a forbidden record that is shown", () => {
    const testCase = evalCase({ expect: ["note:a"], forbid: ["note:old"] });
    expect(scoreCase(testCase, [items("note:a", "note:old")]).clean).toBe(false);
    expect(scoreCase(testCase, [items("note:a", "note:x")]).clean).toBe(true);
  });

  it("counts an answer only when it is in an expected record", () => {
    const testCase = evalCase({ expect: ["note:a"], answer: "960 degrees" });
    const right = { ref: "note:a", text: "It is 960 degrees." };
    const cut = { ref: "note:a", text: "It is" };
    const other = { ref: "note:b", text: "It is 960 degrees." };
    expect(scoreCase(testCase, [[other, right]]).answer_shown).toBe(true);
    expect(scoreCase(testCase, [[other, cut]]).answer_shown).toBe(false);
  });
});

// ── Adapter ──────────────────────────────────────────────────────

function tool(name: string, ...params: string[]): ListedTool {
  return { name, inputSchema: { properties: Object.fromEntries(params.map((param) => [param, {}])) } };
}

const TODAY = [
  tool("search_context", "query", "content_types", "limit"),
  tool("search_notes", "query", "scope", "limit"),
  tool("list_notes", "scope"),
  tool("search_tasks", "query", "scope", "limit"),
  tool("search_artifacts", "query", "scope", "limit"),
];

/** A caller that answers every call with these text blocks. */
function replying(...texts: string[]) {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const caller: ToolCaller = {
    callTool: async (params) => {
      calls.push(params);
      return { content: texts.map((text) => ({ type: "text", text })) };
    },
  };
  return { caller, calls };
}

const names = (listed: ListedTool[]) => {
  const { main, keyword } = chooseTools(listed);
  return { main: main.name, keyword: keyword.map(({ name }) => name) };
};

describe("eval adapter", () => {
  it("chooses today's tools and sends only parameters that a tool has", async () => {
    expect(names(TODAY)).toEqual({
      main: "search_context",
      keyword: ["search_notes", "search_tasks", "search_artifacts"],
    });
    const { caller, calls } = replying(JSON.stringify({ results: [] }));
    await searchMain(caller, chooseTools(TODAY), { query: "lantern", scope: "work" });
    expect(calls).toEqual([{ name: "search_context", arguments: { query: "lantern", limit: 10 } }]);

    const notes = replying(JSON.stringify({ notes: [] }));
    await searchKeyword(notes.caller, chooseTools(TODAY.slice(0, 2)), { query: "lantern", scope: "work" });
    expect(notes.calls[0].arguments).toEqual({ query: "lantern", limit: 10, scope: "work" });
  });

  it("prefers recall over search_context and refuses a server without either", () => {
    expect(names([...TODAY, tool("recall", "query")]).main).toBe("recall");
    expect(() => chooseTools(TODAY.slice(1))).toThrow(/no main search/);
  });

  it("uses a list tool only when it takes search words", async () => {
    const listed = [tool("recall", "query"), tool("list_tasks", "keyword"), tool("list_notes", "scope")];
    expect(names(listed).keyword).toEqual(["list_tasks"]);
    const { caller, calls } = replying(JSON.stringify({ tasks: [{ id: "t1", title: "Paint" }] }));
    const lists = await searchKeyword(caller, chooseTools(listed), { query: "paint" });
    expect(calls).toEqual([{ name: "list_tasks", arguments: { keyword: "paint" } }]);
    expect(lists.map((list) => list.map(({ ref }) => ref))).toEqual([["task:t1"]]);
  });

  it("reads past a prose block and joins the parts of a handoff", async () => {
    const results = [
      { content_type: "note", content_id: "n1", content_text: "one", successor_title: "Another record" },
      { content_type: "handoff", content_id: "h.json#chunk_1", content_text: "second part" },
      { content_type: "handoff", content_id: "h.json#chunk_0", content_text: "first part" },
      { content_type: "task", content_id: "t1", content_text: "three" },
    ];
    const { caller } = replying("Notice: two contexts are mixed.", JSON.stringify({ results }));
    const found = await searchMain(caller, chooseTools(TODAY), { query: "x" });
    expect(found?.map(({ ref }) => ref)).toEqual(["note:n1", "handoff:h.json", "task:t1"]);
    expect(found?.[0].text).not.toContain("Another record");
    expect(found?.[1].text).toContain("first part");
  });

  it("reads EMBEDDING_UNAVAILABLE as unavailable and any other error as unmeasured", async () => {
    const tools = chooseTools(TODAY);
    const error = (code: string) => replying(JSON.stringify({ error: true, code, message: "walrus" })).caller;
    expect(await searchMain(error("EMBEDDING_UNAVAILABLE"), tools, { query: "x" })).toBeNull();
    await expect(searchKeyword(error("EMBEDDING_UNAVAILABLE"), tools, { query: "x" })).rejects.toThrow();
    await expect(searchMain(error("SEARCH_ERROR"), tools, { query: "x" })).rejects.toThrow(
      /^search_context returned an error \(code SEARCH_ERROR\)$/
    );
    const broken: ToolCaller = {
      callTool: () => Promise.reject(Object.assign(new Error("bad query: walrus"), { code: -32602 })),
    };
    await expect(searchMain(broken, tools, { query: "walrus" })).rejects.toThrow(
      /^search_context failed \(code -32602\)$/
    );
  });

  it.each([
    ["no JSON", "Nothing found."],
    ["no list", JSON.stringify({ hits: [] })],
    ["a list that is not one", JSON.stringify({ results: {} })],
    ["an item without an id", JSON.stringify({ results: [{ content_type: "note" }] })],
    ["an empty id", JSON.stringify({ results: [{ content_type: "note", content_id: "" }] })],
    ["an item without a type", JSON.stringify({ results: [{ content_id: "n1" }] })],
  ])("throws on a reply with %s", async (_label, text) => {
    await expect(searchMain(replying(text).caller, chooseTools(TODAY), { query: "x" })).rejects.toThrow(
      /search_context returned/
    );
  });
});

// ── Comparison ───────────────────────────────────────────────────

const found = (over: Partial<CaseScore> = {}): CaseScore => ({
  ranks: [1],
  no_record: null,
  clean: null,
  answer_shown: null,
  ...over,
});
const lost = found({ ranks: [null] });

function report(keyword: CaseScore[], main: CaseScore[] | null = null): Report {
  return {
    format: REPORT_FORMAT,
    set: "synthetic",
    set_sha256: "abc",
    mode: "keyword",
    commit: null,
    measured_at: "2026-01-05T09:00:00.000Z",
    tools: { main: "search_context", keyword: ["search_notes"] },
    embedding_model: null,
    totals: { main: main && totalScores(main), keyword: totalScores(keyword) },
    cases: keyword.map((score, i) => ({ id: `case-${i}`, kind: "test", main: main?.[i] ?? null, keyword: score })),
  };
}

describe("eval comparison", () => {
  it("passes equal and better results, and a main search that starts to work", () => {
    expect(findDrops(report([found(), lost]), report([found(), lost]))).toEqual([]);
    expect(findDrops(report([found(), lost]), report([found(), found()]))).toEqual([]);
    expect(findDrops(report([found()]), report([found()], [lost]))).toEqual([]);
  });

  it("reports a lower metric even when every record is still found", () => {
    const drops = findDrops(report([found()]), report([found({ ranks: [2] })]));
    expect(drops).toEqual(["keyword recall_at_1: 1 -> 0", "keyword mrr: 1 -> 0.5"]);
  });

  it("reports a lost case that a won case hides in the averages", () => {
    const before = report([found(), lost]);
    const after = report([lost, found()]);
    expect(after.totals).toEqual(before.totals);
    expect(findDrops(before, after)).toEqual(["keyword case-0: found in the baseline, not found now"]);
  });

  it.each(["no_record", "clean", "answer_shown"] as const)("reports a %s that is no longer true", (flag) => {
    const [yes, no] = [found({ [flag]: true }), found({ [flag]: false })];
    expect(findDrops(report([yes, no]), report([no, yes]))).toEqual([`keyword case-0: ${flag} was true, is not now`]);
  });

  it("reports a column that disappears", () => {
    expect(findDrops(report([found()], [found()]), report([found()]))).toEqual([
      "main: available in the baseline, unavailable now",
    ]);
  });

  it("refuses reports of a different set, mode, set file or format", () => {
    const base = report([found()]);
    expect(incomparable(base, base)).toBeNull();
    expect(incomparable(base, { ...base, set: "local" })).toMatch(/different set/);
    expect(incomparable(base, { ...base, mode: "full" })).toMatch(/different mode/);
    expect(incomparable(base, { ...base, set_sha256: "def" })).toMatch(/set file has changed/);
    expect(incomparable(base, { ...base, format: 99 })).toMatch(/format/);
  });
});

// ── Stand-in ─────────────────────────────────────────────────────

describe("eval embedding stand-in", () => {
  const similarity = (a: string, b: string) => {
    const [left, right] = [wordCountVector(a), wordCountVector(b)];
    return left.reduce((sum, value, i) => sum + value * right[i], 0);
  };

  it("measures shared words, whatever their case or order, and ignores the query mark", () => {
    expect(wordCountVector("lantern")).toHaveLength(STAND_IN_DIMENSIONS);
    expect(similarity("Brass clock", "clock, brass!")).toBeCloseTo(1);
    expect(similarity("search_query: lantern", "search_document: lantern")).toBeCloseTo(1);
    expect(similarity("brass clock", "brass lantern")).toBeCloseTo(0.5);
    expect(similarity("brass", "lantern")).toBe(0);
    expect(similarity("", "")).toBe(1);
  });
});

// ── The command ──────────────────────────────────────────────────

let work: string;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "eval-test-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("eval command line", () => {
  it.each([
    ["--set local without --url", ["--set", "local"], /needs --url/],
    ["--url without --set local", ["--url", "http://127.0.0.1:1/mcp"], /only goes with --set local/],
    ["--set local with --mode", ["--set", "local", "--url", "http://127.0.0.1:1/mcp", "--mode", "full"], /no --mode/],
    ["an unknown mode", ["--mode", "fast"], /keyword, wiring or full/],
    ["a missing baseline", ["--mode", "keyword", "--compare", "no-such-file.json"], /missing or is not JSON/],
  ])(
    "exits 2 for %s",
    async (_label, args, message) => {
      const { code, output } = await runEval(args);
      expect(output).toMatch(message);
      expect(code).toBe(2);
    },
    PROCESS_TIMEOUT
  );
});

describe("eval local run", () => {
  const QUERY = "where does the walrus sleep";
  const NOTE_ID = "0c5b9a52-6d5e-4a57-9d0e-6b1f0f6f1a11";
  const TOKEN = "fictional-token-for-this-test";
  const called: string[] = [];
  const authorizations = new Set<string | undefined>();
  let cwd: string;
  let url: string;
  let server: http.Server;

  /** A minimal MCP server, by hand: the SDK's server side differs between its major versions. */
  beforeAll(async () => {
    cwd = mkdtempSync(join(work, "local-"));
    mkdirSync(join(cwd, "data", "eval"), { recursive: true });
    const replies: Record<string, unknown> = {
      recall: { results: [{ content_type: "note", content_id: NOTE_ID, content_text: "On the pier." }] },
      list_notes: { notes: [{ id: NOTE_ID, content: "On the pier." }] },
    };
    const listed = [tool("recall", "query"), tool("list_notes", "keyword"), tool("create_note", "title")].map(
      ({ name, inputSchema }) => ({ name, inputSchema: { type: "object", ...inputSchema } })
    );
    server = http.createServer(async (req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      authorizations.add(req.headers.authorization);
      const { id, method, params } = await readJson(req);
      if (id === undefined) return void res.writeHead(202).end();
      const send = (payload: object) =>
        void res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
      if (method === "initialize") {
        const serverInfo = { name: "test", version: "1" };
        return send({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo } });
      }
      if (method === "tools/list") return send({ result: { tools: listed } });
      if (method === "tools/call") {
        called.push(params.name);
        return send({ result: { content: [{ type: "text", text: JSON.stringify(replies[params.name]) }] } });
      }
      send({ error: { code: -32601, message: "Method not found" } });
    });
    url = `${await listen(server)}/mcp`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const runLocal = (golden: string, args: string[] = []) => {
    writeFileSync(join(cwd, "data", "eval", "golden.json"), golden);
    return runEval(["--set", "local", "--url", url, ...args], { cwd, env: { EVAL_BEARER_TOKEN: TOKEN } });
  };

  it(
    "calls only search tools, sends the token, and lets nothing private out",
    async () => {
      const golden = { cases: [{ id: "q1", query: QUERY, expect: [`note:${NOTE_ID}`], answer: "On the pier" }] };
      const { code, output } = await runLocal(JSON.stringify(golden), ["--out", "out/report.json"]);
      expect(output).toContain("q1");
      expect(code).toBe(0);
      expect(called).toEqual(["recall", "list_notes"]);
      expect([...authorizations]).toEqual([`Bearer ${TOKEN}`]);

      const written = readFileSync(join(cwd, "out", "report.json"), "utf8");
      const parsed = JSON.parse(written) as Report;
      expect(parsed.mode).toBe("live");
      expect(parsed.cases[0].main).toMatchObject({ ranks: [1], answer_shown: true });
      for (const secret of [QUERY, "walrus", NOTE_ID, "pier", TOKEN]) {
        expect(output).not.toContain(secret);
        expect(written).not.toContain(secret);
      }
    },
    PROCESS_TIMEOUT
  );

  it.each([
    ["broken JSON", `{"cases": [{"id": "q1", "query": walrus}]}`, /not valid JSON/],
    ["a case id that says something", JSON.stringify({ cases: [{ id: "walrus", query: "x", expect: [] }] }), /the id/],
    ["a misspelt field", JSON.stringify({ cases: [{ id: "q1", query: "x", expect: [], walrus: 1 }] }), /has a field/],
    ["a record without a type", JSON.stringify({ cases: [{ id: "q1", query: "x", expect: ["walrus"] }] }), /lists of/],
  ])(
    "exits 2 for %s without quoting the file",
    async (_label, golden, message) => {
      const { code, output } = await runLocal(golden);
      expect(output).toMatch(message);
      expect(output).not.toContain("walrus");
      expect(code).toBe(2);
    },
    PROCESS_TIMEOUT
  );
});

// ── With Postgres ────────────────────────────────────────────────

async function query(sql: string, database = "postgres"): Promise<unknown[]> {
  const client = new pg.Client({ database, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    return (await client.query({ text: sql, rowMode: "array" })).rows.flat();
  } finally {
    await client.end().catch(() => {});
  }
}

const evalDatabases = () =>
  query("SELECT datname::text FROM pg_database WHERE datname LIKE 'auxmind\\_eval\\_%' ORDER BY datname") as Promise<
    string[]
  >;

/** A proxy in front of Postgres that can change what the client sends. */
async function startPostgresProxy(change: (message: string) => string | Promise<string>) {
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(process.env.PGPORT ?? 5432), process.env.PGHOST ?? "localhost");
    client.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
    upstream.on("data", (chunk) => client.write(chunk));
    let first = true;
    let sending = Promise.resolve();
    client.on("data", (chunk) => {
      const isFirst = first;
      first = false;
      sending = sending.then(async () => {
        const changed = Buffer.from(await change(chunk.toString("latin1")), "latin1");
        // The first message starts with its own length.
        if (isFirst) changed.writeInt32BE(changed.length, 0);
        upstream.write(changed);
      });
    });
  });
  const port = new URL(await listen(server)).port;
  return { env: { PGHOST: "127.0.0.1", PGPORT: port }, close: () => void server.close() };
}

const databasesBefore = await evalDatabases().catch(() => null);
if (!databasesBefore) console.log("NOTICE: PostgreSQL not available, the eval runs with a server will be SKIPPED");

describe.skipIf(!databasesBefore)("eval runs with a server and Postgres", () => {
  it(
    "measures the keyword tools, reports a drop, keeps the report free of content and removes its database",
    async () => {
      const out = join(work, "keyword.json");
      const first = await runEval(["--mode", "keyword", "--out", out]);
      expect(first.output).toContain("search_notes");
      expect(first.code).toBe(0);

      const written = readFileSync(out, "utf8");
      const measured = JSON.parse(written) as Report;
      expect(measured.totals.main).toBeNull();
      expect(measured.cases.find(({ id }) => id === "plain-5")?.keyword?.ranks).toEqual([1]);
      expect(measured.cases.find(({ id }) => id === "superseded-1")?.keyword).toMatchObject({
        ranks: [1],
        clean: true,
        answer_shown: true,
      });
      for (const text of ["Brindlewick", "Quillfeather", "kiln temperature", "960 degrees"]) {
        expect(written).not.toContain(text);
        expect(first.output).not.toContain(text);
      }

      expect(measured.totals.keyword?.mrr).toBeLessThan(1);
      measured.totals.keyword!.mrr = 1;
      const better = join(work, "better.json");
      writeFileSync(better, JSON.stringify(measured));
      const second = await runEval(["--mode", "keyword", "--compare", better]);
      expect(second.output).toContain("keyword mrr: 1 -> ");
      expect(second.code).toBe(1);

      expect(await evalDatabases()).toEqual(databasesBefore);
    },
    POSTGRES_TIMEOUT
  );

  it(
    "measures the main search in full mode",
    async () => {
      const standIn = await startStandIn();
      try {
        const out = join(work, "full.json");
        const env = { EMBEDDING_URL: standIn.url, EMBEDDING_DIMENSIONS: String(STAND_IN_DIMENSIONS), RERANKER_URL: "" };
        const { code, output } = await runEval(["--mode", "full", "--out", out], { env });
        expect(output).toContain("mode full");
        expect(code).toBe(0);
        const { cases } = JSON.parse(readFileSync(out, "utf8")) as Report;
        const ranks = (id: string) => cases.find((testCase) => testCase.id === id)?.main?.ranks;
        expect(ranks("plain-5")).toEqual([1]);
        expect(ranks("handoff-1")).toEqual([expect.any(Number)]);
        expect(await evalDatabases()).toEqual(databasesBefore);
      } finally {
        await standIn.close();
      }
    },
    POSTGRES_TIMEOUT
  );

  it(
    "gives the same scores twice in wiring mode, whatever embedding server is configured",
    async () => {
      const env = { EMBEDDING_URL: "http://127.0.0.1:1", EMBEDDING_DIMENSIONS: "5", RERANKER_URL: "http://127.0.0.1:1" };
      const scores: string[] = [];
      for (const name of ["wiring-1.json", "wiring-2.json"]) {
        const { code } = await runEval(["--mode", "wiring", "--out", join(work, name)], { env });
        expect(code).toBe(0);
        const { mode, embedding_model, totals, cases } = JSON.parse(readFileSync(join(work, name), "utf8")) as Report;
        expect({ mode, embedding_model }).toEqual({ mode: "wiring", embedding_model: "stand-in" });
        expect(totals.main).not.toBeNull();
        scores.push(JSON.stringify({ totals, cases }));
      }
      expect(scores[1]).toBe(scores[0]);
    },
    POSTGRES_TIMEOUT
  );

  it(
    "reports a drop when the main search shows superseded notes",
    async () => {
      const baseline = join(work, "wiring-baseline.json");
      expect((await runEval(["--mode", "wiring", "--out", baseline])).code).toBe(0);

      // A copy of the checkout whose searches ask for superseded notes.
      const copy = join(work, "copy");
      for (const path of ["src", "scripts", "eval", "package.json"]) {
        cpSync(join(process.cwd(), path), join(copy, path), { recursive: true });
      }
      symlinkSync(join(process.cwd(), "node_modules"), join(copy, "node_modules"), "junction");
      const adapter = join(copy, "scripts", "eval", "adapter.ts");
      const changed = readFileSync(adapter, "utf8").replace("limit: DEPTH,", "limit: DEPTH, include_superseded: true,");
      expect(changed).toContain("include_superseded: true");
      writeFileSync(adapter, changed);

      const { code, output } = await runEval(["--mode", "wiring", "--compare", baseline], { cwd: copy, checkout: copy });
      expect(output).toContain("main superseded-1: clean was true, is not now");
      expect(code).toBe(1);
      expect(await evalDatabases()).toEqual(databasesBefore);
    },
    POSTGRES_TIMEOUT
  );

  it(
    "writes nothing when the connection leads to another database",
    async () => {
      const other = `evaltest_other_${process.pid}`;
      await query(`CREATE DATABASE ${other}`);
      const proxy = await startPostgresProxy((message) => message.replace(/(database\0)auxmind_eval_\w+/, `$1${other}`));
      try {
        const { code, output } = await runEval(["--mode", "keyword"], { env: proxy.env });
        expect(await query("SELECT tablename::text FROM pg_tables WHERE schemaname = 'public'", other)).toEqual([]);
        expect(output).toContain("opens another database");
        expect(code).toBe(2);
        expect(await evalDatabases()).toEqual(databasesBefore);
      } finally {
        proxy.close();
        await query(`DROP DATABASE ${other} WITH (FORCE)`);
      }
    },
    POSTGRES_TIMEOUT
  );

  it(
    "does not drop a database that already has the name",
    async () => {
      let taken = "";
      const proxy = await startPostgresProxy(async (message) => {
        const name = /CREATE DATABASE (auxmind_eval_\w+)/.exec(message)?.[1];
        if (name) {
          taken = name;
          await query(`CREATE DATABASE ${name}`);
        }
        return message;
      });
      try {
        const { code, output } = await runEval(["--mode", "keyword"], { env: proxy.env });
        expect(output).toContain("already exists");
        expect(code).toBe(2);
        expect(await evalDatabases()).toContain(taken);
      } finally {
        proxy.close();
        await query(`DROP DATABASE IF EXISTS ${taken}`);
      }
    },
    POSTGRES_TIMEOUT
  );

  it(
    "exits 2 when it cannot drop its database",
    async () => {
      const proxy = await startPostgresProxy((message) => message.replace("DROP DATABASE", "DROP DATABASX"));
      try {
        const { code, output } = await runEval(["--mode", "keyword"], { env: proxy.env });
        expect(output).toContain("could not drop the database");
        expect(output).toContain("recall_at_1");
        expect(code).toBe(2);
      } finally {
        proxy.close();
        for (const name of await evalDatabases()) {
          if (!databasesBefore!.includes(name)) await query(`DROP DATABASE ${name} WITH (FORCE)`);
        }
      }
    },
    POSTGRES_TIMEOUT
  );

  // A terminal sends Ctrl-C to the whole process group, and tsx passes it on once more.
  it.skipIf(process.platform === "win32").each(["SIGINT", "SIGHUP", "SIGQUIT"] as const)(
    "removes its database after %s and does not exit as measured",
    async (signal) => {
      const { child, done } = startEval(["--mode", "keyword"], { detached: true });
      const isNew = (name: string) => !databasesBefore!.includes(name);
      while (child.exitCode === null && !(await evalDatabases()).some(isNew)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      process.kill(-child.pid!, signal);
      const { code, output } = await done;
      expect(output).toContain("cleaning up");
      // Not 2 when tsx did not wait for the answer; null when the signal ended tsx itself.
      expect([2, 130, null]).toContain(code);
      expect(await evalDatabases()).toEqual(databasesBefore);
    },
    POSTGRES_TIMEOUT
  );
});
