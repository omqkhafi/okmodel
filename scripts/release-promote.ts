/**
 * Promotes a published version: `latest` for a stable release, then the
 * GitHub Release and its tag.
 *
 * The version is already on the npm `next` tag and the verify job has
 * matched it to the release record. A stable version then gets
 * `npm dist-tag add okmodel@X latest`, and `latest` must read X. Every
 * version then gets a GitHub Release, created with `--target` the release
 * commit, which creates the tag there. The tag must peel to that commit. A
 * prerelease never moves `latest` and carries a one-line note, not the
 * changelog. A run that fails leaves the version on `next` and `latest`
 * unchanged, or at X when only the GitHub Release failed. Run the job
 * again: every step accepts the state an earlier try left.
 *
 *   RELEASE_VERSION=0.11.3 GITHUB_SHA=<sha> bun ./scripts/release-promote.ts
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { changelogReleaseNotes, githubReleaseArgs } from "./github-release.js";
import { pollRegistry, type PollOptions } from "./release-poll.js";
import { isPrerelease, isReleaseVersion, releaseTagCommitProblem } from "./release-ref.js";
import { PACKAGE_NAME, latestOnNpm } from "./release-registry.js";
import { repoRoot } from "./root.js";

/** The dist-tag a stable release is promoted to. */
export const LATEST_TAG = "latest";

/** How long `latest` gets to read the promoted version. Five minutes. */
export const LATEST_BUDGET_MS = 300_000;

/** A promote that stopped. It says whether `latest` had already moved. */
export class PromoteError extends Error {
  readonly latestMoved: boolean;

  constructor(message: string, latestMoved: boolean) {
    super(message);
    this.name = "PromoteError";
    this.latestMoved = latestMoved;
  }
}

/** The effects of a promote. The script runs them; the tests record them. */
export type PromoteDeps = {
  /** Runs one command. Returns its exit code and output. */
  readonly run: (
    argv: readonly string[],
  ) => Promise<{ readonly code: number; readonly output: string }>;
  /** The registry's `latest` dist-tag. */
  readonly readLatest: () => Promise<string | undefined>;
  /** Whether the GitHub Release already exists. */
  readonly releaseExists: (tag: string) => Promise<boolean>;
  /** Commit the tag peels to on origin, or undefined when the tag is missing. */
  readonly tagCommit: (tag: string) => Promise<string | undefined>;
  /** Changelog text, for a stable release. */
  readonly changelog: () => string;
  /** Writes the notes file and returns its path. */
  readonly writeNotes: (notes: string) => string;
  readonly poll?: PollOptions;
};

/**
 * `npm dist-tag add okmodel@version latest`.
 *
 * @param version - Stable version
 * @returns The argv, including `npm`
 */
export function distTagAddCommand(version: string): readonly string[] {
  return ["npm", "dist-tag", "add", `${PACKAGE_NAME}@${version}`, LATEST_TAG];
}

/**
 * Why `latest` does not read the promoted version.
 *
 * @param version - Version promoted
 * @param actual - What the registry's `latest` reads
 * @returns The refusal, or undefined when `latest` is that version
 */
export function latestProblem(version: string, actual: string | undefined): string | undefined {
  if (actual === version) return undefined;
  return `latest reads ${actual ?? "(none)"}, not ${version}.`;
}

/**
 * Promotes one version.
 *
 * @param input - Version and the release commit
 * @param deps - The effects
 * @returns Lines for the job summary
 * @throws {PromoteError} When a step fails. It says whether `latest` had moved
 */
export async function promote(
  input: { readonly version: string; readonly sha: string },
  deps: PromoteDeps,
): Promise<readonly string[]> {
  const { version, sha } = input;
  if (!isReleaseVersion(version))
    throw new PromoteError(`${version} is not a release version.`, false);
  const tag = `v${version}`;
  const prerelease = isPrerelease(version);
  const lines: string[] = [];
  let latestMoved = false;
  try {
    if (prerelease) {
      lines.push(`${version} is a prerelease. latest is not moved.`);
    } else {
      const added = await deps.run(distTagAddCommand(version));
      if (added.code !== 0) throw new Error(`npm dist-tag add failed.\n${added.output}`);
      latestMoved = true;
      await pollRegistry(
        "latest",
        async () => {
          const actual = await deps.readLatest();
          const problem = latestProblem(version, actual);
          return problem === undefined
            ? { ok: true, value: actual }
            : { ok: false, detail: problem };
        },
        { budgetMs: LATEST_BUDGET_MS, ...deps.poll },
      );
      lines.push(`latest reads ${version}.`);
    }

    if (await deps.releaseExists(tag)) {
      lines.push(`GitHub Release ${tag} already exists. Not creating it again.`);
    } else {
      const notesPath = prerelease
        ? ""
        : deps.writeNotes(changelogReleaseNotes(deps.changelog(), version));
      const created = await deps.run(githubReleaseArgs({ version, sha, prerelease, notesPath }));
      if (created.code !== 0)
        throw new Error(`gh release create ${tag} failed.\n${created.output}`);
      lines.push(`GitHub Release ${tag} created at ${sha}.`);
    }

    const peeled = (await deps.tagCommit(tag)) ?? "";
    const problem = releaseTagCommitProblem(tag, peeled, sha);
    if (problem !== undefined) throw new Error(problem);
    lines.push(`Tag ${tag} peels to ${sha}.`);
    return lines;
  } catch (error) {
    if (error instanceof PromoteError) throw error;
    throw new PromoteError(error instanceof Error ? error.message : String(error), latestMoved);
  }
}

/**
 * The job-summary lines for a promote that stopped.
 *
 * @param version - Version being promoted
 * @param failure - The error that stopped it
 * @returns Markdown lines
 */
export function failureSummary(version: string, failure: PromoteError): readonly string[] {
  const state = failure.latestMoved
    ? `\`latest\` was moved to ${version} before the failure. The GitHub Release or the tag is not done.`
    : `okmodel@${version} stays on the \`next\` dist-tag. \`latest\` is unchanged.`;
  return [
    `### Promote failed for ${version}`,
    "",
    state,
    "",
    "```",
    failure.message,
    "```",
    "",
    "Open the Actions tab and choose Re-run failed jobs. Every step accepts what an earlier try left.",
  ];
}

async function spawn(argv: readonly string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const output = `${out}${err}`.trim();
  if (output.length > 0) console.log(output);
  return { code, output };
}

if (import.meta.main) {
  const version = (process.env.RELEASE_VERSION ?? "").trim();
  const sha = (process.env.GITHUB_SHA ?? "").trim().toLowerCase();
  const root = repoRoot();
  const notesPath = join(root, `.github-release-${version}.md`);
  const deps: PromoteDeps = {
    run: spawn,
    readLatest: latestOnNpm,
    releaseExists: async (tag) => (await spawn(["gh", "release", "view", tag])).code === 0,
    tagCommit: async (tag) => {
      const fetched = await spawn([
        "git",
        "fetch",
        "--no-tags",
        "origin",
        `refs/tags/${tag}:refs/tags/${tag}`,
      ]);
      if (fetched.code !== 0) return undefined;
      const parsed = await spawn(["git", "rev-parse", `${tag}^{commit}`]);
      return parsed.code === 0 ? parsed.output : undefined;
    },
    changelog: () => readFileSync(join(root, "changelog.md"), "utf8"),
    writeNotes: (notes) => {
      writeFileSync(notesPath, notes);
      return notesPath;
    },
  };
  try {
    const lines = await promote({ version, sha }, deps);
    console.log(lines.join("\n"));
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined && summary.length > 0) {
      writeFileSync(
        summary,
        `### Promoted ${version}\n\n${lines.map((line) => `- ${line}`).join("\n")}\n`,
        { flag: "a" },
      );
    }
  } catch (error) {
    const failure =
      error instanceof PromoteError
        ? error
        : new PromoteError(error instanceof Error ? error.message : String(error), false);
    console.error(failure.message);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined && summary.length > 0) {
      writeFileSync(summary, `${failureSummary(version, failure).join("\n")}\n`, { flag: "a" });
    }
    process.exitCode = 1;
  } finally {
    rmSync(notesPath, { force: true });
  }
}
