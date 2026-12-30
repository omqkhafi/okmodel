/**
 * A plan compared on a server prints the schema's text (`PlanRequest.authored`), with no database.
 *
 * `generate-authored-pg.test.ts` proves the same through the CLI against PostgreSQL.
 */

import { expect, test } from "bun:test";

import { replaceIdentifier, withoutSpareQuotes } from "../src/contracts/catalog/rewrite.js";
import type { Catalog, CatalogObject } from "../src/contracts/catalog/types.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

/** A schema that holds these two texts. */
const orgs = (fallback: string, predicate: string, nullable = false): Catalog => {
  const n = t.integer().default(0);
  const source = schema({
    tables: [
      table(
        "orgs",
        { id: t.integer().primaryKey(), n: nullable ? n.nullable() : n },
        { indexes: (c) => [index(c.id).where(sql`${c.n} > 0`)] },
      ),
    ],
  }).catalog;
  return printed(source, fallback, predicate);
};

/** The catalog with its default and its predicate replaced, the way a server reprints them. */
function printed(source: Catalog, fallback: string, predicate: string): Catalog {
  return {
    version: source.version,
    objects: source.objects.map((object): CatalogObject => {
      if (object.kind === "column" && object.definition.defaultExpression !== undefined) {
        return { ...object, definition: { ...object.definition, defaultExpression: fallback } };
      }
      if (object.kind !== "index") return object;
      return { ...object, definition: { ...object.definition, predicate } };
    }),
  };
}

const steps = (before: Catalog, after: Catalog, seen: readonly [Catalog, Catalog]): string[] =>
  planMigration({ before: seen[0], after: seen[1], authored: { before, after } }).steps.map(
    (step) => step.sql,
  );

const FIVE = ["'-5'::integer", "(n = ANY (ARRAY[1, 2]))"] as const;

test("a changed part is printed from the schema, and a respelled one is left alone", () => {
  const before = orgs("-1", "n in (1, 2)");
  const after = orgs("-5", "n = any (array[1, 2])");
  const seen = [printed(before, "'-1'::integer", FIVE[1]), printed(after, ...FIVE)] as const;
  expect(steps(before, after, seen)).toEqual([
    'alter table "public"."orgs" alter column "n" set default -5',
  ]);
});

test("a column that changes one field keeps a respelled default", () => {
  const before = orgs("'-5'::integer", "n in (1, 2)");
  const after = orgs("-5", "n in (1, 2)", true);
  const seen = [printed(before, ...FIVE), printed(after, ...FIVE)] as const;
  expect(steps(before, after, seen)).toEqual([
    'alter table "public"."orgs" alter column "n" drop not null',
  ]);
});

test("a part only the server prints differently is a change, in the schema's text", () => {
  const source = orgs("-5", "n in (1, 2)");
  const seen = [printed(source, "'-5'::bigint", FIVE[1]), printed(source, ...FIVE)] as const;
  expect(steps(source, source, seen)).toEqual([
    'alter table "public"."orgs" alter column "n" set default -5',
  ]);
});

test("a rename quotes a name that needs it, and spare quotes are not a difference", () => {
  expect(replaceIdentifier("s = 's' and \"s\" > 1", "s", "order")).toBe(
    `"order" = 's' and "order" > 1`,
  );
  expect(replaceIdentifier("s > 1", "s", "kind")).toBe("kind > 1");
  expect(withoutSpareQuotes(`"kind" = '"kind"' and "Kind" > "order"`)).toBe(
    `kind = '"kind"' and "Kind" > "order"`,
  );
});
