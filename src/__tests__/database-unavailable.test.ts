import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

/**
 * Unit level: what the task summary and the pending-embeddings count report
 * when the database cannot be read, and which date a summary is computed for.
 * The database client is mocked; no Postgres needed. The same outage seen
 * through the tools is covered by server.test.ts and handoff-nav.test.ts.
 */

type QueryResult = { rows: Array<Record<string, unknown>>; rowCount: number };

const { query } = vi.hoisted(() => ({
  query: vi.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>(),
}));

vi.mock("../db/client.js", () => ({
  pool: { query, end: async () => {} },
  getClient: async () => ({}),
  query,
}));

let taskSummary: typeof import("../tools/task-summary.js");
let indexer: typeof import("../embeddings/indexer.js");

beforeAll(async () => {
  taskSummary = await import("../tools/task-summary.js");
  indexer = await import("../embeddings/indexer.js");
});

const spies = () => ({
  log: vi.spyOn(console, "log").mockImplementation(() => {}),
  warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
  error: vi.spyOn(console, "error").mockImplementation(() => {}),
});
let output: ReturnType<typeof spies>;

beforeEach(() => {
  query.mockReset();
  output = spies();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("summaryDate", () => {
  it("uses UTC, not the server's own zone, when the timezone is missing, empty or invalid", () => {
    const now = new Date("2026-01-01T12:00:00Z");
    const savedTz = process.env.TZ;
    process.env.TZ = "Pacific/Kiritimati";
    try {
      // The server's own zone must differ from UTC, or this test proves nothing.
      expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Pacific/Kiritimati");

      for (const timezone of [undefined, "", "Not/AZone"]) {
        expect(taskSummary.summaryDate(now, timezone), String(timezone)).toEqual({
          date: "2026-01-01",
          timezone: "UTC",
        });
      }
      expect(taskSummary.summaryDate(now, "Pacific/Kiritimati")).toEqual({
        date: "2026-01-02",
        timezone: "Pacific/Kiritimati",
      });
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });
});

describe("computeDynamicTaskSummary when queries fail", () => {
  it("returns null and warns once with the error message", async () => {
    query.mockRejectedValue(new Error("relation \"tasks\" does not exist"));

    expect(await taskSummary.computeDynamicTaskSummary()).toBeNull();
    expect(output.warn).toHaveBeenCalledTimes(1);
    expect(output.warn.mock.calls[0].join(" ")).toContain("relation \"tasks\" does not exist");
  });

  it("warns with the error code when the message is empty", async () => {
    query.mockRejectedValue(Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }));

    expect(await taskSummary.computeDynamicTaskSummary()).toBeNull();
    expect(output.warn).toHaveBeenCalledTimes(1);
    expect(output.warn.mock.calls[0].join(" ")).toContain("ECONNREFUSED");
  });
});

describe("pending embeddings count when it cannot be read", () => {
  it("getPendingEmbeddingsCount returns null and logs nothing", async () => {
    query.mockRejectedValue(new Error("connect ECONNREFUSED"));

    expect(await indexer.getPendingEmbeddingsCount()).toBeNull();
    expect(output.log).not.toHaveBeenCalled();
    expect(output.warn).not.toHaveBeenCalled();
    expect(output.error).not.toHaveBeenCalled();
  });

  it("drainPendingEmbeddings reports remaining 0 and logs that it could not count", async () => {
    query.mockImplementation(async (text) => {
      if (text.includes("count(*)")) throw new Error("connect ECONNREFUSED");
      // One row, so the drain gets as far as counting what is left. The type is
      // unsupported, so it is dropped without needing an embedding server.
      if (text.trimStart().startsWith("SELECT")) {
        return { rows: [{ id: "1", content_type: "unknown", content_id: "x" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    const result = await indexer.drainPendingEmbeddings();

    expect(result).toMatchObject({ processed: 0, remaining: 0, dropped: 1 });
    expect(result.select_error).toBeUndefined();
    const messages = output.warn.mock.calls.map((args) => args.join(" "));
    expect(messages.filter((m) => m.includes("Could not count pending embeddings"))).toHaveLength(1);
  });
});
