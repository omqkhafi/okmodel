/**
 * Regenerates every committed generated file CI compares, then fails if that changed anything.
 *
 *   bun ./scripts/generated.ts
 *
 * Each changed file is listed with the command that wrote it, and stays regenerated in the tree:
 * read the diff and commit it. Files whose update is a decision are not here (size budgets,
 * entry-cost, pack-contract, api-surface, http-error-bodies). Snapshots that need a database
 * (`cli-output.snap.json`) are compared by their Postgres test.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./root.js";

/** The writers, as argv after `bun`. A new committed generated file adds its writer here. */
export const GENERATORS: readonly (readonly string[])[] = [
  ["./scripts/docs-support.ts", "--write"],
  ["./site/scripts/handbook-paths.ts", "--write"],
  ["./site/scripts/hero-derived.ts", "--write"],
  ["./scripts/plan-goldens.ts", "--write"],
  ["./scripts/error-bodies.ts", "--write"],
];

/**
 * A content hash for every file `git status` reports, so a file that was already modified
 * and is rewritten still counts as changed.
 *
 * @param root - Repository root
 * @returns Path to hash. A deleted file hashes as `gone`
 */
export function dirtyState(root: string): ReadonlyMap<string, string> {
  const proc = spawnSync("git", ["status", "--porcelain", "-z", "--no-renames", "-uall"], {
    cwd: root,
    encoding: "utf8",
  });
  if (proc.status !== 0) throw new Error(proc.stderr || "git status failed");
  const state = new Map<string, string>();
  for (const entry of proc.stdout.split("\0")) {
    if (entry.length === 0) continue;
    const path = entry.slice(3);
    let hash = "gone";
    try {
      hash = createHash("sha256")
        .update(readFileSync(join(root, path)))
        .digest("hex");
    } catch {
      // Deleted in the working tree.
    }
    state.set(path, hash);
  }
  return state;
}

/**
 * Paths whose state differs between two {@link dirtyState} reads.
 *
 * @param before - State before a writer ran
 * @param after - State after it ran
 * @returns Sorted paths
 */
export function changedPaths(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): readonly string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((path) => before.get(path) !== after.get(path)).sort();
}

/**
 * Runs the writers and reports what they changed.
 *
 * @param root - Repository root
 * @param generators - Writers to run
 * @returns The process exit code
 */
export function checkGenerated(
  root: string,
  generators: readonly (readonly string[])[] = GENERATORS,
): number {
  const stale: string[] = [];
  let code = 0;
  for (const argv of generators) {
    const before = dirtyState(root);
    const command = `bun ${argv.join(" ")}`;
    console.log(`generated: ${command}`);
    const proc = spawnSync("bun", [...argv], { cwd: root, stdio: "inherit" });
    if (proc.status !== 0) {
      console.error(`generated: ${command} failed`);
      code = 1;
    }
    for (const path of changedPaths(before, dirtyState(root))) stale.push(`${path}  (${command})`);
  }
  if (stale.length > 0) {
    console.error("generated: these committed files were stale and are now regenerated:");
    for (const line of stale) console.error(`  ${line}`);
    console.error("Read the diff and commit it.");
    code = 1;
  }
  return code;
}

if (import.meta.main) process.exit(checkGenerated(repoRoot()));
