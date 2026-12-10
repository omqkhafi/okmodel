/**
 * Repeats the last `gate / check` conclusion for this commit.
 *
 * Used when a CI event did no work (for example an unrelated `labeled`
 * event). A skipped `gate / check` job would report Success and clear a
 * real failure; this job runs instead and exits with the prior result.
 * A body-edit mirror is not a source, and an unfinished CI run is waited
 * out rather than recorded as a failure.
 *
 *   bun ./scripts/ci-gate-mirror.ts
 *
 * Reads `GITHUB_REPOSITORY`, `HEAD_SHA`, and `RUN_ID` from the environment.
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

/**
 * Exit code that matches a check conclusion.
 *
 * @param conclusion - GitHub conclusion string
 * @returns 0 for success, 1 otherwise
 */
export function exitCodeForConclusion(conclusion: string | null | undefined): number {
  return conclusion === "success" ? 0 : 1;
}

/**
 * Picks the gate job conclusion from a jobs list.
 *
 * @param jobs - Jobs on one workflow run
 * @returns The `gate / check` conclusion, or undefined when missing
 */
export function gateConclusion(jobs: readonly RunJob[]): string | undefined {
  for (const job of jobs) {
    if (job.name === "gate / check" && job.conclusion != null && job.conclusion.length > 0) {
      return job.conclusion;
    }
  }
  return undefined;
}

/**
 * Newest completed CI run other than the current one.
 *
 * A cancelled run did not finish `gate / check`. Label events can cancel
 * each other, so the mirror keeps looking for a run that completed.
 *
 * @param runs - Runs for this commit, newest first
 * @param currentRunId - This workflow run
 * @returns The prior run, or undefined
 */
export function priorCompletedRun(
  runs: readonly WorkflowRun[],
  currentRunId: number,
): WorkflowRun | undefined {
  for (const run of runs) {
    if (run.id === currentRunId) continue;
    if (run.name !== "CI") continue;
    if (run.status !== "completed") continue;
    if (run.conclusion === "cancelled") continue;
    return run;
  }
  return undefined;
}

/**
 * A body-edit mirror: `gate / check` ran and every other job was skipped.
 *
 * That run is not a source. Copying it repeats a race where the mirror
 * finished before the real CI run for the same commit.
 *
 * @param jobs - Jobs on one workflow run
 * @returns Whether the run only executed the gate
 */
export function mirrorOnly(jobs: readonly RunJob[]): boolean {
  let gate = false;
  for (const job of jobs) {
    if (job.conclusion === "skipped" || job.conclusion == null || job.conclusion === "") continue;
    if (job.name === "gate / check") {
      gate = true;
      continue;
    }
    return false;
  }
  return gate;
}

/** A CI run the mirror should copy, or a signal that one is still going. */
export type MirrorSource = { readonly runId: number; readonly conclusion: string } | "pending";

/**
 * The CI run whose `gate / check` this mirror repeats.
 *
 * Newest first. A mirror-only run is skipped. An unfinished CI run is
 * `pending`, so the caller can wait instead of recording a failure.
 *
 * @param runs - Runs for this commit, newest first
 * @param currentRunId - This workflow run
 * @param jobsOf - Jobs for one run id
 * @returns The source, `pending`, or undefined when nothing qualifies
 */
export function selectMirrorSource(
  runs: readonly WorkflowRun[],
  currentRunId: number,
  jobsOf: (runId: number) => readonly RunJob[],
): MirrorSource | undefined {
  let pending = false;
  for (const run of runs) {
    if (run.id === currentRunId || run.name !== "CI") continue;
    if (run.status !== "completed") {
      if (
        run.status === "in_progress" ||
        run.status === "queued" ||
        run.status === "waiting" ||
        run.status === "pending" ||
        run.status === "requested"
      ) {
        pending = true;
      }
      continue;
    }
    if (run.conclusion === "cancelled") continue;
    const jobs = jobsOf(run.id);
    if (mirrorOnly(jobs)) continue;
    const conclusion = gateConclusion(jobs);
    if (conclusion === undefined) continue;
    return { runId: run.id, conclusion };
  }
  return pending ? "pending" : undefined;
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
    const listPath = `repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&event=pull_request&per_page=20`;
    const jobsOf = (runId: number): readonly RunJob[] =>
      ghJson<{ jobs: RunJob[] }>(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).jobs;
    // The real CI run for this commit can still be going when a body edit starts.
    for (let attempt = 0; attempt < 80; attempt++) {
      const listed = ghJson<{ workflow_runs: WorkflowRun[] }>(listPath);
      const selected = selectMirrorSource(listed.workflow_runs, currentRunId, jobsOf);
      if (selected === "pending") {
        if (attempt === 79) break;
        Bun.sleepSync(15_000);
        continue;
      }
      if (selected === undefined) {
        console.error("gate-mirror: no prior completed CI run for this commit");
        process.exit(1);
      }
      console.log(`gate-mirror: run ${selected.runId} gate / check was ${selected.conclusion}`);
      process.exit(exitCodeForConclusion(selected.conclusion));
    }
    console.error("gate-mirror: CI for this commit is still running");
    process.exit(1);
  } catch (error: unknown) {
    console.error("[ci-gate-mirror]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
