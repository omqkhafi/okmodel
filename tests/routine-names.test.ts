/**
 * One spelling for the types in a function's identity, without a database.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import type { Catalog, CatalogObject } from "../src/contracts/catalog/types.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql, t } from "../src/dialects/pg/index.js";
import { routineTypeName } from "../src/dialects/type-name.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { withDeclaredRoutines } from "../src/tooling/migrate/routine-names.js";

const SPELLINGS: readonly (readonly [string, string])[] = [
  ["timestamp", "timestamp without time zone"],
  ["timestamptz", "timestamp with time zone"],
  ["timestamp(3)", "timestamp without time zone"],
  ["time", "time without time zone"],
  ["timetz", "time with time zone"],
  ["varchar", "character varying"],
  ["varchar(20)", "character varying"],
  ["char(3)", "character"],
  ["int", "integer"],
  ["bool", "boolean"],
  ["decimal", "numeric"],
  ["decimal(10,2)", "numeric"],
  ["numeric(10, 2)", "numeric"],
];

for (const [written, printed] of SPELLINGS) {
  test(`${written} is ${printed} in a function's identity, and so are arrays of it`, () => {
    expect(routineTypeName(written)).toBe(printed);
    expect(routineTypeName(`${written}[]`)).toBe(`${printed}[]`);
    expect(routineTypeName(printed)).toBe(printed);
  });
}

test("a quoted name keeps its text", () => {
  expect(routineTypeName('"public"."odd(3)"')).toBe('"public"."odd(3)"');
});

/** The catalog of functions named `since`, one for each argument type. */
function declared(...types: readonly Parameters<typeof make>[0][]): Catalog {
  return schema({ tables: [], functions: types.map(make) }).catalog;
}

function make(type: ReturnType<typeof t.timestamp> | ReturnType<typeof t.timestamptz>) {
  return fn("since", {
    arguments: [{ name: "at", type }],
    returns: t.integer(),
    language: "sql",
    body: sql`select 1`,
  });
}

/** The same catalog with the types of each identity as the server prints them. */
function live(source: Catalog): Catalog {
  return catalog(
    source.objects.map((object): CatalogObject =>
      object.kind === "function"
        ? {
            ...object,
            identity: {
              ...object.identity,
              argTypes: object.identity.argTypes.map(routineTypeName),
            },
          }
        : object,
    ),
  );
}

test("the server's spelling of a function plans nothing, and no catalog changes", () => {
  const after = declared(t.timestamp());
  const before = live(after);
  const hashes = [catalogHash(before), catalogHash(after)];
  expect(hashes[0]).not.toBe(hashes[1]);
  expect(planMigration({ before, after, name: "again" }).steps).toEqual([]);
  expect([catalogHash(before), catalogHash(after)]).toEqual(hashes);
  expect(catalogHash(withDeclaredRoutines(before, after))).toBe(hashes[1]!);
  expect(withDeclaredRoutines(after, after)).toBe(after);
});

test("two overloads whose types differ stay two functions", () => {
  const both = declared(t.timestamp(), t.timestamptz());
  const one = declared(t.timestamptz());
  expect(planMigration({ before: live(both), after: both, name: "again" }).steps).toEqual([]);
  const steps = planMigration({ before: live(both), after: one, name: "one" }).steps;
  expect(steps.map((step) => step.sql)).toEqual([
    'drop function "public"."since"(timestamp without time zone)',
  ]);
});
