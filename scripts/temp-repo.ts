/**
 * A throwaway git repository for the tests of the rerun tools.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const made: string[] = [];

/**
 * Writes files, creating their directories.
 *
 * @param root - Directory to write in
 * @param files - Text by path
 */
export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/**
 * A directory that is not a git repository.
 *
 * @param files - Files to write
 * @returns The directory. {@link removeTempRepos} deletes it
 */
export function tempDir(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "okm-temp-repo-"));
  made.push(root);
  writeFiles(root, files);
  return root;
}

/**
 * A git repository with `.cache` ignored and these files committed.
 *
 * @param files - Files to write and commit
 * @returns The repository root. {@link removeTempRepos} deletes it
 */
export function tempRepo(files: Readonly<Record<string, string>>): string {
  const root = tempDir({ ".gitignore": ".cache\n", ...files });
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
  ]) {
    const ran = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  }
  return root;
}

/** Deletes every directory this module made. Call it from `afterEach`. */
export function removeTempRepos(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}
