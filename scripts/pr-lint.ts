/**
 * Checks a pull request title against `type(scope): summary`.
 *
 * A breaking change may write `type(scope)!: summary`. Labels are applied by
 * `scripts/pr-labels.ts`. The body, milestone, and closing line are not required.
 *
 * Usage:
 *   bun ./scripts/pr-lint.ts --pr <number>
 *   bun ./scripts/pr-lint.ts --title "<title>"   (offline, no GitHub API)
 */

import { parseArgs } from "node:util";

import { exitOnProblems } from "./report.js";

/** Types allowed in a `type(scope): summary` title and as a `type:` label. */
export const TITLE_TYPES = [
  "feat",
  "fix",
  "perf",
  "docs",
  "test",
  "chore",
  "refactor",
  "security",
] as const;

const TITLE = new RegExp(
  `^(${TITLE_TYPES.join("|")})\\(([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\\)!?: \\S(?:.*\\S)?$`,
);

/**
 * The type and scope of a `type(scope): summary` title.
 *
 * @param title - Pull request title
 * @returns The two parts, or undefined when the title does not match
 */
export function parseConventionalTitle(
  title: string,
): { readonly type: (typeof TITLE_TYPES)[number]; readonly scope: string } | undefined {
  const match = TITLE.exec(title);
  const type = match?.[1];
  const scope = match?.[2];
  if (type === undefined || scope === undefined || !isTitleType(type)) return undefined;
  return { type, scope };
}

function isTitleType(value: string): value is (typeof TITLE_TYPES)[number] {
  return (TITLE_TYPES as readonly string[]).includes(value);
}

/** Dependabot opens update pull requests with no issue and no milestone. */
export const DEPENDABOT_LOGIN = "dependabot[bot]";

/** Pull request fields the standard checks. Labels are names, not ids. */
export type PullRequestMeta = {
  /** Login of the pull request author. */
  readonly author: string;
  /** The pull request title. */
  readonly title: string;
  /** The pull request body. Empty when GitHub has none. */
  readonly body: string;
  /** Label names currently on the pull request. */
  readonly labels: readonly string[];
  /** Milestone title, or null when none is set. */
  readonly milestone: string | null;
};

/**
 * Problems for one pull request. Empty when the title matches.
 *
 * @param pr - Author, title, body, label names, and milestone title
 * @returns Actionable problem lines
 */
export function lintPullRequest(pr: PullRequestMeta): readonly string[] {
  return titleProblems(pr.title);
}

/**
 * Problems for one title. CI and `pr:check --title` share this rule.
 *
 * @param title - Pull request title
 * @returns Empty when the title matches
 */
export function titleProblems(title: string): readonly string[] {
  if (TITLE.test(title)) return [];
  return [`title must match type(scope): summary, where type is ${TITLE_TYPES.join(", ")}`];
}

/**
 * Reads one pull request and returns its lint problems.
 *
 * @param repo - `owner/name`
 * @param number - Pull request number
 * @param token - A token that can read pull requests
 * @returns Problem lines from {@link lintPullRequest}
 */
async function lintNumber(repo: string, number: number, token: string): Promise<readonly string[]> {
  const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${String(number)}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub pull ${String(number)} returned ${String(response.status)}`);
  }
  const payload: unknown = await response.json();
  return lintPullRequest(pullRequestMeta(payload));
}

/**
 * Narrows a pulls API payload to the fields the linter reads.
 *
 * @param payload - JSON from `GET /repos/{owner}/{repo}/pulls/{n}`
 * @returns Author, title, body, label names, and milestone title
 */
function pullRequestMeta(payload: unknown): PullRequestMeta {
  if (!isRecord(payload) || typeof payload.title !== "string") {
    throw new Error("GitHub pull payload has no title");
  }
  const user = payload.user;
  if (!isRecord(user) || typeof user.login !== "string") {
    throw new Error("GitHub pull payload has no author login");
  }
  const body = payload.body;
  if (body !== null && typeof body !== "string") {
    throw new Error("GitHub pull payload body is not a string");
  }
  if (!Array.isArray(payload.labels)) {
    throw new Error("GitHub pull payload has no labels");
  }
  const labels: string[] = [];
  for (const label of payload.labels) {
    if (!isRecord(label) || typeof label.name !== "string") {
      throw new Error("GitHub pull payload label has no name");
    }
    labels.push(label.name);
  }
  const milestone = payload.milestone;
  let milestoneTitle: string | null;
  if (milestone === null) {
    milestoneTitle = null;
  } else if (isRecord(milestone) && typeof milestone.title === "string") {
    milestoneTitle = milestone.title;
  } else {
    throw new Error("GitHub pull payload milestone has no title");
  }
  return {
    author: user.login,
    title: payload.title,
    body: body ?? "",
    labels,
    milestone: milestoneTitle,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { pr: { type: "string" }, title: { type: "string" } },
      args: process.argv.slice(2),
    });
    if (values.title !== undefined) {
      exitOnProblems(titleProblems(values.title));
      process.exit(0);
    }
    const raw = values.pr;
    const number = raw === undefined ? Number.NaN : Number(raw);
    if (!Number.isInteger(number) || number < 1) {
      console.error("[pr-lint] Usage: bun ./scripts/pr-lint.ts --pr <number> | --title <title>");
      process.exit(2);
    }
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    if (token === undefined || token.length === 0) {
      console.error("[pr-lint] GH_TOKEN or GITHUB_TOKEN is required");
      process.exit(2);
    }
    const repo = process.env.GITHUB_REPOSITORY ?? "omqkhafi/okmodel";
    const problems = await lintNumber(repo, number, token);
    exitOnProblems(problems);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pr-lint] ${message}`);
    process.exit(1);
  }
}
