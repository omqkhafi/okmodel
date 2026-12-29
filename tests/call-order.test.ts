/**
 * The order of a plan whose objects use each other, without a database.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import type { Catalog, CatalogObject } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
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

test("the links are not part of the catalog hash", async () => {
  const linked: Catalog = (await built(CASES["a default"]!.source)).catalog;
  expect(linked.objects.some((object) => object.uses !== undefined)).toBe(true);
  const objects = linked.objects.map((object): CatalogObject => {
    const { uses: _uses, ...rest } = object;
    return rest as CatalogObject;
  });
  expect(catalogHash({ version: linked.version, objects })).toBe(catalogHash(linked));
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
