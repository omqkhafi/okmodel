/**
 * Cold import of each driver entry: the median of `--runs` fresh processes (default 10).
 *
 * Each process imports one entry and prints the milliseconds the `import()` took
 * and its wall time. Nothing fails on the numbers.
 *
 *   bun ./packages/bench/src/cold-import.ts [--runs 10]
 */

import { join } from "node:path";

const ENTRIES = ["bun", "pg", "postgresjs"] as const;
const runsAt = process.argv.indexOf("--runs");
const RUNS = runsAt > 0 ? Number(process.argv[runsAt + 1]) : 10;
const entryPath = (name: string): string =>
  join(import.meta.dir, "..", "..", "..", "src", "runtime", "pg", `${name}.ts`);

if (process.argv[2] === "child") {
  const started = performance.now();
  await import(entryPath(String(process.argv[3])));
  console.log(performance.now() - started);
  process.exit(0);
}

const median = (values: readonly number[]): number =>
  [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0;

const report: Record<string, { importMs: number; wallMs: number }> = {};
for (const entry of ENTRIES) {
  const imports: number[] = [];
  const walls: number[] = [];
  for (let run = 0; run < RUNS + 1; run += 1) {
    const started = performance.now();
    const child = Bun.spawnSync(["bun", import.meta.path, "child", entry], {
      env: { ...process.env, BUN_OPTIONS: "" },
    });
    const wall = performance.now() - started;
    // The first process warms the disk cache and is not recorded.
    if (run === 0) continue;
    imports.push(Number(child.stdout.toString().trim()));
    walls.push(wall);
  }
  report[entry] = {
    importMs: Math.round(median(imports) * 100) / 100,
    wallMs: Math.round(median(walls) * 10) / 10,
  };
}
console.log(JSON.stringify({ bun: Bun.version, runs: RUNS, unit: "ms, median", report }));
