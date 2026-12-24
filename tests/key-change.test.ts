/**
 * Which changed keys are swapped, and which steps wait for the swap.
 */

import { expect, test } from "bun:test";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { unpulledDropLabels } from "../src/tooling/migrate/unpulled.js";
import { identityKey } from "../src/contracts/catalog/identity.js";

type Key = NonNullable<Parameters<typeof table>[2]>;

function shape(columns: "both" | "id", options: Key) {
  const all = { id: t.integer(), org: t.integer(), during: t.tstzrange() };
  const some = { id: t.integer(), during: t.tstzrange() };
  return schema({ tables: [table("users", columns === "both" ? all : some, options as never)] })
    .catalog;
}

function statements(before: ReturnType<typeof shape>, after: ReturnType<typeof shape>) {
  return planMigration({ before, after, name: "key" }).steps.map((step) =>
    step.sql.replaceAll('"public".', ""),
  );
}

test("a column of the old key is dropped after the swap", () => {
  const before = shape("both", { primaryKey: ["org", "id"] } as never);
  const after = shape("id", { primaryKey: ["id"] } as never);
  expect(statements(before, after)).toEqual([
    'create unique index concurrently "users_pkey_okmnew" on "users" ("id")',
    'alter table "users" drop constraint "users_pkey", add constraint "users_pkey" primary key using index "users_pkey_okmnew"',
    'alter table "users" drop column "org"',
  ]);
});

test("a without overlaps key takes over no index, so it keeps the old order and OKM1528", () => {
  const before = shape("both", { primaryKey: ["id"] } as never);
  const after = shape("both", {
    primaryKey: { columns: ["id", "during"], withoutOverlaps: true },
  } as never);
  expect(statements(before, after)[0]).toBe('alter table "users" drop constraint "users_pkey"');
});

test("push still sees an unpulled constraint that a swap drops", () => {
  const before = shape("both", { unique: { users_org: ["org"] } } as never);
  const after = shape("both", { unique: { users_org_id: ["org", "id"] } } as never);
  const plan = planMigration({ before, after, name: "key" });
  const held = before.objects.find((object) => object.kind === "constraint");
  if (held === undefined) throw new Error("no constraint");
  const labels = unpulledDropLabels(
    plan.steps,
    before,
    [{ kind: "constraint", key: identityKey(held.identity), label: "users.users_org" }],
    "public",
  );
  expect(labels).toEqual(["users.users_org"]);
});
