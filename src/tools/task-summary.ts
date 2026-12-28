import { query } from "../db/client.js";

export interface DynamicTaskSummary {
  open_count: number;
  blocked_count: number;
  completed_count: number;
  critical_items: Array<{ id: string; title: string; due_date: string | null }>;
  due_this_week: Array<{ id: string; title: string; due_date: string }>;
  recently_completed: Array<{ id: string; title: string; completed_at: string }>;
  blocked_items: Array<{ id: string; title: string; blocked_reason: string }>;
  /** Open tasks due before as_of_date, oldest first, at most 10. */
  overdue: Array<{ id: string; title: string; due_date: string }>;
  /** Total number of overdue open tasks, including those not listed. */
  overdue_count: number;
  /** The calendar date (YYYY-MM-DD) that due_this_week and overdue are relative to. */
  as_of_date: string;
  /** The timezone as_of_date was taken in. */
  as_of_timezone: string;
}

interface CountRow {
  status: string;
  count: string;
}

interface BlockedCountRow {
  count: string;
}

interface CriticalRow {
  id: string;
  title: string;
  due_date: string | null;
}

interface DueRow {
  id: string;
  title: string;
  due_date: string;
}

interface OverdueRow extends DueRow {
  total: string;
}

interface CompletedRow {
  id: string;
  title: string;
  completed_at: string;
}

interface BlockedItemRow {
  id: string;
  title: string;
  blocked_reason: string;
}

/**
 * The calendar date of an instant in a timezone, as YYYY-MM-DD. Throws a
 * RangeError when the timezone or the date is invalid.
 */
export function formatCalendarDate(date: Date, timezone: string): string {
  // Built from parts, so the result does not depend on the locale's date pattern.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * The date a summary is computed for: today in the given timezone, or in UTC
 * when the timezone is missing, empty or invalid. Returns the timezone used.
 *
 * Never hands `undefined` to Intl, which would silently use the server's zone.
 */
export function summaryDate(now: Date, timezone?: string): { date: string; timezone: string } {
  const zone = timezone || "UTC";
  try {
    return { date: formatCalendarDate(now, zone), timezone: zone };
  } catch {
    return { date: formatCalendarDate(now, "UTC"), timezone: "UTC" };
  }
}

/**
 * Compute task_summary from Postgres. Returns null, and logs one warning, if
 * Postgres is unavailable or any query fails. Callers must report null as
 * "unknown" and never as zero tasks.
 *
 * due_this_week covers today through seven days ahead; overdue is everything
 * before today. "Today" comes from summaryDate and is passed to the queries as
 * a date, so neither the database clock nor its timezone plays a part.
 */
export async function computeDynamicTaskSummary(
  opts: { timezone?: string } = {}
): Promise<DynamicTaskSummary | null> {
  try {
    const asOf = summaryDate(new Date(), opts.timezone);
    const [counts, blockedCount, critical, dueThisWeek, overdue, recentlyCompleted, blockedItems] =
      await Promise.all([
        query<CountRow>(
          `SELECT status::text AS status, count(*)::text AS count
           FROM tasks
           WHERE status IN ('open', 'completed')
           GROUP BY status`
        ),
        query<BlockedCountRow>(
          `SELECT count(*)::text AS count
           FROM tasks
           WHERE blocked_reason IS NOT NULL AND status = 'open'`
        ),
        query<CriticalRow>(
          `SELECT id, title, due_date
           FROM tasks
           WHERE status = 'open' AND priority = 'critical'
           ORDER BY due_date ASC NULLS LAST
           LIMIT 5`
        ),
        query<DueRow>(
          `SELECT id, title, due_date
           FROM tasks
           WHERE status = 'open'
             AND due_date BETWEEN $1::date AND $1::date + 7
           ORDER BY due_date ASC, created_at ASC`,
          [asOf.date]
        ),
        query<OverdueRow>(
          `SELECT id, title, due_date, (count(*) OVER ())::text AS total
           FROM tasks
           WHERE status = 'open' AND due_date < $1::date
           ORDER BY due_date ASC, created_at ASC
           LIMIT 10`,
          [asOf.date]
        ),
        query<CompletedRow>(
          `SELECT id, title, completed_at
           FROM tasks
           WHERE status = 'completed'
           ORDER BY completed_at DESC NULLS LAST
           LIMIT 5`
        ),
        query<BlockedItemRow>(
          `SELECT id, title, blocked_reason
           FROM tasks
           WHERE status = 'open' AND blocked_reason IS NOT NULL
           ORDER BY created_at DESC`
        ),
      ]);

    let openCount = 0;
    let completedCount = 0;
    for (const row of counts.rows) {
      const n = parseInt(row.count, 10);
      if (row.status === "open") openCount = n;
      else if (row.status === "completed") completedCount = n;
    }

    return {
      open_count: openCount,
      blocked_count: parseInt(blockedCount.rows[0]?.count ?? "0", 10),
      completed_count: completedCount,
      critical_items: critical.rows.map((r) => ({
        id: r.id,
        title: r.title,
        due_date: r.due_date,
      })),
      due_this_week: dueThisWeek.rows.map((r) => ({
        id: r.id,
        title: r.title,
        due_date: r.due_date,
      })),
      recently_completed: recentlyCompleted.rows.map((r) => ({
        id: r.id,
        title: r.title,
        completed_at: r.completed_at,
      })),
      blocked_items: blockedItems.rows.map((r) => ({
        id: r.id,
        title: r.title,
        blocked_reason: r.blocked_reason,
      })),
      overdue: overdue.rows.map((r) => ({
        id: r.id,
        title: r.title,
        due_date: r.due_date,
      })),
      overdue_count: parseInt(overdue.rows[0]?.total ?? "0", 10),
      as_of_date: asOf.date,
      as_of_timezone: asOf.timezone,
    };
  } catch (err) {
    // A refused connection on both IPv4 and IPv6 has an empty message.
    const { message, code } = err as { message?: string; code?: string };
    console.warn("[task-summary] Task summary unavailable:", message || code || "unknown error");
    return null;
  }
}
