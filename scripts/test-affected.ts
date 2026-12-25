/**
 * Runs what CI would run for the diff, and prints it first.
 *
 *   bun run test:affected            the diff since the merge-base with origin/main
 *   bun run test:affected --list     print the table and the steps, run nothing
 *   bun run test:affected --full     what the `ci: full` label runs
 *   bun run test:affected --no-pg    without the Postgres steps
 *
 * The plan is `planReport` from `scripts/ci-paths.ts`, the function the `changes / filter` job
 * runs. The commands of the lifecycle, docs loop, and examples steps are read from the workflows.
 * `floor / *`, the PgBouncer job, and `perf / bench` never run here: they are listed as NOT RUN,
 * and the pull request body names them. Without Docker the Postgres steps are SKIPPED and the
 * exit code is 1 unless `--no-pg` is passed. `bun run pr:check` runs these steps after the static
 * gates.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { dockerDaemonRunning } from "../packages/harness/src/docker-gate.js";
import { postgresReachable } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import {
  FULL_LABEL,
  formatReport,
  manifestTexts,
  planReport,
  type CiPlan,
  type PgJob,
  type PlanReport,
  type TestJob,
} from "./ci-paths.js";
import { repoRoot } from "./root.js";
import { bunPinRefusal, verifyFastBase } from "./verify-fast.js";

/** One step: its label and argv. */
export interface Step {
  readonly name: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Directory from the repository root. */
  readonly cwd?: string;
  readonly update?: string;
  readonly hint?: string;
}

/** A `run:` step of a workflow job. */
export interface JobStep {
  readonly name: string;
  readonly run: string;
  readonly env: Readonly<Record<string, string>>;
}

/** Steps of a job that only manage the server. The local run does that once. */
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
  if (steps.length === 0) throw new Error(`test:affected: workflow job ${job} has no command`);
  return steps;
}

function fromJob(
  workflow: string,
  job: string,
  label: string,
  extra: Readonly<Record<string, string>> = {},
): Step[] {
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

const jobsOf = <T>(value: string): readonly T[] => JSON.parse(value) as T[];
const filesOf = (jobs: readonly { readonly files: string }[]): string[] =>
  jobs.flatMap((job) => job.files.split(",")).sort();

const dbStep = (version: string): Step => ({
  name: `db:up ${version}`,
  argv: ["bun", "run", "db:up"],
  env: { POSTGRES_VERSION: version },
});

/**
 * The steps of one plan, cheapest first, Postgres last.
 *
 * @param root - Repository root
 * @param plan - The plan for the diff
 * @param postgres - Whether the Postgres steps run
 * @returns The steps in run order. The build is the caller's
 */
export function affectedSteps(root: string, plan: CiPlan, postgres: boolean): readonly Step[] {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const suite = readFileSync(join(root, ".github/workflows/postgres-suite.yml"), "utf8");
  const pgJobs = jobsOf<PgJob>(plan.pgjobs);
  const pgFiles = filesOf(pgJobs);
  // Without a database a Postgres file still runs its other tests.
  const plain = [...filesOf(jobsOf<TestJob>(plan.testjobs)), ...(postgres ? [] : pgFiles)];
  const steps: Step[] = [];
  if (plain.length > 0) {
    steps.push({
      name: "test / selected",
      argv: [
        "bun",
        "test",
        "--timeout",
        "30000",
        "--parallel",
        ...plain.map((file) => `./${file}`),
      ],
      env: { OKM_SKIP_POSTGRES: "1", OKM_PROPERTY_SCALE: "0.25" },
    });
  }
  if (plan.site || plan.docscode) {
    steps.push({
      name: "site install",
      argv: ["bun", "install", "--cwd", "site", "--frozen-lockfile"],
    });
  }
  if (plan.docscode) {
    steps.push({
      name: "docs code",
      argv: ["bun", "test", "./scripts/docs-code.site-test.ts"],
      cwd: "site",
    });
  }
  if (plan.site) steps.push({ name: "site tests", argv: ["bun", "run", "test"], cwd: "site" });
  if (!postgres) return steps;

  const required = { REQUIRE_DOCKER: "1", POSTGRES_VERSION: "18" };
  const on18: Step[] = [];
  const script = ["bun", "./scripts/postgres-suite.ts"];
  if (plan.full) on18.push({ name: "suite / 18", argv: script, env: required });
  else if (pgFiles.length > 0) {
    on18.push({
      name: "postgres / 18",
      argv: [...script, "--files", pgFiles.join(",")],
      env: required,
    });
  }
  if (plan.full || pgJobs.some((job) => job.zones)) {
    on18.push({ name: "time zones", argv: [...script, "--zones"], env: required });
  }
  if (plan.full || plan.docsloop) {
    on18.push(
      ...fromJob(workflow, "docsloop", "docs loop / 18", {
        OKM_DOCS_CACHE: "0",
        ...(plan.docspages === "" ? {} : { OKM_DOCS_PAGE: plan.docspages }),
      }),
    );
  }
  if (plan.lifecycle) on18.push(...fromJob(workflow, "lifecycle", "lifecycle / 18"));
  if (on18.length > 0) steps.push(dbStep("18"), ...on18);
  if (plan.examples) {
    steps.push(
      dbStep("17"),
      ...fromJob(suite, "pooler", "examples / frameworks").filter((step) =>
        step.argv.at(-1)?.includes("examples-test.ts"),
      ),
    );
  }
  return steps;
}

/**
 * The jobs CI runs for a plan that the local steps do not.
 *
 * @param plan - The plan for the diff
 * @param ran - Whether the Postgres steps run, and whether the packed tarball was installed
 * @returns Job names as CI shows them
 */
export function jobsNotRun(
  plan: CiPlan,
  ran: { readonly postgres: boolean; readonly packed: boolean },
): readonly string[] {
  const database = [
    ...(plan.full ? ["suite / 18"] : plan.pgjobs === "[]" ? [] : ["postgres / 18"]),
    ...(plan.full || plan.docsloop ? ["docs loop / 18"] : []),
    ...(plan.lifecycle ? ["lifecycle / 18"] : []),
    ...(plan.examples ? ["suite / pooler / 18 (framework examples)"] : []),
  ];
  return [
    ...(plan.pack && !ran.packed ? ["package / tarball (packed tarball)"] : []),
    ...(plan.bench === "" ? [] : ["perf / bench"]),
    ...(plan.floors === "[]" ? [] : ["floor / *"]),
    ...(plan.pooler ? ["pooler / 18"] : []),
    ...(ran.postgres ? [] : database),
  ];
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
      ...lines(["diff", "--name-only", "--no-renames", base]),
      ...lines(["ls-files", "--others", "--exclude-standard"]),
    ]),
  ];
}

/**
 * The plan of the working tree against a base.
 *
 * @param root - Repository root
 * @param base - The merge-base
 * @param full - Whether to plan as the `ci: full` label does
 * @returns The paths and the report
 */
export function localReport(
  root: string,
  base: string,
  full: boolean,
): { readonly paths: readonly string[]; readonly report: PlanReport } {
  const paths = localDiffPaths(root, base);
  // The registry is not asked: a `latest` floor is listed as not run either way.
  const report = planReport(paths, {
    manifests: manifestTexts(root, base, paths),
    labels: full ? [FULL_LABEL] : [],
  });
  return { paths, report };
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
 * What to tell the person when a step fails.
 *
 * @param step - The failed step
 * @returns The advice lines, empty when the step has none
 */
export function failureAdvice(step: Step): readonly string[] {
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
 * @param tool - Prefix of the lines this prints
 * @param steps - The steps to run
 * @returns The process exit code
 */
export function runSteps(tool: string, steps: readonly Step[]): number {
  const timings: [string, number][] = [];
  let failed: Step | undefined;
  for (const step of steps) {
    console.log(`\n=== ${tool} ${step.name} ===`);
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
  console.log(`\n=== ${tool} timings ===`);
  for (const line of formatTimings(timings)) console.log(line);
  if (failed === undefined) return 0;
  console.error(`\n${tool}: ${failed.name} failed. Later steps did not run.`);
  const advice = failureAdvice(failed);
  if (advice.length > 0) console.error(advice.join("\n"));
  return 1;
}

/**
 * Runs steps with the database they ask for, and stops it again when this run started it.
 *
 * @param tool - Prefix of the lines this prints
 * @param root - Repository root
 * @param stepsFor - The steps, with or without Postgres
 * @param noPg - Whether the person asked to skip Postgres
 * @returns The exit code, the steps, and whether the Postgres steps ran
 */
export async function runWithDatabase(
  tool: string,
  root: string,
  stepsFor: (postgres: boolean) => readonly Step[],
  noPg: boolean,
): Promise<{ readonly code: number; readonly steps: readonly Step[]; readonly postgres: boolean }> {
  const wants = stepsFor(true).some((step) => step.name.startsWith("db:up"));
  const postgres = wants && !noPg && (await dockerDaemonRunning());
  const steps = stepsFor(postgres);
  const wasUp = postgres && (await postgresReachable(primaryUrl()));
  let code: number;
  try {
    code = runSteps(tool, steps);
  } finally {
    if (postgres && !wasUp) spawnSync("bun", ["run", "db:down"], { cwd: root, stdio: "inherit" });
  }
  if (wants && !postgres) {
    console.log(`${tool}: SKIPPED the Postgres steps of this run.`);
    if (!noPg) {
      console.error(`${tool}: no Docker daemon. Pass --no-pg to skip these on purpose.`);
      code = 1;
    }
  }
  return { code, steps, postgres };
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      list: { type: "boolean", default: false },
      full: { type: "boolean", default: false },
      "no-pg": { type: "boolean", default: false },
    },
    strict: true,
  });
  const root = repoRoot();
  const pin = readFileSync(join(root, ".bun-version"), "utf8").trim();
  const refusal = bunPinRefusal(Bun.version, pin, "test:affected");
  if (refusal !== undefined) {
    console.error(refusal);
    return 1;
  }
  const base = verifyFastBase(root);
  const { paths, report } = localReport(root, base, values.full);
  console.log(
    `test:affected: ${String(paths.length)} changed path(s) since ${base.slice(0, 10)}\n`,
  );
  console.log(formatReport(report));
  const stepsFor = (postgres: boolean): readonly Step[] => {
    const steps = affectedSteps(root, report.plan, postgres);
    return steps.length === 0
      ? []
      : [
          { name: "build", argv: ["bun", "run", "build"] },
          ...steps,
          ...(report.plan.pack
            ? [{ name: "packed tarball", argv: ["bun", "./scripts/packed-check.ts"] }]
            : []),
        ];
  };
  if (values.list) {
    for (const step of stepsFor(true)) console.log(`${step.name}: ${step.argv.join(" ")}`);
    return 0;
  }
  const ran = await runWithDatabase("test:affected", root, stepsFor, values["no-pg"]);
  for (const job of jobsNotRun(report.plan, {
    postgres: ran.postgres,
    packed: ran.steps.some((step) => step.name === "packed tarball"),
  })) {
    console.log(`test:affected: NOT RUN ${job}. CI will still run it.`);
  }
  return ran.code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
