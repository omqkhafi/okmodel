/**
 * The checks a pull request needs before it is pushed, in one command.
 *
 * The static gates, the build and what reads it, the generated files, then what
 * `bun run test:affected` runs: the plan `ciPlan` computes for the diff since the merge-base with
 * `origin/main`, the same one the `changes / filter` job computes. Steps run cheapest first,
 * Postgres last, and stop at the first failure. Each step's wall time is printed last. A gate with
 * a committed baseline prints the command that updates it, and nothing is updated here except by
 * the `generated` step.
 *
 * It refuses to start on a Bun that differs from `.bun-version`: a baseline regenerated on
 * another Bun has chunk hashes CI does not reproduce.
 *
 *   bun run pr:check --title "<PR title>"
 *   bun run pr:check --title "<PR title>" --full     what the `ci: full` label runs
 *   bun run pr:check --title "<PR title>" --no-pg    skip the Postgres steps on purpose
 *
 * Without Docker the Postgres steps are SKIPPED and the exit code is 1 unless `--no-pg` is passed.
 * Every job CI runs for the diff that this run did not is listed as NOT RUN, and the pull request
 * body names it.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { formatReport, type CiPlan } from "./ci-paths.js";
import { repoRoot } from "./root.js";
import {
  affectedSteps,
  jobsNotRun,
  localReport,
  runSteps,
  runWithDatabase,
  type Step,
} from "./test-affected.js";
import { bunPinRefusal, verifyFastBase } from "./verify-fast.js";

/** What the diff and the flags decide. */
export interface PrCheckInput {
  readonly plan: CiPlan;
  /** The merge-base with `origin/main`. */
  readonly base: string;
  /** Changed paths since `base`. */
  readonly paths: readonly string[];
  readonly title?: string;
  /** Whether Postgres jobs can and should run. */
  readonly postgres: boolean;
}

/** The gates every diff runs, in the order the CI `static` job runs them, then what CI adds. */
export const STATIC_STEPS: readonly Step[] = [
  { name: "format:check", argv: ["bun", "run", "format:check"], update: "bunx oxfmt" },
  { name: "lint", argv: ["bun", "run", "lint"] },
  { name: "layers-check", argv: ["bun", "run", "layers-check"] },
  { name: "core-purity", argv: ["bun", "run", "core-purity"] },
  { name: "import-once", argv: ["bun", "run", "import-once"] },
  { name: "docs:check", argv: ["bun", "run", "docs:check"] },
  { name: "test areas", argv: ["bun", "./scripts/ci-areas.ts"] },
  { name: "jsdoc:check", argv: ["bun", "run", "jsdoc:check"] },
  { name: "readme:check", argv: ["bun", "run", "readme:check"] },
  { name: "compiler-api", argv: ["bun", "run", "compiler-api"] },
  { name: "bundle-purity", argv: ["bun", "run", "bundle-purity"] },
  { name: "typecheck", argv: ["bun", "run", "typecheck"] },
  { name: "build", argv: ["bun", "run", "build"] },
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
 * Whether the diff changes what the tarball holds or how `okm` starts from it: `files`, `bin`, or
 * `exports` in `package.json`, or the bin wrapper writer.
 *
 * @param root - Repository root
 * @param base - The merge-base
 * @param paths - Changed paths
 * @returns True when the default run installs the packed tarball
 */
export function packagingChanged(root: string, base: string, paths: readonly string[]): boolean {
  if (paths.includes("scripts/write-bin-wrappers.ts")) return true;
  if (!paths.includes("package.json")) return false;
  const shape = (text: string): string => {
    const manifest = JSON.parse(text) as { files?: unknown; bin?: unknown; exports?: unknown };
    return JSON.stringify([manifest.files, manifest.bin, manifest.exports]);
  };
  const before = spawnSync("git", ["show", `${base}:package.json`], {
    cwd: root,
    encoding: "utf8",
  });
  if (before.status !== 0) return true;
  return shape(before.stdout) !== shape(readFileSync(join(root, "package.json"), "utf8"));
}

/**
 * Every step for one diff, cheapest first.
 *
 * @param root - Repository root
 * @param input - The plan, the diff, and the flags
 * @returns The steps in run order
 */
export function prCheckSteps(root: string, input: PrCheckInput): readonly Step[] {
  const { plan, base, paths, title } = input;
  const steps: Step[] = [];
  if (title !== undefined) {
    steps.push({ name: "pr title", argv: ["bun", "./scripts/pr-lint.ts", "--title", title] });
  }
  steps.push(...STATIC_STEPS, {
    name: "release flow",
    argv: ["bun", "./scripts/release-check.ts", "--base", base],
  });
  if (plan.pack || packagingChanged(root, base, paths)) {
    steps.push({ name: "packed tarball", argv: ["bun", "./scripts/packed-check.ts"] });
  }
  // `generated` runs site scripts, so the site is installed even when `site` is off.
  steps.push(
    { name: "site install", argv: ["bun", "install", "--cwd", "site", "--frozen-lockfile"] },
    { name: "generated", argv: ["bun", "./scripts/generated.ts"] },
    ...affectedSteps(root, plan, input.postgres).filter((step) => step.name !== "site install"),
  );
  return steps;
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
 * Runs the steps and returns non-zero at the first failure.
 *
 * @param steps - The steps to run
 * @param local - The running Bun version. Injected by tests
 * @returns The process exit code
 */
export function runPrCheck(steps: readonly Step[], local: string = Bun.version): number {
  const refusal = pinnedBunRefusal(local, repoRoot());
  if (refusal !== undefined) {
    console.error(refusal);
    return 1;
  }
  return runSteps("pr:check", steps);
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      title: { type: "string" },
      "no-pg": { type: "boolean", default: false },
      full: { type: "boolean", default: false },
    },
    strict: true,
  });
  const root = repoRoot();
  const refusal = pinnedBunRefusal(Bun.version, root);
  if (refusal !== undefined) {
    console.error(refusal);
    return 1;
  }
  const base = verifyFastBase(root);
  const { paths, report } = localReport(root, base, values.full);
  const { plan } = report;
  console.log(`pr:check: ${String(paths.length)} changed path(s) since ${base.slice(0, 10)}\n`);
  console.log(formatReport(report));
  const input: PrCheckInput = {
    plan,
    base,
    paths,
    ...(values.title === undefined ? {} : { title: values.title }),
    postgres: true,
  };
  const ran = await runWithDatabase(
    "pr:check",
    root,
    (postgres) => prCheckSteps(root, { ...input, postgres }),
    values["no-pg"],
  );
  if (values.title === undefined) {
    console.log('\npr:check: the PR title was not checked. Pass --title "<title>".');
  }
  const notRun = jobsNotRun(plan, {
    postgres: ran.postgres,
    packed: ran.steps.some((step) => step.name === "packed tarball"),
  });
  for (const job of notRun) {
    console.log(`pr:check: NOT RUN ${job}. CI will still run it. Name it in the PR body.`);
  }
  if (ran.code === 0) console.log("\npr:check: every step that ran passed");
  return ran.code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
