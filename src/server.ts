import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { version } from "./mcp-server.js";
import { createMcpHttpHandler } from "./mcp-handler.js";
import { registerSyncRoutes } from "./sync/routes.js";
import { registerProvider } from "./entities/registry.js";
import { createOllamaProviderFromConfig } from "./entities/providers/ollama.js";
import { createApiProviderFromConfig } from "./entities/providers/api.js";
import { ensureDataDir } from "./storage/json-store.js";
import { DatabaseNewerError, runMigrations } from "./db/migrate.js";
import { startMigrationRetry, type MigrationRetry } from "./db/migration-retry.js";
import {
  databaseReadyMessage,
  describeStartupProblem,
  getDatabaseState,
  isDatabaseExpected,
  isFinalStartupError,
  newerDatabaseMessage,
} from "./db/status.js";
import { pool } from "./db/client.js";
import { backfillHandoffChanges } from "./db/changes.js";
import { isEmbeddingAvailable } from "./embeddings/client.js";
import { reconcileIndexQueue, startQueueTimer, workQueueOnce } from "./embeddings/queue.js";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const app = new Hono();

// CORS for browser-based MCP clients
app.use(
  "/*",
  cors({
    origin: config.corsOrigins,
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "mcp-session-id",
      "mcp-protocol-version",
      "mcp-method",
      "mcp-name",
    ],
    exposeHeaders: ["WWW-Authenticate", "mcp-session-id"],
  })
);

// ── Request logger ────────────────────────────────────────
app.use("/*", async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  console.log(`[${new Date().toISOString()}] [req] ${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
});

// Cache the embedding-availability probe so frequent /health polls (load
// balancers, NAS watchdogs) don't hammer the TEI backend on every request,
// and so a slow/degraded TEI doesn't add its full 2s timeout to every health
// check. TTL is short enough that a real outage is reflected within ~10s.
const HEALTH_EMBED_CACHE_MS = 10_000;
let cachedEmbeddingAvailable: boolean | null = null;
let cachedEmbeddingCheckedAt = 0;

async function getEmbeddingAvailableForHealth(): Promise<boolean | null> {
  const now = Date.now();
  if (now - cachedEmbeddingCheckedAt < HEALTH_EMBED_CACHE_MS) {
    return cachedEmbeddingAvailable;
  }
  try {
    cachedEmbeddingAvailable = await isEmbeddingAvailable();
  } catch {
    cachedEmbeddingAvailable = null;
  }
  cachedEmbeddingCheckedAt = now;
  return cachedEmbeddingAvailable;
}

// ── Health endpoint — intentional auth bypass ──────────────────────────────
// Authentication is enforced upstream by mcp-auth-proxy; there is no
// in-process auth middleware. This is the only route that must remain
// reachable without going through that proxy. Response is intentionally
// minimal — no user data, no system state, no infrastructure topology —
// to limit exposure on this unauthenticated surface. Do NOT add additional
// unauthenticated paths; this exception is scoped to operational monitoring.
app.get("/health", async (c) => {
  // embedding_status.available is a fast HEAD-style check (~2s cap) with
  // graceful failure — cached for HEALTH_EMBED_CACHE_MS so health polls don't
  // probe TEI on every request.
  const embeddingAvailable = await getEmbeddingAvailableForHealth();
  return c.json({
    status: "ok",
    version,
    uptime: Math.floor(process.uptime()),
    embedding_status: { available: embeddingAvailable },
  });
});

async function isDataDirWritable(): Promise<boolean> {
  try {
    const probePath = join(config.dataDir, `.ready-probe-${randomUUID()}`);
    await writeFile(probePath, "ok", "utf-8");
    await unlink(probePath);
    return true;
  } catch {
    return false;
  }
}

// Readiness check — verifies the data directory is writable by round-tripping
// a temp file, and asks the database for its state at the time of the request.
// Same unauthenticated surface rules as /health apply, so `database` is one
// word from a fixed list (DatabaseState): never a host, an error text or a
// file name.
app.get("/health/ready", async (c) => {
  const [writable, database] = await Promise.all([isDataDirWritable(), getDatabaseState()]);
  const ready = writable && (database === "ok" || database === "not_configured");
  return c.json(
    {
      status: ready ? "ok" : "degraded",
      writable,
      database,
      uptime: Math.floor(process.uptime()),
    },
    ready ? 200 : 503
  );
});

// ── Sync HTTP routes (bearer-token auth boundary) ──────────
// These are plain HTTP endpoints, not MCP tools — the mobile client can't
// participate in the interactive OAuth flow used by mcp-auth-proxy, so sync
// has its own pluggable auth boundary. The routes are inert (401 on every
// request) until SYNC_BEARER_TOKEN is set OR a deployment installs its own
// SyncAuthenticator implementation.
registerSyncRoutes(app);

// ── MCP transport route (authenticated) ─────────────────────
// One stateless McpServer per request; see mcp-handler.ts.
const mcpHandler = createMcpHttpHandler();

/**
 * Extract the SSE `data:` payload from a buffered MCP response body so we
 * can derive the JSON-RPC status (success vs. error) for structured response
 * logs. Returns null when the body is not parseable — callers fall back to
 * the "unknown" status.
 *
 * Concatenates consecutive `data:` lines per the SSE spec (multi-line
 * payloads are joined with "\n" before being parsed as JSON). Today MCP
 * single-lines its payloads, but supporting the multi-line form keeps status
 * detection working if the transport ever emits chunked SSE data.
 */
function parseSseDataPayload(text: string): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return null;
  try {
    return JSON.parse(dataLines.join("\n").trim()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Inspect a parsed JSON-RPC envelope to derive a friendly tool label for
 * logs. For tools/call, returns the tool name. For other methods (tools/list,
 * initialize, etc.), returns the bare method. Null when shape is unrecognized.
 */
function deriveToolLabel(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const env = body as Record<string, unknown>;
  const method = typeof env.method === "string" ? env.method : null;
  if (method === "tools/call") {
    const params = env.params as Record<string, unknown> | undefined;
    const name = params?.name;
    return typeof name === "string" ? name : method;
  }
  return method;
}

// Truncation cap for the optional body field on response logs. Even with
// LOG_RESPONSE_BODIES=true we never want a single search hit to balloon log
// pipeline storage — large payloads are summarized.
const RESPONSE_BODY_LOG_MAX_BYTES = 4096;

app.post("/mcp", async (c) => {
  const correlationId = randomUUID();
  const start = Date.now();
  const logResponseBodies = process.env.LOG_RESPONSE_BODIES === "true";

  // Tee the request body so the logger can derive the tool label and JSON-RPC
  // id without blocking the request path. The clone itself is a cheap Request
  // wrapper — the expensive .json() buffer/parse happens inside the
  // queueMicrotask below, after the response is already on the wire.
  const requestClone = c.req.raw.clone();

  let response: Response;
  let handlerError: Error | null = null;
  try {
    response = await mcpHandler.fetch(c.req.raw);
  } catch (err) {
    handlerError = err as Error;
    console.error(`[${new Date().toISOString()}] [mcp] Handler error:`, err);
    response = c.json(
      { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null },
      500
    );
  }

  // Tee the body before returning so the async logger reads the clone while
  // the framework streams the original to the client. The actual buffered
  // read happens after we hand back the response — body size/status detection
  // must not add latency to the request path (spec constraint).
  const cloned = response.clone();
  const httpStatus = response.status;
  // Snapshot server latency BEFORE queueing the microtask. Computing this
  // inside logMcpResponse (after awaiting both body reads) would inflate the
  // metric with microtask scheduling + body buffering time, especially for
  // large search_context / handoff payloads.
  const durationMs = Date.now() - start;
  queueMicrotask(() => {
    void logMcpResponse({
      requestClone,
      cloned,
      handlerError,
      logResponseBodies,
      correlationId,
      httpStatus,
      durationMs,
    });
  });

  return response;
});

interface ResponseLogOptions {
  requestClone: Request;
  cloned: Response;
  handlerError: Error | null;
  logResponseBodies: boolean;
  correlationId: string;
  httpStatus: number;
  durationMs: number;
}

/**
 * How a JSON-RPC reply ended, for the log line. A tool error arrives as a
 * result that carries `isError`. Null when the reply has neither part.
 */
function rpcStatus(reply: Record<string, unknown>): "success" | "error" | null {
  if (reply.error) return "error";
  if (!reply.result) return null;
  return (reply.result as { isError?: unknown }).isError === true ? "error" : "success";
}

/**
 * Read the cloned response body and emit a structured log line. Runs after
 * the response has been handed back so it adds zero latency to the request
 * path. Reading must be fully best-effort — a stream error here cannot
 * affect what the client receives.
 */
async function logMcpResponse(opts: ResponseLogOptions): Promise<void> {
  // Outer try/catch ensures a logging bug (e.g. a synchronous throw while
  // assembling the entry) becomes a warning, not an unhandled rejection.
  try {
    // Parse the cloned request body here (off the hot path) to derive the tool
    // label and JSON-RPC id for the log entry. A malformed body just means the
    // log line lacks those fields — the transport rejected it on its own clone.
    let toolLabel: string | null = null;
    let requestId: unknown = null;
    try {
      // A refused oversized body is never read to its end, so waiting for it
      // could wait for ever and lose this log line.
      const parsedReq = opts.httpStatus === 413 ? null : await opts.requestClone.json();
      toolLabel = deriveToolLabel(parsedReq);
      if (parsedReq && typeof parsedReq === "object") {
        requestId = (parsedReq as Record<string, unknown>).id ?? null;
      }
    } catch {
      // Malformed JSON — leave label/id null.
    }

    let resultStatus: "success" | "error" | "unknown" = opts.handlerError ? "error" : "unknown";
    let sizeBytes = 0;
    let bodyForLog: string | null = null;
    try {
      const bodyText = await opts.cloned.text();
      sizeBytes = Buffer.byteLength(bodyText, "utf-8");
      if (opts.logResponseBodies) {
        bodyForLog =
          sizeBytes > RESPONSE_BODY_LOG_MAX_BYTES
            ? bodyText.slice(0, RESPONSE_BODY_LOG_MAX_BYTES) + "...[truncated]"
            : bodyText;
      }

      const sseData = parseSseDataPayload(bodyText);
      if (sseData) {
        resultStatus = rpcStatus(sseData) ?? resultStatus;
      } else {
        // Non-SSE responses (transport errors, 405s) are plain JSON.
        try {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          resultStatus = rpcStatus(parsed) ?? resultStatus;
        } catch {
          // Best-effort — leave resultStatus as is.
        }
      }
    } catch {
      // Cloning/reading must never break logging; emit with whatever we have.
    }

    const logEntry: Record<string, unknown> = {
      level: opts.handlerError || opts.httpStatus >= 500 ? "error" : "info",
      type: "mcp_response",
      correlation_id: opts.correlationId,
      tool: toolLabel,
      request_id: requestId,
      status: resultStatus,
      http_status: opts.httpStatus,
      duration_ms: opts.durationMs,
      size_bytes: sizeBytes,
    };
    if (bodyForLog !== null) logEntry.body = bodyForLog;
    console.log(JSON.stringify(logEntry));
  } catch (err) {
    console.warn(`[mcp] response logger failed:`, (err as Error)?.message ?? err);
  }
}

// Stateless mode: GET and DELETE are not supported
app.get("/mcp", async (c) => {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    },
    405
  );
});

app.delete("/mcp", async (c) => {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    },
    405
  );
});

// Initialize and start
let httpServer: ReturnType<typeof serve>;
let migrationRetry: MigrationRetry | undefined;
let queueTimer: ReturnType<typeof startQueueTimer> | undefined;

async function migrateAndReport(): Promise<void> {
  console.log(databaseReadyMessage(await runMigrations()));
}

function logDatabaseProblem(err: unknown): void {
  const { level, text } = describeStartupProblem(err, isDatabaseExpected());
  console[level](text);
}

async function main() {
  await ensureDataDir();
  let migrated = false;
  let retryMigrations = false;
  try {
    await migrateAndReport();
    migrated = true;
  } catch (err) {
    if (err instanceof DatabaseNewerError) {
      // The one database problem that stops startup: this version's writes
      // would not fit the newer schema, and even handoffs write to the change log.
      console.error(newerDatabaseMessage(err.unknownMigrations, version, "starting"));
      process.exit(1);
    }
    logDatabaseProblem(err);
    retryMigrations = !isFinalStartupError(err);
  }

  // Register entity extraction providers based on config
  try {
    if (config.ollamaBaseUrl) {
      registerProvider(createOllamaProviderFromConfig());
      console.log("[startup] Registered entity provider: ollama");
    }
    if (config.entityApiKey) {
      const apiProvider = createApiProviderFromConfig();
      if (apiProvider) {
        registerProvider(apiProvider);
        console.log("[startup] Registered entity provider: api");
      }
    }
    // mcp-sampling registers its available() check per-request; no startup registration needed
  } catch (err) {
    console.warn("[startup] Entity provider registration skipped:", (err as Error).message);
  }

  // Seed entities from deployment-local file (graceful — skips if file or DB missing)
  try {
    const { seedEntities } = await import("./db/seed-entities.js");
    await seedEntities();
  } catch (err) {
    console.warn("[startup] Entity seeding skipped:", (err as Error).message);
  }

  // Reconcile the change log with handoff files on disk. Handoff writes use
  // appendChangeBestEffort, which silently swallows Postgres outages so the
  // file-mode graceful-degradation path stays intact. Without this backfill,
  // any handoff written during a DB outage would be permanently invisible to
  // /sync/changes even after recovery. Startup-time reconciliation is the
  // right place: DB outages typically end with a restart, and the pass is
  // idempotent (already-logged filenames are skipped).
  try {
    const result = await backfillHandoffChanges();
    if (result.backfilled > 0) {
      console.log(
        `[startup] Backfilled handoff change-log entries: scanned=${result.scanned}, backfilled=${result.backfilled}`
      );
    } else if (result.skipped_reason) {
      console.log(
        `[startup] Handoff change-log backfill skipped: ${result.skipped_reason}`
      );
    }
  } catch (err) {
    console.warn("[startup] Handoff change-log backfill errored:", (err as Error).message);
  }

  // Queue what is neither indexed nor queued. Without the migrations there may
  // be no queue to write to; the retry below does this when they succeed.
  if (migrated) {
    await reconcileIndexQueue();
  } else if (retryMigrations) {
    migrationRetry = startMigrationRetry(
      migrateAndReport,
      async () => {
        await reconcileIndexQueue();
        await workQueueOnce();
      },
      {
        isFinal: isFinalStartupError,
        onFinal: (err) => {
          if (err instanceof DatabaseNewerError) {
            console.error(newerDatabaseMessage(err.unknownMigrations, version, "running"));
            void shutdown("newer database found", 1);
          } else {
            logDatabaseProblem(err);
          }
        },
        onFailed: (err) => {
          // "No database configured" is said once, at startup. A deployment
          // that uses only handoffs would otherwise log it every 15 minutes.
          if (describeStartupProblem(err, isDatabaseExpected()).level !== "info") {
            logDatabaseProblem(err);
          }
        },
      }
    );
  }

  httpServer = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: "0.0.0.0",
    },
    (info) => {
      console.log(
        `${config.serverName} MCP server running on http://localhost:${info.port}`
      );
      if (config.embeddingDrainIntervalMs > 0) {
        queueTimer = startQueueTimer(config.embeddingDrainIntervalMs);
      }
    }
  );

  // Work on what is queued. Not awaited: a long queue or a slow embedding
  // server must not delay startup. Never rejects.
  void workQueueOnce();
}

const SHUTDOWN_LIMIT_MS = 5_000;

// Graceful shutdown — close HTTP server and drain pg pool on container stop,
// or when the database turns out to be from a newer version
async function shutdown(reason: string, exitCode = 0) {
  console.log(`[shutdown] ${reason}, draining...`);
  migrationRetry?.stop();
  queueTimer?.stop();
  // pool.end() waits for every query, and one can wait on a lock for ever. An
  // open transaction is rolled back.
  setTimeout(() => {
    console.warn("[shutdown] Database still busy, stopping without waiting for it");
    process.exit(exitCode);
  }, SHUTDOWN_LIMIT_MS);
  httpServer?.close();
  await pool.end();
  process.exit(exitCode);
}
process.on("SIGTERM", () => shutdown("SIGTERM received"));
process.on("SIGINT", () => shutdown("SIGINT received"));

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
