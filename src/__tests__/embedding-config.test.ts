import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** Unit level: how the numeric embedding settings are read. No Postgres needed. */

async function configWith(name: string, value: string | undefined) {
  vi.resetModules();
  vi.stubEnv(name, value);
  return (await import("../config.js")).config;
}

describe("embedding settings", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("EMBEDDING_DIMENSIONS is 768 when unset, empty or not a usable number", async () => {
    for (const value of [undefined, "", " "]) {
      expect((await configWith("EMBEDDING_DIMENSIONS", value)).embeddingDimensions).toBe(768);
    }
    expect(warn).not.toHaveBeenCalled();

    for (const value of ["abc", "0", "-5", "768.5", "16001"]) {
      warn.mockClear();
      expect((await configWith("EMBEDDING_DIMENSIONS", value)).embeddingDimensions, value).toBe(768);
      expect(String(warn.mock.calls[0]), value).toContain("EMBEDDING_DIMENSIONS");
    }
    expect((await configWith("EMBEDDING_DIMENSIONS", "1024")).embeddingDimensions).toBe(1024);
  });

  it("EMBEDDING_DRAIN_INTERVAL_MS is a minute unless it is a whole number, and never overflows a timer", async () => {
    for (const [value, expected] of [
      [undefined, 60_000],
      ["", 60_000],
      ["-1", 60_000],
      ["1m", 60_000],
      ["0", 0],
      ["5000", 5_000],
      ["99999999999", 2 ** 31 - 1],
    ] as const) {
      const config = await configWith("EMBEDDING_DRAIN_INTERVAL_MS", value);
      expect(config.embeddingDrainIntervalMs, String(value)).toBe(expected);
    }
  });
});
