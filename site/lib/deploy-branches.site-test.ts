/**
 * Only a push to `release` deploys the site.
 *
 * Vercel matches each `git.deploymentEnabled` key with minimatch, and a branch
 * that matches several rules deploys when one of them is true. A branch no rule
 * matches deploys:
 * https://vercel.com/docs/project-configuration/git-configuration
 */

import { expect, test } from "bun:test";
import { minimatch } from "minimatch";

import vercel from "../vercel.json";

test("release deploys and no other branch does", () => {
  expect(deploys("release")).toBe(true);
  for (const branch of [
    "main",
    "claude/some-branch",
    "dependabot/npm/x",
    "preview-test",
    "release/0.12",
    "claude/release",
  ]) {
    expect(deploys(branch), branch).toBe(false);
  }
});

/**
 * Whether Vercel deploys a push to this branch.
 *
 * @param branch - Git branch name
 */
function deploys(branch: string): boolean {
  const matched = Object.entries(vercel.git.deploymentEnabled).filter(([pattern]) => minimatch(branch, pattern));
  return matched.length === 0 || matched.some(([, enabled]) => enabled);
}
