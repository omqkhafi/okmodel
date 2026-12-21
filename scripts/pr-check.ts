/**
 * What CI runs for this diff, in one command.
 *
 * The plan is `ciPlan` from `scripts/ci-paths.ts`, the function the `changes / filter` job runs,
 * over the diff since the merge-base with `origin/main`. The commands of the path-selected jobs
 * are read from `.github/workflows/ci.yml`. Steps run cheapest first (static gates, generated
 * files, changed tests, site, Postgres) and stop at the first failure. Each step's wall time is
 * printed last. A gate with a committed baseline prints the command that updates it, and nothing
 * is updated here except by the `generated` step.
 *
 * It refuses to start on a Bun that differs from `.bun-version`: a baseline regenerated on
 * another Bun has chunk hashes CI does not reproduce.
 *
 *   bun run pr:check --title "<PR title>"
 *   bun run pr:check --title "<PR title>" --suite    also run every Postgres file (over 20 min)
 *   bun run pr:check --title "<PR title>" --no-pg    skip the Postgres jobs on purpose
 *
 * Without Docker the Postgres jobs are listed as SKIPPED and the exit code is 1 unless `--no-pg`
 * is passed. The full `suite / 18` job is not run by default: it takes longer than the rest put
 * together. It is listed as NOT RUN, and the pull request body names it.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { dockerDaemonRunning } from "../packages/harness/src/docker-gate.js";
import { postgresReachable } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { ciPlan, type CiPlan } from "./ci-paths.js";
import { docsLoopInputs } from "./docs-loop-cache.js";
import { repoRoot } from "./root.js";
import { bunPinRefusal, changedTestCommand, verifyFastBase } from "./verify-fast.js";

/**
 * One step: its label, argv, and what to run when a stale baseline is the cause.
 * `hint` is advice for a gate whose failure is never a stale baseline.
 */
export interface PrCheckStep {
  readonly name: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Directory from the repository root. */
  readonly cwd?: string;
  readonly update?: string;
  readonly hint?: string;
}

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
  /** Whether to run the whole Postgres suite. */
  readonly suite: boolean;
}

const PACKAGE_GROUP = "bun test $(bun ./scripts/ci-test-groups.ts package)";

/** `test / changed` runs with no database. */
const NO_DATABASE = { OKM_SKIP_POSTGRES: "1" } as const;

/** The gates every diff runs, in the order CI runs them. */
export const STATIC_STEPS: readonly PrCheckStep[] = [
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
    env: NO_DATABASE,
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

/** A `run:` step of a workflow job. */
export interface JobStep {
  readonly name: string;
  readonly run: string;
  readonly env: Readonly<Record<string, string>>;
}

/** Steps of a job that only manage the server. `pr:check` does that once. */
const SERVER_STEPS = new Set(["Pull Postgres", "Start Postgres", "Stop Postgres"]);

/**
 * The commands a `ci.yml` job runs, so they are not typed a second time here.
 *
 * @param workflow - The text of `.github/workflows/ci.yml`
 * @param job - Job id
 * @returns Its `run:` steps, without the server steps
 */
export function jobSteps(workflow: string, job: string): readonly JobStep[] {
  const parsed = Bun.YAML.parse(workflow) as {
    jobs: Record<
      string,
      { steps?: { name?: string; run?: string; env?: Record<string, unknown> }[] }
    >;
  };
  const steps = (parsed.jobs[job]?.steps ?? []).flatMap((step) =>
    step.run === undefined || SERVER_STEPS.has(step.name ?? "")
      ? []
      : [
          {
            name: step.name ?? job,
            run: step.run.trim(),
            env: Object.fromEntries(
              Object.entries(step.env ?? {}).map(([key, value]) => [key, String(value)]),
            ),
          },
        ],
  );
  if (steps.length === 0) throw new Error(`pr:check: ci.yml job ${job} has no command`);
  return steps;
}

const HANDBOOK_PAGES = "site/content/docs/";

/**
 * The pages the docs loop can be limited to.
 *
 * @param root - Repository root
 * @param paths - Changed paths
 * @returns Page paths for `OKM_DOCS_PAGE`, or undefined when the whole loop has to run: the
 *   loop, its harness, the fences code, or anything else the programs import changed
 */
export function docsLoopPages(
  root: string,
  paths: readonly string[],
): readonly string[] | undefined {
  const { directories, files } = docsLoopInputs(root);
  const code = paths.some(
    (path) =>
      !path.startsWith(HANDBOOK_PAGES) &&
      (files.includes(path) || directories.some((directory) => path.startsWith(`${directory}/`))),
  );
  if (code) return undefined;
  const pages = paths
    .filter((path) => path.startsWith(HANDBOOK_PAGES) && path.endsWith(".mdx"))
    .map((path) => path.slice(HANDBOOK_PAGES.length));
  return pages.length === 0 ? undefined : pages;
}

/**
 * The CI jobs this diff starts that need a database, with what `pr:check` calls them.
 *
 * @param plan - The plan for the diff
 * @returns Job names as CI shows them
 */
export function postgresJobs(plan: CiPlan): readonly string[] {
  return [
    ...(plan.postgres ? ["suite / 18 (every shard, floor / *, pooler / 18)"] : []),
    ...(plan.docsloop ? ["docs loop / 18"] : []),
    ...(plan.lifecycle ? ["lifecycle / 18"] : []),
    ...(plan.composition ? ["composition / 18"] : []),
    ...(plan.examples ? ["examples / frameworks"] : []),
  ];
}

const dbStep = (action: "up" | "down", version: string): PrCheckStep => ({
  name: `db:${action} ${version}`,
  argv: ["bun", "run", `db:${action}`],
  env: { POSTGRES_VERSION: version },
});

function fromJob(
  workflow: string,
  job: string,
  label: string,
  extra: Readonly<Record<string, string>> = {},
): PrCheckStep[] {
  return jobSteps(workflow, job).map((step) => ({
    name: label,
    argv: ["bash", "-c", step.run],
    env: { ...step.env, ...extra },
  }));
}

/**
 * Every step for one diff, cheapest first.
 *
 * @param root - Repository root
 * @param input - The plan, the diff, and the flags
 * @returns The steps in run order
 */
export function prCheckSteps(root: string, input: PrCheckInput): readonly PrCheckStep[] {
  const { plan, base, paths, title } = input;
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const steps: PrCheckStep[] = [];
  if (title !== undefined) {
    steps.push({ name: "pr title", argv: ["bun", "./scripts/pr-lint.ts", "--title", title] });
  }
  steps.push(...STATIC_STEPS, {
    name: "release flow",
    argv: ["bun", "./scripts/release-check.ts", "--base", base],
  });
  if (plan.pack) {
    steps.push({ name: "packed tarball", argv: ["bun", "./scripts/packed-check.ts"] });
  }
  // `generated` runs a site script, so the site is installed even when `site` is off.
  steps.push(
    { name: "site install", argv: ["bun", "install", "--cwd", "site", "--frozen-lockfile"] },
    { name: "generated", argv: ["bun", "./scripts/generated.ts"] },
    {
      name: "changed tests",
      argv: changedTestCommand(base),
      env: { ...NO_DATABASE, OKM_PROPERTY_SCALE: "0.25" },
    },
  );
  if (plan.site) steps.push({ name: "site tests", argv: ["bun", "run", "test"], cwd: "site" });
  if (!input.postgres) return steps;

  const on18: PrCheckStep[] = [];
  // The suite holds the docs loop. Without the suite the loop runs on its own.
  const suite = plan.postgres && input.suite;
  if (suite) {
    on18.push({
      name: "suite / 18",
      argv: ["bun", "./scripts/postgres-suite.ts"],
      env: { REQUIRE_DOCKER: "1", POSTGRES_VERSION: "18" },
    });
  } else if (plan.postgres || plan.docsloop) {
    const pages = docsLoopPages(root, paths);
    on18.push(
      ...fromJob(workflow, "docsloop", "docs loop / 18", {
        OKM_DOCS_CACHE: "0",
        ...(pages === undefined ? {} : { OKM_DOCS_PAGE: pages.join(",") }),
      }),
    );
  }
  if (plan.lifecycle) on18.push(...fromJob(workflow, "lifecycle", "lifecycle / 18"));
  if (plan.composition) on18.push(...fromJob(workflow, "composition", "composition / 18"));
  if (on18.length > 0) steps.push(dbStep("up", "18"), ...on18);
  if (plan.examples) {
    steps.push(
      dbStep("up", "17"),
      ...fromJob(workflow, "examples", "examples / frameworks").slice(-1),
    );
  }
  return steps;
}

/**
 * Paths that differ from the merge-base, committed or not.
 *
 * On a clean tree this is the `base...head` list CI plans from.
 *
 * @param root - Repository root
 * @param base - The merge-base
 * @returns Paths from the repository root
 */
export function localDiffPaths(root: string, base: string): readonly string[] {
  const lines = (args: readonly string[]): string[] => {
    const proc = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (proc.status !== 0) throw new Error(proc.stderr || `git ${args.join(" ")} failed`);
    return proc.stdout.split("\n").filter((line) => line.length > 0);
  };
  return [
    ...new Set([
      ...lines(["diff", "--name-only", base]),
      ...lines(["ls-files", "--others", "--exclude-standard"]),
    ]),
  ];
}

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
 * Runs the steps and returns non-zero at the first failure.
 *
 * @param steps - The steps to run
 * @param local - The running Bun version. Injected by tests
 * @returns The process exit code
 */
export function runPrCheck(steps: readonly PrCheckStep[], local: string = Bun.version): number {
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
      cwd: join(repoRoot(), step.cwd ?? "."),
      env: { ...process.env, ...step.env },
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
  if (failed === undefined) return 0;
  console.error(`\npr:check: ${failed.name} failed. Later steps did not run.`);
  const advice = failureAdvice(failed);
  if (advice.length > 0) console.error(advice.join("\n"));
  return 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      title: { type: "string" },
      "no-pg": { type: "boolean", default: false },
      suite: { type: "boolean", default: false },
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
  const paths = localDiffPaths(root, base);
  const plan = ciPlan(paths);
  const jobs = postgresJobs(plan);
  const docker = !values["no-pg"] && jobs.length > 0 && (await dockerDaemonRunning());
  console.log(`pr:check: ${String(paths.length)} changed path(s) since ${base.slice(0, 10)}`);
  console.log(
    `pr:check: plan ${Object.entries(plan)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ")}`,
  );
  const steps = prCheckSteps(root, {
    plan,
    base,
    paths,
    ...(values.title === undefined ? {} : { title: values.title }),
    postgres: docker,
    suite: values.suite,
  });
  const wasUp = docker && (await postgresReachable(primaryUrl()));
  let code: number;
  try {
    code = runPrCheck(steps);
  } finally {
    if (docker && !wasUp && steps.some((step) => step.name.startsWith("db:up"))) {
      spawnSync("bun", ["run", "db:down"], { cwd: root, stdio: "inherit" });
    }
  }
  if (values.title === undefined) {
    console.log('\npr:check: the PR title was not checked. Pass --title "<title>".');
  }
  if (!docker) {
    for (const job of jobs) console.log(`pr:check: SKIPPED ${job}. CI will still run it.`);
    if (jobs.length > 0 && !values["no-pg"]) {
      console.error("pr:check: no Docker daemon. Pass --no-pg to skip these on purpose.");
      return 1;
    }
  } else if (plan.postgres) {
    const rest = "floor / * and pooler / 18";
    console.log(
      values.suite
        ? `pr:check: NOT RUN ${rest}. CI will still run them.`
        : `pr:check: NOT RUN suite / 18 (the Postgres files), ${rest}. CI will still run them. ` +
            "Name them in the PR body, or run with --suite.",
    );
  }
  if (code === 0) console.log("\npr:check: every step that ran passed");
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
