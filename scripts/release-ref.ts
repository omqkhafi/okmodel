/**
 * The guard of the Release workflow, and the tag it creates.
 *
 * One `workflow_dispatch` runs the whole release. The first job refuses the
 * run before anything builds, unless every rule in
 * {@link releaseGuardProblems} holds. `github.sha` is the release commit for
 * the rest of the run. The tag does not exist yet: the promote job creates it
 * at that commit, and {@link releaseTagCommitProblem} checks that it peels
 * there.
 *
 *   RELEASE_VERSION=0.11.3 RELEASE_DRY_RUN=false bun ./scripts/release-ref.ts
 */

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { changelogReleaseNotes } from "./github-release.js";
import { exitOnProblems } from "./report.js";
import { PACKAGE_NAME, latestOnNpm, versionOnNpm } from "./release-registry.js";
import { repoRoot } from "./root.js";

/** The only ref a release may run from. */
export const RELEASE_REF = "refs/heads/main";

/** A full git commit SHA. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** `X.Y.Z`, or `X.Y.Z-pre.N` with a letter-led label and a numeric counter. */
const RELEASE_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z][0-9A-Za-z-]*\.(?:0|[1-9]\d*))?$/;

/** The numeric `X.Y.Z` core of a version. */
const VERSION_CORE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/;

/**
 * The QA'd commit, lowercase, when `commit` is a full 40-hex SHA.
 *
 * @param commit - Workflow `commit` input
 * @returns The SHA, or undefined when it is not a full SHA
 */
export function releaseCommitSha(commit: string | undefined): string | undefined {
  const shown = commit?.trim().toLowerCase() ?? "";
  if (!COMMIT_SHA.test(shown)) return undefined;
  return shown;
}

/**
 * Refuses a workflow commit input that is not a full 40-hex SHA.
 *
 * @param commit - Workflow `commit` input
 * @returns The refusal, or undefined when the input is that SHA
 */
export function releaseCommitProblem(commit: string | undefined): string | undefined {
  if (releaseCommitSha(commit) !== undefined) return undefined;
  const raw = commit?.trim() ?? "";
  const display = raw.length === 0 ? "(unset)" : raw;
  return `Refusing to publish. The commit input must be the full 40-hex SHA of the QA'd commit, not ${display}.`;
}

/**
 * Refuses when a tag does not peel to the QA'd commit.
 *
 * @param tag - Tag name, without `refs/tags/`
 * @param tagCommit - Commit the tag peels to
 * @param qaCommit - QA'd commit
 * @returns The refusal, or undefined when both are that same full SHA
 */
export function releaseTagCommitProblem(
  tag: string,
  tagCommit: string,
  qaCommit: string,
): string | undefined {
  const resolved = tagCommit.trim().toLowerCase();
  const qa = qaCommit.trim().toLowerCase();
  if (resolved === qa && COMMIT_SHA.test(qa)) return undefined;
  const shown = (value: string): string => (value.length === 0 ? "(unset)" : value);
  return `Refusing to publish. Tag ${tag} points at ${shown(resolved)}, not the QA'd commit ${shown(qa)}.`;
}

/**
 * Refuses a deploy tag that is not `refs/tags/v` plus `version`.
 *
 * The site deploy uses this. The Release workflow creates its tag itself.
 *
 * @param ref - Tag ref, such as `refs/tags/v0.1.1`
 * @param version - `package.json` version at the commit being deployed, such as `0.1.1`
 * @returns The refusal, or undefined when the ref is that tag
 */
export function releaseRefProblem(ref: string | undefined, version: string): string | undefined {
  const expected = `refs/tags/v${version}`;
  if (ref === expected) return undefined;
  const shown = ref === undefined || ref.length === 0 ? "(unset)" : ref;
  return `Refusing to publish from ${shown}. package.json is ${version}, so the tag must be v${version}.`;
}

/**
 * Whether a string is a version the Release workflow accepts.
 *
 * @param version - Workflow `version` input
 * @returns True for `X.Y.Z` and `X.Y.Z-pre.N`
 */
export function isReleaseVersion(version: string): boolean {
  return RELEASE_VERSION.test(version);
}

/**
 * Refuses a version that is not `X.Y.Z` or `X.Y.Z-pre.N`.
 *
 * @param version - Workflow `version` input
 * @returns The refusal, or undefined when the version is accepted
 */
export function releaseVersionProblem(version: string): string | undefined {
  if (isReleaseVersion(version)) return undefined;
  const shown = version.length === 0 ? "(unset)" : version;
  return `Refusing to release. The version ${shown} is not X.Y.Z or X.Y.Z-pre.N.`;
}

/**
 * Whether a release version carries a prerelease suffix.
 *
 * @param version - A version that passed {@link isReleaseVersion}
 * @returns True for `X.Y.Z-pre.N`
 */
export function isPrerelease(version: string): boolean {
  return version.includes("-");
}

/**
 * Whether `version` is newer than `latest` by its numeric `X.Y.Z` core.
 *
 * @param version - Version being released
 * @param latest - Current `latest` dist-tag, or undefined when the package has none
 * @returns True when there is no `latest`, or the core is greater
 */
export function newerThanLatest(version: string, latest: string | undefined): boolean {
  if (latest === undefined) return true;
  const next = VERSION_CORE.exec(version);
  const current = VERSION_CORE.exec(latest);
  if (next === null || current === null) return false;
  for (let index = 1; index <= 3; index++) {
    const have = Number.parseInt(next[index] ?? "0", 10);
    const need = Number.parseInt(current[index] ?? "0", 10);
    if (have !== need) return have > need;
  }
  return false;
}

/** What the run does after the guard passes. */
export type ReleasePlan = {
  /** The `vX` tag the promote job creates. */
  readonly tag: string;
  /** True for `X.Y.Z-pre.N`. A prerelease never moves `latest`. */
  readonly prerelease: boolean;
  /** False on a dry run. Only build and the gate run. */
  readonly publish: boolean;
};

/**
 * What a run with this version does.
 *
 * @param version - A version that passed {@link isReleaseVersion}
 * @param dryRun - Workflow `dry_run` input
 * @returns The tag, whether it is a prerelease, and whether npm is touched
 */
export function releasePlan(version: string, dryRun: boolean): ReleasePlan {
  return { tag: `v${version}`, prerelease: isPrerelease(version), publish: !dryRun };
}

/** Everything the guard looks at. The script reads these; the tests pass them in. */
export type ReleaseGuardInput = {
  /** `GITHUB_REF` of the dispatch. */
  readonly ref: string | undefined;
  /** Workflow `version` input. */
  readonly version: string;
  /** `package.json` version at `github.sha`. */
  readonly packageVersion: string;
  /** `changelog.md` at `github.sha`. */
  readonly changelog: string;
  /** Whether `refs/tags/v<version>` exists on origin. */
  readonly tagExists: boolean;
  /** Whether the registry already has this version. */
  readonly onNpm: boolean;
  /** The registry's `latest` dist-tag, or undefined when it has none. */
  readonly latest: string | undefined;
};

/**
 * Why this dispatch may not release.
 *
 * Every rule that fails is listed. A prerelease skips the changelog and the
 * newer-than-latest rules. A dry run applies all of them, so a rehearsal
 * fails where the release would.
 *
 * @param input - Dispatch ref, version, package, changelog, tag, and registry state
 * @returns Refusal lines. Empty when the run may continue
 */
export function releaseGuardProblems(input: ReleaseGuardInput): readonly string[] {
  const versionProblem = releaseVersionProblem(input.version);
  if (versionProblem !== undefined) return [versionProblem];
  const problems: string[] = [];
  const tag = `v${input.version}`;
  if (input.ref !== RELEASE_REF) {
    const shown = input.ref === undefined || input.ref.length === 0 ? "(unset)" : input.ref;
    problems.push(
      `Refusing to release from ${shown}. A release runs only from ${RELEASE_REF}. Dispatch it on main.`,
    );
  }
  if (input.packageVersion !== input.version) {
    problems.push(
      `Refusing to release ${input.version}. package.json at this commit is ${input.packageVersion}.`,
    );
  }
  const stable = !isPrerelease(input.version);
  if (stable) {
    try {
      changelogReleaseNotes(input.changelog, input.version);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : `changelog.md has no ## ${tag} section`;
      problems.push(`Refusing to release ${input.version}. ${message}.`);
    }
  }
  if (input.tagExists) {
    problems.push(`Refusing to release ${input.version}. Tag ${tag} already exists.`);
  }
  if (input.onNpm) {
    problems.push(
      `Refusing to release ${input.version}. ${PACKAGE_NAME}@${input.version} is already on npm.`,
    );
  }
  if (stable && !newerThanLatest(input.version, input.latest)) {
    problems.push(
      `Refusing to release ${input.version}. It is not newer than latest ${input.latest ?? "(none)"}.`,
    );
  }
  return problems;
}

/**
 * Whether the tag exists on origin.
 *
 * @param root - Repository root
 * @param tag - Tag name, such as `v0.11.3`
 * @returns True when `git ls-remote` lists it
 * @throws When git cannot reach origin
 */
function tagOnOrigin(root: string, tag: string): boolean {
  const proc = Bun.spawnSync(["git", "ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-remote failed\n${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim().length > 0;
}

function readPackageVersion(root: string): string {
  const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
    throw new Error("package.json has no version");
  }
  const version = parsed.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("package.json version is not a string");
  }
  return version;
}

/**
 * Appends `key=value` lines to the file named by an Actions environment variable.
 *
 * @param name - `GITHUB_OUTPUT` or `GITHUB_STEP_SUMMARY`
 * @param lines - Lines to append
 */
function appendTo(name: string, lines: readonly string[]): void {
  const path = process.env[name];
  if (path === undefined || path.length === 0) return;
  appendFileSync(path, `${lines.join("\n")}\n`);
}

if (import.meta.main) {
  const version = (process.env.RELEASE_VERSION ?? "").trim();
  const dryRun = process.env.RELEASE_DRY_RUN === "true";
  const refused = (problems: readonly string[]): void => {
    appendTo("GITHUB_STEP_SUMMARY", ["### Release refused", "", ...problems.map((p) => `- ${p}`)]);
    exitOnProblems(problems);
  };
  const badVersion = releaseVersionProblem(version);
  if (badVersion !== undefined) refused([badVersion]);
  const root = repoRoot();
  let input: ReleaseGuardInput | undefined;
  try {
    input = {
      ref: process.env.GITHUB_REF,
      version,
      packageVersion: readPackageVersion(root),
      changelog: readFileSync(join(root, "changelog.md"), "utf8"),
      tagExists: tagOnOrigin(root, `v${version}`),
      onNpm: await versionOnNpm(version),
      latest: await latestOnNpm(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refused([`Refusing to release. The guard could not read its inputs: ${message}`]);
  }
  if (input !== undefined) {
    refused(releaseGuardProblems(input));
    const plan = releasePlan(version, dryRun);
    appendTo("GITHUB_OUTPUT", [`version=${version}`, `publish=${String(plan.publish)}`]);
    const kind = plan.prerelease ? "prerelease" : "stable release";
    const what = plan.publish
      ? "publish and promote follow the gate"
      : "dry run: stops after the gate";
    appendTo("GITHUB_STEP_SUMMARY", [
      `### Release guard passed`,
      "",
      `${version} (${kind}) at \`${process.env.GITHUB_SHA ?? "(unset)"}\`. ${what}.`,
    ]);
    console.log(`${version} (${kind}) may be released from ${input.ref ?? "(unset)"}: ${what}`);
  }
}
