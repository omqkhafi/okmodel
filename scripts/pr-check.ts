/**
 * The PR gates CI fails on most, in one command.
 *
 * Runs the gates that need no database, no network, and no changed-test
 * sharding, in the order CI reaches them, and stops at the first failure.
 * When the failing gate has a committed baseline, the command that updates it
 * is printed. A gate that only reports against a baseline (entry-cost) prints
 * what a failure means instead. Nothing is updated here: a gained file or a moved budget is a
 * decision for the pull request body. Each step's wall time is printed last.
 *
 * It refuses to start on a Bun that differs from `.bun-version`: a baseline
 * regenerated on another Bun has chunk hashes CI does not reproduce.
 *
 *   bun run pr:check
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./root.js";
import { bunPinRefusal } from "./verify-fast.js";

/**
 * One gate: its label, argv, and what to run when a stale baseline is the cause.
 * `hint` is advice for a gate whose failure is never a stale baseline.
 */
export interface PrCheckStep {
  readonly name: string;
  readonly argv: readonly string[];
  readonly update?: string;
  readonly hint?: string;
}

const PACKAGE_GROUP = "bun test $(bun ./scripts/ci-test-groups.ts package)";

/** The gates, in the order CI runs them. Mirrors `.github/workflows/ci.yml`. */
export const PR_CHECK_STEPS: readonly PrCheckStep[] = [
  { name: "format:check", argv: ["bun", "run", "format:check"], update: "bunx oxfmt" },
  { name: "lint", argv: ["bun", "run", "lint"] },
  { name: "layers-check", argv: ["bun", "run", "layers-check"] },
  { name: "core-purity", argv: ["bun", "run", "core-purity"] },
  { name: "docs:check", argv: ["bun", "run", "docs:check"] },
  { name: "jsdoc:check", argv: ["bun", "run", "jsdoc:check"] },
  { name: "readme:check", argv: ["bun", "run", "readme:check"] },
  { name: "compiler-api", argv: ["bun", "run", "compiler-api"] },
  { name: "bundle-purity", argv: ["bun", "run", "bundle-purity"] },
  { name: "typecheck", argv: ["bun", "run", "typecheck"] },
  { name: "build", argv: ["bun", "run", "build"] },
  {
    name: "cross-cutting tests",
    argv: ["bash", "-c", PACKAGE_GROUP],
    update:
      "a stale API snapshot: edit tests/fixtures/api-surface.json by hand and classify the new name. A stale entry-cost baseline does not fail a test: it is report-only",
  },
  {
    name: "entry-cost",
    argv: ["bun", "./scripts/entry-cost.ts"],
    hint:
      "A baseline that differs from dist is drift: it is printed as a table and never fails this gate. " +
      "A failure here is a runtime entry that reaches a forbidden module, or a dialect-free file that reaches a dialect. " +
      "Fix the import. The baselines are refreshed at release prep with bun ./scripts/entry-cost.ts update",
  },
  { name: "pack-tracked", argv: ["bun", "run", "pack-tracked"] },
  {
    name: "pack-contract",
    argv: ["bun", "run", "pack-contract"],
    update: "bun ./scripts/pack-contract.ts --update",
  },
  {
    name: "size",
    argv: ["bun", "run", "size"],
    update:
      "a budget in scripts/size.ts or tests/fixtures/size is edited by hand; explain it in the PR body",
  },
];

/**
 * Wall-time table, one line per step that ran.
 *
 * @param timings - Step name and elapsed milliseconds, in run order
 * @returns The lines, with a total
 */
export function formatTimings(timings: readonly (readonly [string, number])[]): string[] {
  const width = Math.max(5, ...timings.map(([name]) => name.length));
  const lines = timings.map(([name, ms]) => `${name.padEnd(width)}  ${(ms / 1000).toFixed(1)}s`);
  const total = timings.reduce((sum, [, ms]) => sum + ms, 0);
  return [...lines, `${"total".padEnd(width)}  ${(total / 1000).toFixed(1)}s`];
}

/**
 * The refusal text when this Bun is not the pinned one.
 *
 * @param local - The running Bun version
 * @param root - Repository root that holds `.bun-version`
 * @returns The message, or undefined when the versions match or no pin exists
 */
export function pinnedBunRefusal(local: string, root: string): string | undefined {
  try {
    return bunPinRefusal(
      local,
      readFileSync(join(root, ".bun-version"), "utf8").trim(),
      "pr:check",
    );
  } catch {
    return undefined;
  }
}

/**
 * What to tell the person when a gate fails.
 *
 * @param step - The failed gate
 * @returns The advice lines, empty when the gate has none
 */
export function failureAdvice(step: PrCheckStep): readonly string[] {
  if (step.update !== undefined) {
    return [
      `If the cause is a stale committed baseline, update it with: ${step.update}`,
      "Do not update blindly: read the diff and explain it in the PR body.",
    ];
  }
  return step.hint === undefined ? [] : [step.hint];
}

/**
 * Runs the gates and exits non-zero at the first failure.
 *
 * @param steps - The gates to run
 * @param local - The running Bun version. Injected by tests
 * @returns The process exit code
 */
export function runPrCheck(
  steps: readonly PrCheckStep[] = PR_CHECK_STEPS,
  local: string = Bun.version,
): number {
  const refusal = pinnedBunRefusal(local, repoRoot());
  if (refusal !== undefined) {
    console.error(refusal);
    return 1;
  }
  const timings: [string, number][] = [];
  let failed: PrCheckStep | undefined;
  for (const step of steps) {
    console.log(`\n=== pr:check ${step.name} ===`);
    const started = performance.now();
    const result = spawnSync(step.argv[0] as string, step.argv.slice(1), {
      cwd: repoRoot(),
      stdio: "inherit",
    });
    timings.push([step.name, performance.now() - started]);
    if (result.status !== 0) {
      failed = step;
      break;
    }
  }
  console.log("\n=== pr:check timings ===");
  for (const line of formatTimings(timings)) console.log(line);
  if (failed === undefined) {
    console.log("\npr:check: all gates passed");
    return 0;
  }
  console.error(`\npr:check: ${failed.name} failed. Later gates did not run.`);
  const advice = failureAdvice(failed);
  if (advice.length > 0) console.error(advice.join("\n"));
  return 1;
}

if (import.meta.main) process.exit(runPrCheck());
