import { z } from "zod";
import type {
  CallToolResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { errorText } from "../db/error-text.js";
import { PayloadTooLargeError } from "./validation.js";

// The one module that checks a tool's arguments and builds its reply. A tool
// file registers through registerTool (tool-aliases.ts), which calls addTool,
// and answers with jsonResponse, errorResponse or failureResponse.

// ── Replies ──────────────────────────────────────────────────────

/**
 * Every reply: one text block holding one JSON object. An object with
 * `error: true` also sets the MCP `isError` flag.
 */
export function jsonResponse(data: object): CallToolResult {
  const content = [{ type: "text" as const, text: JSON.stringify(data) }];
  return (data as { error?: unknown }).error === true ? { content, isError: true } : { content };
}

/** `extra` holds the fields some errors carry for the caller, such as `current`. */
export function errorResponse(
  message: string,
  code: string,
  extra: Record<string, unknown> = {}
): CallToolResult {
  return jsonResponse({ error: true, code, message, ...extra });
}

/**
 * SQLSTATEs that mean the caller's input is at fault. Not the whole of class
 * 22: the rest of it (22012, division by zero) can only come from our own SQL,
 * and blaming the input would have a caller try other input for ever.
 */
const INPUT_SQLSTATES: ReadonlySet<string> = new Set([
  "22021", // character_not_in_repertoire: a NUL character in a text
  "22P05", // untranslatable_character: the same inside JSON
  "22P02", // invalid_text_representation
  "22007", // invalid_datetime_format
  "22008", // datetime_field_overflow
  "22009", // invalid_time_zone_displacement_value
  "54000", // program_limit_exceeded: too large for the full-text index
]);

/**
 * The reply for an error thrown while a tool was working. `context` goes in
 * front of the error's own message.
 */
export function failureResponse(err: unknown, context = ""): CallToolResult {
  const message = context + errorText(err);
  if (err instanceof PayloadTooLargeError) {
    const { field, actual, max } = err;
    return errorResponse(message, "VALIDATION_ERROR", { field, actual, max });
  }
  const sqlState = (err as { code?: unknown } | null | undefined)?.code;
  const inputAtFault = typeof sqlState === "string" && INPUT_SQLSTATES.has(sqlState);
  return errorResponse(message, inputAtFault ? "VALIDATION_ERROR" : "DB_ERROR");
}

// ── Parameters ───────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export const UUID_MESSAGE = "must be a UUID";

/**
 * An id parameter. Not `z.string().uuid()`: that refuses ids Postgres accepts
 * (it checks the version digit) and publishes a long pattern in every schema.
 */
export function uuid() {
  return z.string().refine(isUuid, UUID_MESSAGE);
}

/** True when the arguments hold nothing at `path`: the parameter was not sent. */
function isMissing(args: unknown, path: ReadonlyArray<PropertyKey>): boolean {
  let value = args;
  for (const key of path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return true;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value === undefined;
}

/**
 * The reply for arguments that do not fit a tool's schema. It names what is
 * wrong and where, never the values that were sent.
 */
function invalidArguments(
  tool: string,
  accepted: string[],
  args: unknown,
  issues: ReadonlyArray<z.core.$ZodIssue>
): CallToolResult {
  const problems: string[] = [];
  const paths: string[] = [];
  const add = (path: ReadonlyArray<PropertyKey>, describe: (at: string) => string) => {
    const at = path.map(String).join(".") || "arguments";
    problems.push(describe(at));
    if (!paths.includes(at)) paths.push(at);
  };
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) add([...issue.path, key], (at) => `unknown parameter '${at}'`);
    } else if (isMissing(args, issue.path)) {
      add(issue.path, (at) => `missing parameter '${at}'`);
    } else {
      add(issue.path, (at) => `${at}: ${issue.message}`);
    }
  }
  return errorResponse(
    `${tool}: ${problems.join("; ")}. Parameters: ${accepted.join(", ") || "none"}`,
    "VALIDATION_ERROR",
    { parameters: paths }
  );
}

// ── Registration ─────────────────────────────────────────────────

/**
 * What a tool does to the store, published as MCP tool hints. The protocol
 * reads a missing readOnlyHint as false and a missing openWorldHint as true.
 * So every tool whose own work stays in this store says `openWorldHint: false`,
 * and `add-external`, which exists to send text to a model, says nothing. The
 * hint does not cover ENTITY_EXTRACTION_ENABLED, which has the server send saved
 * notes and handoffs to the extraction provider in the background.
 */
const TOOL_HINTS = {
  /** Changes nothing. */
  read: { readOnlyHint: true, openWorldHint: false },
  /**
   * Adds a record or text; nothing is lost. A save may still compact the
   * previous handoff, with a copy of the original kept on disk.
   */
  add: { destructiveHint: false, openWorldHint: false },
  /** `add`, for a tool that also sends stored text to a model. */
  "add-external": { destructiveHint: false },
  /** Overwrites or deletes existing records. */
  change: { destructiveHint: true, openWorldHint: false },
} as const satisfies Record<string, ToolAnnotations>;

export type ToolKind = keyof typeof TOOL_HINTS;

/** What a tool implements: parsed arguments and the SDK's request context in, a result out. */
export type ToolHandler<Shape extends z.ZodRawShape> = (
  args: z.output<z.ZodObject<Shape>>,
  ctx: ServerContext
) => Promise<CallToolResult>;

/**
 * The one place a tool reaches the SDK. `tolerated` names parameters that the
 * check lets through although the schema does not publish them; the handler
 * gets them too, and has to say in its reply what it did with them.
 */
export function addTool<Shape extends z.ZodRawShape>(
  mcpServer: McpServer,
  name: string,
  description: string,
  kind: ToolKind,
  shape: Shape,
  handler: ToolHandler<Shape>,
  tolerated: readonly string[] = []
): void {
  // Strict: an unknown parameter is refused, and `additionalProperties: false`
  // is published. The meta call removes the `$schema` line, which costs about
  // 60 characters per tool in tools/list and says nothing a client needs.
  const strict = z.strictObject(shape).meta({ $schema: undefined });
  const accepted =
    tolerated.length === 0
      ? strict
      : z.strictObject({
          ...Object.fromEntries(tolerated.map((name) => [name, z.unknown().optional()])),
          ...shape,
        });

  // The SDK checks the arguments before it calls a tool, and answers a failure
  // with plain text. So it gets a schema that publishes the strict one but
  // accepts every value, and the check happens below, with our own reply. The
  // cast is needed because the spread loses zod's input and output types.
  const inputSchema = {
    "~standard": { ...strict["~standard"], validate: (value: unknown) => ({ value }) },
  } as StandardSchemaWithJSON<unknown, unknown>;

  mcpServer.registerTool(
    name,
    { description, inputSchema, annotations: TOOL_HINTS[kind] },
    async (raw: unknown, ctx: ServerContext) => {
      const args = raw ?? {};
      const parsed = accepted.safeParse(args);
      if (!parsed.success) {
        return invalidArguments(name, Object.keys(shape), args, parsed.error.issues);
      }
      try {
        return await handler(parsed.data as z.output<z.ZodObject<Shape>>, ctx);
      } catch (err) {
        console.error(`[${name}] unexpected error:`, err);
        return errorResponse(errorText(err), "INTERNAL_ERROR");
      }
    }
  );
}
