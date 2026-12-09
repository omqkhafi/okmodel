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
              partition: partition({ by: "hash", key: "room", modulus: 2 }),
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
          expect(file).toContain("Confirm timeZone");
          expect(file).toContain(`width: "month"`);
          expect(file).toContain(`ahead: 1`);
          expect(file).toContain(`timeZone: "UTC"`);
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
  "pull writes an expression key and a sub-partition, and names what it cannot write",
  async () => {
    await seeded(
      `create table named (id integer, name text not null) partition by list (lower(name));
       create table named_a partition of named for values in ('a');
       create table named_rest partition of named default;
       create table sized (id integer, label text not null) partition by range (length(label));
       create table sized_short partition of sized for values from (minvalue) to (5);
       create table sized_long partition of sized for values from (5) to (maxvalue);
       create table joined (id integer, name text not null) partition by list ((name || 'x'));
       create table joined_a partition of joined for values in ('ax');
       create table nested (id integer, region text not null, at date not null) partition by list (region);
       create table nested_eu partition of nested for values in ('eu') partition by range (at);
       create table nested_eu_2026 partition of nested_eu for values from ('2026-01-01') to ('2027-01-01');
       create table nested_eu_rest partition of nested_eu default;
       create table nested_rest partition of nested default;
       create table hashed (id integer, region text not null) partition by list (region);
       create table hashed_eu partition of hashed for values in ('eu') partition by hash (id);
       create table hashed_eu_0 partition of hashed_eu for values with (modulus 2, remainder 0);
       create table hashed_eu_1 partition of hashed_eu for values with (modulus 2, remainder 1);`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          expect(project.pull.status).toBe(0);
          const named = project.pull.files["tables/named.ts"] ?? "";
          expect(named).toContain(`key: lower(col<string>("name"))`);
          expect(named).toContain(`import { col, lower } from "okmodel/expr"`);
          const sized = project.pull.files["tables/sized.ts"] ?? "";
          expect(sized).toContain(`key: length(col<string>("label"))`);
          expect(sized).toContain("from: MINVALUE, to: 5");
          const nested = project.pull.files["tables/nested.ts"] ?? "";
          expect(nested).toContain(`in: ["eu"],`);
          expect(nested).toContain(`partition: partition({ by: "range", key: "at" })`);
          expect(nested).toContain(`"2026": { from: "2026-01-01", to: "2027-01-01" }`);
          // A key no helper builds stays a plain table, and the report names the expression.
          expect(project.pull.out).toContain("not imported");
          expect(project.pull.out).toContain("joined: partition by LIST");
          expect(project.pull.files["tables/joined.ts"] ?? "").not.toContain("partition(");
          // A hash sub-partition keeps its children external, and the report says so.
          expect(project.pull.out).toContain("hashed: hash sub-partition eu");
          expect(project.pull.files["tables/hashed.ts"] ?? "").toContain(`children: "external"`);
          const check = await project.run(["check"]);
          expect(check.status).toBe(0);
          expect(check.out).not.toMatch(/drop/i);
          await expectNoChanges(project);
        });
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "the edge value of each bound type applies, reads back, and routes rows",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      const uuid = "0F8FAD5B-D9CB-469F-A165-70867728950E";
      const keyed = (
        id: string,
        key: ReturnType<typeof t.text>,
        by: "range" | "list",
        parts: object,
      ) =>
        table(id, { k: key, v: t.text() }, {
          primaryKey: ["k"],
          partition: partition({ by, key: "k" }),
          partitions: parts,
        } as never);
      await apply(
        sql,
        name,
        schema({
          tables: [
            keyed("small", t.smallint() as never, "range", {
              a: { from: -32768, to: 0 },
              b: { from: 0, to: MAXVALUE },
            }),
            keyed("wide", t.bigint({ as: "bigint" }) as never, "range", {
              a: { from: -9223372036854775808n, to: 9223372036854775807n },
            }),
            keyed("days", t.date() as never, "range", {
              leap: { from: "2024-02-29", to: "2024-03-01" },
            }),
            keyed("money", t.numeric(4, 2) as never, "range", {
              low: { from: "0", to: "99.99" },
              high: { from: "99.99", to: MAXVALUE },
            }),
            keyed("ids", t.uuid() as never, "list", {
              one: { in: [uuid] },
              rest: { default: true },
            }),
            keyed("flags", t.boolean() as never, "list", {
              yes: { in: [true] },
              no: { in: [false] },
            }),
          ],
        }),
      );
      const into = async (tableName: string, value: string): Promise<string> => {
        const [hit] = await sql.unsafe<{ child: string }[]>(
          `insert into "${name}"."${tableName}" (k, v) values (${value}, 'x') returning tableoid::regclass::text as child`,
        );
        return (hit?.child ?? "").replace(`${name}.`, "");
      };
      expect(await into("small", "32767")).toBe("small_b");
      expect(await into("small", "-32768")).toBe("small_a");
      expect(await into("wide", "9223372036854775806")).toBe("wide_a");
      expect(await into("days", "'2024-02-29'")).toBe("days_leap");
      expect(await into("money", "99.98")).toBe("money_low");
      expect(await into("money", "99.99")).toBe("money_high");
      expect(await into("ids", `'${uuid.toLowerCase()}'`)).toBe("ids_one");
      expect(await into("flags", "true")).toBe("flags_yes");
      expect(await into("flags", "false")).toBe("flags_no");
    });
  },
);

postgresTest(
  gate,
  "pull writes a boolean list as true and false, and the other typed bounds as the server prints them",
  async () => {
    await seeded(
      `create table flags (k boolean not null, v text) partition by list (k);
       create table flags_yes partition of flags for values in (true);
       create table flags_no partition of flags for values in (false);
       create table money (k numeric(4,2) not null, v text) partition by range (k);
       create table money_low partition of money for values from (0) to (99.99);
       create table money_high partition of money for values from (99.99) to (maxvalue);
       create table ids (k uuid not null, v text) partition by list (k);
       create table ids_one partition of ids for values in ('0f8fad5b-d9cb-469f-a165-70867728950e');
       create table ids_rest partition of ids default;
       create table small (k smallint not null, v text) partition by range (k);
       create table small_a partition of small for values from (minvalue) to (32767);
       create table small_b partition of small for values from (32767) to (maxvalue);
       create table days (k date not null, v text) partition by range (k);
       create table days_leap partition of days for values from ('2024-02-29') to ('2024-03-01');`,
      async (url) => {
        await withPulledProject(url, async (project) => {
          const file = (name: string): string => project.pull.files[`tables/${name}.ts`] ?? "";
          expect(file("flags")).toContain("{ in: [true] }");
          expect(file("flags")).toContain("{ in: [false] }");
          expect(file("money")).toContain(`from: "0.00", to: "99.99"`);
          expect(file("ids")).toContain(`in: ["0f8fad5b-d9cb-469f-a165-70867728950e"]`);
          expect(file("small")).toContain("to: 32767");
          expect(file("days")).toContain(`from: "2024-02-29"`);
          await expectNoChanges(project);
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
