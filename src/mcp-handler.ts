import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "./mcp-server.js";

// The HTTP side of the MCP endpoint, kept free of import-time side effects so
// tests can call it without a listening socket.

/**
 * Largest request body /mcp accepts. The SDK default is 4 MiB; a content field
 * near its limit can pass that once JSON-escaped, so the cap is explicit.
 */
export const MCP_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/** Longest piece of an error message one log line carries. */
const MAX_LOGGED_MESSAGE_CHARS = 300;

/** Messages can quote what the client sent: cut them, and turn control characters and line breaks into spaces. */
function forLog(message: string): string {
  return message.slice(0, MAX_LOGGED_MESSAGE_CHARS).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ");
}

function logFault(err: Error): void {
  // The stack repeats the raw message before its frames; keep only the frames.
  const stack = err.stack ?? "";
  const messageAt = stack.indexOf(err.message);
  const frames = messageAt === -1 ? "" : stack.slice(messageAt + err.message.length);
  console.error(`[${new Date().toISOString()}] [mcp] ${err.name}: ${forLog(err.message)}${frames}`);
}

/**
 * A refusal (4xx) is logged from its own reply: the SDK reports some refusals to
 * the handler's `onerror`, some only to the per-request server and a 413 nowhere,
 * and its message for bad JSON quotes the body. The reply always has the reason.
 */
async function logRefusal(response: Response): Promise<void> {
  const body = (await response.clone().json().catch(() => null)) as { error?: { message?: unknown } } | null;
  const reason = typeof body?.error?.message === "string" ? forLog(body.error.message) : "no reason given";
  console.warn(`[${new Date().toISOString()}] [mcp] Refused with ${response.status}: ${reason}`);
}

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
 *
 * The SDK turns every error into a reply, so this is also where they are logged:
 * one line for a refused request, and the stack for a fault of our own.
 */
export function createMcpHttpHandler(): McpHttpHandler {
  // What the SDK reports while it works out one reply. Whether that is a refusal
  // or a fault is known only from the reply's status.
  const reported = new AsyncLocalStorage<{ errors: Error[]; replied: boolean }>();

  const handler = createMcpHandler(() => createMcpServer(), {
    legacy: "stateless",
    responseMode: "sse",
    maxRequestBodySize: MCP_MAX_REQUEST_BYTES,
    onerror: (err) => {
      const request = reported.getStore();
      if (request && !request.replied) request.errors.push(err);
      else logFault(err);
    },
  });

  return {
    ...handler,
    fetch: (request, options) => {
      const current = { errors: [] as Error[], replied: false };
      return reported.run(current, async () => {
        const response = await handler.fetch(request, options);
        current.replied = true;
        if (response.status >= 400 && response.status < 500) await logRefusal(response);
        else current.errors.forEach(logFault);
        return response;
      });
    },
  };
}
