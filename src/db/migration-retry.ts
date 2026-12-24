/**
 * Retry the startup migrations after they failed, usually because the database
 * was not up yet. The server keeps serving in the meantime.
 */

const FIRST_WAIT_MS = 60_000;
const MAX_WAIT_MS = 15 * 60_000;

export interface MigrationRetry {
  /**
   * Schedule nothing more. An attempt that is already running is not
   * interrupted, but nothing follows it.
   */
  stop(): void;
}

/**
 * Run `migrate` after 60 seconds, then after twice the last wait, up to 15
 * minutes, until it succeeds; then run `onMigrated` once. The next attempt is
 * scheduled when the last one has ended, so two never overlap.
 */
export function startMigrationRetry(
  migrate: () => Promise<void>,
  onMigrated: () => Promise<void>
): MigrationRetry {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const schedule = (waitMs: number): void => {
    timer = setTimeout(() => void attempt(waitMs), waitMs);
    // Never the reason that the process stays alive.
    timer.unref();
  };

  const attempt = async (waitedMs: number): Promise<void> => {
    try {
      await migrate();
    } catch (err) {
      if (stopped) return;
      const nextMs = Math.min(waitedMs * 2, MAX_WAIT_MS);
      console.warn(
        `[migrate] Migrations failed again, next attempt in ${nextMs / 60_000} min:`,
        (err as Error).message
      );
      schedule(nextMs);
      return;
    }
    if (stopped) return;
    console.log("[migrate] Migrations applied after an earlier failure");
    try {
      await onMigrated();
    } catch (err) {
      console.warn("[migrate] Work after the migrations failed:", (err as Error).message);
    }
  };

  schedule(FIRST_WAIT_MS);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
