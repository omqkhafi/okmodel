/**
 * `storage` on `table()`: unlogged, fillfactor, and per-table autovacuum.
 *
 * A table that omits `storage` keeps its catalog hash and its `create table`
 * text. A change of `unlogged` is its own rewrite step. Fillfactor and
 * autovacuum are metadata for existing rows.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { catalogHash, parseCatalog, serializeCatalog } from "../src/contracts/catalog/document.js";
import { catalog } from "../src/contracts/catalog/build.js";
import { index, schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { autovacuumOptionNames } from "../src/dialects/pg/storage.js";
import { watch } from "../src/runtime/pg/watch.js";
import { emitPull } from "../src/tooling/migrate/pull-emit.js";
import { formatPlan, planMigration } from "../src/tooling/migrate/plan.js";

const PLAIN_PAGE_CACHE = "b065c8b48fffaf503659b1956077ab64e74feb356017b0e1e4f3084689041e1d";
const NOTES = "ed5388b9acdc93dc1f4f0b96c6481e8977b9493d81501e8d9c2984788592ee14";

const PLAIN_SQL = `create table "public"."pageCache" (
  "body" jsonb not null,
  "expiresAt" timestamptz not null,
  "key" text not null,
  constraint "pageCache_pkey" primary key ("key")
)`;

const columns = {
  key: t.text().primaryKey(),
  body: t.jsonb(),
  expiresAt: t.timestamptz(),
};

const pageCache = table("pageCache", columns, {
  storage: {
    unlogged: true,
    fillfactor: 70,
    autovacuum: { vacuumScaleFactor: 0.02, vacuumThreshold: 500 },
  },
});

test("the usage declaration is stored and a table without storage keeps its hash and SQL", () => {
  const plain = schema({ tables: [table("pageCache", columns)] });
  const empty = schema({ tables: [table("pageCache", columns, { storage: {} })] });
  const logged = schema({
    tables: [table("pageCache", columns, { storage: { unlogged: false } })],
  });
  const notes = schema({
    tables: [
      table(
        "notes",
        { id: t.identity(), title: t.text(), published: t.boolean().default(false) },
        { indexes: (columns) => [index(columns.title)] },
      ),
    ],
  });
  expect(catalogHash(plain.catalog)).toBe(PLAIN_PAGE_CACHE);
  expect(catalogHash(empty.catalog)).toBe(PLAIN_PAGE_CACHE);
  expect(catalogHash(logged.catalog)).toBe(PLAIN_PAGE_CACHE);
  expect(catalogHash(notes.catalog)).toBe(NOTES);
  const created = planMigration({ before: catalog([]), after: plain.catalog, name: "create" });
  expect(created.steps.map((step) => step.sql)).toEqual([PLAIN_SQL]);

  const declared = schema({ tables: [pageCache] });
  expect(catalogHash(declared.catalog)).not.toBe(PLAIN_PAGE_CACHE);
  const parsed = parseCatalog(serializeCatalog(declared.catalog));
  expect(catalogHash(parsed)).toBe(catalogHash(declared.catalog));
  const sql = planMigration({
    before: catalog([]),
    after: declared.catalog,
    name: "create",
  }).steps.map((step) => step.sql);
  expect(sql).toEqual([
    `create unlogged table "public"."pageCache" (
  "body" jsonb not null,
  "expiresAt" timestamptz not null,
  "key" text not null,
  constraint "pageCache_pkey" primary key ("key")
) with (autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=500, fillfactor=70)`,
  ]);
});

test("unlogged is a rewrite step and fillfactor is metadata for existing rows", () => {
  const plain = schema({ tables: [table("pageCache", columns)] });
  const stored = schema({ tables: [pageCache] });
  const changed = planMigration({ before: plain.catalog, after: stored.catalog, name: "store" });
  expect(changed.steps.map((step) => step.kind)).toEqual(["set-reloptions", "set-persistence"]);
  const text = formatPlan(changed);
  expect(text).toContain("-- kind: set-reloptions");
  expect(text).toContain("-- class: expand");
  expect(text).toContain("-- lock: SHARE UPDATE EXCLUSIVE");
  expect(text).toContain("/* metadata-only for existing rows */");
  expect(text).toContain(
    'alter table "public"."pageCache" set (autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=500, fillfactor=70);',
  );
  expect(text).toContain("-- kind: set-persistence");
  expect(text).toContain("-- class: contract");
  expect(text).toContain("-- lock: ACCESS EXCLUSIVE");
  expect(text).toContain("-- weight: rewrite");
  expect(text).toContain('alter table "public"."pageCache" set unlogged;');
  expect(changed.class).toBe("contract");
  expect(changed.steps[1]?.weight).toBe("rewrite");
  expect(text).not.toContain("drop table");

  const back = planMigration({ before: stored.catalog, after: plain.catalog, name: "back" });
  expect(back.steps.map((step) => step.sql)).toEqual([
    `/* metadata-only for existing rows */
alter table "public"."pageCache" reset (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold, fillfactor)`,
    'alter table "public"."pageCache" set logged',
  ]);
});

test("a bad storage option is refused with the accepted names", () => {
  expect(() => table("pageCache", columns, { storage: { fillfactor: 9 } })).toThrow(OkmError);
  expect(code(() => table("pageCache", columns, { storage: { fillfactor: 9 } }))).toBe("OKM1060");
  expect(code(() => table("pageCache", columns, { storage: { fillfactor: 101 } }))).toBe("OKM1060");
  expect(code(() => table("pageCache", columns, { storage: { fillfactor: 10.5 } }))).toBe(
    "OKM1060",
  );
  expect(code(() => table("pageCache", columns, { storage: { toast: 128 } as never }))).toBe(
    "OKM1120",
  );
  const unknown = message(() =>
    table("pageCache", columns, {
      storage: { autovacuum: { vacuumScale: 0.1 } as never },
    }),
  );
  expect(unknown).toContain("OKM1120");
  for (const name of autovacuumOptionNames()) expect(unknown).toContain(name);
  expect(() => table("pageCache", columns, { storage: { fillfactor: 10 } })).not.toThrow();
  expect(() => table("pageCache", columns, { storage: { fillfactor: 100 } })).not.toThrow();
});

test("a partitioned parent cannot be unlogged or carry reloptions, and watch can", () => {
  const unlogged = message(() =>
    table(
      "parent",
      { id: t.integer().primaryKey() },
      { partition: partition({ by: "range", key: "id" }), storage: { unlogged: true } },
    ),
  );
  expect(unlogged).toContain("OKM1932");
  expect(unlogged).toContain("18 and 19");
  expect(unlogged).toContain("15 to 17");
  const parameters = message(() =>
    table(
      "parent",
      { id: t.integer().primaryKey() },
      {
        partition: partition({ by: "range", key: "id" }),
        storage: { fillfactor: 70, autovacuum: { vacuumThreshold: 500 } },
      },
    ),
  );
  expect(parameters).toContain("OKM1932");
  expect(parameters).toContain("partition");
  const watched = schema({
    tables: [
      table(
        "ticks",
        { id: t.integer().primaryKey() },
        { storage: { unlogged: true }, watch: watch() },
      ),
    ],
  });
  const tableObject = watched.catalog.objects.find((object) => object.kind === "table");
  expect(tableObject?.kind === "table" && tableObject.definition.storage?.unlogged).toBe(true);
});

test("pull writes the storage declaration", () => {
  const emitted = emitPull(schema({ tables: [pageCache] }).catalog, {
    schemaFile: "/tmp/okm-storage/schema.ts",
    tablesDir: "/tmp/okm-storage/tables",
  });
  const text = emitted.files.map((file) => file.text).join("\n");
  expect(text).toContain(
    "storage: { unlogged: true, fillfactor: 70, autovacuum: { vacuumThreshold: 500, vacuumScaleFactor: 0.02 } }",
  );
});

function code(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

function message(run: () => void): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return `${error.code} ${error.message} ${error.fix.summary}`;
    throw error;
  }
  throw new Error("expected a refusal");
}
