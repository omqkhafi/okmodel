/**
 * Checks `.github/workflows/release.yml` and `after-merge.yml` for the release rules.
 *
 * Release starts from `workflow_dispatch` only, with a required `version`
 * and a boolean `dry_run`. Every third-party `uses:` is a 40-hex commit.
 * The workflow grants `contents: read` at the top. `id-token: write` appears
 * only on `publish` and `promote`, and `contents: write` only on `promote`.
 * Both are in the `release` environment. Every checkout is the release
 * commit. Before release is called as a reusable workflow, so it has both
 * triggers. No npm token is named and no job pushes.
 *
 *   bun ./scripts/release-workflow.ts
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./root.js";

/** Jobs that may hold `id-token: write`. */
const OIDC_JOBS = ["publish", "promote"] as const;

/**
 * `uses:` values that are not a local path and not a 40-hex pin.
 *
 * @param yaml - Workflow text
 * @returns Unpinned action refs
 */
export function unpinnedActionUses(yaml: string): readonly string[] {
  const problems: string[] = [];
  for (const match of yaml.matchAll(/^\s*uses:\s*(\S+)/gm)) {
    const uses = match[1];
    if (uses === undefined || uses.startsWith("./")) continue;
    if (/@[0-9a-f]{40}$/.test(uses)) continue;
    problems.push(uses);
  }
  return problems;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function permissionValue(block: Record<string, unknown>, key: string): string | undefined {
  const value = block[key];
  return typeof value === "string" ? value : undefined;
}

function permissionsOf(job: Record<string, unknown>): Record<string, unknown> {
  return isRecord(job.permissions) ? job.permissions : {};
}

function stepsOf(job: unknown): readonly Record<string, unknown>[] {
  if (!isRecord(job) || !Array.isArray(job.steps)) return [];
  return job.steps.filter(isRecord);
}

function runsScript(job: unknown, script: string): Record<string, unknown> | undefined {
  return stepsOf(job).find((step) => typeof step.run === "string" && step.run.includes(script));
}

function needList(job: unknown): readonly string[] {
  if (!isRecord(job)) return [];
  const needs = job.needs;
  if (typeof needs === "string") return [needs];
  return Array.isArray(needs)
    ? needs.filter((item): item is string => typeof item === "string")
    : [];
}

/** Whether `name` is `tag` or needs it through other jobs. */
function runsAfterTag(
  jobs: Record<string, unknown>,
  name: string,
  seen = new Set<string>(),
): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  return needList(jobs[name]).some((next) => next === "tag" || runsAfterTag(jobs, next, seen));
}

/**
 * Problems in the Before release workflow text.
 *
 * It is run by hand and called by Release, so it needs both triggers.
 *
 * @param yaml - `.github/workflows/after-merge.yml`
 * @returns Refusal lines. Empty when it can be run by hand and called
 */
export function afterMergeWorkflowProblems(yaml: string): readonly string[] {
  const parsed: unknown = Bun.YAML.parse(yaml);
  if (!isRecord(parsed) || !isRecord(parsed.on)) return ["after-merge workflow YAML did not parse"];
  const problems: string[] = [];
  for (const trigger of ["workflow_dispatch", "workflow_call"]) {
    if (!(trigger in parsed.on)) problems.push(`after-merge has no ${trigger}`);
  }
  return problems;
}

/**
 * Problems in the release workflow text.
 *
 * @param yaml - `.github/workflows/release.yml`
 * @returns Refusal lines. Empty when the workflow matches the release rules
 */
export function releaseWorkflowProblems(yaml: string): readonly string[] {
  const problems: string[] = [];
  if (yaml.includes("pull_request_target")) problems.push("pull_request_target is set");
  if (/\bNPM_TOKEN\b/.test(yaml) || /\bNODE_AUTH_TOKEN\b/.test(yaml)) {
    problems.push("an npm token is named");
  }
  if (yaml.includes("secrets.")) problems.push("a secret is referenced");
  if (yaml.includes("issues: write")) problems.push("issues: write is set");
  const parsed: unknown = Bun.YAML.parse(yaml);
  if (!isRecord(parsed)) return [...problems, "workflow YAML did not parse"];
  const jobs = isRecord(parsed.jobs) ? parsed.jobs : {};
  const commands = Object.values(jobs)
    .flatMap((job) => stepsOf(job))
    .map((step) => (typeof step.run === "string" ? step.run : ""))
    .join("\n");
  if (/\bbun publish\b/.test(commands)) problems.push("bun publish is used");
  if (/\bnpm (?:stage )?publish\b/.test(commands)) {
    problems.push("the workflow runs npm publish itself instead of scripts/publish-npm.ts");
  }
  if (/\bgit (?:push|tag)\b/.test(commands)) problems.push("a job pushes or tags with git");
  for (const uses of unpinnedActionUses(yaml)) problems.push(`unpinned action ${uses}`);
  const packCount = commands.match(/\bbun pm pack\b/g)?.length ?? 0;
  if (packCount !== 1) problems.push("the release workflow must pack once");
  if (!yaml.includes("name: release-record")) problems.push("release record artifact is missing");
  if (!yaml.includes("GITHUB_STEP_SUMMARY")) {
    problems.push("the pack job does not write the job summary");
  }

  const on = parsed.on;
  if (!isRecord(on) || Object.keys(on).join() !== "workflow_dispatch") {
    problems.push("the only trigger must be workflow_dispatch");
  } else {
    const dispatch = on.workflow_dispatch;
    const inputs = isRecord(dispatch) && isRecord(dispatch.inputs) ? dispatch.inputs : {};
    const version = inputs.version;
    if (!isRecord(version) || version.required !== true) {
      problems.push("the version input is not required");
    }
    const dryRun = inputs.dry_run;
    if (!isRecord(dryRun) || dryRun.type !== "boolean" || dryRun.default !== false) {
      problems.push("dry_run is not a boolean that defaults to false");
    }
  }
  const concurrency = parsed.concurrency;
  if (
    !isRecord(concurrency) ||
    concurrency.group !== "release" ||
    concurrency["cancel-in-progress"] !== false
  ) {
    problems.push("concurrency must be group release with cancel-in-progress false");
  }
  const top = parsed.permissions;
  if (
    !isRecord(top) ||
    permissionValue(top, "contents") !== "read" ||
    Object.keys(top).length !== 1
  ) {
    problems.push("top-level permissions must be contents: read only");
  }

  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) continue;
    const permissions = permissionsOf(job);
    if (
      permissionValue(permissions, "id-token") !== undefined &&
      !(OIDC_JOBS as readonly string[]).includes(name)
    ) {
      problems.push(`${name} sets id-token`);
    }
    if (permissionValue(permissions, "contents") === "write" && name !== "promote") {
      problems.push(`${name} has contents: write`);
    }
    for (const step of stepsOf(job)) {
      const uses = step.uses;
      if (typeof uses !== "string" || !uses.startsWith("actions/checkout@")) continue;
      const withBlock = isRecord(step.with) ? step.with : {};
      if (withBlock.ref !== "${{ github.sha }}") {
        problems.push(`${name} checks out something other than github.sha`);
      }
    }
    if (name !== "tag" && !runsAfterTag(jobs, name)) {
      problems.push(`${name} does not run after the tag job`);
    }
  }
  for (const name of OIDC_JOBS) {
    const job = jobs[name];
    if (!isRecord(job)) {
      problems.push(`${name} job is missing`);
      continue;
    }
    if (job.environment !== "release") problems.push(`${name} job environment is not release`);
    if (permissionValue(permissionsOf(job), "id-token") !== "write") {
      problems.push(`${name} job is missing id-token: write`);
    }
  }
  const promote = jobs.promote;
  if (isRecord(promote)) {
    if (permissionValue(permissionsOf(promote), "contents") !== "write") {
      problems.push("promote job is missing contents: write");
    }
    if (!needList(promote).includes("verify")) problems.push("promote job does not need verify");
    if (runsScript(promote, "release-promote.ts") === undefined) {
      problems.push("promote job does not run release-promote.ts");
    }
  }
  const publish = jobs.publish;
  if (isRecord(publish)) {
    if (!needList(publish).includes("gate")) problems.push("publish job does not need gate");
    if (typeof publish.if !== "string" || !publish.if.includes("outputs.publish")) {
      problems.push("the publish job is not skipped on a dry run");
    }
    if (runsScript(publish, "publish-npm.ts") === undefined) {
      problems.push("publish job does not run publish-npm.ts");
    }
  }
  const verify = jobs.verify;
  if (!isRecord(verify)) problems.push("verify job is missing");
  else {
    if (!needList(verify).includes("publish")) problems.push("verify job does not need publish");
    const run = runsScript(verify, "verify-release.ts");
    if (run === undefined) problems.push("verify job does not run verify-release.ts");
    else {
      const text = typeof run.run === "string" ? run.run : "";
      for (const flag of ["--recorded", "--commit", "--wait"]) {
        if (!text.includes(flag)) problems.push(`verify job does not pass ${flag}`);
      }
    }
  }
  const tag = jobs.tag;
  if (!isRecord(tag)) problems.push("tag job is missing");
  else {
    if (runsScript(tag, "release-ref.ts") === undefined) {
      problems.push("tag job does not run release-ref.ts");
    }
    if (stepsOf(tag).some((step) => step.run === "bun run build")) {
      problems.push("the tag job builds before the checks");
    }
  }
  if ("suite" in jobs) problems.push("release has its own suite job. Before release runs it");
  const afterMerge = jobs["after-merge"];
  if (!isRecord(afterMerge) || afterMerge.uses !== "./.github/workflows/after-merge.yml") {
    problems.push("the after-merge job does not call after-merge.yml");
  }
  const tarball = jobs.tarball;
  if (!isRecord(tarball) || tarball.uses !== "./.github/workflows/postgres-tarball.yml") {
    problems.push("the tarball job does not call postgres-tarball.yml");
  }
  const gate = jobs.gate;
  if (!needList(gate).includes("after-merge") || !needList(gate).includes("tarball")) {
    problems.push("gate does not need after-merge and tarball");
  }
  return problems;
}

if (import.meta.main) {
  const dir = join(repoRoot(), ".github/workflows");
  const problems = [
    ...releaseWorkflowProblems(readFileSync(join(dir, "release.yml"), "utf8")),
    ...afterMergeWorkflowProblems(readFileSync(join(dir, "after-merge.yml"), "utf8")),
  ];
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("release workflow matches the release rules");
}
