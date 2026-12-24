/**
 * The checks a pull request needs before it is pushed, in one command.
 *
 * The plan is `ciPlan` from `scripts/ci-paths.ts`, the function the `changes / filter` job runs,
 * over the diff since the merge-base with `origin/main`. The default run is the fast part: the
 * static gates, the build and what reads it, the cross-cutting tests, `docs code`, the generated
 * files, the registry and snapshot tests, the test files the diff changes, and the handbook pages
 * it changes. `--full` adds the rest of what CI runs: every test `bun test --changed` selects, the
 * docs loop, lifecycle, and the framework examples. The commands of those jobs are read from
 * `.github/workflows/ci.yml` and `postgres-suite.yml`. Steps run cheapest first, Postgres last, and stop at the
 * first failure. Each step's wall time is printed last. A gate with a committed baseline prints
 * the command that updates it, and nothing is updated here except by the `generated` step.
 *
 * It refuses to start on a Bun that differs from `.bun-version`: a baseline regenerated on
 * another Bun has chunk hashes CI does not reproduce.
 *
 *   bun run pr:check --title "<PR title>"
 *   bun run pr:check --title "<PR title>" --full     also what CI runs for this diff
 *   bun run pr:check --title "<PR title>" --suite    --full and every Postgres file (over 20 min)
 *   bun run pr:check --title "<PR title>" --no-pg    skip the Postgres steps on purpose
 *
 * Without Docker the Postgres steps are SKIPPED and the exit code is 1 unless `--no-pg` is passed.
 * Every job CI runs for the diff that this run did not is listed as NOT RUN, and the pull request
 * body names it.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { dockerDaemonRunning } from "../packages/harness/src/docker-gate.js";
import { postgresReachable } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import {
  changedHandbookPages,
  ciPlan,
  cliTextRelevant,
  docsLoopPages,
  manifestTexts,
  type CiPlan,
} from "./ci-paths.js";
import { postgresTestFiles } from "./ci-postgres-shards.js";
import { ciTestGroups } from "./ci-test-groups.js";
import { POSTGRES_EXCLUSIONS } from "./postgres-exclusions.js";
import { discoverTestFiles } from "./postgres-suite.js";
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
  /** Whether to run the broad steps: `--changed`, the docs loop, lifecycle, examples. */
  readonly full: boolean;
  /** Whether to run the whole Postgres suite. */
  readonly suite: boolean;
}

const PACKAGE_GROUP = "bun test $(bun ./scripts/ci-test-groups.ts package)";

/** `test / changed` runs with no database. */
const NO_DATABASE = { OKM_SKIP_POSTGRES: "1" } as const;

/** The gates every diff runs, in the order the CI `static` job runs them, then what CI adds. */
export const STATIC_STEPS: readonly PrCheckStep[] = [
  { name: "format:check", argv: ["bun", "run", "format:check"], update: "bunx oxfmt" },
  { name: "lint", argv: ["bun", "run", "lint"] },
  { name: "layers-check", argv: ["bun", "run", "layers-check"] },
  { name: "core-purity", argv: ["bun", "run", "core-purity"] },
  { name: "import-once", argv: ["bun", "run", "import-once"] },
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
const SERVER_STEPS = new Set([
  "Pull Postgres",
  "Start Postgres",
  "Stop Postgres",
  "Stop Postgres after the examples",
]);

/**
 * The commands a workflow job runs, so they are not typed a second time here.
 *
 * @param workflow - The text of a workflow file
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
  if (steps.length === 0) throw new Error(`pr:check: workflow job ${job} has no command`);
  return steps;
}

/**
 * Registry and snapshot tests: they fail on a change to code they do not import by name, and take
 * seconds. This is the one list. The `-pg` file holds the CLI snapshot and needs a database, so it
 * runs when the diff touches what `okm` prints. The API snapshot is in the cross-cutting group.
 */
export const SNAPSHOT_TESTS: readonly string[] = [
  "tests/cli-output-pg.test.ts",
  "tests/cli-output.test.ts",
  "tests/error-pages.test.ts",
  "tests/error.test.ts",
  "tests/feature-values.test.ts",
  "tests/plan-golden.test.ts",
];

const needsDatabase = (file: string): boolean => file.endsWith("-pg.test.ts");

/**
 * The test files the default run takes from the diff.
 *
 * A file that another step already runs is left out, and so is a file the Postgres suite excludes:
 * the docs loop and lifecycle run under `--full`.
 *
 * @param root - Repository root
 * @param paths - Changed paths. A deleted file is not a test file anymore
 * @returns The files that need no database, and the files that need Postgres
 */
export function changedTestFiles(
  root: string,
  paths: readonly string[],
): { readonly plain: readonly string[]; readonly postgres: readonly string[] } {
  const elsewhere = new Set([
    ...SNAPSHOT_TESTS,
    ...POSTGRES_EXCLUSIONS.map((item) => item.file),
    ...(ciTestGroups(root).find((group) => group.name === "package")?.files ?? []),
  ]);
  const changed = new Set(paths);
  const files = discoverTestFiles(root).filter((file) => changed.has(file) && !elsewhere.has(file));
  const postgres = new Set(postgresTestFiles(root, files));
  return {
    plain: files.filter((file) => !postgres.has(file)),
    postgres: files.filter((file) => postgres.has(file)),
  };
}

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

const SUITE_JOB = "suite / 18 (every shard, pooler / 18)";

/** The examples steps of the suite's pooler job. `--full` runs them here. */
const EXAMPLES_JOB = "suite / pooler / 18 (framework examples)";

/**
 * The jobs CI starts for this diff that need a database.
 *
 * @param plan - The plan for the diff
 * @returns Job names as CI shows them
 */
export function postgresJobs(plan: CiPlan): readonly string[] {
  return [
    ...(plan.postgres ? [SUITE_JOB, "suite / 18 / docs (1/2, 2/2)"] : []),
    ...(plan.floors === "[]" ? [] : ["floor / *"]),
    ...(plan.pooler ? ["pooler / 18"] : []),
    ...(plan.pgfiles === "" ? [] : ["changed postgres / 18"]),
    ...(plan.docsloop ? ["docs loop / 18 (1/2, 2/2)"] : []),
    ...(plan.lifecycle ? ["lifecycle / 18"] : []),
    ...(plan.examples ? [EXAMPLES_JOB] : []),
  ];
}

/** What a run did, for {@link jobsNotRun}. */
export interface PrCheckRun {
  readonly full: boolean;
  readonly suite: boolean;
  /** Whether the packed tarball step ran. */
  readonly packed: boolean;
  /** Whether the Postgres steps ran. */
  readonly docker: boolean;
}

/**
 * Every job CI runs for this diff that this run does not.
 *
 * @param plan - The plan for the diff
 * @param run - What this run does
 * @returns Job names. `floor / *` and `pooler / 18` never run here
 */
export function jobsNotRun(plan: CiPlan, run: PrCheckRun): readonly string[] {
  return [
    ...(run.full ? [] : ["test / changed (every file `bun test --changed` selects)"]),
    ...(plan.pack && !run.packed ? ["package / tarball (packed tarball)"] : []),
    ...(plan.bench === "" ? [] : ["perf / bench"]),
    ...postgresJobs(plan).flatMap((job) => {
      if (job === "floor / *" || job === "pooler / 18" || !run.docker) return [job];
      // The default run takes every changed test file, these among them.
      if (job === "changed postgres / 18") return [];
      if (job === SUITE_JOB) return run.suite ? ["pooler / 18"] : [job];
      return run.full ? [] : [job];
    }),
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
    // A `${{ … }}` value is the runner's: the shard and the page list are not set here.
    env: {
      ...Object.fromEntries(Object.entries(step.env).filter(([, value]) => !value.includes("${{"))),
      ...extra,
    },
  }));
}

const testFiles = (name: string, files: readonly string[], env: Record<string, string>) =>
  files.length === 0
    ? []
    : [{ name, argv: ["bun", "test", ...files.map((file) => `./${file}`)], env }];

/**
 * Every step for one diff, cheapest first.
 *
 * @param root - Repository root
 * @param input - The plan, the diff, and the flags
 * @returns The steps in run order
 */
export function prCheckSteps(root: string, input: PrCheckInput): readonly PrCheckStep[] {
  const { plan, base, paths, title, full } = input;
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const suiteWorkflow = readFileSync(join(root, ".github/workflows/postgres-suite.yml"), "utf8");
  const steps: PrCheckStep[] = [];
  if (title !== undefined) {
    steps.push({ name: "pr title", argv: ["bun", "./scripts/pr-lint.ts", "--title", title] });
  }
  steps.push(...STATIC_STEPS, {
    name: "release flow",
    argv: ["bun", "./scripts/release-check.ts", "--base", base],
  });
  if ((full && plan.pack) || packagingChanged(root, base, paths)) {
    steps.push({ name: "packed tarball", argv: ["bun", "./scripts/packed-check.ts"] });
  }
  const changed = changedTestFiles(root, paths);
  // `docs code` and `generated` run site scripts, so the site is installed even when `site` is off.
  steps.push(
    { name: "site install", argv: ["bun", "install", "--cwd", "site", "--frozen-lockfile"] },
    { name: "docs code", argv: ["bun", "test", "./scripts/docs-code.site-test.ts"], cwd: "site" },
    { name: "generated", argv: ["bun", "./scripts/generated.ts"] },
    ...testFiles(
      "registry and snapshot tests",
      SNAPSHOT_TESTS.filter((file) => !needsDatabase(file)),
      { ...NO_DATABASE },
    ),
    ...(full
      ? [
          {
            name: "changed tests",
            argv: changedTestCommand(base),
            env: { ...NO_DATABASE, OKM_PROPERTY_SCALE: "0.25" },
          },
        ]
      : testFiles(
          "changed test files",
          // Without a database the other files still run, and their Postgres tests skip.
          input.postgres ? changed.plain : [...changed.plain, ...changed.postgres],
          { ...NO_DATABASE, OKM_PROPERTY_SCALE: "0.25" },
        )),
  );
  if (plan.site) steps.push({ name: "site tests", argv: ["bun", "run", "test"], cwd: "site" });
  if (!input.postgres) return steps;

  const on18: PrCheckStep[] = [];
  const required = { REQUIRE_DOCKER: "1", POSTGRES_VERSION: "18" };
  if (input.suite && plan.postgres) {
    on18.push({
      name: "suite / 18",
      argv: ["bun", "./scripts/postgres-suite.ts"],
      env: required,
    });
  } else {
    const cli = cliTextRelevant(paths) ? SNAPSHOT_TESTS.filter(needsDatabase) : [];
    on18.push(...testFiles("changed Postgres tests", [...changed.postgres, ...cli], required));
  }
  const loop = full && (plan.postgres || plan.docsloop);
  const pages = loop
    ? docsLoopPages(root, paths)
    : changedHandbookPages(paths).filter((page) =>
        existsSync(join(root, "site/content/docs", page)),
      );
  if (loop || (pages !== undefined && pages.length > 0)) {
    on18.push(
      ...fromJob(workflow, "docsloop", loop ? "docs loop / 18" : "changed handbook pages", {
        OKM_DOCS_CACHE: "0",
        ...(pages === undefined ? {} : { OKM_DOCS_PAGE: pages.join(",") }),
      }),
    );
  }
  if (full && plan.lifecycle) on18.push(...fromJob(workflow, "lifecycle", "lifecycle / 18"));
  if (on18.length > 0) steps.push(dbStep("up", "18"), ...on18);
  if (full && plan.examples) {
    steps.push(
      dbStep("up", "17"),
      ...fromJob(suiteWorkflow, "pooler", "examples / frameworks").filter((step) =>
        step.argv.at(-1)?.includes("examples-test.ts"),
      ),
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
      full: { type: "boolean", default: false },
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
  // The registry is not asked: a `latest` floor is listed as not run either way.
  const plan = ciPlan(paths, { manifests: manifestTexts(root, base, paths) });
  const flags = { full: values.full || values.suite, suite: values.suite };
  const input: PrCheckInput = {
    plan,
    base,
    paths,
    ...(values.title === undefined ? {} : { title: values.title }),
    ...flags,
    postgres: true,
  };
  const wantsDocker = prCheckSteps(root, input).some((step) => step.name.startsWith("db:up"));
  const docker = wantsDocker && !values["no-pg"] && (await dockerDaemonRunning());
  console.log(`pr:check: ${String(paths.length)} changed path(s) since ${base.slice(0, 10)}`);
  console.log(
    `pr:check: plan ${Object.entries(plan)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ")}`,
  );
  const steps = prCheckSteps(root, { ...input, postgres: docker });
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
  const skipped = wantsDocker && !docker;
  const notRun = jobsNotRun(plan, {
    ...flags,
    packed: steps.some((step) => step.name === "packed tarball"),
    docker,
  });
  for (const job of notRun) {
    console.log(`pr:check: NOT RUN ${job}. CI will still run it. Name it in the PR body.`);
  }
  if (!flags.full) {
    console.log("pr:check: the default run. --full adds what else CI runs for this diff.");
  }
  if (skipped) {
    console.log("pr:check: SKIPPED the Postgres steps of this run.");
    for (const file of changedTestFiles(root, paths).postgres) {
      console.log(`pr:check: SKIPPED the Postgres tests of ${file}.`);
    }
    if (!values["no-pg"]) {
      console.error("pr:check: no Docker daemon. Pass --no-pg to skip these on purpose.");
      return 1;
    }
  }
  if (code === 0) console.log("\npr:check: every step that ran passed");
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
