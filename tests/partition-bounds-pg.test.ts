/**
 * Typed partition bounds on a real server, and `okm pull` of partitioned tables.
 *
 * Each form is applied, the rows go to the child the bound names, and the table read back plans to
 * nothing. The pull cases are written from a database that did not come from `schema()`.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { MAXVALUE, MINVALUE, partition } from "../src/dialects/pg/partition.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  openPostgres,
  withPostgresSchema,
} from "../packages/harness/src/postgres.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { withPulledProject, type PulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Applies the declaration, then reads it back and expects nothing left to plan. */
async function apply(sql: Sql, name: string, app: { readonly catalog: Catalog }): Promise<void> {
  const plan = planMigration({
    before: catalog([]),
    after: app.catalog,
    schema: name,
    name: "create",
  });
  for (const step of plan.steps) await sql.unsafe(step.sql);
  const found = await introspectSchema(queryOf(sql), name, "public");
  const again = planMigration({ before: found, after: app.catalog, schema: name, name: "again" });
  expect(again.steps.map((step) => step.sql)).toEqual([]);
}

/** Inserts each row and returns the child it landed in, in insertion order. */
async function routed(
  sql: Sql,
  name: string,
  columns: string,
  rows: readonly string[],
): Promise<readonly string[]> {
  const found: string[] = [];
  for (const row of rows) {
    const [hit] = await sql.unsafe<{ child: string }[]>(
      `insert into "${name}"."events" (${columns}) values (${row}) returning tableoid::regclass::text as child`,
    );
    found.push((hit?.child ?? "").replace(`${name}.`, ""));
  }
  return found;
}

postgresTest(gate, "an integer range with MINVALUE and MAXVALUE routes rows", async () => {
  await withPostgresSchema(async (sql, name) => {
    await apply(
      sql,
      name,
      schema({
        tables: [
          table(
            "events",
            { id: t.integer(), body: t.text() },
            {
              primaryKey: ["id"],
              partition: partition({ by: "range", key: "id" }),
              partitions: {
                low: { from: MINVALUE, to: 100 },
                mid: { from: 100, to: 200n },
                high: { from: 200, to: MAXVALUE },
              },
            },
          ),
        ],
      }),
    );
    expect(
      await routed(sql, name, "id, body", [
        `-5, 'a'`,
        `99, 'b'`,
        `100, 'c'`,
        `199, 'd'`,
        `200, 'e'`,
        `5000000, 'f'`,
      ]),
    ).toEqual([
      "events_low",
      "events_low",
      "events_mid",
      "events_mid",
      "events_high",
      "events_high",
    ]);
  });
});

postgresTest(
  gate,
  "a two-column range routes rows by the first column, then the second",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({
          tables: [
            table(
              "events",
              { a: t.integer(), b: t.integer(), body: t.text() },
              {
                primaryKey: ["a", "b"],
                partition: partition({ by: "range", key: ["a", "b"] }),
                partitions: {
                  lo: { from: [MINVALUE, MINVALUE], to: [1, MINVALUE] },
                  mid: { from: [1, MINVALUE], to: [2, MINVALUE] },
                  hi: { from: [2, MINVALUE], to: [MAXVALUE, MAXVALUE] },
                },
              },
            ),
          ],
        }),
      );
      expect(
        await routed(sql, name, "a, b, body", [
          `0, 9, 'a'`,
          `1, 0, 'b'`,
          `1, 99, 'c'`,
          `2, 0, 'd'`,
          `50, 50, 'e'`,
        ]),
      ).toEqual(["events_lo", "events_mid", "events_mid", "events_hi", "events_hi"]);
    });
  },
);

postgresTest(
  gate,
  "a tuple of plain values splits inside one value of the first column",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({
          tables: [
            table(
              "events",
              { a: t.integer(), b: t.integer(), body: t.text() },
              {
                primaryKey: ["a", "b"],
                partition: partition({ by: "range", key: ["a", "b"] }),
                partitions: {
                  inside: { from: [1, 5], to: [2, 5] },
                  rest: { default: true },
                },
              },
            ),
          ],
        }),
      );
      expect(
        await routed(sql, name, "a, b, body", [
          `1, 5, 'a'`,
          `1, 99, 'b'`,
          `2, 4, 'c'`,
          `1, 4, 'd'`,
          `2, 5, 'e'`,
        ]),
      ).toEqual(["events_inside", "events_inside", "events_inside", "events_rest", "events_rest"]);
    });
  },
);

postgresTest(
  gate,
  "a list partition holds a real NULL, and the default takes the rest",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await apply(
        sql,
        name,
        schema({
          tables: [
            table(
              "events",
              { id: t.integer(), kind: t.text().nullable(), body: t.text() },
              {
                partition: partition({ by: "list", key: "kind" }),
                partitions: { known: { in: ["a", null] }, rest: { default: true } },
              },
            ),
          ],
        }),
      );
      expect(
        await routed(sql, name, "id, kind, body", [`1, 'a', 'x'`, `2, null, 'y'`, `3, 'z', 'w'`]),
      ).toEqual(["events_known", "events_known", "events_rest"]);
    });
  },
);

postgresTest(gate, "a date range with ISO strings routes rows", async () => {
  await withPostgresSchema(async (sql, name) => {
    await apply(
      sql,
      name,
      schema({
        tables: [
          table(
            "events",
            { day: t.date(), body: t.text() },
            {
              primaryKey: ["day"],
              partition: partition({ by: "range", key: "day" }),
              partitions: {
                old: { from: MINVALUE, to: "2026-01-01" },
                current: { from: "2026-01-01", to: "2027-01-01" },
              },
            },
          ),
        ],
      }),
    );
    expect(
      await routed(sql, name, "day, body", [`'2025-12-31', 'a'`, `'2026-06-15', 'b'`]),
    ).toEqual(["events_old", "events_current"]);
  });
});

postgresTest(gate, "an exclusion on a partitioned table applies when the floor is 17", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    const [version] = await sql<{ n: string }[]>`select current_setting('server_version_num') as n`;
    if (Number(version?.n) < 170000) return;
    await apply(
      sql,
      "public",
      schema({
        minPostgres: 17,
        tables: [
          table(
            "events",
            { room: t.integer(), during: t.tstzrange() },
            {
              primaryKey: ["room", "during"],
              partition: partition({ by: "hash", key: "room", count: 2 }),
              exclusions: (columns) => ({
                noDouble: {
                  on: [
                    [columns.room, "eq"],
                    [columns.during, "overlaps"],
                  ],
                },
              }),
            },
          ),
        ],
      }),
    );
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
});

const MONTHS = `
  create table events (id integer, at timestamptz not null, body text) partition by range (at);
  create table events_2026_01 partition of events for values from ('2026-01-01 00:00:00+00') to ('2026-02-01 00:00:00+00');
  create table events_2026_02 partition of events for values from ('2026-02-01 00:00:00+00') to ('2026-03-01 00:00:00+00');
  create table events_2026_03 partition of events for values from ('2026-03-01 00:00:00+00') to ('2026-04-01 00:00:00+00');
`;

/** Pulls, checks the pulled project, and expects the database to plan to nothing against it. */
async function expectNoChanges(project: PulledProject): Promise<void> {
  expect(project.pull.status).toBe(0);
  const check = await project.run(["check"]);
  expect(check.out).not.toContain("error");
  expect(check.status).toBe(0);
  expect((await project.run(["generate", "init"])).status).toBe(0);
  expect((await project.run(["migrate", "baseline"])).out).not.toContain("error");
  expect((await project.run(["generate"])).out).toContain("no changes");
}

async function seeded(sql: string, body: (url: string) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(sql);
    await body(database.url);
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "pull writes a managed rule for children it reproduces, and the project plans to nothing",
  async () => {
    // Months from January, with the clock inside February: the window is the current month and one more.
    const today = new Date();
    const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const at = (offset: number): string =>
      new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + offset, 1))
        .toISOString()
        .replace("T", " ")
        .replace(".000Z", "+00");
    const children = [-1, 0, 1]
      .map((offset) => {
        const name = at(offset).slice(0, 7).replace("-", "_");
        return `create table events_${name} partition of events for values from ('${at(offset)}') to ('${at(offset + 1)}');`;
      })
      .join("\n");
    await seeded(
      `create table events (id integer, at timestamptz not null, body text) partition by range (at); ${children}`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          const file = project.pull.files["tables/events.ts"] ?? "";
          expect(file).toContain("Confirm at");
          expect(file).toContain(`every: "month"`);
          expect(file).toContain(`ahead: 1`);
          expect(file).toContain(`at: "UTC"`);
          expect(file).not.toContain("partitions:");
          await expectNoChanges(project);
        });
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "pull writes the explicit map for an irregular set, with ISO bounds and no guessed rule",
  async () => {
    await seeded(
      `create table events (id integer, at timestamptz not null, body text) partition by range (at);
       create table events_early partition of events for values from ('2025-01-01 00:00:00+00') to ('2026-01-01 00:00:00+00');
       create table events_q1 partition of events for values from ('2026-01-01 00:00:00+00') to ('2026-02-15 12:00:00+00');
       create table events_rest partition of events for values from ('2026-03-01 00:00:00+00') to ('2026-09-01 00:00:00+00');`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          const file = project.pull.files["tables/events.ts"] ?? "";
          expect(file).toContain("partitions:");
          expect(file).toContain(`from: "2026-01-01 00:00:00+00"`);
          expect(file).not.toContain("every:");
          expect(file).not.toContain("ahead:");
          await expectNoChanges(project);
        });
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "pull keeps children whose suffix starts with a digit, and does not make the table external",
  async () => {
    await seeded(MONTHS.replace("events_2026_03", "events_2026_09"), async (url) => {
      await withPulledProject(url, async (project) => {
        const file = project.pull.files["tables/events.ts"] ?? "";
        expect(file).not.toContain("external");
        expect(file).toMatch(/"2026_01"|every:/);
        await expectNoChanges(project);
      });
    });
    // Integer bounds are numbers, a list holds a real NULL, and a keyword stays a keyword.
    await seeded(
      `create table ids (id integer primary key) partition by range (id);
       create table ids_0 partition of ids for values from (minvalue) to (1000);
       create table ids_1000 partition of ids for values from (1000) to (maxvalue);
       create table kinds (id integer, kind text) partition by list (kind);
       create table kinds_known partition of kinds for values in ('a', null);
       create table kinds_rest partition of kinds default;`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          const ids = project.pull.files["tables/ids.ts"] ?? "";
          expect(ids).toContain("from: MINVALUE, to: 1000");
          expect(ids).toContain("from: 1000, to: MAXVALUE");
          expect(ids).toContain(
            `import { MAXVALUE, MINVALUE, partition } from "okmodel/pg/partition"`,
          );
          const kinds = project.pull.files["tables/kinds.ts"] ?? "";
          expect(kinds).toContain(`in: ["a", null]`);
          await expectNoChanges(project);
        });
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "pull names an expression key and a sub-partition as not imported, and never plans to drop them",
  async () => {
    await seeded(
      `create table named (id integer, name text not null) partition by list (lower(name));
       create table named_a partition of named for values in ('a');
       create table nested (id integer, region text not null, at date not null) partition by list (region);
       create table nested_eu partition of nested for values in ('eu') partition by range (at);
       create table nested_eu_2026 partition of nested_eu for values from ('2026-01-01') to ('2027-01-01');
       create table nested_rest partition of nested default;`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          expect(project.pull.status).toBe(0);
          expect(project.pull.out).toContain("not imported");
          expect(project.pull.out).toContain("named: partition by LIST (lower(name))");
          expect(project.pull.out).toContain("nested: sub-partition nested_eu by RANGE (at)");
          expect(project.pull.files["tables/named.ts"] ?? "").not.toContain("partition(");
          expect(project.pull.files["tables/nested.ts"] ?? "").toContain("partitions:");
          const check = await project.run(["check"]);
          expect(check.status).toBe(0);
          expect(check.out).not.toMatch(/drop/i);
        });
      },
    );
  },
  240_000,
);

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}
