/**
 * Two test processes pack one checkout at once. The package tests run with
 * `--parallel`, and `prepack` in the checkout had one process remove the docs
 * backup the other was reading.
 */

import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { ensureDecisionIndex } from "../scripts/decisions.js";
import { docsFiles, ensurePackedDocs } from "../scripts/docs-pack.js";
import { repoRoot } from "../scripts/root.js";
import { command } from "./doc-run.js";

const root = repoRoot();

/** `package.json` and every file under `docs/`, by path. */
function checkout(): Record<string, string> {
  const paths = ["package.json", ...docsFiles(root).map((rel) => `docs/${rel}`)];
  return Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), "utf8")]));
}

/** Packs in a new process and returns the tarball path. */
async function packInProcess(): Promise<string> {
  const source = `import { pack } from "./tests/doc-run.ts"; console.log(pack(process.cwd()));`;
  return (await command(root, ["bun", "-e", source])).trim();
}

test("two packs started at once succeed, match, and leave the checkout as it was", async () => {
  ensurePackedDocs(root);
  // The index is generated and untracked, and a test file beside this one writes it.
  ensureDecisionIndex(root);
  const before = checkout();
  const tarballs = await Promise.all([packInProcess(), packInProcess()]);
  try {
    const [first, second] = await Promise.all(
      tarballs.map(async (tarball) =>
        (await command(root, ["tar", "-tzf", tarball])).trim().split("\n").sort(),
      ),
    );
    expect(first).toContain("package/docs/errors/OKM1012.md");
    expect(second).toEqual(first ?? []);
    expect(checkout()).toEqual(before);
  } finally {
    for (const tarball of tarballs) rmSync(dirname(tarball), { recursive: true, force: true });
  }
}, 120_000);
