/**
 * `since` follows the file at the last released tag, `v0.11.2`.
 */

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import {
  pagesWithoutSince,
  renameDestinations,
  sinceChanges,
  sinceTargets,
  targetSince,
} from "./docs-since.js";
import { repoRoot } from "./root.js";
import { removeTempRepos, tempDir, tempRepo, writeFiles } from "./temp-repo.js";

afterEach(removeTempRepos);

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@t"];

function git(cwd: string, ...args: string[]): void {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
}

/** An origin with the tag, one page that existed at it, and one page added after it. */
function taggedOrigin(): string {
  const page = (since: string): string => `---\nsince: "${since}"\n---\n`;
  const origin = tempRepo({ "site/content/docs/old.mdx": page("0.11") });
  git(origin, "tag", "v0.11.2");
  writeFiles(origin, { "site/content/docs/new.mdx": page("0.11") });
  git(origin, "add", "-A");
  git(origin, ...IDENTITY, "commit", "-qm", "add a page");
  return origin;
}

/** Pages that existed at v0.11.2 and keep the `since` they carry. */
const EXISTED = {
  "schema/checks.mdx": "0.10",
  "schema/extensions.mdx": "0.10",
  "schema/number-columns.mdx": "0.10",
  "schema/references.mdx": "0.10",
  "schema/views.mdx": "0.10",
  "schema/policies.mdx": "0.11",
  "schema/range-types.mdx": "0.11",
  "start/cheat-sheet.mdx": "0.11",
  "start/first-query.mdx": "0.11",
  "start/i-want-to.mdx": "0.11",
  "start/production.mdx": "0.11",
} as const;

/** Pages added after v0.11.2. */
const ADDED = ["operate/tls.mdx", "queries/guard-calls.mdx"] as const;

test("a new file is 0.12 and an existing file keeps its value", () => {
  expect(targetSince(false, "0.11")).toBe("0.12");
  expect(targetSince(false, "0.12")).toBe("0.12");
  expect(targetSince(true, "0.11")).toBe("0.11");
  expect(targetSince(true, "0.10")).toBe("0.10");
  expect(targetSince(true, "0.12")).toBe("0.11");
});

test("git rename destinations keep the old path", () => {
  const map = renameDestinations(
    "M\tsite/content/docs/schema/checks.mdx\nR095\tsite/content/docs/old.mdx\tsite/content/docs/schema/moved.mdx\nA\tsite/content/docs/start/production.mdx\n",
  );
  expect(map.get("site/content/docs/schema/moved.mdx")).toBe("site/content/docs/old.mdx");
  expect(map.size).toBe(1);
});

test("the pages follow file existence at v0.11.2", () => {
  const targets = sinceTargets(repoRoot());
  for (const [path, since] of Object.entries(EXISTED)) expect(targets.get(path), path).toBe(since);
  for (const path of ADDED) expect(targets.get(path), path).toBe("0.12");
  expect(sinceChanges(repoRoot())).toEqual([]);
});

test("every handbook page has since", () => {
  expect(pagesWithoutSince(repoRoot())).toEqual([]);
});

test("a checkout without tags gets v0.11.2 from origin", () => {
  const origin = taggedOrigin();
  const work = join(tempDir(), "work");
  git(origin, "clone", "-q", "--depth", "1", "--no-tags", `file://${origin}`, work);
  const tags = spawnSync("git", ["tag", "--list"], { cwd: work, encoding: "utf8" });
  expect(tags.stdout).toBe("");
  const targets = sinceTargets(work);
  expect(targets.get("old.mdx")).toBe("0.11");
  expect(targets.get("new.mdx")).toBe("0.12");
});

test("a checkout whose origin has no v0.11.2 fails with that sentence", () => {
  const origin = tempRepo({ "site/content/docs/old.mdx": '---\nsince: "0.11"\n---\n' });
  const work = join(tempDir(), "work");
  git(origin, "clone", "-q", "--depth", "1", "--no-tags", `file://${origin}`, work);
  expect(() => sinceTargets(work)).toThrow(/could not fetch tag v0\.11\.2 from origin/);
});
