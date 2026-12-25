import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "./mcp-server.js";

// The HTTP side of the MCP endpoint, kept free of import-time side effects so
// tests can call it without a listening socket.

/**
 * Largest request body /mcp accepts. The SDK default is 4 MiB; a content field
 * near its limit can pass that once JSON-escaped, so the cap is explicit.
 */
export const MCP_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * One stateless McpServer per request. Serves the 2026-07-28 protocol revision
 * and, through the SDK's `legacy: "stateless"` mode, clients that still open
 * with `initialize`.
 *
 * `responseMode: "sse"` makes every tool reply one short event stream that ends
 * with the result. With the SDK's default, a 2026-07-28 client receives nothing,
 * not even headers, until the tool has finished, and a proxy can give up on a
 * slow one. As a stream, the headers go out at once and the SDK sends a comment
 * line every 15 seconds.
 */
export function createMcpHttpHandler(): McpHttpHandler {
  return createMcpHandler(() => createMcpServer(), {
    legacy: "stateless",
    responseMode: "sse",
    maxRequestBodySize: MCP_MAX_REQUEST_BYTES,
    onerror: (err) => console.warn(`[${new Date().toISOString()}] [mcp] ${err.message}`),
  });
}
