/**
 * The testing facts see a table as tenant-scoped for every tenant key type.
 *
 * `readFacts` asks the tenancy to write its predicate with a probe scope. A probe the key's codec
 * rejects would make an int or bigint tenant table read as global.
 */

import { expect, test } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { readFacts } from "../src/tooling/testing/facts.js";
import { columnTenancy, compositeTenancy } from "../src/runtime/tenancy/index.js";

const notes = table("notes", { id: t.identity(), title: t.text() });

for (const type of ["uuid", "text", "integer", "bigint"] as const) {
  test(`readFacts marks a columnTenancy ${type} table as tenant`, () => {
    const app = schema({ tenancy: columnTenancy({ key: "tenantId", type }), tables: [notes] });
    expect(readFacts(app).map((facts) => [facts.name, facts.tenant])).toEqual([["notes", true]]);
  });
}

test("readFacts marks a compositeTenancy int table as tenant", () => {
  const app = schema({
    tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "integer" }),
    tables: [notes],
  });
  expect(readFacts(app).map((facts) => facts.tenant)).toEqual([true]);
});
