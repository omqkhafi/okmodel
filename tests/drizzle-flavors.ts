/**
 * The two Drizzle majors `okm import drizzle` is tested against.
 *
 * `drizzle-orm` is the 0.45 line. `drizzle-orm-rc` is the same package at
 * 1.0.0-rc, installed under an npm alias so both live in one `node_modules`.
 * A project directory made here resolves `drizzle-orm` to the flavor asked for.
 * A missing package fails the test. Nothing skips.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";

const root = repoRoot();

/** One Drizzle line under test. */
export type DrizzleFlavor = {
  /** Version label used in test names. */
  readonly label: string;
  /** Directory under the repository's `node_modules`. */
  readonly directory: string;
  /** Whether `defineRelations` exists (1.0 line). 0.45 has `relations()`. */
  readonly defineRelations: boolean;
};

export const DRIZZLE_FLAVORS: readonly DrizzleFlavor[] = [
  { label: "0.45.4", directory: "drizzle-orm", defineRelations: false },
  { label: "1.0.0-rc.6", directory: "drizzle-orm-rc", defineRelations: true },
];

/**
 * Makes a project directory whose `drizzle-orm` is the flavor, runs `fn`, and removes it.
 *
 * @param flavor - The Drizzle line to resolve
 * @param files - Files to write, by path under the project
 * @param fn - Receives the project directory
 */
export async function withDrizzleProject<T>(
  flavor: DrizzleFlavor,
  files: Readonly<Record<string, string>>,
  fn: (cwd: string) => Promise<T>,
): Promise<T> {
  const source = join(root, "node_modules", flavor.directory);
  if (!existsSync(join(source, "package.json"))) {
    throw new Error(`${flavor.directory} is not installed. Run bun install.`);
  }
  const cwd = mkdtempSync(join(root, ".okm-import-flavor-"));
  try {
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    symlinkSync(source, join(cwd, "node_modules", "drizzle-orm"));
    symlinkSync(root, join(cwd, "node_modules", "okmodel"));
    for (const [path, text] of Object.entries(files)) {
      const target = join(cwd, path);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, text);
    }
    return await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
