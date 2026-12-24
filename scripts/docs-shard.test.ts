/**
 * The docs loop shards: together they run every program once.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { docsPrograms, parseDocsPages, parseDocsShard, shardOf } from "./docs-shard.js";
import { repoRoot } from "./root.js";

const root = repoRoot();
const docs = join(root, "site/content/docs");
const COUNT = 2;

test("every handbook program runs on exactly one of the two shards", () => {
  const all = docsPrograms(docs);
  const ids = all.map((program) => `${program.rel}#${program.title}`);
  const shards = Array.from({ length: COUNT }, (_, at) =>
    shardOf(ids, parseDocsShard(`${String(at + 1)}/${String(COUNT)}`)),
  );
  const sizes = shards.map((shard) => shard.length);
  console.log(`docs shards: ${sizes.join(" + ")} = ${String(all.length)} programs`);
  expect(new Set(ids).size).toBe(ids.length);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(ids.length);
  expect(shards.flat().sort()).toEqual([...ids].sort());
  expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
});

test("an unset shard is the whole list, and a bad one is refused", () => {
  expect(shardOf([1, 2, 3], parseDocsShard(undefined))).toEqual([1, 2, 3]);
  expect(shardOf([1, 2, 3], parseDocsShard(""))).toEqual([1, 2, 3]);
  for (const bad of ["0/3", "4/3", "1", "a/b"]) {
    expect(() => parseDocsShard(bad)).toThrow("OKM_DOCS_SHARD");
  }
});

test("an empty OKM_DOCS_PAGE is every page, not no page", () => {
  expect(parseDocsPages("")).toBeUndefined();
  expect(parseDocsPages("a.mdx,b.mdx")).toEqual(["a.mdx", "b.mdx"]);
});

test("every workflow that runs the loop lists the same two shards", () => {
  // The CI loop takes its shards from the plan, which writes one or these two.
  const lists = {
    "ci.yml": "shard: ${{ fromJSON(needs.changes.outputs.docsshards) }}\n",
    "postgres-suite.yml": 'shard: ["1/2", "2/2"]\n',
  };
  for (const [name, list] of Object.entries(lists)) {
    const workflow = readFileSync(join(root, ".github/workflows", name), "utf8");
    expect(workflow, name).toContain(list);
    expect(workflow, name).toContain("OKM_DOCS_SHARD: ${{ matrix.shard }}");
  }
});
