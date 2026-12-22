/**
 * Writes the slowest test files of one CI job to its step summary.
 *
 * The job runs `bun test --timings=<file> --update-timings`, which writes
 * `{ "version": 1, "files": { "<path>": <ms> } }` after the run. This script
 * reads that file and appends a table of the slowest files. It also prints the
 * file as one `okm-timings:` log line, which `scripts/ci-shard-timings.ts`
 * reads back from a finished run. It never fails the job: a missing or unknown
 * file is reported in the summary and exits 0.
 *
 *   bun ./scripts/ci-timings.ts <timings.json> "<job name>"
 *   bun ./scripts/ci-timings.ts missing <measured.json> <committed.json> "<job name>"
 *
 * The second form lists the files a sharded run measured that the committed
 * timings (`tests/fixtures/ci-timings/`) do not name. Bun dealt those the
 * median weight. It never fails the job either.
 */

import { appendFileSync, readFileSync } from "node:fs";

import {
  medianWeight,
  missingSummary,
  missingTimings,
  parseTimings,
  timingsLine,
} from "./ci-shard-timings.js";

/** How many files the summary lists. */
export const SLOWEST_FILES = 15;

/** One test file and its measured duration. */
export type FileTiming = {
  /** Path from the repository root, as Bun wrote it. */
  readonly file: string;
  /** Milliseconds Bun measured for the file. */
  readonly ms: number;
};

/**
 * The slowest files in a `--update-timings` payload.
 *
 * @param payload - Parsed JSON from the timings file
 * @param limit - How many files to keep
 * @returns Slowest first, or undefined when the payload is not version 1
 */
export function slowestFiles(
  payload: unknown,
  limit: number = SLOWEST_FILES,
): readonly FileTiming[] | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { version, files } = payload as { version?: unknown; files?: unknown };
  if (version !== 1 || typeof files !== "object" || files === null) return undefined;
  const rows: FileTiming[] = [];
  for (const [file, ms] of Object.entries(files)) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
    rows.push({ file, ms });
  }
  rows.sort((left, right) => right.ms - left.ms || left.file.localeCompare(right.file));
  return rows.slice(0, limit);
}

/**
 * Markdown for one job's summary.
 *
 * @param job - Job name, such as `test / client`
 * @param rows - From {@link slowestFiles}, or undefined when unreadable
 * @param note - Why there are no rows, when `rows` is undefined
 * @returns A heading and a table, ending in a newline
 */
export function timingsSummary(
  job: string,
  rows: readonly FileTiming[] | undefined,
  note = "no timings file",
): string {
  const heading = `### Slowest test files: ${job}\n\n`;
  if (rows === undefined || rows.length === 0) return `${heading}${note}.\n`;
  const lines = rows.map((row) => `| \`${row.file}\` | ${(row.ms / 1000).toFixed(1)} |`);
  return `${heading}| File | Seconds |\n| --- | ---: |\n${lines.join("\n")}\n`;
}

/**
 * Reads the timings file and renders the summary.
 *
 * @param path - File written by `bun test --update-timings`
 * @param job - Job name for the heading
 * @returns Markdown, never throws
 */
export function summaryFromFile(path: string, job: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return timingsSummary(job, undefined, "no timings file");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return timingsSummary(job, undefined, "timings file is not JSON");
  }
  const rows = slowestFiles(payload);
  return timingsSummary(job, rows, "timings file is not Bun version 1");
}

/**
 * Markdown for the files a run measured that the committed timings lack.
 *
 * @param measuredPath - File `bun test --update-timings` wrote: this shard's files only
 * @param committedPath - The committed timings Bun balanced the shards by
 * @param job - Job name for the heading
 * @returns Markdown, empty when every file has a timing or a file cannot be read
 */
export function missingFromFiles(measuredPath: string, committedPath: string, job: string): string {
  try {
    const measured = [...parseTimings(readFileSync(measuredPath, "utf8")).keys()];
    const committed = parseTimings(readFileSync(committedPath, "utf8"));
    return missingSummary(
      job,
      missingTimings(measured, committed),
      medianWeight(measured, committed),
    );
  } catch {
    return "";
  }
}

/**
 * Prints the measured file as the log line a refresh reads. A file that cannot be read prints
 * nothing: the summary already says why.
 *
 * @param path - File written by `bun test --update-timings`
 */
function printTimings(path: string): void {
  try {
    process.stdout.write(`${timingsLine(readFileSync(path, "utf8"))}\n`);
  } catch {
    return;
  }
}

function emit(markdown: string): void {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (markdown !== "" && summary !== undefined && summary.length > 0) {
    try {
      appendFileSync(summary, `${markdown}\n`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
    }
  }
  process.stdout.write(markdown);
}

if (import.meta.main && process.argv[2] === "missing") {
  const [, , , measured, committed, job = "tests"] = process.argv;
  if (measured === undefined || committed === undefined) {
    console.error(
      'usage: bun ./scripts/ci-timings.ts missing <measured.json> <committed.json> "<job name>"',
    );
    process.exit(0);
  }
  printTimings(measured);
  emit(missingFromFiles(measured, committed, job));
} else if (import.meta.main) {
  const [path, job = "tests"] = process.argv.slice(2);
  if (path === undefined) {
    console.error('usage: bun ./scripts/ci-timings.ts <timings.json> "<job name>"');
    process.exit(0);
  }
  printTimings(path);
  emit(summaryFromFile(path, job));
}
