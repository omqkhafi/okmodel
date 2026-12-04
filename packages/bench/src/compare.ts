/**
 * Prints two `hot-path.json` runs side by side as a markdown table.
 *
 *   bun ./packages/bench/src/compare.ts before.json after.json
 *
 * Files are read from `packages/bench/results/`. Nothing fails on the numbers.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

type Cell = Record<"raw" | "adapter" | "client", { median: number }>;
type Report = {
  server: string;
  runs: number;
  ops: number;
  results: Record<string, Record<string, Cell>>;
};

const read = (name: string): Report =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "results", name), "utf8")) as Report;

const [beforeName, afterName] = process.argv.slice(2);
const before = read(beforeName ?? "before.json");
const after = read(afterName ?? "after.json");
const f = (value: number): string => value.toFixed(3);

console.log(
  `server ${before.server}; median of ${before.runs} runs of ${before.ops} ops; ms per op\n`,
);
console.log(
  "| driver | statement | raw | adapter before | adapter after | client before | client after | client after - raw |",
);
console.log("|---|---|---|---|---|---|---|---|");
for (const [driver, statements] of Object.entries(before.results)) {
  for (const [name, cell] of Object.entries(statements)) {
    const next = after.results[driver]?.[name];
    if (next === undefined) continue;
    console.log(
      `| ${driver} | ${name} | ${f(next.raw.median)} | ${f(cell.adapter.median)} | ${f(next.adapter.median)} | ${f(cell.client.median)} | ${f(next.client.median)} | ${f(next.client.median - next.raw.median)} |`,
    );
  }
}
