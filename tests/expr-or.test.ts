/**
 * `or()` from `okmodel/expr` over where objects and boolean expressions: the SQL text it prints in
 * a policy and in an index predicate, nesting with `and()`, and the refusal of an empty list.
 * The closed loop on Postgres is `policy-expr-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { and, includes, or } from "../src/dialects/pg/expr/index.js";
import { index, schema, table, t } from "../src/dialects/pg/index.js";
import { printIndexText } from "../src/dialects/pg/index-print.js";
import "../src/dialects/pg/policy.js";
import { sessionSettings } from "../src/runtime/session/index.js";

const h = sessionSettings({
  principal: { name: "app.principal", type: "uuid" },
  scopes: { name: "app.scopes", type: "text[]" },
}).handles;

function policyText(using: unknown): string {
  const built = schema({
    tables: [
      table(
        "invoices",
        { id: t.integer().primaryKey(), ownerId: t.uuid(), level: t.integer() },
        { policies: () => ({ read: { as: "restrictive", for: "select", using: using as never } }) },
      ),
    ],
  });
  const policy = built.catalog.objects.find((object) => object.kind === "policy");
  if (policy === undefined || policy.kind !== "policy") throw new Error("missing policy");
  return policy.definition.expression as string;
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
  }
  throw new Error("expected an OkmError");
}

test("or prints each part in parentheses, joined by or", () => {
  expect(printIndexText(or([{ level: 1 }, { level: 2 }]), (name) => name)).toBe(
    `(("level" = 1) or ("level" = 2))`,
  );
});

test("a policy using takes or over expressions and a where object", () => {
  const text = policyText(
    or([
      includes(h.scopes, "invoices:read"),
      and([includes(h.scopes, "invoices:read:own"), { ownerId: h.principal }]),
    ]),
  );
  expect(text).toContain(" or ");
  expect(text).toContain("'invoices:read:own' = any (");
  expect(text).toContain("current_setting('app.principal', true)");
});

test("and nests in or and or nests in and", () => {
  expect(policyText(and([{ level: 1 }, or([{ level: 2 }, { level: 3 }])]))).toBe(
    `("level" = 1 and (("level" = 2) or ("level" = 3)))`,
  );
  expect(policyText(or([and([{ level: 1 }, { level: 2 }]), { level: 3 }]))).toBe(
    `(("level" = 1 and "level" = 2) or ("level" = 3))`,
  );
});

test("an index predicate takes or, alone and nested", () => {
  const built = schema({
    tables: [
      table(
        "invoices",
        { id: t.integer().primaryKey(), level: t.integer(), live: t.boolean() },
        {
          indexes: (columns) => [
            index(columns.level).where(or([{ level: 1 }, and([{ live: true }, { level: 2 }])])),
          ],
        },
      ),
    ],
  });
  const found = built.catalog.objects.find((object) => object.kind === "index");
  expect(JSON.stringify(found)).toContain(
    `((\\"level\\" = 1) or (\\"live\\" = true and \\"level\\" = 2))`,
  );
});

test("an empty list and a non-array are refused", () => {
  expect(refusal(() => or([])).code).toBe("OKM1120");
  expect(refusal(() => or([])).message).toContain("or()");
  expect(refusal(() => or(undefined as never)).code).toBe("OKM1120");
  expect(refusal(() => and([])).code).toBe("OKM1120");
});
