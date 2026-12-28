/**
 * A short reason for a log line. When both IPv4 and IPv6 are refused, some
 * Node versions give an error with an empty message and only a code.
 */
export function errorText(err: unknown): string {
  const { message, code } = (err ?? {}) as { message?: unknown; code?: unknown };
  if (typeof message === "string" && message.trim() !== "") return message.trim();
  if (typeof code === "string" && code !== "") return code;
  return "unknown error";
}
