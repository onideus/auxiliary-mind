import { Client, InMemoryTransport, type Tool } from "@modelcontextprotocol/client";
import { config } from "../../config.js";
import { createMcpServer } from "../../mcp-server.js";
import type { McpServer } from "@modelcontextprotocol/server";

export interface ToolsListOptions {
  /** config.legacyToolNames for the registration (read at registration time). */
  legacyToolNames: boolean;
  /** process.env.ENTITY_TOOLS for the registration; undefined deletes it. */
  entityTools: string | undefined;
}

/**
 * Build the real MCP server with createMcpServer(), connect an SDK client over
 * an in-memory transport and return what tools/list returns. No Postgres, no
 * network, no spawned process. config.legacyToolNames and ENTITY_TOOLS are
 * set for the call and restored afterwards.
 */
export async function listToolsInMemory(opts: ToolsListOptions): Promise<Tool[]> {
  return (await connectInMemory(opts)).tools;
}

/** listToolsInMemory plus the server `instructions` from the initialize response. */
export async function connectInMemory(
  opts: ToolsListOptions
): Promise<{ tools: Tool[]; instructions: string | undefined }> {
  return withInMemoryClient(opts, async (client) => ({
    tools: (await client.listTools()).tools,
    instructions: client.getInstructions(),
  }));
}

/** Run `use` with an SDK client connected to the real server, for calling tools. */
export async function withInMemoryClient<T>(
  opts: ToolsListOptions,
  use: (client: Client) => Promise<T>
): Promise<T> {
  // config is a plain mutable object; if it is ever Object.freeze()d, this
  // assignment throws (ESM modules are strict) and the helper needs another way in.
  const mutableConfig = config as { legacyToolNames: boolean };
  const savedLegacy = mutableConfig.legacyToolNames;
  const savedEntityTools = process.env.ENTITY_TOOLS;
  mutableConfig.legacyToolNames = opts.legacyToolNames;
  if (opts.entityTools === undefined) delete process.env.ENTITY_TOOLS;
  else process.env.ENTITY_TOOLS = opts.entityTools;

  try {
    return await withClientFor(createMcpServer(), use);
  } finally {
    mutableConfig.legacyToolNames = savedLegacy;
    if (savedEntityTools === undefined) delete process.env.ENTITY_TOOLS;
    else process.env.ENTITY_TOOLS = savedEntityTools;
  }
}

/** Run `use` with an SDK client connected to `server` over an in-memory transport. */
export async function withClientFor<T>(
  server: McpServer,
  use: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ name: "in-memory-test", version: "0.0.0" });
  try {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** A tool's reply as a caller sees it: the MCP error flag, the number of blocks, the JSON body. */
export interface ToolReply {
  isError: boolean | undefined;
  blocks: number;
  body: Record<string, unknown>;
}

export async function callToolOn(
  client: Client,
  name: string,
  args?: Record<string, unknown>
): Promise<ToolReply> {
  const result = await client.callTool({ name, ...(args ? { arguments: args } : {}) });
  const content = result.content as Array<{ type: string; text: string }>;
  return {
    isError: result.isError as boolean | undefined,
    blocks: content.length,
    body: JSON.parse(content[0].text) as Record<string, unknown>,
  };
}
