/**
 * Sets `gate / check` on an `edited` event, which runs no tests, from the runs of the same commit.
 *
 * A skipped `gate / check` job would report Success and clear a real failure; this job runs
 * instead. An unfinished run is waited out rather than recorded as a failure.
 *
 * Every edit, of the title or of the body, lints the title and passes its result as
 * `TITLE_RESULT`. The gate passes when that is `success` and every job of the last full run passed
 * or was skipped, leaving out that run's own title lint and gate. So a fixed title turns a red gate
 * green with no rerun, a red test stays red, and an edit that replaces a waiting one still lints.
 *
 *   bun ./scripts/ci-gate-mirror.ts
 *
 * Reads `GITHUB_REPOSITORY`, `HEAD_SHA`, `RUN_ID`, and `TITLE_RESULT` from the environment.
 */

/** One Actions job from `gh api …/actions/runs/{id}/jobs`. */
export type RunJob = {
  readonly name?: string;
  readonly conclusion?: string | null;
};

/** One workflow run from `gh api …/actions/runs`. */
export type WorkflowRun = {
  readonly id: number;
  readonly name?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
};

const GATE_JOB = "gate / check";

/** The job that lints the title. Every edit runs it, so a full run's copy is not read. */
export const TITLE_JOB = "lint / pull request";

/** Jobs the gate does not read: itself, the title lint, and the report-only bench. */
const NOT_JUDGED: ReadonlySet<string> = new Set([GATE_JOB, TITLE_JOB, "perf / bench"]);

const UNFINISHED: ReadonlySet<string> = new Set([
  "in_progress",
  "queued",
  "waiting",
  "pending",
  "requested",
]);

/**
 * Whether a run ran the tests, not only an edit's title lint and gate.
 *
 * @param jobs - Jobs on one workflow run
 * @returns True when any other job was not skipped
 */
export function fullRun(jobs: readonly RunJob[]): boolean {
  return jobs.some(
    (job) => job.name !== GATE_JOB && job.name !== TITLE_JOB && job.conclusion !== "skipped",
  );
}

/** Whether the jobs say the run is an edit's or a label's: it skipped `static`. */
const mirrorRun = (jobs: readonly RunJob[]): boolean =>
  jobs.some((job) => job.name === "static" && job.conclusion === "skipped");

/**
 * The jobs of a full run that a title edit does not turn green.
 *
 * @param jobs - Jobs of the full run
 * @returns Names of the jobs that neither passed nor were skipped
 */
export function failedJobs(jobs: readonly RunJob[]): readonly string[] {
  return jobs
    .filter(
      (job) =>
        !NOT_JUDGED.has(job.name ?? "") &&
        job.conclusion !== "success" &&
        job.conclusion !== "skipped",
    )
    .map((job) => job.name ?? "(unnamed)");
}

/** The full run an edit reads, or a signal that one is still going. */
export type FullRun = { readonly runId: number; readonly jobs: readonly RunJob[] } | "pending";

/**
 * The last full run of the commit.
 *
 * Newest first. A full run that is still going is `pending`. A queued edit run has no job that
 * ran, so it is passed over: it waits for this run, and waiting for it would hang both. With no
 * full run, an unfinished run with no job yet may be the one, so the answer is `pending`. A run
 * that skipped `static` is never that one: two label runs run side by side, and counting each
 * other would hang both. A cancelled full run is not passed over, so its cancelled jobs fail
 * the gate.
 *
 * @param runs - Runs for this commit, newest first
 * @param currentRunId - This workflow run
 * @param jobsOf - Jobs for one run id
 * @returns The run, `pending`, or undefined when the commit has no full run
 */
export function selectFullRun(
  runs: readonly WorkflowRun[],
  currentRunId: number,
  jobsOf: (runId: number) => readonly RunJob[],
): FullRun | undefined {
  let queued = false;
  for (const run of runs) {
    if (run.id === currentRunId || run.name !== "CI") continue;
    const unfinished = UNFINISHED.has(run.status ?? "");
    const jobs = jobsOf(run.id);
    if (!fullRun(jobs)) {
      queued ||= unfinished && !mirrorRun(jobs);
      continue;
    }
    return unfinished ? "pending" : { runId: run.id, jobs };
  }
  return queued ? "pending" : undefined;
}

/** What the gate of an edit does: exit with a code and a line, or look again. */
export type EditVerdict = { readonly code: number; readonly line: string } | "pending";

/**
 * The gate of one `edited` run.
 *
 * @param titleResult - This run's title lint
 * @param runs - Runs for this commit, newest first
 * @param currentRunId - This workflow run
 * @param jobsOf - Jobs for one run id
 * @returns The verdict
 */
export function editVerdict(
  titleResult: string,
  runs: readonly WorkflowRun[],
  currentRunId: number,
  jobsOf: (runId: number) => readonly RunJob[],
): EditVerdict {
  if (titleResult !== "success") {
    return { code: 1, line: `${TITLE_JOB} was ${titleResult || "not run"}` };
  }
  const source = selectFullRun(runs, currentRunId, jobsOf);
  if (source === "pending") return "pending";
  if (source === undefined) return { code: 1, line: "no full CI run for this commit" };
  const failed = failedJobs(source.jobs);
  return {
    code: failed.length === 0 ? 0 : 1,
    line: `run ${String(source.runId)} ${failed.length === 0 ? "passed" : `failed: ${failed.join(", ")}`}`,
  };
}

function ghJson<T>(path: string): T {
  const proc = Bun.spawnSync(["gh", "api", path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString().trim() || "gh api failed");
  }
  return JSON.parse(proc.stdout.toString()) as T;
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.HEAD_SHA;
  const runIdRaw = process.env.RUN_ID;
  if (repo === undefined || repo.length === 0 || sha === undefined || sha.length === 0) {
    console.error("usage: HEAD_SHA and GITHUB_REPOSITORY must be set");
    process.exit(1);
  }
  const currentRunId = Number(runIdRaw);
  if (!Number.isFinite(currentRunId)) {
    console.error("usage: RUN_ID must be a number");
    process.exit(1);
  }
  try {
    const listPath = `repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&event=pull_request&per_page=100`;
    const jobsOf = (runId: number): readonly RunJob[] =>
      ghJson<{ jobs: RunJob[] }>(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).jobs;
    const titleResult = process.env.TITLE_RESULT ?? "";
    // The real CI run for this commit can still be going when an edit starts.
    for (let attempt = 0; attempt < 80; attempt++) {
      const listed = ghJson<{ workflow_runs: WorkflowRun[] }>(listPath);
      const verdict = editVerdict(titleResult, listed.workflow_runs, currentRunId, jobsOf);
      if (verdict === "pending") {
        if (attempt === 79) break;
        Bun.sleepSync(15_000);
        continue;
      }
      console.log(`gate-mirror: ${verdict.line}`);
      process.exit(verdict.code);
    }
    console.error("gate-mirror: CI for this commit is still running");
    process.exit(1);
  } catch (error: unknown) {
    console.error("[ci-gate-mirror]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
