/**
 * The plan weighs a type change as `rewrite` unless `typeChangeKeepsStorage` lists it.
 *
 * Each audited change from `type-change-cases.ts` is planned on a table with a unique key. A listed
 * change has no `-- weight: rewrite`, and every other change keeps it.
 */

import { expect, test } from "bun:test";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { typeChangeKeepsStorage } from "../src/dialects/pg/type-change.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { CASES } from "./type-change-cases.js";

function declared(sqlType: string) {
  const column = t.custom<string>({ sqlType, encode: (value) => value, decode: (wire) => wire });
  return schema({ tables: [table("u", { id: t.identity(), v: column.unique() })] });
}

for (const item of CASES) {
  test(`the plan weighs ${item.type} ${item.direction} (${item.from} to ${item.to}) as ${typeChangeKeepsStorage(item.from, item.to) ? "no rewrite" : "a rewrite"}`, () => {
    const plan = planMigration({
      before: declared(item.from).catalog,
      after: declared(item.to).catalog,
      name: "audit",
    });
    const change = plan.steps.find((step) => step.sql.includes("set data type"));
    if (change === undefined) throw new Error(plan.steps.map((step) => step.sql).join("\n"));
    expect(change.weight === "rewrite").toBe(!typeChangeKeepsStorage(item.from, item.to));
  });
}
