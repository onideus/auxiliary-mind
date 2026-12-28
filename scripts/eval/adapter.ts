/**
 * The only file of `npm run eval` that knows tool names and reply shapes.
 * A renamed search tool needs one entry here.
 *
 * Anything unexpected throws: a changed reply must never read as "found nothing".
 */

import { DEPTH, type ResultItem } from "./score.js";

/** The run could not be measured. The message is printed, so it never holds data from the set or a reply. */
export class UnmeasuredError extends Error {}

/** The one client method used here, written out so that no MCP SDK version is tied to this file. */
export interface ToolCaller {
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<Record<string, unknown>>;
}

/** The part of a `tools/list` entry used here. */
export interface ListedTool {
  name: string;
  inputSchema: { properties?: object };
}

export interface SearchTool {
  name: string;
  /** Name of the parameter that takes the search words. */
  queryParam: string;
  params: string[];
  /** The reply field that holds the results. */
  list: string;
  /** Record type of every result, or null when each result names its own. */
  type: string | null;
}

export interface SearchTools {
  main: SearchTool;
  keyword: SearchTool[];
}

export interface SearchInput {
  query: string;
  scope?: string;
}

/** Main search, first match wins. */
const MAIN_TOOLS = ["recall", "search_context"];
/** Keyword search per type: search_<list>, else list_<list> when it takes search words. */
const TYPES = [
  { type: "note", list: "notes" },
  { type: "task", list: "tasks" },
  { type: "artifact", list: "artifacts" },
];
const QUERY_PARAMS = ["query", "keyword"];

function describeTool(tool: ListedTool, list: string, type: string | null): SearchTool | null {
  const params = Object.keys(tool.inputSchema.properties ?? {});
  const queryParam = QUERY_PARAMS.find((name) => params.includes(name));
  return queryParam === undefined ? null : { name: tool.name, queryParam, params, list, type };
}

/** Choose the search tools from the reply to `tools/list`. */
export function chooseTools(listed: ListedTool[]): SearchTools {
  const find = (name: string) => listed.find((tool) => tool.name === name);
  const required = (tool: ListedTool, list: string, type: string | null): SearchTool => {
    const described = describeTool(tool, list, type);
    if (!described) throw new UnmeasuredError(`${tool.name} has no parameter for the search words`);
    return described;
  };

  const main = MAIN_TOOLS.map(find).find((tool) => tool !== undefined);
  if (!main) throw new UnmeasuredError(`the server offers no main search (${MAIN_TOOLS.join(" or ")})`);

  const keyword: SearchTool[] = [];
  for (const { type, list } of TYPES) {
    const search = find(`search_${list}`);
    const lister = find(`list_${list}`);
    if (search) {
      keyword.push(required(search, list, type));
    } else if (lister) {
      const described = describeTool(lister, list, type);
      if (described) keyword.push(described);
    }
  }
  return { main: required(main, "results", null), keyword };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An error code that is safe to print: a number or an identifier, never a sentence. */
export function printableCode(value: unknown): string {
  if (typeof value === "number") return `code ${value}`;
  if (typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value)) return `code ${value}`;
  return "no code";
}

/** The first text block that parses as a JSON object; a prose notice can come before it. */
function readBody(reply: Record<string, unknown>): Record<string, unknown> | null {
  const blocks: unknown[] = Array.isArray(reply.content) ? reply.content : [];
  for (const block of blocks) {
    if (!isObject(block) || typeof block.text !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isObject(parsed)) return parsed;
    } catch {
      // Not the JSON block.
    }
  }
  return null;
}

/** All text a reader of the item sees. The successor's title belongs to another record. */
function readableText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(readableText).join("\n");
  if (!isObject(value)) return "";
  return Object.entries(value)
    .filter(([key]) => key !== "successor_title")
    .map(([, child]) => readableText(child))
    .join("\n");
}

function readItem(tool: SearchTool, item: unknown): ResultItem {
  const type = isObject(item) ? (tool.type ?? item.content_type) : null;
  const id = isObject(item) ? (tool.type ? item.id : item.content_id) : null;
  if (typeof type !== "string" || typeof id !== "string" || type === "" || id === "") {
    throw new UnmeasuredError(`${tool.name} returned a result without a type or an id`);
  }
  // A long handoff comes back in parts, "<file>#chunk_<n>".
  const record = type === "handoff" ? id.replace(/#chunk_\d+$/, "") : id;
  return { ref: `${type}:${record}`, text: readableText(item) };
}

/** Several parts of one record count as one result, at the position of the first. */
function joinParts(items: ResultItem[]): ResultItem[] {
  const byRef = new Map<string, ResultItem>();
  for (const item of items) {
    const known = byRef.get(item.ref);
    if (known) known.text += `\n${item.text}`;
    else byRef.set(item.ref, item);
  }
  return [...byRef.values()];
}

/**
 * Call one search tool. Returns null when the tool says that semantic search is
 * unavailable. "Nothing on record" is an empty list; if a reply gains a field
 * that says so, read it here.
 */
async function search(caller: ToolCaller, tool: SearchTool, input: SearchInput): Promise<ResultItem[] | null> {
  const wanted: Record<string, unknown> = { [tool.queryParam]: input.query, limit: DEPTH, scope: input.scope };
  const args = Object.fromEntries(
    Object.entries(wanted).filter(([name, value]) => value !== undefined && tool.params.includes(name))
  );

  let reply: Record<string, unknown>;
  try {
    reply = await caller.callTool({ name: tool.name, arguments: args });
  } catch (err) {
    // The message can quote the query.
    throw new UnmeasuredError(`${tool.name} failed (${printableCode((err as { code?: unknown } | null)?.code)})`);
  }
  const body = readBody(reply);
  if (reply.isError === true || (body !== null && body.error !== undefined && body.error !== false)) {
    if (body?.code === "EMBEDDING_UNAVAILABLE") return null;
    throw new UnmeasuredError(`${tool.name} returned an error (${printableCode(body?.code)})`);
  }
  const list = body?.[tool.list];
  if (!Array.isArray(list)) throw new UnmeasuredError(`${tool.name} returned a reply without "${tool.list}"`);
  return joinParts(list.map((item) => readItem(tool, item)));
}

/** The main search. null = not available in this run (no embedding server). */
export function searchMain(caller: ToolCaller, tools: SearchTools, input: SearchInput): Promise<ResultItem[] | null> {
  return search(caller, tools.main, input);
}

/** The keyword tools, one result list per tool. */
export async function searchKeyword(
  caller: ToolCaller,
  tools: SearchTools,
  input: SearchInput
): Promise<ResultItem[][]> {
  const lists: ResultItem[][] = [];
  for (const tool of tools.keyword) {
    const items = await search(caller, tool, input);
    if (items === null) throw new UnmeasuredError(`${tool.name} returned an error (code EMBEDDING_UNAVAILABLE)`);
    lists.push(items);
  }
  return lists;
}
