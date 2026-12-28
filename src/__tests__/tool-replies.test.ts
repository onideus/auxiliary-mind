import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { Tool } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The contract every tool shares: one reply shape, strict arguments, tool
 * hints. The loops run over what tools/list returns, with the old names and
 * the entity tools on, so a tool added later is covered too.
 *
 * No Postgres and no embedding server: every query is refused by the mock
 * below, which also counts them.
 */

vi.mock("../db/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/client.js")>()),
  query: vi.fn(),
  pool: { query: vi.fn(), connect: vi.fn() },
}));

vi.mock("../embeddings/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../embeddings/client.js")>()),
  isEmbeddingAvailable: vi.fn(),
  generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2]),
}));

vi.mock("../embeddings/queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../embeddings/queue.js")>()),
  catchUpBeforeSearch: vi.fn().mockResolvedValue(null),
}));

import { config } from "../config.js";
import { pool, query } from "../db/client.js";
import { isEmbeddingAvailable } from "../embeddings/client.js";
import { TOOL_ALIASES } from "../tools/tool-aliases.js";
import { addTool, failureResponse, jsonResponse, uuid, type ToolHandler } from "../tools/respond.js";
import { PayloadTooLargeError } from "../tools/validation.js";
import {
  callToolOn,
  listToolsInMemory,
  withClientFor,
  withInMemoryClient,
  type ToolReply,
} from "./helpers/in-memory-tools.js";

const ALL_TOOLS = { legacyToolNames: true, entityTools: "true" };
const ID = "abcdef00-0000-0000-0000-000000000001";

const queryMock = vi.mocked(query);
const connectMock = vi.mocked(pool.connect);
const availableMock = vi.mocked(isEmbeddingAvailable);

type Property = { type?: string; maximum?: number; items?: { additionalProperties?: unknown } };
type Args = Record<string, unknown>;

let tools: Tool[] = [];

function properties(tool: Tool): Record<string, Property> {
  return (tool.inputSchema.properties ?? {}) as Record<string, Property>;
}

function toolsWith(parameter: string): Tool[] {
  return tools.filter((t) => parameter in properties(t));
}

function call(name: string, args?: Args): Promise<ToolReply> {
  return withInMemoryClient(ALL_TOOLS, (client) => callToolOn(client, name, args));
}

/** Check that `reply` refuses the arguments, and return the paths it names. */
function refusedPaths(reply: ToolReply, tool: string): string[] {
  expect(reply.isError, tool).toBe(true);
  expect(reply.blocks, tool).toBe(1);
  expect(reply.body, tool).toMatchObject({ error: true, code: "VALIDATION_ERROR" });
  expect(reply.body.message, tool).toMatch(new RegExp(`^${tool}: `));
  return reply.body.parameters as string[];
}

beforeAll(async () => {
  tools = await listToolsInMemory(ALL_TOOLS);
});

beforeEach(() => {
  vi.clearAllMocks();
  queryMock.mockRejectedValue(new Error("no database in this test"));
  connectMock.mockRejectedValue(new Error("no database in this test") as never);
  availableMock.mockResolvedValue(false);
});

function expectNoQuery() {
  expect(queryMock).not.toHaveBeenCalled();
  expect(connectMock).not.toHaveBeenCalled();
}

describe("arguments that do not fit", () => {
  it("every tool refuses an unknown parameter by name and lists the ones it takes", async () => {
    expect(tools.length).toBeGreaterThan(40);
    for (const tool of tools) {
      const reply = await call(tool.name, { not_a_parameter: 1 });
      expect(refusedPaths(reply, tool.name), tool.name).toContain("not_a_parameter");
      expect(reply.body.message, tool.name).toContain("unknown parameter 'not_a_parameter'");
      const accepted = Object.keys(properties(tool)).join(", ");
      expect((reply.body.message as string).endsWith(`. Parameters: ${accepted}`), tool.name).toBe(true);
    }
    expectNoQuery();
  });

  it("every tool with an id refuses one that is not a UUID, before any query", async () => {
    const withId = toolsWith("id");
    expect(withId.length).toBeGreaterThan(10);
    for (const tool of withId) {
      const reply = await call(tool.name, { id: "abc" });
      expect(refusedPaths(reply, tool.name), tool.name).toContain("id");
      expect(reply.body.message, tool.name).toContain("id: must be a UUID");
      // The value that was sent is not repeated.
      expect(reply.body.message, tool.name).not.toContain("abc");
    }
    expectNoQuery();
  });

  it.each([
    ["supersede_note", { id: ID, superseded_by: "abc" }, "superseded_by"],
    ["create_note", { title: "t", content: "c", scope: "work", related_task_ids: [ID, "abc"] }, "related_task_ids.1"],
    ["update_note", { id: ID, related_task_ids: ["abc"] }, "related_task_ids.0"],
    ["create_artifact", { title: "t", artifact_type: "x", scope: "work", content: "c", related_task_ids: ["abc"] }, "related_task_ids.0"],
    ["create_artifact", { title: "t", artifact_type: "x", scope: "work", content: "c", dependencies: ["abc"] }, "dependencies.0"],
    ["update_artifact", { id: ID, related_task_ids: ["abc"] }, "related_task_ids.0"],
    ["update_artifact", { id: ID, dependencies: ["abc"] }, "dependencies.0"],
    ["compare_extraction_runs", { run_id_a: "abc", run_id_b: ID }, "run_id_a"],
    ["compare_extraction_runs", { run_id_a: ID, run_id_b: "abc" }, "run_id_b"],
    ["get_entity_relations", { entity_id: "abc" }, "entity_id"],
  ])("%s refuses an id parameter that is not a UUID: %j", async (name, args, path) => {
    expect(refusedPaths(await call(name, args), name)).toEqual([path]);
    expectNoQuery();
  });

  it("every tool with a limit refuses 0, 1.5 and more than its maximum, and takes the maximum", async () => {
    const limited = toolsWith("limit");
    expect(limited.length).toBeGreaterThanOrEqual(12);
    for (const tool of limited) {
      // The unknown parameter keeps an accepted limit from running the tool.
      const paths = async (limit: number) =>
        refusedPaths(await call(tool.name, { limit, not_a_parameter: 1 }), tool.name);
      const target = TOOL_ALIASES[tool.name] ?? tool.name;
      const unlimited = target === "create_extraction_run";
      const { maximum } = properties(tool).limit;

      const label = `${tool.name} limit`;
      expect(await paths(0), label).toContain("limit");
      expect(await paths(1.5), label).toContain("limit");
      expect(await paths(1), label).not.toContain("limit");
      if (unlimited) {
        expect(await paths(1_000_000), label).not.toContain("limit");
      } else {
        expect(maximum, label).toBeLessThanOrEqual(200);
        expect(await paths(maximum! + 1), label).toContain("limit");
        expect(await paths(maximum!), label).not.toContain("limit");
      }
    }
  });

  it("offsets and hops are whole numbers in range", async () => {
    const paged = toolsWith("offset");
    expect(paged.length).toBeGreaterThanOrEqual(5);
    for (const tool of paged) {
      for (const [offset, refused] of [[-1, true], [1.5, true], [0, false]] as const) {
        const paths = refusedPaths(await call(tool.name, { offset, not_a_parameter: 1 }), tool.name);
        expect(paths.includes("offset"), `${tool.name} offset ${offset}`).toBe(refused);
      }
    }
    for (const hops of [0, 1.5, 4]) {
      const reply = await call("get_entity_relations", { entity_id: ID, hops });
      expect(refusedPaths(reply, "get_entity_relations")).toEqual(["hops"]);
    }
  });

  it.each(["edit_note", "edit_artifact", "patch_artifact"])(
    "%s refuses a misspelt key inside an edit by its path",
    async (name) => {
      const reply = await call(name, { id: ID, edits: [{ old: "secret text", new_str: "x" }] });
      expect(refusedPaths(reply, name)).toEqual(["edits.0.old_str", "edits.0.old"]);
      expect(reply.body.message).toContain("missing parameter 'edits.0.old_str'");
      expect(reply.body.message).toContain("unknown parameter 'edits.0.old'");
      expect(reply.body.message).not.toContain("secret text");
      expectNoQuery();
    }
  );

  it.each([
    ["create_artifact", { title: "t", artifact_type: "x", scope: "work", metadata: { any: 1 }, pointer: { type: "git", any: 1 } }],
    ["update_artifact", { id: ID, metadata: { any: 1 }, pointer: { type: "git", any: 1 } }],
    ["create_handoff", { active_context: { any: 1 }, operational_state: { any: "x" }, tasks: { any: 1 } }],
    ["update_handoff", { active_context: { any: 1 }, operational_state: { any: "x" }, tasks: { any: 1 } }],
  ])("%s takes any key inside its open objects", async (name, args) => {
    // Refused only for the parameter that keeps the tool from running.
    const reply = await call(name, { ...args, not_a_parameter: 1 });
    expect(refusedPaths(reply, name)).toEqual(["not_a_parameter"]);
  });

  it("names a missing parameter, also when no arguments are sent at all", async () => {
    for (const args of [{}, undefined]) {
      const reply = await call("get_note", args);
      expect(refusedPaths(reply, "get_note")).toEqual(["id"]);
      expect(reply.body.message).toBe("get_note: missing parameter 'id'. Parameters: id");
    }
    const several = await call("create_task", { titel: "x", scope: "nowhere" });
    expect(refusedPaths(several, "create_task")).toEqual(["title", "scope", "titel"]);
    expect(several.body.message).not.toContain("nowhere");
  });

  it("answers a call to an unknown tool with a protocol error, not a tool reply", async () => {
    await expect(call("no_such_tool", {})).rejects.toMatchObject({ code: -32602 });
  });
});

describe("tools/list", () => {
  const READ = { readOnlyHint: true, openWorldHint: false };
  const ADD = { destructiveHint: false, openWorldHint: false };
  const ADD_WITH_MODEL = { destructiveHint: false };
  const CHANGE = { destructiveHint: true, openWorldHint: false };
  const HINTS: Record<string, Tool["annotations"]> = {
    get_latest_handoff: READ,
    list_handoffs: READ,
    get_handoff: READ,
    get_task: READ,
    list_tasks: READ,
    search_tasks: READ,
    get_note: READ,
    list_notes: READ,
    search_notes: READ,
    get_note_history: READ,
    get_artifact: READ,
    list_artifacts: READ,
    search_artifacts: READ,
    search_context: READ,
    compare_extraction_runs: READ,
    list_extraction_runs: READ,
    list_entities: READ,
    get_entity_relations: READ,
    create_handoff: ADD,
    update_handoff: ADD,
    create_task: ADD,
    create_note: ADD,
    append_note: ADD,
    create_artifact: ADD,
    extract_entities: ADD_WITH_MODEL,
    create_extraction_run: ADD_WITH_MODEL,
    update_task: CHANGE,
    update_note: CHANGE,
    edit_note: CHANGE,
    delete_note: CHANGE,
    supersede_note: CHANGE,
    prune_note_history: CHANGE,
    update_artifact: CHANGE,
    edit_artifact: CHANGE,
  };

  it("publishes each tool's hints, and an alias has those of its target", () => {
    const published = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    const aliases = Object.entries(TOOL_ALIASES).map(([old, target]) => [old, HINTS[target]]);
    expect(published).toEqual({ ...HINTS, ...Object.fromEntries(aliases) });
  });

  it.each([
    [{ retentionCount: 5 }, CHANGE, CHANGE],
    [{ compactionMode: "in-place" }, CHANGE, ADD],
    [{ compactionMode: "off" }, ADD, ADD],
  ])("with %j, saving a handoff is as destructive as the setting makes it", async (settings, create, update) => {
    const mutableConfig = config as { retentionCount: number; compactionMode: string };
    const { retentionCount, compactionMode } = mutableConfig;
    Object.assign(mutableConfig, settings);
    try {
      const listed = await listToolsInMemory(ALL_TOOLS);
      const hints = Object.fromEntries(listed.map((t) => [t.name, t.annotations]));
      expect(hints).toMatchObject({
        create_handoff: create,
        store_handoff: create,
        update_handoff: update,
        patch_handoff: update,
        create_note: ADD,
      });
    } finally {
      Object.assign(mutableConfig, { retentionCount, compactionMode });
    }
  });

  it("publishes strict schemas without a $schema line", () => {
    for (const tool of tools) {
      expect(tool.inputSchema, tool.name).toHaveProperty("additionalProperties", false);
      expect(tool.inputSchema, tool.name).not.toHaveProperty("$schema");
      const { edits } = properties(tool);
      if (edits) expect(edits.items?.additionalProperties, `${tool.name} edits`).toBe(false);
    }
  });
});

describe("addTool", () => {
  const PROBE_SHAPE = { id: uuid().optional(), n: z.number().default(3) };

  function serverWith(handler: ToolHandler<typeof PROBE_SHAPE>) {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    addTool(server, "probe", "A probe.", "read", PROBE_SHAPE, handler);
    return server;
  }

  it("hands the tool parsed arguments and the request context", async () => {
    const handler = vi.fn(async () => jsonResponse({ ok: true }));
    const reply = await withClientFor(serverWith(handler), (c) => callToolOn(c, "probe", { id: ID.toUpperCase() }));
    expect(reply).toEqual({ isError: undefined, blocks: 1, body: { ok: true } });
    const [args, ctx] = handler.mock.calls[0] as unknown as [Args, { mcpReq?: { signal?: unknown } }];
    expect(args).toEqual({ id: ID.toUpperCase(), n: 3 });
    expect(ctx.mcpReq?.signal).toBeInstanceOf(AbortSignal);
  });

  it("answers a tool that throws with INTERNAL_ERROR, and logs it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const thrown = new Error("disk full");
      const server = serverWith(async () => {
        throw thrown;
      });
      const reply = await withClientFor(server, (c) => callToolOn(c, "probe", {}));
      expect(reply).toEqual({
        isError: true,
        blocks: 1,
        body: { error: true, code: "INTERNAL_ERROR", message: "disk full" },
      });
      expect(log).toHaveBeenCalledWith("[probe] unexpected error:", thrown);
    } finally {
      log.mockRestore();
    }
  });
});

describe("failureResponse", () => {
  const body = (err: unknown, context?: string) => {
    const reply = failureResponse(err, context);
    expect(reply.isError).toBe(true);
    return JSON.parse((reply.content[0] as { text: string }).text) as Record<string, unknown>;
  };
  const pgError = (code: string, message = "from the database") => Object.assign(new Error(message), { code });

  it.each(["22021", "22P05", "22P02", "22007", "22008", "22009", "54000"])(
    "SQLSTATE %s is the input's fault",
    (code) => {
      expect(body(pgError(code))).toEqual({ error: true, code: "VALIDATION_ERROR", message: "from the database" });
    }
  );

  it.each(["22012", "22003", "08006", "ECONNREFUSED"])("%s is not", (code) => {
    expect(body(pgError(code)).code).toBe("DB_ERROR");
  });

  it("falls back to the error's code when its message is empty, and keeps the context", () => {
    expect(body(pgError("ECONNREFUSED", ""))).toMatchObject({ code: "DB_ERROR", message: "ECONNREFUSED" });
    expect(body(pgError("08006"), "While reading: ").message).toBe("While reading: from the database");
  });

  it("names the field and both sizes of an oversized value", () => {
    expect(body(new PayloadTooLargeError("title", 501, 500))).toEqual({
      error: true,
      code: "VALIDATION_ERROR",
      message: "title exceeds maximum size: 501 > 500",
      field: "title",
      actual: 501,
      max: 500,
    });
  });
});

describe("replies of the tools themselves", () => {
  it("an oversized task title and an oversized handoff are VALIDATION_ERROR with field, actual and max", async () => {
    const title = "x".repeat(501);
    for (const [name, args] of [
      ["create_task", { title, scope: "work" }],
      ["update_task", { id: ID, title }],
    ] as const) {
      const reply = await call(name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.body, name).toMatchObject({ code: "VALIDATION_ERROR", field: "title", actual: 501, max: 500 });
    }
    for (const name of ["create_handoff", "update_handoff"]) {
      const reply = await call(name, { tone_notes: "x".repeat(100_001) });
      expect(reply.body, name).toMatchObject({
        code: "VALIDATION_ERROR",
        field: `${name} payload`,
        max: 100_000,
      });
      expect(reply.body.actual, name).toBeGreaterThan(100_000);
    }
    expectNoQuery();
  });

  it("a database that cannot be reached is DB_ERROR, and a list reply then has no found", async () => {
    const reply = await call("list_tasks", {});
    expect(reply).toEqual({
      isError: true,
      blocks: 1,
      body: { error: true, code: "DB_ERROR", message: "no database in this test" },
    });
  });
});

describe("a loaded handoff sent back whole", () => {
  const mutableConfig = config as { dataDir: string };
  const savedDataDir = config.dataDir;
  const state = {
    active_context: { step: "review", session_meta: { label: "2026-01-01-v01" } },
    operational_state: { mood: "calm" },
    tone_notes: "Be terse.",
    timezone: "UTC",
  };

  beforeEach(async () => {
    mutableConfig.dataDir = await mkdtemp(join(tmpdir(), "loaded-handoff-"));
  });
  afterEach(async () => {
    await rm(config.dataDir, { recursive: true, force: true });
    mutableConfig.dataDir = savedDataDir;
  });

  const file = (filename: unknown) => join(config.dataDir, "handoffs", filename as string);
  const stored = async (filename: unknown) => JSON.parse(await readFile(file(filename), "utf-8")) as Args;

  /** A handoff with everything a file can carry: closed, patched, compacted. */
  async function fullHandoff(): Promise<string> {
    await call("create_handoff", state);
    const { body } = await call("update_handoff", { tone_notes: state.tone_notes, final: true });
    const content = await stored(body.filename);
    expect(content).toHaveProperty("patched_from");
    await writeFile(file(body.filename), JSON.stringify({ ...content, _compacted: true }));
    return body.filename as string;
  }

  describe.each(["create_handoff", "store_handoff", "update_handoff", "patch_handoff"])("through %s", (tool) => {
    it("is saved without the server's own fields, and the reply names them", async () => {
      const filename = await fullHandoff();
      for (const [reader, readerArgs] of [
        ["get_latest_handoff", {}],
        ["get_latest_handoff", { scope: "work" }],
        ["get_latest_handoff", { scope: "personal" }],
        ["get_handoff", { filename }],
        ["get_handoff", { filename, scope: "work" }],
      ] as const) {
        const loaded = (await call(reader, readerArgs)).body;
        const label = `${reader} ${JSON.stringify(readerArgs)}`;
        const reply = await call(tool, loaded);
        expect(reply.isError, `${label}: ${reply.body.message}`).toBeUndefined();
        const own = Object.keys(loaded).filter((k) => !(k in state));
        expect([...(reply.body.ignored as string[])].sort(), label).toEqual(own.sort());

        // Sent back, session_closed does not close the session; only `final` does.
        expect(reply.body.session_closed, label).toBe(false);
        const saved = await stored(reply.body.filename);
        expect(saved, label).not.toHaveProperty("session_closed");
        expect(saved.stored_at, label).not.toBe(loaded.stored_at);
        expect(saved.tone_notes, label).toBe(state.tone_notes);
        const added = ["stored_at", "schema_version", "patched_from", "_compacted"];
        for (const key of Object.keys(saved)) expect([...Object.keys(state), ...added], label).toContain(key);
        if (tool === "create_handoff") expect(saved, label).not.toHaveProperty("_compacted");
      }
    });

    it("is still refused for a misspelt parameter beside them, and nothing is saved", async () => {
      await fullHandoff();
      const loaded = (await call("get_latest_handoff", {})).body;
      const before = await readdir(join(config.dataDir, "handoffs"));
      const reply = await call(tool, { ...loaded, tone_note: "x" });
      expect(refusedPaths(reply, tool)).toEqual(["tone_note"]);
      expect(reply.body.message).not.toContain("stored_at");
      expect(await readdir(join(config.dataDir, "handoffs"))).toEqual(before);
    });

    it("has nothing to save when only the server's fields are sent", async () => {
      const reply = await call(tool, { stored_at: "2026-01-01T00:00:00Z", task_summary: null });
      expect(reply.body.code).toMatch(/^EMPTY_(HANDOFF|PATCH)$/);
    });

    it("does not count the server's fields toward the size limit", async () => {
      await call("create_handoff", state);
      const reply = await call(tool, { tone_notes: "x", task_summary: { items: "y".repeat(100_001) } });
      expect(reply.isError).toBeUndefined();
    });

    it("has no `ignored` in the reply to an ordinary save", async () => {
      await call("create_handoff", state);
      expect((await call(tool, { tone_notes: "x" })).body).not.toHaveProperty("ignored");
    });
  });
});

describe("a handoff file that is not valid JSON", () => {
  it.each([
    ["get_latest_handoff", {}],
    ["update_handoff", { tone_notes: "x" }],
  ])("%s names the file and quotes nothing from it, in the reply and in the log", async (tool, args) => {
    const mutableConfig = config as { dataDir: string };
    const savedDataDir = config.dataDir;
    mutableConfig.dataDir = await mkdtemp(join(tmpdir(), "corrupt-handoff-"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const filename = "2026-01-01T00-00-00-000Z-aaaaaaaa.json";
      await mkdir(join(config.dataDir, "handoffs"));
      await writeFile(join(config.dataDir, "handoffs", filename), '{"tone_notes": SECRET}');
      const reply = await call(tool, args);
      expect(reply.body).toEqual({
        error: true,
        code: "INTERNAL_ERROR",
        message: `${filename} is not valid JSON`,
      });
      expect(log).toHaveBeenCalledTimes(1);
      expect(inspect(log.mock.calls, { depth: null })).not.toContain("SECRET");
    } finally {
      log.mockRestore();
      await rm(config.dataDir, { recursive: true, force: true });
      mutableConfig.dataDir = savedDataDir;
    }
  });
});

describe("search_context", () => {
  const ENTITIES = [
    { canonical_name: "Acme Corp", scope: "work", aliases: [], constraints: [] },
    { canonical_name: "Garden Club", scope: "personal", aliases: [], constraints: [] },
  ];

  /** One matching task whose text is `text`; no `text`, no match. */
  function indexHolds(text?: string) {
    availableMock.mockResolvedValue(true);
    queryMock.mockImplementation((async (sql: string) => {
      if (/FROM entities\b/.test(sql)) return { rows: ENTITIES };
      if (/^\s*UPDATE entities/.test(sql) || text === undefined) return { rows: [] };
      return {
        rows: [
          {
            content_type: "task",
            content_id: ID,
            content_text: text,
            metadata: {},
            similarity: 0.9,
            semantic_rank: 1,
            fulltext_rank: 1,
            rrf_score: 0.03,
          },
        ],
      };
    }) as never);
  }

  it("answers with one JSON object that carries the scope notice when results span scopes", async () => {
    indexHolds("Acme Corp and the Garden Club");
    const reply = await call("search_context", { query: "x" });
    expect(reply.isError).toBeUndefined();
    expect(reply.blocks).toBe(1);
    expect(reply.body).toMatchObject({ found: true, total: 1, context_envelope: { boundary_detected: true } });
    expect(reply.body.boundary_notice).toContain("These results span [personal, work] scopes");
  });

  it("has no notice within one scope", async () => {
    indexHolds("Acme Corp only");
    const { body } = await call("search_context", { query: "x" });
    expect(body.found).toBe(true);
    expect(body).not.toHaveProperty("boundary_notice");
  });

  it("found is false without a match, and absent when the search could not run", async () => {
    indexHolds();
    expect((await call("search_context", { query: "x" })).body).toMatchObject({ found: false, results: [] });

    availableMock.mockResolvedValue(false);
    const offline = await call("search_context", { query: "x" });
    expect(offline.isError).toBe(true);
    expect(offline.body.code).toBe("EMBEDDING_UNAVAILABLE");
    expect(offline.body).not.toHaveProperty("found");
  });

  it("gives the error's code when a failed search has no message", async () => {
    availableMock.mockResolvedValue(true);
    queryMock.mockRejectedValue(Object.assign(new Error(""), { code: "ECONNREFUSED" }));
    const { body } = await call("search_context", { query: "x" });
    expect(body).toEqual({ error: true, code: "SEARCH_ERROR", message: "Search failed: ECONNREFUSED" });
  });
});
