/**
 * The order of a plan whose objects use each other, without a database.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash, serializeCatalog, startupHash } from "../src/contracts/catalog/document.js";
import type { Catalog, CatalogObject } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { catalogsEqual } from "../src/tooling/migrate/equal.js";
import { loadMigrations, type StoredMigration } from "../src/tooling/migrate/files.js";
import { formatPlan, planMigration } from "../src/tooling/migrate/plan.js";
import { snapshotDifference } from "../src/tooling/migrate/snapshot.js";
import { built, CASES, CIRCLE } from "./call-order-programs.js";

function plan(before: Catalog, after: Catalog): string {
  return planMigration({ before, after, name: "links" })
    .steps.map((step) => step.sql)
    .join("\n");
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("nothing was refused");
}

const EMPTY = catalog([]);
const DROPS: Readonly<Record<string, string>> = {
  "create function": "drop function",
  "create index": "drop table",
  'add constraint "d_good_check"': "drop table",
  "create view": "drop view",
  'create table "public"."d"': "drop table",
  'alter column "k" set default': 'alter column "k" drop default',
  'add column "u"': 'drop column "u"',
};

for (const [title, { source, order }] of Object.entries(CASES)) {
  if (title === "a policy") continue;
  test(`${title}: creates in order, and drops in the reverse`, async () => {
    const after = (await built(source)).catalog;
    const create = plan(EMPTY, after);
    const drop = plan(after, EMPTY);
    const places = order.map((statement) => create.indexOf(statement));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    const undone = order.flatMap((statement) => DROPS[statement] ?? []).toReversed();
    const back = undone.map((statement) => drop.indexOf(statement));
    expect(back).not.toContain(-1);
    expect(back).toEqual([...back].sort((a, b) => a - b));
  });
}

test("a circle that cannot be split is refused and names both objects", async () => {
  const circle = (await built(CIRCLE)).catalog;
  const error = refusal(() => plan(EMPTY, circle));
  expect(error.code).toBe("OKM1026");
  expect(error.message).toContain("column u");
  expect(error.message).toContain("function near");
});

/** The catalog without its links, which 0.12.4 did not record. */
function withoutLinks(source: Catalog): Catalog {
  const objects = source.objects.map((object): CatalogObject => {
    const { uses: _uses, ...rest } = object;
    return rest as CatalogObject;
  });
  return { version: source.version, objects };
}

/** What `apply` reads from a folder that holds one migration with this snapshot. */
function loaded(snapshot: Catalog): StoredMigration {
  const directory = mkdtempSync(join(tmpdir(), "okm-links-"));
  try {
    const steps = planMigration({ before: EMPTY, after: snapshot, name: "a" });
    writeFileSync(join(directory, "0001_a.sql"), formatPlan(steps));
    writeFileSync(join(directory, "0001_a.catalog.json"), serializeCatalog(snapshot));
    return loadMigrations(directory)[0]!;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the links alone are not a difference, in a hash or in a comparison", async () => {
  const linked: Catalog = (await built(CASES["a default"]!.source)).catalog;
  expect(linked.objects.some((object) => object.uses !== undefined)).toBe(true);
  const bare = withoutLinks(linked);
  expect(catalogHash(bare)).toBe(catalogHash(linked));
  expect(startupHash(bare)).toBe(startupHash(linked));
  expect(catalogsEqual(bare, linked)).toBe(true);
  expect(snapshotDifference(bare, linked)).toBeUndefined();
});

test("a real difference is named, not an object that differs in its links", async () => {
  const linked: Catalog = (await built(CASES["a default"]!.source)).catalog;
  const bare = withoutLinks(linked);
  // The table comes after the column that holds the link.
  const objects = bare.objects
    .toSorted((a, b) => Number(a.kind === "table") - Number(b.kind === "table"))
    .map((object) => (object.kind === "table" ? { ...object, comment: "changed" } : object));
  const difference = snapshotDifference({ version: bare.version, objects }, linked);
  expect(difference).toStartWith("table ");
});

test("a snapshot has a hash to repair only when the two hashes differ", async () => {
  const linked: Catalog = (await built(CASES["a default"]!.source)).catalog;
  expect(loaded(linked).legacyHash).toBeUndefined();
  expect(loaded(linked).catalogHash).toBe(loaded(withoutLinks(linked)).catalogHash);

  // An external table is hashed as managed at startup, and was not before D208.
  const external = {
    version: linked.version,
    objects: linked.objects.map((object) =>
      object.kind === "function" ? object : { ...object, owner: "external" as const },
    ),
  };
  const migration = loaded(external);
  expect(migration.catalogHash).toBe(catalogHash(linked));
  expect(migration.legacyHash).toBe(catalogHash(external));
  expect(migration.legacyHash).not.toBe(migration.catalogHash);
});

test("a function nothing uses stays after the tables", async () => {
  const source = `const free = fn("free", { returns: t.text(), language: "sql", volatility: "stable", body: sql\`select 'x'::text\` });
const d = table("d", { id: t.identity() });
export default schema({ functions: [free], tables: [d] });`;
  const text = plan(EMPTY, (await built(source)).catalog);
  expect(text.indexOf("create table")).toBeLessThan(text.indexOf("create function"));
});

const mk = fn("mk", {
  returns: t.text(),
  language: "sql",
  volatility: "volatile",
  body: sql`select 'x'::text`,
});

for (const [written, value] of [
  ["mk()", () => mk()],
  ["mk", () => mk],
] as const) {
  test(`default(${written}) is refused with the form that works`, () => {
    // The types refuse it too, and a JavaScript project has none.
    const error = refusal(() => t.text().default(value() as unknown as string));
    expect(error.code).toBe("OKM1060");
    expect(error.message).toContain(`${written} is a declared function`);
    expect(JSON.stringify(error.fix)).toContain("sql`${mk}()`");
  });
}

test("dependsOn refuses a view the schema does not have", () => {
  const d = table("d", { id: t.identity() });
  const v = view("v", { tables: [d] }, (q) => q.d.find({ select: ["id"], limit: 10 }));
  const n = fn("n", {
    returns: t.bigint(),
    language: "sql",
    volatility: "stable",
    dependsOn: [v],
    body: sql`select count(*) from v`,
  });
  const error = refusal(() => schema({ functions: [n], tables: [d] }).catalog);
  expect(error.code).toBe("OKM1020");
  expect(error.message).toContain("v");
});
