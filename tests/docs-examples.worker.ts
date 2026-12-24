/**
 * One worker of the docs loop. The parent writes the ids to run to a file and
 * starts `OKM_DOCS_WORKERS` of these. Worker `i` takes every `count`-th id from
 * `i`, the way `OKM_DOCS_SHARD` deals programs, and sends each result back.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { docsPrograms, parseDocsPages, parseDocsShard, shardOf } from "../scripts/docs-shard.js";
import { repoRoot } from "../scripts/root.js";
import { programId, runProgram } from "./docs-program.js";

const [list, slot] = process.argv.slice(2);
if (list === undefined) throw new Error("usage: docs-examples.worker.ts <ids.json> <i/n>");
const ids = JSON.parse(readFileSync(list, "utf8")) as readonly string[];
const samples = new Map(
  docsPrograms(
    join(repoRoot(), "site/content/docs"),
    parseDocsPages(process.env.OKM_DOCS_PAGE),
  ).map((sample) => [programId(sample), sample]),
);

for (const id of shardOf(ids, parseDocsShard(slot))) {
  const sample = samples.get(id);
  if (sample === undefined) throw new Error(`no program ${id}`);
  process.send?.({ id, result: await runProgram(sample) });
}
process.disconnect?.();
