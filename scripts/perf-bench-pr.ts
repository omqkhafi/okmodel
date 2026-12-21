/**
 * Level 2 bench: the suites a pull request makes relevant, base and PR on one runner.
 *
 * Each round runs every suite on the base checkout and on this checkout, back to back, and the order
 * flips every round, so drift on the machine lands on both sides. The summary gives, per row, the
 * median of the rounds for each side, the spread (min to max as a share of the median), and the
 * change. A change inside the suite's noise threshold, or inside the two spreads added, is called
 * noise. It reports and exits 0: nothing here asserts a timing, and a failed run is a line in the
 * summary (`decision:baselines-report-and-only-absolute-and-purity-gates-block`).
 *
 *   bun ./scripts/perf-bench-pr.ts --base <sha> --suites uuid-codec,okid [--rounds 5]
 *   bun ./scripts/perf-bench-pr.ts --list
 *
 * The result goes to stdout and to `GITHUB_STEP_SUMMARY`. No comment is posted.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { PERF_SUITES, type PerfSuite } from "./perf-suites.js";
import { repoRoot } from "./root.js";

/** Rows of one suite: label to the numbers of each round. */
export type Samples = Map<string, number[]>;

/**
 * The median of a list.
 *
 * @param values - At least one number
 * @returns The middle value, or the mean of the two middle values
 */
export function median(values: readonly number[]): number {
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  if (ordered.length === 0) return Number.NaN;
  return ordered.length % 2 === 1
    ? (ordered[mid] as number)
    : ((ordered[mid - 1] as number) + (ordered[mid] as number)) / 2;
}

/**
 * Min to max as a share of the median.
 *
 * @param values - At least one number
 * @returns 0 for one value
 */
export function spread(values: readonly number[]): number {
  const mid = median(values);
  return mid === 0 ? 0 : (Math.max(...values) - Math.min(...values)) / mid;
}

/** One compared row. */
export type Row = {
  readonly label: string;
  readonly base: number;
  readonly head: number;
  readonly baseSpread: number;
  readonly headSpread: number;
  /** `(head - base) / base`. */
  readonly change: number;
  readonly verdict: "noise" | "slower" | "faster";
};

/**
 * Compares the rounds of both sides.
 *
 * A row is `slower` or `faster` only when the change is larger than the suite's noise threshold and
 * larger than the two spreads added. Anything else is `noise`. Two identical checkouts ran 20 rows:
 * at three rounds one row cleared the single larger spread, so the sum is the rule. At five
 * rounds with the sum none was called.
 *
 * @param base - Rounds on the base checkout
 * @param head - Rounds on this checkout
 * @param noise - The suite's threshold
 * @returns One row per label both sides have, in the head's order
 */
export function compare(base: Samples, head: Samples, noise: number): readonly Row[] {
  const rows: Row[] = [];
  for (const [label, headRuns] of head) {
    const baseRuns = base.get(label);
    if (baseRuns === undefined || baseRuns.length === 0 || headRuns.length === 0) continue;
    const baseMedian = median(baseRuns);
    const headMedian = median(headRuns);
    const change = baseMedian === 0 ? 0 : (headMedian - baseMedian) / baseMedian;
    const baseSpread = spread(baseRuns);
    const headSpread = spread(headRuns);
    const clear = Math.abs(change) > Math.max(noise, baseSpread + headSpread);
    rows.push({
      label,
      base: baseMedian,
      head: headMedian,
      baseSpread,
      headSpread,
      change,
      verdict: !clear ? "noise" : change > 0 ? "slower" : "faster",
    });
  }
  return rows;
}

const pct = (value: number): string => `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;

/**
 * The summary table for one suite.
 *
 * @param suite - The suite
 * @param rows - Output of {@link compare}
 * @param rounds - Rounds per side
 * @returns Markdown lines
 */
export function renderSuite(suite: PerfSuite, rows: readonly Row[], rounds: number): string[] {
  const unit = suite.unit === "ns" ? "ns" : "µs";
  const lines = [
    `### ${suite.id}: ${suite.title}`,
    "",
    `${String(rounds)} paired rounds, median and spread (min to max), ${unit} per call. Noise threshold ${pct(suite.noise).replace("+", "")}. Report only.`,
    "",
    `| row | base ${unit} | PR ${unit} | change | spread base / PR | verdict |`,
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.label} | ${row.base.toFixed(1)} | ${row.head.toFixed(1)} | ${pct(row.change)} | ${(row.baseSpread * 100).toFixed(0)}% / ${(row.headSpread * 100).toFixed(0)}% | ${row.verdict} |`,
    );
  }
  if (rows.length === 0) lines.push("| (no row in common) | | | | | |");
  return [...lines, ""];
}

type Side = { readonly name: "base" | "PR"; readonly dir: string };

function runOnce(suite: PerfSuite, dir: string): Record<string, number> | string {
  if (!existsSync(join(dir, suite.argv[1] ?? ""))) return "the suite does not exist on this side";
  const result = spawnSync(suite.argv[0] as string, suite.argv.slice(1), {
    cwd: dir,
    encoding: "utf8",
    timeout: 5 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    return `exit ${String(result.status)}: ${(result.stderr ?? "").trim().split("\n").slice(-3).join(" | ")}`;
  }
  return { ...suite.parse(result.stdout) };
}

/**
 * Runs the paired rounds of one suite.
 *
 * @param suite - The suite
 * @param base - The base checkout
 * @param head - This checkout
 * @param rounds - Rounds per side
 * @returns Both sides' samples, or the reason it could not run
 */
export function runSuite(
  suite: PerfSuite,
  base: string,
  head: string,
  rounds: number,
): { base: Samples; head: Samples } | string {
  const samples = { base: new Map() as Samples, head: new Map() as Samples };
  for (let round = 0; round < rounds; round += 1) {
    const sides: Side[] = [
      { name: "base", dir: base },
      { name: "PR", dir: head },
    ];
    // The order flips every round, so a drift on the machine lands on both sides.
    if (round % 2 === 1) sides.reverse();
    for (const side of sides) {
      const run = runOnce(suite, side.dir);
      if (typeof run === "string") return `${side.name}: ${run}`;
      const into = side.name === "base" ? samples.base : samples.head;
      for (const [label, value] of Object.entries(run))
        into.set(label, [...(into.get(label) ?? []), value]);
    }
  }
  return samples;
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

/**
 * Runs the suites and returns the summary.
 *
 * @param root - This checkout
 * @param baseSha - The base commit, already fetched
 * @param ids - Suite ids
 * @param rounds - Paired rounds
 * @returns Markdown lines. Never throws: a failure is a line.
 */
export function benchSummary(
  root: string,
  baseSha: string,
  ids: readonly string[],
  rounds: number,
): readonly string[] {
  const lines = ["## Bench (Level 2, report only)", ""];
  const chosen = PERF_SUITES.filter((suite) => ids.includes(suite.id));
  if (chosen.length === 0) return [...lines, "No suite matches this diff.", ""];
  const scratch = mkdtempSync(join(tmpdir(), "okm-perf-base-"));
  const base = join(scratch, "base");
  try {
    git(["worktree", "add", "--detach", base, baseSha], root);
    // The base tree has no install of its own. Its suites import `src/` and the root packages.
    symlinkSync(join(root, "node_modules"), join(base, "node_modules"), "dir");
    lines.push(
      `Base \`${baseSha.slice(0, 7)}\` and the PR ran on this runner, ${String(rounds)} paired interleaved rounds. One machine, indicative. A change is called only when it is larger than the noise threshold and than the two spreads added.`,
      "",
    );
    for (const suite of chosen) {
      const ran = runSuite(suite, base, root, rounds);
      if (typeof ran === "string") lines.push(`### ${suite.id}`, "", `Not measured: ${ran}`, "");
      else lines.push(...renderSuite(suite, compare(ran.base, ran.head, suite.noise), rounds));
    }
    const skipped = PERF_SUITES.filter((suite) => !ids.includes(suite.id)).map((suite) => suite.id);
    lines.push(`Skipped, no hot path of theirs changed: ${skipped.join(", ") || "none"}.`, "");
  } catch (error: unknown) {
    lines.push(`Not measured: ${error instanceof Error ? error.message : String(error)}`, "");
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", base], { cwd: root });
    rmSync(scratch, { recursive: true, force: true });
  }
  return lines;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      suites: { type: "string" },
      rounds: { type: "string", default: "5" },
      list: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.list) {
    for (const suite of PERF_SUITES) console.log(`${suite.id}\t${suite.argv.join(" ")}`);
  } else if (values.base === undefined || values.suites === undefined) {
    console.error("usage: bun ./scripts/perf-bench-pr.ts --base <sha> --suites a,b [--rounds 5]");
    process.exit(2);
  } else {
    const lines = benchSummary(
      repoRoot(),
      values.base,
      values.suites.split(",").filter((id) => id.length > 0),
      Math.max(1, Number(values.rounds)),
    );
    for (const line of lines) console.log(line);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined && summary.length > 0)
      appendFileSync(summary, `${lines.join("\n")}\n`);
  }
}
