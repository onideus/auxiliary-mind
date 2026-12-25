import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { startMigrationRetry } from "../db/migration-retry.js";

/** Unit level: when failed startup migrations are tried again. Fake timers, no database. */

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A migration run that ends when the test says so. */
function controlledMigrate() {
  const ends: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const migrate = vi.fn(
    () => new Promise<void>((resolve, reject) => void ends.push({ resolve, reject }))
  );
  return { migrate, ends };
}

describe("startMigrationRetry", () => {
  it("waits 1, 2, 4, 8, 15 and 15 minutes between failed attempts", async () => {
    const startedAt: number[] = [];
    const migrate = vi.fn(async () => {
      startedAt.push(Date.now());
      throw new Error("database not available");
    });
    const begin = Date.now();
    const retry = startMigrationRetry(migrate, async () => {});

    await vi.advanceTimersByTimeAsync(45 * MINUTE);

    const waits = startedAt.map((at, i) => (at - (i === 0 ? begin : startedAt[i - 1])) / MINUTE);
    expect(waits).toEqual([1, 2, 4, 8, 15, 15]);
    retry.stop();
  });

  it("runs the follow-up once after a success, and then nothing more", async () => {
    const migrate = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("database not available"))
      .mockResolvedValue(undefined);
    const onMigrated = vi.fn(async () => {});
    startMigrationRetry(migrate, onMigrated);

    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(onMigrated).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(onMigrated).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(migrate).toHaveBeenCalledTimes(2);
    expect(onMigrated).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not run the migrations again when the follow-up fails", async () => {
    const migrate = vi.fn(async () => {});
    const onMigrated = vi.fn(async () => {
      throw new Error("follow-up failed");
    });
    startMigrationRetry(migrate, onMigrated);

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(onMigrated).toHaveBeenCalledTimes(1);
  });

  it("starts no attempt while one is running", async () => {
    const { migrate, ends } = controlledMigrate();
    const retry = startMigrationRetry(migrate, async () => {});

    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    expect(migrate).toHaveBeenCalledTimes(1);

    // The next wait counts from the end of the attempt, not from its start.
    ends[0].reject(new Error("still down"));
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
    expect(migrate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(migrate).toHaveBeenCalledTimes(2);
    retry.stop();
  });

  it("runs nothing after a stop between attempts", async () => {
    const migrate = vi.fn(async () => {});
    const retry = startMigrationRetry(migrate, async () => {});
    retry.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("schedules nothing when the stop comes during an attempt that fails", async () => {
    const { migrate, ends } = controlledMigrate();
    const retry = startMigrationRetry(migrate, async () => {});
    await vi.advanceTimersByTimeAsync(1 * MINUTE);

    retry.stop();
    ends[0].reject(new Error("still down"));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(vi.getTimerCount()).toBe(0);
    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it("runs no follow-up when the stop comes during an attempt that succeeds", async () => {
    const { migrate, ends } = controlledMigrate();
    const onMigrated = vi.fn(async () => {});
    const retry = startMigrationRetry(migrate, onMigrated);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);

    retry.stop();
    ends[0].resolve();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(onMigrated).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the retries at a final error and calls the callback once", async () => {
    const final = new Error("cannot be solved by trying again");
    const migrate = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("database not available"))
      .mockRejectedValue(final);
    const onMigrated = vi.fn(async () => {});
    const onFinal = vi.fn();
    startMigrationRetry(migrate, onMigrated, { isFinal: (err) => err === final, onFinal });

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(migrate).toHaveBeenCalledTimes(2);
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith(final);
    expect(onMigrated).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not call the callback for a final error that arrives after a stop", async () => {
    const { migrate, ends } = controlledMigrate();
    const onFinal = vi.fn();
    const retry = startMigrationRetry(migrate, async () => {}, { isFinal: () => true, onFinal });
    await vi.advanceTimersByTimeAsync(1 * MINUTE);

    retry.stop();
    ends[0].reject(new Error("final"));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(onFinal).not.toHaveBeenCalled();
  });

  it("reports each failed attempt through onFailed instead of its own line", async () => {
    const failure = new Error("still down");
    const onFailed = vi.fn();
    const retry = startMigrationRetry(
      async () => {
        throw failure;
      },
      async () => {},
      { onFailed }
    );

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(onFailed.mock.calls).toEqual([[failure], [failure]]);
    expect(console.warn).not.toHaveBeenCalled();
    retry.stop();
  });
});
