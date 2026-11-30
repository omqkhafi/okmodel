/**
 * `okm init` writes files that compile.
 *
 * `db/schema.ts` held `declare module "okmodel"` with no import of `okmodel`, so tsc
 * said TS2664 "module 'okmodel' cannot be found", and no `tsconfig.json` was written.
 * Each test installs the packed tarball into a throwaway project, runs a fresh
 * `okm init`, and runs `tsc --noEmit` on the files it wrote: two TypeScript versions,
 * and the NodeNext and Bundler module resolutions.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { command, sharedTarball, withInstalledProject } from "./doc-run.js";

const root = repoRoot();

type Resolution = "NodeNext" | "Bundler";

/** Installs the tarball and `typescript`, runs `okm init`, and typechecks what it wrote. */
async function initThenTsc(typescript: string, resolution: Resolution): Promise<void> {
  await withInstalledProject(
    sharedTarball(root),
    new Map(),
    ["bun add okmodel postgres", "bun add -d @types/node", `bun add -d typescript@${typescript}`],
    async (dir) => {
      const okm = join(dir, "node_modules", "okmodel", "dist", "okm.js");
      await command(dir, ["node", okm, "init", "--yes", "--no-install", "--driver", "postgresjs"]);
      expect(existsSync(join(dir, "tsconfig.json"))).toBe(true);
      expect(readFileSync(join(dir, "db", "schema.ts"), "utf8")).toContain(
        'import type {} from "okmodel";',
      );
      const tsc = join(dir, "node_modules", "typescript", "bin", "tsc");
      const version = await command(dir, ["node", tsc, "--version"]);
      expect(version).toContain(typescript);
      const flags =
        resolution === "NodeNext" ? ["--module", "nodenext", "--moduleResolution", "nodenext"] : [];
      await command(dir, ["node", tsc, "--noEmit", "-p", "tsconfig.json", ...flags]);
    },
    "okm-init-tsc-",
  );
}

test("okm init output compiles under tsc 5.9.3 with NodeNext resolution", async () => {
  await initThenTsc("5.9.3", "NodeNext");
}, 240_000);

test("okm init output compiles under tsc 5.9.3 with Bundler resolution", async () => {
  await initThenTsc("5.9.3", "Bundler");
}, 240_000);

test("okm init output compiles under tsc 6.0.3 with NodeNext resolution", async () => {
  await initThenTsc("6.0.3", "NodeNext");
}, 240_000);

test("okm init output compiles under tsc 6.0.3 with Bundler resolution", async () => {
  await initThenTsc("6.0.3", "Bundler");
}, 240_000);
