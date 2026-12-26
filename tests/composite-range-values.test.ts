/**
 * `composite()` and `rangeType()` are values the app imports.
 *
 * Each column carries its codec and its catalog emitter, and the core reads them through the
 * column mark, so it imports neither module. These tests cover: each accepted form (the catalog
 * hash is that of 0.11, and the planned SQL is the one recorded when types got their schema, except
 * for `range domain subtype`, see `record.ts`), the refusal of `t.composite` and `t.range`, the
 * refusals the two functions already made, and two apps in one process, one with the types and one
 * without.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { composite } from "../src/dialects/pg/composite.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import {
  ALL_FORMS,
  COMPOSITE_FORMS,
  RANGE_FORMS,
} from "./fixtures/composite-range-values/forms.js";
import { hashes } from "./fixtures/composite-range-values/record.js";

const root = join(import.meta.dir, "fixtures/composite-range-values");
const recorded = JSON.parse(readFileSync(join(root, "hashes.json"), "utf8")) as Record<
  string,
  { catalog: string; plan: string }
>;
const ctors = { composite: composite as never, rangeType: rangeType as never };

for (const form of ALL_FORMS) {
  test(`form: ${form.name} keeps its recorded catalog and plan hashes`, () => {
    expect(hashes(form.build(ctors))).toEqual(recorded[form.name] as never);
  });
}

test("every recorded form is a form the list still builds", () => {
  expect(Object.keys(recorded).sort()).toEqual(ALL_FORMS.map((form) => form.name).sort());
  expect(COMPOSITE_FORMS.length + RANGE_FORMS.length).toBe(ALL_FORMS.length);
});

test("t.composite and t.range are not builders, so a call is a TypeError", () => {
  const builders = t as unknown as Record<string, unknown>;
  for (const name of ["composite", "range"]) {
    expect(builders[name]).toBeUndefined();
    expect(() => (builders[name] as (...rest: unknown[]) => unknown)("address", {})).toThrow(
      TypeError,
    );
  }
});

test("t keeps the built-in range columns, enum, and domain", () => {
  for (const name of ["int4range", "tstzrange", "daterange", "tstzmultirange", "enum", "domain"]) {
    expect(typeof (t as unknown as Record<string, unknown>)[name]).toBe("function");
  }
});

/** The message a declaration the function refuses throws. */
function refused(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the declaration was not refused");
}

test("composite(): an empty name, no field, a cycle, an identity field, and a non-builder are refused", () => {
  expect(refused(() => composite("", { a: t.text() }))).toContain("non-empty");
  expect(refused(() => composite("empty", {}))).toContain("needs a field");
  expect(
    refused(() => composite("node", { next: composite("node", { name: t.text() }) })),
  ).toContain("42P16");
  expect(refused(() => composite("id_field", { id: t.identity() as never }))).toContain("identity");
  expect(refused(() => composite("plain", { a: "text" as never }))).toContain("column builder");
});

test("rangeType(): an empty name and an array subtype are refused", () => {
  expect(refused(() => rangeType("", { subtype: t.integer() }))).toContain("non-empty");
  expect(refused(() => rangeType("arr", { subtype: t.integer().array() }))).toContain(
    "scalar subtype",
  );
});

test("composite() and rangeType() are not exported by okmodel/pg any more, and t has no builder of that name in its type", async () => {
  const pg = (await import("../src/dialects/pg/index.js")) as Record<string, unknown>;
  expect("composite" in pg).toBe(false);
  expect("range" in pg).toBe(false);
  expect("rangeType" in pg).toBe(false);
  const expr = (await import("../src/dialects/pg/expr/index.js")) as Record<string, unknown>;
  expect(typeof expr.range).toBe("function");
});

test("the exports map adds exactly the two subpaths", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")) as {
    exports: Record<string, { import: string; types: string }>;
  };
  expect(manifest.exports["./pg/composite"]).toEqual({
    types: "./dist/dialects/pg/composite.d.ts",
    import: "./dist/dialects/pg/composite.js",
  });
  expect(manifest.exports["./pg/range"]).toEqual({
    types: "./dist/dialects/pg/range-type.d.ts",
    import: "./dist/dialects/pg/range-type.js",
  });
});

test("a plain app's committed load lists name neither module", () => {
  for (const runtime of ["node", "bun"]) {
    const list = readFileSync(
      join(import.meta.dir, `fixtures/entry-cost/featureless-${runtime}.txt`),
      "utf8",
    );
    expect(list).not.toMatch(/^shared\/dialects\/pg\/composite$/m);
    expect(list).not.toMatch(/^shared\/contracts\/catalog\/composite$/m);
    expect(list).not.toMatch(/range-type/);
    expect(list).not.toMatch(/^shared\/dialects\/pg\/expr\/index$/m);
  }
});

test("two apps in one process: the app without the types has none and is not touched", async () => {
  const address = composite("address", { street: t.text(), city: t.text() });
  const window = rangeType("booking_window", { subtype: t.integer() });
  const withTypes = schema({
    tables: [table("venues", { id: t.integer().primaryKey(), home: address, window })],
  });
  const without = schema({ tables: [table("venues", { id: t.integer().primaryKey() })] });
  const names = (app: typeof withTypes): string[] =>
    app.catalog.objects.filter((object) => object.kind === "type").map((o) => o.identity.name);
  expect(names(withTypes).sort()).toEqual(["address", "booking_window"]);
  expect(names(without as never)).toEqual([]);
  await withClient("PGlite", withTypes, async (left) => {
    await withClient("PGlite", without, async (right) => {
      await left.venues.insert({
        id: 1,
        home: { street: "Main", city: "Rome" },
        window: [1, 5],
      });
      await right.venues.insert({ id: 1 });
      const row = await left.venues.one({ where: { id: 1 } });
      expect(row?.home).toEqual({ street: "Main", city: "Rome" });
      expect(row?.window).toMatchObject({ lower: 1, upper: 5 });
      expect(await right.venues.one({ where: { id: 1 } })).toEqual({ id: 1 });
    });
  });
  // Building the first app again after the second changes nothing about it.
  const again = schema({
    tables: [table("venues", { id: t.integer().primaryKey(), home: address, window })],
  });
  expect(
    planMigration({ before: withTypes.catalog, after: again.catalog, name: "same" }).steps,
  ).toEqual([]);
});
