/**
 * Strips `workspaces` from the packed manifest, lists its import-time entries, and restores it afterwards.
 *
 * The repository root is a Bun workspace, but the published `okmodel`
 * tarball must not carry the `workspaces` field. `bun pm pack` runs the
 * `prepack` script before it packs and `postpack` after, so every pack step
 * (the release workflow, the tarball smoke, `publint`, `attw`) packs the
 * stripped manifest while the root keeps the field.
 *
 * The root says `sideEffects: false`, which is true of the source and keeps the
 * startup graph the size checks measure. The tarball lists the built entries that
 * act when imported, so an application bundler keeps a bare `import "okmodel/policy"`.
 *
 *   bun ./scripts/strip-workspaces.ts strip
 *   bun ./scripts/strip-workspaces.ts restore
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";

import { repoRoot } from "./root.js";

/**
 * Built entries that install a compiler or register a driver when imported.
 *
 * Each one is a public subpath. `okmodel/seq`, `okmodel/event`, and `okmodel/policy` install a
 * compiler `schema()` needs, and `okmodel/pg/pg` registers the `LISTEN` driver. `okmodel/validate`
 * registers nothing: a rule carries its engine. `tests/packed-subpaths.test.ts` bundles a bare import of each.
 */
export const PACKED_SIDE_EFFECTS = [
  "./dist/dialects/pg/event/index.js",
  "./dist/dialects/pg/policy.js",
  "./dist/dialects/pg/seq/index.js",
  "./dist/runtime/pg/pg.js",
] as const;

/** Backup of the manifest while the stripped copy is packed. Untracked. */
const BACKUP = "package.json.packbak";

/**
 * Removes `workspaces` from `package.json` and lists the import-time entries, keeping a backup to restore.
 * A backup an interrupted pack left behind is restored first, so it is never overwritten.
 *
 * @param root - Repository root
 */
export function stripWorkspaces(root: string): void {
  restoreWorkspaces(root);
  const manifest = `${root}/package.json`;
  const text = readFileSync(manifest, "utf8");
  renameSync(manifest, `${root}/${BACKUP}`);
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      delete (parsed as Record<string, unknown>)["workspaces"];
      (parsed as Record<string, unknown>)["sideEffects"] = PACKED_SIDE_EFFECTS;
    }
    writeFileSync(manifest, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch (error) {
    renameSync(`${root}/${BACKUP}`, manifest);
    throw error;
  }
}

/**
 * Puts the backed-up `package.json` back. A missing backup is a no-op.
 *
 * @param root - Repository root
 */
export function restoreWorkspaces(root: string): void {
  try {
    renameSync(`${root}/${BACKUP}`, `${root}/package.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

if (import.meta.main) {
  const [mode] = process.argv.slice(2);
  if (mode === "strip") stripWorkspaces(repoRoot());
  else if (mode === "restore") restoreWorkspaces(repoRoot());
  else throw new Error("Usage: bun ./scripts/strip-workspaces.ts strip|restore");
}
