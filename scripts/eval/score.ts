/**
 * Scoring and comparison for `npm run eval`. Pure: no I/O, no tool names.
 *
 * A record is named by a ref, "<type>:<id>" (a handoff's id is its file name).
 * What the metrics mean is described in eval/README.md.
 */

/** Results past this position are not counted. */
export const DEPTH = 10;

export interface EvalCase {
  id: string;
  kind: string;
  query: string;
  /** Refs of the records that answer the query; empty = nothing on record. */
  expect: string[];
  /** Refs of records that must not be shown. */
  forbid: string[];
  /** Text that must be readable in the returned item of an expected record. */
  answer?: string;
  scope?: string;
}

/** One search result, whatever tool it came from. */
export interface ResultItem {
  ref: string;
  text: string;
}

/** One case in one column. `null` = the case does not measure this. */
export interface CaseScore {
  /** Position of each expected record, in the order of `expect`; null = not found. */
  ranks: Array<number | null>;
  no_record: boolean | null;
  clean: boolean | null;
  answer_shown: boolean | null;
}

export const METRICS = [
  "recall_at_1",
  "recall_at_5",
  "recall_at_10",
  "mrr",
  "no_record",
  "clean",
  "answer_shown",
] as const;
export type Totals = Record<(typeof METRICS)[number], number | null>;

const FLAGS = ["no_record", "clean", "answer_shown"] as const;

export const COLUMNS = ["main", "keyword"] as const;
/** main = the main search; keyword = the per-type tools. null = unavailable in this run. */
export type Columns<T> = Record<(typeof COLUMNS)[number], T | null>;

export type CaseReport = { id: string; kind: string } & Columns<CaseScore>;

export const REPORT_FORMAT = 1;

/** Holds ids, kinds, ranks, rates and tool names only: never a query, a record id or a text. */
export interface Report {
  format: number;
  set: string;
  set_sha256: string;
  mode: string;
  commit: string | null;
  measured_at: string;
  tools: { main: string; keyword: string[] };
  embedding_model: string | null;
  totals: Columns<Totals>;
  cases: CaseReport[];
}

/** Score one case against the result lists of one column (one list per tool). */
export function scoreCase(testCase: EvalCase, lists: ResultItem[][]): CaseScore {
  const counted = lists.map((list) => list.slice(0, DEPTH));
  const ranks = testCase.expect.map((ref) => {
    const positions = counted.map((list) => list.findIndex((item) => item.ref === ref)).filter((i) => i >= 0);
    return positions.length > 0 ? Math.min(...positions) + 1 : null;
  });
  const shown = counted.flat();
  const { answer, expect, forbid } = testCase;
  return {
    ranks,
    no_record: expect.length === 0 ? shown.length === 0 : null,
    clean: forbid.length > 0 ? !shown.some((item) => forbid.includes(item.ref)) : null,
    answer_shown:
      answer !== undefined
        ? shown.some((item) => expect.includes(item.ref) && item.text.includes(answer))
        : null,
  };
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.round(average * 10_000) / 10_000;
}

/** Average one column over all cases. */
export function totalScores(scores: CaseScore[]): Totals {
  const expecting = scores.filter((score) => score.ranks.length > 0);
  const recallAt = (k: number) =>
    mean(expecting.map(({ ranks }) => ranks.filter((rank) => rank !== null && rank <= k).length / ranks.length));
  const share = (flag: (typeof FLAGS)[number]) =>
    mean(scores.filter((score) => score[flag] !== null).map((score) => (score[flag] ? 1 : 0)));
  return {
    recall_at_1: recallAt(1),
    recall_at_5: recallAt(5),
    recall_at_10: recallAt(10),
    mrr: mean(
      expecting.map(({ ranks }) => {
        const found = ranks.filter((rank) => rank !== null);
        return found.length > 0 ? 1 / Math.min(...found) : 0;
      })
    ),
    no_record: share("no_record"),
    clean: share("clean"),
    answer_shown: share("answer_shown"),
  };
}

/** Why two reports cannot be compared, or null when they can. */
export function incomparable(
  baseline: Pick<Report, "format" | "set" | "mode" | "set_sha256">,
  current: Pick<Report, "format" | "set" | "mode" | "set_sha256">
): string | null {
  if (baseline.format !== current.format) return "the baseline has a different report format";
  if (baseline.set !== current.set) return "the baseline was measured on a different set";
  if (baseline.mode !== current.mode) return "the baseline was measured in a different mode";
  if (baseline.set_sha256 !== current.set_sha256) return "the set file has changed since the baseline";
  return null;
}

/** Everything that got worse, one line each. Empty = no drop. */
export function findDrops(baseline: Report, current: Report): string[] {
  const drops: string[] = [];
  const now = new Map(current.cases.map((testCase) => [testCase.id, testCase]));

  for (const column of COLUMNS) {
    const totalsBefore = baseline.totals[column];
    const totalsNow = current.totals[column];
    if (totalsBefore === null) continue;
    if (totalsNow === null) {
      drops.push(`${column}: available in the baseline, unavailable now`);
      continue;
    }
    for (const metric of METRICS) {
      const before = totalsBefore[metric];
      const after = totalsNow[metric];
      if (before !== null && (after === null || after < before)) {
        drops.push(`${column} ${metric}: ${before} -> ${after}`);
      }
    }
    // Averages can hide one lost case behind one won case.
    for (const testCase of baseline.cases) {
      const before = testCase[column];
      const after = now.get(testCase.id)?.[column];
      if (!before) continue;
      if (before.ranks.some((rank, i) => rank !== null && (after?.ranks[i] ?? null) === null)) {
        drops.push(`${column} ${testCase.id}: found in the baseline, not found now`);
      }
      for (const flag of FLAGS) {
        if (before[flag] === true && after?.[flag] !== true) {
          drops.push(`${column} ${testCase.id}: ${flag} was true, is not now`);
        }
      }
    }
  }
  return drops;
}
