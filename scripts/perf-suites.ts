/**
 * The hot paths in `PERF.md` and the `packages/bench` suite that covers each.
 *
 * `bench=` in `scripts/ci-paths.ts` and `scripts/perf-bench-pr.ts` read this file, so the map in
 * `PERF.md` and the job cannot drift apart: `tests/perf-suites.test.ts` fails when a suite is not
 * in `PERF.md` or names a file that does not exist. A suite here needs no database and finishes in
 * seconds. The suites that need `bun run db:up` (`client-cost`, `hot-path`, `session-cost`,
 * `round-trips`) are manual (Level 3, `PERF.md`).
 *
 * Nothing in this file asserts a timing.
 */

/** One suite the paired runner can run. */
export type PerfSuite = {
  /** Short id, used in `bench=` and in the summary. */
  readonly id: string;
  /** What the suite times, one line. */
  readonly title: string;
  /** Source paths that make the suite relevant: exact files, or directories ending in `/`. */
  readonly paths: readonly string[];
  /** The command, relative to the repository root, run in each checkout. */
  readonly argv: readonly string[];
  /** The unit of every number the parser returns. */
  readonly unit: "ns" | "us";
  /** Relative change below which a delta is called noise. 5 percent until measured per suite. */
  readonly noise: number;
  /** Reads the suite's stdout into one number per labelled row. */
  readonly parse: (stdout: string) => Readonly<Record<string, number>>;
};

/** The default noise threshold, until a suite has been measured on the CI runner. */
export const DEFAULT_NOISE = 0.05;

/**
 * Reads `label   12.3 ns` lines.
 *
 * @param stdout - Suite output
 * @returns Nanoseconds by label
 */
export function parseNsLines(stdout: string): Readonly<Record<string, number>> {
  const rows: Record<string, number> = {};
  for (const line of stdout.split("\n")) {
    const match = /^(.*?)\s+(\d+(?:\.\d+)?)\s*ns\s*$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined)
      rows[match[1].trim()] = Number(match[2]);
  }
  return rows;
}

/**
 * Reads the last JSON line of the output and keeps the numbers under `key`, one level or two deep.
 *
 * @param stdout - Suite output
 * @param key - The report field that holds the timings
 * @returns Numbers by `outer / inner` label
 */
export function parseJsonReport(stdout: string, key: string): Readonly<Record<string, number>> {
  const last = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .at(-1);
  if (last === undefined) return {};
  const body = (JSON.parse(last) as Record<string, unknown>)[key];
  const rows: Record<string, number> = {};
  const walk = (value: unknown, label: string): void => {
    if (typeof value === "number") rows[label] = value;
    else if (typeof value === "object" && value !== null)
      for (const [name, inner] of Object.entries(value))
        walk(inner, label === "" ? name : `${label} / ${name}`);
  };
  walk(body, "");
  return rows;
}

/** Every suite, in the order `PERF.md` lists them. */
export const PERF_SUITES: readonly PerfSuite[] = [
  {
    id: "uuid-codec",
    title: "uuid decode and encode on one value",
    paths: ["src/dialects/pg/keys.ts", "packages/bench/src/codec-uuid.ts"],
    argv: ["bun", "packages/bench/src/codec-uuid.ts"],
    unit: "ns",
    noise: DEFAULT_NOISE,
    parse: parseNsLines,
  },
  {
    id: "okid",
    title: "okid() against crypto.randomUUID",
    paths: ["src/runtime/ids/", "packages/bench/src/okid.ts"],
    argv: ["bun", "packages/bench/src/okid.ts"],
    unit: "ns",
    noise: DEFAULT_NOISE,
    parse: parseNsLines,
  },
  {
    id: "validate",
    title: "one typical insert validation, no database",
    paths: ["src/runtime/validate/", "packages/bench/src/validate.ts"],
    argv: ["bun", "packages/bench/src/validate.ts"],
    unit: "ns",
    noise: DEFAULT_NOISE,
    parse: (stdout) => parseJsonReport(stdout, "ns"),
  },
  {
    id: "derive",
    title: "db.for() and db.with() derive a client, no wire",
    paths: ["src/runtime/client.ts", "packages/bench/src/derive-cost.ts"],
    argv: [
      "bun",
      "packages/bench/src/derive-cost.ts",
      "--runs",
      "7",
      "--ops",
      "1000",
      "--tables",
      "30",
    ],
    unit: "us",
    noise: DEFAULT_NOISE,
    parse: (stdout) => parseJsonReport(stdout, "results"),
  },
];

/**
 * The suites a diff makes relevant.
 *
 * @param paths - Paths from the repository root
 * @returns Suite ids in `PERF_SUITES` order, empty when the diff touches no hot path
 */
export function suitesFor(paths: readonly string[]): readonly string[] {
  return PERF_SUITES.filter((suite) =>
    paths.some((path) =>
      suite.paths.some((hot) => (hot.endsWith("/") ? path.startsWith(hot) : path === hot)),
    ),
  ).map((suite) => suite.id);
}
