/**
 * An expression key and a one-level sub-partition, on a real server.
 *
 * Each declaration is applied, rows go where the bounds say, and the table read back plans to
 * nothing. A change inside an existing sub-partition is a plain create, or OKM1932.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { col, length, lower } from "../src/dialects/pg/expr/index.js";
import {
  introspectSchema,
  type CatalogQuery,
} from "../src/dialects/pg/introspect.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { MINVALUE, partition } from "../src/dialects/pg/partition.js";
import {
  loadPostgresGate,
  postgresTest,
} from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { sealStoredChecks } from "../src/tooling/migrate/drift.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

type App = { readonly catalog: Catalog };

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(
        text,
        params === undefined ? undefined : [...params],
      );
      return rows.map((row) => ({ ...row }));
    },
  };
}

/** What the live schema plans against the declaration, sealed the way `okm check` seals it. */
async function drift(
  sql: Sql,
  name: string,
  app: App,
): Promise<readonly string[]> {
  const found = await introspectSchema(queryOf(sql), name, "public");
  const after = await sealStoredChecks(queryOf(sql), app.catalog);
  return planMigration({
    before: found,
    after,
    schema: name,
    name: "again",
  }).steps.map((step) => step.sql);
}

/** Applies a plan from nothing, and expects the read-back to plan to nothing. */
async function apply(sql: Sql, name: string, app: App): Promise<void> {
  const plan = planMigration({
    before: catalog([]),
    after: app.catalog,
    schema: name,
    name: "c",
  });
  for (const step of plan.steps) await sql.unsafe(step.sql);
  expect(await drift(sql, name, app)).toEqual([]);
}

/** Applies what the declaration adds to a live schema. */
async function evolve(
  sql: Sql,
  name: string,
  app: App,
): Promise<readonly string[]> {
  const found = await introspectSchema(queryOf(sql), name, "public");
  const after = await sealStoredChecks(queryOf(sql), app.catalog);
  const plan = planMigration({
    before: found,
    after,
    schema: name,
    name: "evolve",
  });
  for (const step of plan.steps) await sql.unsafe(step.sql);
  return plan.steps.map((step) => step.sql);
}

async function routed(
  sql: Sql,
  name: string,
  tableName: string,
  rows: readonly string[],
  columns = "",
) {
  const found: string[] = [];
  for (const row of rows) {
    const [hit] = await sql.unsafe<{ child: string }[]>(
      `insert into "${name}"."${tableName}" ${columns} values (${row}) returning tableoid::regclass::text as child`,
    );
    found.push((hit?.child ?? "").replace(`${name}.`, ""));
  }
  return found;
}

function refusal(build: () => unknown): OkmError {
  try {
    build();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const cities = table(
  "cities",
  { city: t.text(), note: t.text() },
  {
    partition: partition({ by: "list", key: lower(col<string>("city")) }),
    partitions: {
      riyadh: { in: ["riyadh"] },
      jeddah: { in: ["jeddah"] },
      rest: { default: true },
    },
  },
);

postgresTest(
  gate,
  "an expression key routes rows, plans to nothing, and prunes to one child for the same expression",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(sql, name, schema({ tables: [cities] }));
      expect(
        await routed(sql, name, "cities", [
          `'Riyadh', 'a'`,
          `'JEDDAH', 'b'`,
          `'Dammam', 'c'`,
        ]),
      ).toEqual(["cities_riyadh", "cities_jeddah", "cities_rest"]);
      // A query that repeats the expression is pruned to one child. One that names the column is not.
      const pruned = await sql.unsafe(
        `explain (costs off) select * from "${name}"."cities" where lower("city") = 'riyadh'`,
      );
      const plan = pruned.map((row) => String(row["QUERY PLAN"])).join("\n");
      expect(plan).toContain("cities_riyadh");
      expect(plan).not.toContain("cities_jeddah");
      expect(plan).not.toContain("cities_rest");
      const open = await sql.unsafe(
        `explain (costs off) select * from "${name}"."cities" where "city" = 'Riyadh'`,
      );
      expect(open.map((row) => String(row["QUERY PLAN"])).join("\n")).toContain(
        "cities_jeddah",
      );
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an expression key of a known type checks its bounds, and an unknown type quotes the literal",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      const sized = table(
        "names",
        { label: t.text() },
        {
          partition: partition({
            by: "range",
            key: length(col<string>("label")),
          }),
          partitions: {
            short: { from: MINVALUE, to: 5 },
            long: { from: 5, to: 40 },
          },
        },
      );
      await apply(sql, name, schema({ tables: [sized] }));
      expect(await routed(sql, name, "names", [`'abc'`, `'abcdefg'`])).toEqual([
        "names_short",
        "names_long",
      ]);
      const error = refusal(
        () =>
          schema({
            tables: [
              table(
                "bad",
                { label: t.text() },
                {
                  partition: partition({
                    by: "range",
                    key: length(col<string>("label")),
                  }),
                  partitions: { huge: { from: 0, to: 99_999_999_999 } },
                },
              ),
            ],
          }).catalog,
      );
      expect(error.code).toBe("OKM1932");
      expect(error.message).toContain("integer key");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an expression key with a primary key or a unique constraint, or a mixed key, is OKM1932",
  async () => {
    const withKey = (options: object) =>
      refusal(
        () =>
          schema({
            tables: [
              table("c", { city: t.text(), id: t.integer() }, {
                partition: partition({
                  by: "list",
                  key: lower(col<string>("city")),
                }),
                partitions: { rest: { default: true } },
                ...options,
              } as never),
            ],
          }).catalog,
      );
    for (const options of [{ primaryKey: ["id"] }, { unique: [["id"]] }]) {
      const error = withKey(options);
      expect(error.code).toBe("OKM1932");
      expect(error.message).toContain("expression partition key");
    }
    const mixed = refusal(
      () =>
        schema({
          tables: [
            table(
              "c",
              { city: t.text(), id: t.integer() },
              {
                partition: partition({
                  by: "range",
                  key: ["id", lower(col<string>("city"))] as never,
                }),
                partitions: { rest: { default: true } },
              },
            ),
          ],
        }).catalog,
    );
    expect(mixed.code).toBe("OKM1932");
    expect(mixed.message).toContain("mixes columns and expressions");
    expect(mixed.fix?.summary).toContain("one expression");
  },
);

const events = (map: object) =>
  table(
    "events",
    { id: t.integer(), a: t.integer(), b: t.text(), note: t.text() },
    {
      primaryKey: ["id", "a", "b"],
      partition: partition({ by: "range", key: "a" }),
      partitions: map as never,
    },
  );

const EVENT_COLUMNS = `(id, a, b, note)`;

const lowMap = {
  from: MINVALUE,
  to: 10,
  partition: partition({ by: "list", key: "b" }),
  partitions: { gulf: { in: ["sa"] }, rest: { default: true } },
};

postgresTest(
  gate,
  "a sub-partition is created with its grandchildren, routes rows, and plans to nothing",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({
          tables: [events({ low: lowMap, high: { from: 10, to: 20 } })],
        }),
      );
      expect(
        await routed(
          sql,
          name,
          "events",
          [`1, 3, 'sa', 'x'`, `2, 4, 'ae', 'y'`, `3, 15, 'sa', 'z'`],
          EVENT_COLUMNS,
        ),
      ).toEqual(["events_low_gulf", "events_low_rest", "events_high"]);
      const kinds = await sql.unsafe(
        `select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${name}' and c.relname like 'events%' and c.relkind in ('r', 'p') order by 1`,
      );
      expect(
        kinds.map((row) => `${String(row.relname)}:${String(row.relkind)}`),
      ).toEqual([
        "events:p",
        "events_high:r",
        "events_low:p",
        "events_low_gulf:r",
        "events_low_rest:r",
      ]);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a sub-partitioned child added to a live parent, and a grandchild added to a live child, are creates",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({ tables: [events({ high: { from: 10, to: 20 } })] }),
      );
      // A new child that is sub-partitioned.
      const first = await evolve(
        sql,
        name,
        schema({
          tables: [events({ low: lowMap, high: { from: 10, to: 20 } })],
        }),
      );
      expect(first.some((sql) => sql.includes('partition by list ("b")'))).toBe(
        true,
      );
      expect(
        await routed(sql, name, "events", [`1, 3, 'sa', 'x'`], EVENT_COLUMNS),
      ).toEqual(["events_low_gulf"]);
      // A grandchild added inside the child that exists.
      const grown = {
        ...lowMap,
        partitions: {
          gulf: { in: ["sa"] },
          levant: { in: ["jo", "lb"] },
          rest: { default: true },
        },
      };
      const second = await evolve(
        sql,
        name,
        schema({
          tables: [events({ low: grown, high: { from: 10, to: 20 } })],
        }),
      );
      expect(second.some((text) => text.includes("events_low_levant"))).toBe(
        true,
      );
      expect(
        await routed(
          sql,
          name,
          "events",
          [`2, 4, 'jo', 'y'`, `3, 4, 'ae', 'z'`],
          EVENT_COLUMNS,
        ),
      ).toEqual(["events_low_levant", "events_low_rest"]);
      expect(
        await drift(
          sql,
          name,
          schema({
            tables: [events({ low: grown, high: { from: 10, to: 20 } })],
          }),
        ),
      ).toEqual([]);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a change inside an existing sub-partition that is not a plain create is OKM1932 with a fix",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({
          tables: [events({ low: lowMap, high: { from: 10, to: 20 } })],
        }),
      );
      const changed = [
        // A plain child declared with sub-partitions.
        events({ low: lowMap, high: { ...lowMap, from: 10, to: 20 } }),
        // A sub-partition declared plain.
        events({ low: { from: MINVALUE, to: 10 }, high: { from: 10, to: 20 } }),
        // The sub-partition's key changed.
        events({
          low: { ...lowMap, partition: partition({ by: "list", key: "note" }) },
          high: { from: 10, to: 20 },
        }),
        // A grandchild whose bound changed.
        events({
          low: {
            ...lowMap,
            partitions: { gulf: { in: ["sa", "ae"] }, rest: { default: true } },
          },
          high: { from: 10, to: 20 },
        }),
      ];
      for (const declared of changed) {
        const found = await introspectSchema(queryOf(sql), name, "public");
        let caught: unknown;
        try {
          planMigration({
            before: found,
            after: schema({ tables: [declared] }).catalog,
            schema: name,
            name: "x",
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(OkmError);
        expect((caught as OkmError).code).toBe("OKM1932");
        expect((caught as OkmError).fix?.summary.length ?? 0).toBeGreaterThan(
          10,
        );
      }
    });
  },
  30_000,
);
