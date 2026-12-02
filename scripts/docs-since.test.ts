/**
 * `since` follows the file at `v0.10.6`, not registry keys.
 */

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  const origin = tempRepo({ "site/content/docs/old.mdx": page("0.10") });
  git(origin, "tag", "v0.10.6");
  writeFiles(origin, { "site/content/docs/new.mdx": page("0.10") });
  git(origin, "add", "-A");
  git(origin, ...IDENTITY, "commit", "-qm", "add a page");
  return origin;
}

/** Pages that existed at v0.10.6 and were marked 0.11 from registry keys. */
const EXISTED = [
  "schema/checks.mdx",
  "schema/extensions.mdx",
  "schema/number-columns.mdx",
  "schema/references.mdx",
  "schema/views.mdx",
] as const;

/** Pages added after v0.10.6 that were left on 0.10. */
const ADDED = [
  "schema/policies.mdx",
  "schema/range-types.mdx",
  "start/cheat-sheet.mdx",
  "start/first-query.mdx",
  "start/i-want-to.mdx",
  "start/production.mdx",
] as const;

test("a new file is 0.11 and an existing file keeps its value", () => {
  expect(targetSince(false, "0.10")).toBe("0.11");
  expect(targetSince(false, "0.11")).toBe("0.11");
  expect(targetSince(true, "0.10")).toBe("0.10");
  expect(targetSince(true, "0.9")).toBe("0.9");
  expect(targetSince(true, "0.11")).toBe("0.10");
});

test("git rename destinations keep the old path", () => {
  const map = renameDestinations(
    "M\tsite/content/docs/schema/checks.mdx\nR095\tsite/content/docs/old.mdx\tsite/content/docs/schema/moved.mdx\nA\tsite/content/docs/start/production.mdx\n",
  );
  expect(map.get("site/content/docs/schema/moved.mdx")).toBe("site/content/docs/old.mdx");
  expect(map.size).toBe(1);
});

test("the eleven pages follow file existence at v0.10.6", () => {
  const targets = sinceTargets(repoRoot());
  for (const path of EXISTED) expect(targets.get(path), path).toBe("0.10");
  for (const path of ADDED) expect(targets.get(path), path).toBe("0.11");
  const docs = join(repoRoot(), "site/content/docs");
  for (const path of [...EXISTED, ...ADDED]) {
    const text = readFileSync(join(docs, path), "utf8");
    const since = /^since:\s*"([^"]+)"/m.exec(text)?.[1];
    expect(since, path).toBe(targets.get(path));
  }
  expect(sinceChanges(repoRoot())).toEqual([]);
});

test("every handbook page has since", () => {
  expect(pagesWithoutSince(repoRoot())).toEqual([]);
});

test("a checkout without tags gets v0.10.6 from origin", () => {
  const origin = taggedOrigin();
  const work = join(tempDir(), "work");
  git(origin, "clone", "-q", "--depth", "1", "--no-tags", `file://${origin}`, work);
  const tags = spawnSync("git", ["tag", "--list"], { cwd: work, encoding: "utf8" });
  expect(tags.stdout).toBe("");
  const targets = sinceTargets(work);
  expect(targets.get("old.mdx")).toBe("0.10");
  expect(targets.get("new.mdx")).toBe("0.11");
});

test("a checkout whose origin has no v0.10.6 fails with that sentence", () => {
  const origin = tempRepo({ "site/content/docs/old.mdx": '---\nsince: "0.10"\n---\n' });
  const work = join(tempDir(), "work");
  git(origin, "clone", "-q", "--depth", "1", "--no-tags", `file://${origin}`, work);
  expect(() => sinceTargets(work)).toThrow(/could not fetch tag v0\.10\.6 from origin/);
});
