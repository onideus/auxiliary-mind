import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { createMcpHttpHandler, MCP_MAX_REQUEST_BYTES } from "../mcp-handler.js";
import { createMcpServer } from "../mcp-server.js";

// The real factory, wrapped so one test can make it throw.
vi.mock("../mcp-server.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../mcp-server.js")>();
  return { ...real, createMcpServer: vi.fn(real.createMcpServer) };
});

/**
 * Both protocol generations against the real /mcp handler, in process: no
 * port, no Postgres.
 */
const MCP_URL = "http://localhost/mcp";
const handler = createMcpHttpHandler();

async function connect(options?: ClientOptions): Promise<Client> {
  const client = new Client({ name: "protocol-test", version: "0.0.0" }, options);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    })
  );
  return client;
}

function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
  return handler.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body,
    })
  );
}

/** A raw 2026-07-28 request: the envelope in `_meta` and the headers that must match the body. */
function postModern(
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "protocol-test", version: "0.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  return post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }), {
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...headers,
  });
}

/** JSON-RPC messages carried by an event stream. Resolves only once the stream has ended. */
async function sseMessages(res: Response): Promise<Array<Record<string, unknown>>> {
  return (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data:") && line.slice(5).trim() !== "")
    .map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>);
}

const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

const CLIENTS: Array<[string, string, ClientOptions | undefined]> = [
  ["the initialize handshake", "2025-11-25", undefined],
  ["automatic negotiation", "2026-07-28", { versionNegotiation: { mode: "auto" } }],
  ["a pin to 2026-07-28", "2026-07-28", { versionNegotiation: { mode: { pin: "2026-07-28" } } }],
];

describe.each(CLIENTS)("a client with %s", (_label, version, options) => {
  it(`speaks ${version}: instructions, tools, prompts and tool errors`, async () => {
    const client = await connect(options);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(version);
      expect(client.getInstructions()?.length ?? 0).toBeGreaterThan(0);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("list_handoffs");

      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual(["architect", "plan", "session_start"]);
      const prompt = await client.getPrompt({ name: "architect", arguments: { topic: "storage" } });
      expect(JSON.stringify(prompt.messages)).toContain("storage");

      const refused = await client.callTool({ name: "list_handoffs", arguments: { limit: "ten" } });
      expect(refused.isError).toBe(true);
      const [block, ...rest] = refused.content as Array<{ text: string }>;
      expect(rest).toEqual([]);
      expect(JSON.parse(block.text)).toMatchObject({
        error: true,
        code: "VALIDATION_ERROR",
        parameters: ["limit"],
      });

      await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({
        code: -32602,
      });
    } finally {
      await client.close();
    }
  });
});

describe("tools/list", () => {
  it("is the same for both protocol generations", async () => {
    const older = await connect();
    const newer = await connect({ versionNegotiation: { mode: "auto" } });
    try {
      expect((await newer.listTools()).tools).toEqual((await older.listTools()).tools);
    } finally {
      await older.close();
      await newer.close();
    }
  });
});

describe("refused requests", () => {
  const cases: Array<[string, string, Record<string, string>, number]> = [
    ["an Accept header without both types", PING, { Accept: "application/json" }, 406],
    ["a content type that is not JSON", PING, { "Content-Type": "text/plain" }, 415],
    ["a body that is not JSON", "{nope", {}, 400],
    ["an unknown protocol version", PING, { "MCP-Protocol-Version": "1999-01-01" }, 400],
  ];

  it.each(cases)("answers %s with its own status and a JSON-RPC error", async (_l, body, headers, status) => {
    const res = await post(body, headers);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: expect.any(Number) } });
  });

  it("accepts a body over the SDK's 4 MiB default and refuses one over the cap", async () => {
    const paddedPing = (bytes: number) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { _meta: { pad: "x".repeat(bytes) } } });
    // 15 MiB, not a multiple of the constant: lowering the cap must fail here.
    expect((await post(paddedPing(15 * 1024 * 1024))).status).toBe(200);
    expect((await post(paddedPing(MCP_MAX_REQUEST_BYTES))).status).toBe(413);
  });

  it("answers a batch of 100 messages and refuses one of 101", async () => {
    const batch = (n: number) =>
      JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" })));
    const accepted = await post(batch(100));
    expect(accepted.status).toBe(200);
    expect(new Set((await sseMessages(accepted)).map((m) => m.id)).size).toBe(100);
    expect((await post(batch(101))).status).toBe(400);
  });
});

describe("what the log says", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map(String).join(" ")));
    }
  });
  afterEach(() => {
    for (const method of ["log", "warn", "error"] as const) vi.mocked(console[method]).mockRestore();
  });

  const batchOf101 = JSON.stringify(Array(101).fill(JSON.parse(PING)));
  const refusals: Array<[string, string, Record<string, string>, number, string]> = [
    ["a wrong Accept header", PING, { Accept: "application/json" }, 406, "Not Acceptable"],
    ["a wrong content type", PING, { "Content-Type": "text/plain" }, 415, "Unsupported Media Type"],
    ["an unknown protocol version", PING, { "MCP-Protocol-Version": "1999-01-01" }, 400, "1999-01-01"],
    ["a batch over the limit", batchOf101, {}, 400, "Batch must not exceed 100"],
    ["a body over the cap", "x".repeat(MCP_MAX_REQUEST_BYTES + 1), {}, 413, "too large"],
    ["a 2026-07-28 request whose headers do not match", PING, { "MCP-Protocol-Version": "2026-07-28" }, 400, ""],
  ];

  it.each(refusals)("%s leaves one line with the status and the reason", async (_l, body, headers, status, reason) => {
    expect((await post(body, headers)).status).toBe(status);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`[mcp] Refused with ${status}: `);
    expect(lines[0].toLowerCase()).toContain(reason.toLowerCase());
  });

  it("does not quote a body that is not JSON", async () => {
    expect((await post('{"content": my private text')).status).toBe(400);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[mcp] Refused with 400: ");
    expect(lines[0]).not.toContain("private");
  });

  it("cuts client text and keeps it on one line without control characters", async () => {
    const method = `x\n[forged] line\u001b[31m\u009b\u2028${"y".repeat(100_000)}`;
    const refused = await post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" }
    );
    expect(refused.status).toBe(400);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[forged] line"); // the case is real: the reason quotes the method
    expect(lines[0]).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
    expect(lines[0].length).toBeLessThan(500);
  });

  it("logs a fault in the server as an error with its stack, message cut and cleaned", async () => {
    vi.mocked(createMcpServer).mockImplementationOnce(function brokenFactory() {
      throw new Error(`simulated\nfault ${"z".repeat(10_000)}`);
    });
    expect((await post(PING)).status).toBe(500);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    const [first, ...frames] = lines[0].split("\n");
    expect(first).toContain("[mcp] Error: simulated fault zzz");
    expect(first.length).toBeLessThan(500);
    expect(frames.join("\n")).toContain("brokenFactory");
  });

  it("stays silent for a request that is served", async () => {
    await (await post(PING)).text();
    await (await postModern("tools/list", {})).text();
    expect(lines).toEqual([]);
  });
});

describe("event streams on 2026-07-28", () => {
  it("answers a tool call with an event stream that ends with the result", async () => {
    // A refused argument keeps this off the disk and the database.
    const res = await postModern(
      "tools/call",
      { name: "list_handoffs", arguments: { limit: "ten" } },
      { "Mcp-Name": "list_handoffs" }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect((await sseMessages(res)).at(-1)).toMatchObject({ id: 1, result: { isError: true } });
  });

  it("ends a change-notification subscription at once, because the lists never change", async () => {
    const res = await postModern("subscriptions/listen", {
      notifications: { toolsListChanged: true, promptsListChanged: true },
    });
    expect(JSON.stringify(await sseMessages(res))).toContain("notifications/subscriptions/acknowledged");
  }, 5_000);
});
