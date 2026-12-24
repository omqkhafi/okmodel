/**
 * A schema whose generated columns are written with `okmodel/expr`, so the catalog holds them
 * until something prints them, and what a row of it reads back.
 */

import { expect } from "bun:test";

import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { col, concat, lower, toTsvector } from "../src/dialects/pg/expr/index.js";
import type { Testing } from "../src/tooling/testing/index.js";

/** A new `schema()` value each time, with its own held expressions. */
export function pagesSchema() {
  return schema({
    tables: [
      table(
        "pages",
        {
          id: t.identity(),
          title: t.text(),
          body: t.text(),
          doc: t.tsvector().generated(() => toTsvector("english", col<string>("title"))),
          both: t.text().generated((c) => concat(c.title!, " ", c.body!)),
        },
        {
          // A check takes `sql` text only; an index also takes an expression.
          checks: { titled: (c) => sql`length(${c.title!}) > 0` },
          indexes: (c) => [index(lower(c.title!))],
        },
      ),
    ],
  });
}

/** Inserts one row and reads both generated values back, then breaks the check. */
export async function readsGeneratedValues(
  db: Testing<ReturnType<typeof pagesSchema>>["db"],
): Promise<void> {
  const row = await db.pages.insert({ title: "Running shoes", body: "on sale" });
  // A default read leaves a tsvector out, so the test names it.
  const found = await db.pages.one({ where: { id: row.id }, select: ["doc", "both"] });
  expect(found?.doc).toBe("'run':1 'shoe':2");
  expect(found?.both).toBe("Running shoes on sale");
  await expect(db.pages.insert({ title: "", body: "x" })).rejects.toMatchObject({
    constraint: "pages_titled_check",
  });
}
