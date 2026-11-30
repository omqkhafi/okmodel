/**
 * The docs loop cache: what keeps a pass, and what throws it away.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openDocsLoopCache, type DocsLoopCache } from "./docs-loop-cache.js";
import { removeTempRepos, tempRepo, writeFiles } from "./temp-repo.js";

afterEach(removeTempRepos);

/** A repository shaped like the loop's: `src`, the harness, and the loop's own modules. */
function loopRepo(): string {
  return tempRepo({
    ".gitignore": ".cache\nsrc/scratch.log\n",
    "package.json": "{}\n",
    "bun.lock": "",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "packages/harness/src/h.ts": "export const h = 1;\n",
    "tests/docs-examples-pg.test.ts":
      'import "./closed-loop.ts";\nimport "../scripts/imported.ts";\n',
    "tests/closed-loop.ts": "export const loop = 1;\n",
    "site/lib/handbook-fences.ts": "export const fences = 1;\n",
    "scripts/imported.ts": "export const imported = 1;\n",
    "scripts/unrelated.ts": "export const unrelated = 1;\n",
  });
}

async function open(
  root: string,
  env: Record<string, string | undefined> = {},
  version = "17.5",
): Promise<DocsLoopCache> {
  return openDocsLoopCache({
    root,
    major: "17",
    serverVersion: async () => version,
    env,
    log: () => {},
  });
}

/** Records two passes the way a run does, then writes the state. */
async function passTwo(root: string, env: Record<string, string | undefined> = {}) {
  const cache = await open(root, env);
  cache.pass("p#a", cache.key(["program a"]), null);
  cache.pass("p#b", cache.key(["program b"]), null);
  cache.finish();
  return cache;
}

describe("docs loop cache", () => {
  test("a changed program runs again and the others stay cached", async () => {
    const root = loopRepo();
    await passTwo(root);
    const next = await open(root);
    expect(next.hit("p#a", next.key(["program a"]), null)).toBe(true);
    expect(next.hit("p#b", next.key(["program b, edited"]), null)).toBe(false);
  });

  test("an edit to one src file invalidates every entry", async () => {
    const root = loopRepo();
    await passTwo(root);
    writeFiles(root, { "src/a.ts": "export const a = 2;\n" });
    const next = await open(root);
    expect(next.hit("p#a", next.key(["program a"]), null)).toBe(false);
    expect(next.hit("p#b", next.key(["program b"]), null)).toBe(false);
  });

  test("a new untracked src file, a harness file and a file the loop imports invalidate", async () => {
    for (const files of [
      { "src/new.ts": "export const n = 1;\n" },
      { "packages/harness/src/h.ts": "export const h = 2;\n" },
      { "scripts/imported.ts": "export const imported = 2;\n" },
      { "tests/closed-loop.ts": "export const loop = 2;\n" },
      { "package.json": '{"version":"2"}\n' },
    ]) {
      const root = loopRepo();
      await passTwo(root);
      writeFiles(root, files);
      const next = await open(root);
      expect(next.hit("p#a", next.key(["program a"]), null), Object.keys(files)[0]).toBe(false);
    }
  });

  test("an ignored file, a script the loop does not import, and a touch change nothing", async () => {
    const root = loopRepo();
    await passTwo(root);
    writeFiles(root, {
      "src/scratch.log": "noise\n",
      "scripts/unrelated.ts": "export const u = 2;\n",
    });
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, "src/a.ts"), later, later);
    const next = await open(root);
    expect(next.hit("p#a", next.key(["program a"]), null)).toBe(true);
  });

  test("the server version is part of the key", async () => {
    const root = loopRepo();
    await passTwo(root);
    const other = await open(root, {}, "17.6");
    expect(other.hit("p#a", other.key(["program a"]), null)).toBe(false);
  });

  test("a pass on the pgvector image is valid only for that image", async () => {
    const root = loopRepo();
    const cache = await open(root);
    cache.pass("p#v", cache.key(["v"]), "pgvector/pgvector:pg17");
    cache.finish();
    const next = await open(root);
    expect(next.hit("p#v", next.key(["v"]), "pgvector/pgvector:pg17")).toBe(true);
    expect(next.hit("p#v", next.key(["v"]), "pgvector/pgvector:pg18")).toBe(false);
  });

  test("a failure is not cached and the program runs first next time", async () => {
    const root = loopRepo();
    const cache = await passTwo(root);
    cache.fail("p#b");
    cache.finish();
    const next = await open(root);
    expect(next.hit("p#b", next.key(["program b"]), null)).toBe(false);
    expect(next.arrange(["p#a", "p#b", "p#c"])).toEqual(["p#b", "p#a", "p#c"]);
    const only = await open(root, { OKM_DOCS_FAILED: "1" });
    expect(only.failedOnly).toBe(true);
    expect(only.arrange(["p#a", "p#b", "p#c"])).toEqual(["p#b"]);
    only.pass("p#b", only.key(["program b"]), null);
    only.finish();
    expect((await open(root)).arrange(["p#a", "p#b"])).toEqual(["p#a", "p#b"]);
  });

  test("OKM_DOCS_FAILED with no state runs everything", async () => {
    const cache = await open(loopRepo(), { OKM_DOCS_FAILED: "1" });
    expect(cache.failedOnly).toBe(false);
    expect(cache.arrange(["x", "y"])).toEqual(["x", "y"]);
  });

  test("finish with the known programs drops the rest, and without them keeps all", async () => {
    const root = loopRepo();
    const cache = await passTwo(root);
    cache.finish();
    expect((await open(root)).hit("p#b", cache.key(["program b"]), null)).toBe(true);
    cache.finish(new Set(["p#a"]));
    const next = await open(root);
    expect(next.hit("p#a", next.key(["program a"]), null)).toBe(true);
    expect(next.hit("p#b", next.key(["program b"]), null)).toBe(false);
  });

  test("with CI set nothing is read or written", async () => {
    const root = loopRepo();
    await passTwo(root);
    const before = await open(root);
    expect(before.hit("p#a", before.key(["program a"]), null)).toBe(true);
    const ci = await open(root, { CI: "true" });
    expect(ci.enabled).toBe(false);
    expect(ci.hit("p#a", ci.key(["program a"]), null)).toBe(false);
    ci.pass("p#new", ci.key(["new"]), null);
    ci.fail("p#a");
    ci.finish();
    const after = await open(root);
    expect(after.hit("p#new", after.key(["new"]), null)).toBe(false);
    expect(after.hit("p#a", after.key(["program a"]), null)).toBe(true);
    const fresh = loopRepo();
    const quiet = await open(fresh, { CI: "true" });
    quiet.pass("p#a", quiet.key(["x"]), null);
    quiet.finish();
    expect(existsSync(join(fresh, ".cache"))).toBe(false);
  });

  test("OKM_DOCS_CACHE=0 turns it off the same way", async () => {
    const root = loopRepo();
    await passTwo(root);
    const off = await open(root, { OKM_DOCS_CACHE: "0", OKM_DOCS_FAILED: "1" });
    expect(off.enabled).toBe(false);
    expect(off.failedOnly).toBe(false);
    expect(off.hit("p#a", off.key(["program a"]), null)).toBe(false);
  });

  test("a corrupt cache file is ignored", async () => {
    const root = loopRepo();
    mkdirSync(join(root, ".cache", "docs-loop"), { recursive: true });
    writeFileSync(join(root, ".cache", "docs-loop", "17.json"), "{nope");
    const cache = await open(root);
    expect(cache.enabled).toBe(true);
    expect(cache.hit("p#a", cache.key(["program a"]), null)).toBe(false);
  });
});
