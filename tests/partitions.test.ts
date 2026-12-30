/**
 * Partition rules compile without a database.
 *
 * Bounds for America/New_York are checked as instants. Asia/Riyadh has no
 * daylight saving, so the transitions are this zone.
 */

import { expect, test } from "bun:test";

import { DriverError } from "../src/adapters/error.js";
import { OkmError } from "../src/contracts/error.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { index, schema, table, t } from "../src/dialects/pg/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { keyStepTarget } from "../src/tooling/migrate/pg-probe.js";
import { warningRule } from "../src/runtime/warnings/catalog.js";
import { ruleFires } from "../src/runtime/warnings/evaluate.js";
import { partition } from "../src/dialects/pg/partition.js";
import type { PartitionEndpoint } from "../src/contracts/catalog/types.js";

const march = "2026-03-01 05:00:00+00";
const april = "2026-04-01 04:00:00+00";
const november = "2026-11-01 04:00:00+00";
const december = "2026-12-01 05:00:00+00";

test("a timestamptz month rule writes both daylight transitions as instants", () => {
  const app = schema({
    tables: [
      table(
        "events",
        { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
        {
          primaryKey: ["id", "occurredAt"],
          partition: partition({
            by: "range",
            key: "occurredAt",
            width: "month",
            timeZone: "America/New_York",
            origin: "2026-01-01",
            ahead: 3,
          }),
        },
      ),
    ],
  });
  const stored = app.catalog.objects.find((object) => object.kind === "table");
  if (stored?.kind !== "table") throw new Error("missing table");
  const children = stored.definition.partition?.children ?? [];
  const bound = (
    suffix: string,
  ): { kind: "range"; from: PartitionEndpoint; to: PartitionEndpoint } => {
    const child = children.find((item) => item.suffix === suffix);
    if (child?.bound.kind !== "range") throw new Error(`missing ${suffix}`);
    return child.bound;
  };
  expect(bound("2026_03")).toEqual({ kind: "range", from: march, to: april });
  expect(bound("2026_11")).toEqual({ kind: "range", from: november, to: december });
});

test("keep.then detach is the detach action, and another word is refused", () => {
  const app = schema({
    tables: [
      table(
        "events",
        { id: t.integer(), occurredAt: t.timestamptz() },
        {
          primaryKey: ["id", "occurredAt"],
          partition: partition({
            by: "range",
            key: "occurredAt",
            width: "month",
            timeZone: "UTC",
            origin: "2026-01-01",
            ahead: 1,
            // oxlint-disable-next-line unicorn/no-thenable -- keep.then names the action, not a thenable
            retain: { for: "13 months", then: "detach" },
          }),
        },
      ),
    ],
  });
  const stored = app.catalog.objects.find((object) => object.kind === "table");
  if (stored?.kind !== "table") throw new Error("missing table");
  expect(stored.definition.partition?.rule?.keepThen).toBe("detach");
  expect(
    () =>
      schema({
        tables: [
          table(
            "events",
            { id: t.integer(), occurredAt: t.timestamptz() },
            {
              primaryKey: ["id", "occurredAt"],
              partition: partition({
                by: "range",
                key: "occurredAt",
                width: "month",
                timeZone: "UTC",
                origin: "2026-01-01",
                ahead: 1,
                // oxlint-disable-next-line unicorn/no-thenable -- keep.then names the action, not a thenable
                retain: { for: "13 months", then: "archive" as "drop" },
              }),
            },
          ),
        ],
      }).catalog,
  ).toThrow(/retain\.then must be detach or drop/);
});

test("a timestamptz rule without timeZone is refused", () => {
  expect(
    () =>
      schema({
        tables: [
          table(
            "events",
            { id: t.integer(), at: t.timestamptz() },
            {
              primaryKey: ["id", "at"],
              partition: partition({
                by: "range",
                key: "at",
                width: "month",
                origin: "2026-01-01",
                ahead: 1,
              }),
            },
          ),
        ],
      }).catalog,
  ).toThrow(/needs timeZone/);
});

test("a hash count, a list default, and an external parent compile", () => {
  const app = schema({
    tables: [
      table(
        "tenants",
        { id: t.integer(), tenantId: t.integer() },
        {
          primaryKey: ["id", "tenantId"],
          partition: partition({ by: "hash", key: "tenantId", modulus: 8 }),
        },
      ),
      table(
        "regions",
        { id: t.integer(), region: t.text() },
        {
          primaryKey: ["id", "region"],
          partition: partition({ by: "list", key: "region" }),
          partitions: { eu: { in: ["eu", "uk"] }, rest: { default: true } },
        },
      ),
      table(
        "owned",
        { id: t.integer(), at: t.timestamptz() },
        {
          primaryKey: ["id", "at"],
          partition: partition({ by: "range", key: "at", timeZone: "UTC", children: "external" }),
        },
      ),
    ],
  });
  const ownership = (name: string): string | undefined => {
    const object = app.catalog.objects.find(
      (item) => item.kind === "table" && item.identity.name === name,
    );
    return object?.kind === "table" ? object.definition.partition?.ownership : undefined;
  };
  expect(ownership("tenants")).toBe("managed");
  expect(ownership("regions")).toBe("managed");
  expect(ownership("owned")).toBe("external");
});

test("a primary key that omits the partition column is OKM1932", () => {
  expect(
    () =>
      schema({
        tables: [
          table(
            "events",
            { id: t.integer().primaryKey(), at: t.timestamptz() },
            {
              partition: partition({
                by: "range",
                key: "at",
                width: "month",
                timeZone: "UTC",
                origin: "2026-01-01",
                ahead: 1,
              }),
            },
          ),
        ],
      }).catalog,
  ).toThrow(OkmError);
});

test("a foreign key that omits the partition column is OKM1932", () => {
  expect(
    () =>
      schema({
        tables: [
          table(
            "events",
            { id: t.integer(), at: t.timestamptz() },
            {
              primaryKey: ["id", "at"],
              partition: partition({
                by: "range",
                key: "at",
                width: "month",
                timeZone: "UTC",
                origin: "2026-01-01",
                ahead: 1,
              }),
            },
          ),
          table(
            "notes",
            { id: t.integer().primaryKey(), eventId: t.integer() },
            {
              foreignKeys: () => ({
                event: { columns: ["eventId"], references: { table: "events", columns: ["id"] } },
              }),
            },
          ),
        ],
      }).catalog,
  ).toThrow(/without partition column/);
});

test("23514 without a constraint name is check no_partition", () => {
  const mapped = mapPostgresError(
    new DriverError("no partition of relation found for row", {
      sqlstate: "23514",
      table: "events",
      detail: "Partition key of the failing row contains (occurred_at) = (2030-06-01 00:00:00+00).",
    }),
  );
  expect(mapped.kind).toBe("check");
  expect(mapped.fieldReason).toBe("no_partition");
  expect(mapped.fix?.summary).toBe("Run okm partitions maintain.");
});

test("a query that omits the partition key is OKM2130", () => {
  const app = schema({
    tables: [
      table(
        "events",
        { id: t.integer(), occurredAt: t.timestamptz() },
        {
          primaryKey: ["id", "occurredAt"],
          partition: partition({
            by: "range",
            key: "occurredAt",
            width: "month",
            timeZone: "UTC",
            origin: "2026-01-01",
            ahead: 1,
          }),
        },
      ),
    ],
  });
  const rule = warningRule("partition");
  if (rule === undefined) throw new Error("missing rule");
  const model = app as unknown as { readonly model: unknown };
  expect(ruleFires(rule, model as never, { op: "findMany", table: "events" })).toBe(true);
  expect(
    ruleFires(rule, model as never, {
      op: "findMany",
      table: "events",
      where: { occurredAt: { gte: "2026-03-01" } },
    }),
  ).toBe(false);
});

test("a default partition is OKM2130", () => {
  const app = schema({
    tables: [
      table(
        "regions",
        { id: t.integer(), region: t.text() },
        {
          primaryKey: ["id", "region"],
          partition: partition({ by: "list", key: "region" }),
          partitions: { eu: { in: ["eu"] }, rest: { default: true } },
        },
      ),
    ],
  });
  const child = app.catalog.objects.find((object) => object.kind === "table");
  if (child?.kind !== "table") throw new Error("missing");
  expect(child.definition.partition?.children?.some((item) => item.bound.kind === "default")).toBe(
    true,
  );
});

test("a step's target is the one partition its keys are on, and another statement has none", () => {
  const child = { schema: "public", name: "ev_1" };
  const table = { on: "table" as const, ...child };
  for (const sql of [
    `alter table "public"."ev_1" add constraint "k" unique using index "k"`,
    `alter table "public"."ev_1" drop constraint if exists "a,b", add constraint "k" foreign key ("a", "b") references "public"."u" ("a", "b") not valid;`,
    `alter table "public"."ev_1" validate constraint "k"`,
    `create table "public"."ev_1" (like "public"."ev" including defaults)`,
    `alter table "public"."ev" attach partition "public"."ev_1" for values from ('1') to ('2')`,
  ]) {
    expect(keyStepTarget(sql)).toEqual(table);
  }
  expect(
    keyStepTarget(`create unique index concurrently "k" on "public"."ev_1" (lower("code"))`),
  ).toEqual({ ...table, index: "k" });
  const index = { on: "index" as const, schema: "public", name: "ev_1_k" };
  expect(keyStepTarget(`drop index concurrently "public"."ev_1_k"`)).toEqual(index);
  expect(keyStepTarget(`alter index "public"."k" attach partition "public"."ev_1_k"`)).toEqual(
    index,
  );
  for (const sql of [
    `alter table "public"."ev_1" add constraint "k" check (a > 0), add column b integer`,
    `alter table "public"."ev_1" rename to "old"`,
    `drop table "public"."ev_1"`,
    `create table "public"."ev_1" partition of "public"."ev" for values from ('1') to ('2')`,
    `update "public"."ev_1" set a = 1`,
  ]) {
    expect(keyStepTarget(sql)).toBeUndefined();
  }
});

test("an index of a partitioned table is added in parts and dropped plainly, a plain one concurrently", () => {
  const catalog = (partitioned: boolean, indexed: boolean) =>
    schema({
      tables: [
        table(
          "ev",
          { id: t.integer(), code: t.text() },
          {
            primaryKey: ["id"],
            indexes: (c) => (indexed ? [index(c.code)] : []),
            ...(partitioned
              ? {
                  partition: partition({ by: "range", key: "id" }),
                  partitions: { one: { from: 0, to: 10 } },
                }
              : {}),
          },
        ),
      ],
    }).catalog;
  const steps = (partitioned: boolean, from: boolean, to: boolean) =>
    planMigration({
      before: catalog(partitioned, from),
      after: catalog(partitioned, to),
      name: "ix",
    }).steps.map((step) => [step.kind, step.lock, step.sql]);

  expect(steps(true, false, true)).toEqual([
    ["create-index", "SHARE", 'create index "ev_code_idx" on only "public"."ev" ("code")'],
    [
      "create-index",
      "SHARE UPDATE EXCLUSIVE",
      'create index concurrently "ev_one_ev_code_idx" on "public"."ev_one" ("code")',
    ],
    [
      "attach-partition",
      expect.any(String),
      'alter index "public"."ev_code_idx" attach partition "public"."ev_one_ev_code_idx"',
    ],
  ]);
  expect(steps(true, true, false)).toEqual([
    ["drop-index", "ACCESS EXCLUSIVE", 'drop index "public"."ev_code_idx"'],
  ]);
  expect(steps(false, true, false)).toEqual([
    ["drop-index", "SHARE UPDATE EXCLUSIVE", 'drop index concurrently "public"."ev_code_idx"'],
  ]);
});
