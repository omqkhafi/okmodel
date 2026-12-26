/**
 * A column index reads back as `method` and `elements` for every access method, so `okm check`
 * and `okm push` settle, and the schema `okm pull` writes checks clean.
 */

import { expect } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { cliProject, source } from "./cli-project.js";

const gate = await loadPostgresGate();

/** Each index: the access method, its column, and the operator class `.ops()` names. */
const INDEXES: ReadonlyArray<readonly [method: string, column: string, opclass?: string]> = [
  ["brin", "a"],
  ["brin", "b", "int4_minmax_multi_ops"],
  ["brin", "c", "int4_bloom_ops"],
  ["spgist", "name"],
  ["spgist", "at"],
  ["spgist", "spot", "kd_point_ops"],
  ["hash", "email"],
  ["hash", "title", "text_pattern_ops"],
];

const SCHEMA = `import { index, schema, t, table } from ${source("dialects/pg/index.ts")};
export default schema({ tables: [
  table("notes", {
    id: t.identity(), a: t.integer(), b: t.integer(), c: t.integer(),
    name: t.text(), at: t.point(), spot: t.point(), email: t.text(), title: t.text(),
  }, { indexes: (c) => [
    ${INDEXES.map(([method, column, opclass]) => `index(c.${column}${opclass === undefined ? "" : `.ops("${opclass}")`}).using("${method}")`).join(",\n    ")},
    index(c.a.ops("int4_minmax_multi_ops"), c.b).using("brin").name("notes_pair"),
  ] }),
] });
`;

postgresTest(
  gate,
  "brin, spgist, and hash indexes settle after one push, and pull checks clean",
  async () => {
    const database = await createIsolatedDatabase();
    const project = cliProject(database.url, SCHEMA);
    const copy = cliProject(database.url, "");
    try {
      await project.ok("push");
      expect(await project.ok("check")).toEndWith("ok");
      expect(await project.ok("push")).toContain("no changes");

      mkdirSync(join(copy.dir, "node_modules"));
      symlinkSync(repoRoot(), join(copy.dir, "node_modules/okmodel"));
      rmSync(join(copy.dir, "schema.ts"));
      await copy.ok("pull", "--out", ".");
      expect(await copy.ok("check")).toEndWith("ok");
    } finally {
      project.remove();
      copy.remove();
      await database.close();
    }
  },
  240_000,
);
