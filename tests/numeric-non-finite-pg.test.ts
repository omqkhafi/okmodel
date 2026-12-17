/**
 * numeric and numrange columns that hold NaN, Infinity, or -Infinity are readable, and a numeric
 * the codec cannot read names its column and never repeats the stored text.
 *
 * Real PostgreSQL on postgres.js, node-postgres, and Bun.sql; PGlite always runs. The rows are
 * inserted as raw SQL, because a write through OKM still refuses these values. Before this
 * change one such row failed the whole table read with OKM1210 and the message carried the
 * stored value. numeric(p,s) can hold NaN and never an infinity, so the infinities go in the
 * unconstrained column only.
 */

import { expect, test } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const readings = table("readings", {
  id: t.integer().primaryKey(),
  exact: t.numeric(),
  fixed: t.numeric(10, 2),
  approx: t.numeric(undefined, undefined, { as: "number" }),
  span: t.numrange(),
  spans: t.nummultirange(),
});
const app = schema({ casing: "snake", tables: [readings] });

/** Raw rows: ids 1 to 3 hold the three values, 4 and 5 are ordinary rows. */
const INSERTS = [
  `insert into readings (id, exact, fixed, approx, span, spans) values (1, 'NaN', 'NaN', 'NaN', '[1,NaN]', '{[1,2),[3,NaN]}')`,
  `insert into readings (id, exact, fixed, approx, span, spans) values (2, 'Infinity', 1.5, 'Infinity', '[-Infinity,Infinity]', '{[-Infinity,0]}')`,
  `insert into readings (id, exact, fixed, approx, span, spans) values (3, '-Infinity', -2, '-Infinity', '(,Infinity)', '{(,-Infinity]}')`,
  `insert into readings (id, exact, fixed, approx, span, spans) values (4, '12.50', '12.50', '12.5', '[1,5)', '{[1,2),[3,4)}')`,
  `insert into readings (id, exact, fixed, approx, span, spans) values (5, '0', '0', '0', 'empty', '{}')`,
];

const EXPECTED = [
  {
    id: 1,
    exact: "NaN",
    fixed: "NaN",
    approx: Number.NaN,
    span: { lower: "1", upper: "NaN" },
    spans: [{ upper: "2" }, { lower: "3", upper: "NaN" }],
  },
  {
    id: 2,
    exact: "Infinity",
    fixed: "1.50",
    approx: Number.POSITIVE_INFINITY,
    span: { lower: "-Infinity", upper: "Infinity" },
    spans: [{ lower: "-Infinity", upper: "0" }],
  },
  {
    id: 3,
    exact: "-Infinity",
    fixed: "-2.00",
    approx: Number.NEGATIVE_INFINITY,
    span: { lower: null, upper: "Infinity" },
    spans: [{ lower: null, upper: "-Infinity" }],
  },
  {
    id: 4,
    exact: "12.50",
    fixed: "12.50",
    approx: 12.5,
    span: { lower: "1", upper: "5" },
    spans: [{ lower: "1" }, { lower: "3" }],
  },
  { id: 5, exact: "0", fixed: "0.00", approx: 0, span: { empty: true }, spans: [] },
];

const MARK = "leak-7f3a";

const stored = table("stored", {
  id: t.integer().primaryKey(),
  exact: t.numeric(),
  approx: t.numeric(undefined, undefined, { as: "number" }),
  span: t.numrange(),
});
const storedApp = schema({ casing: "snake", tables: [stored] });

/** The same table with every column as text, so a row can hold what the codec cannot read. */
const STORED_DDL = `create table stored (id integer primary key, exact text not null, approx text not null, span text not null)`;
const GOOD = ["'1.5'", "'1.5'", "'[1,2)'"];
const BAD: readonly (readonly [string, string])[] = [
  ["exact", MARK],
  ["exact", "nan"],
  ["approx", `Inf${MARK}`],
  ["span", `[1,${MARK})`],
];
const FIELDS = ["exact", "approx", "span"];

type Db = Awaited<ReturnType<typeof connectPglite<typeof app>>>;
type StoredDb = Awaited<ReturnType<typeof connectPglite<typeof storedApp>>>;

const checks = ["reads NaN and infinities", "hides an unreadable stored value"] as const;

for (const check of checks) {
  test(`pglite ${check}`, async () => {
    const pool = await openPglite();
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
      for (const statement of INSERTS) await pool.execute(statement);
      await pool.execute(STORED_DDL);
      for (const statement of storedRows()) await pool.execute(statement);
      const db = await connectPglite(pool, { schema: app });
      const bad = await connectPglite(pool, { schema: storedApp });
      if (check === checks[0]) await reads(db);
      else await hidden(bad);
      await bad.close();
      await db.close();
    } finally {
      await pool.close();
    }
  });
}

for (const driver of ["postgresjs", "pg", "bun"] as const) {
  for (const check of checks) {
    postgresTest(
      gate,
      `${driver} ${check}`,
      async () => {
        const isolated = await createIsolatedDatabase();
        try {
          const admin = openAdmin(isolated.url);
          try {
            for (const statement of renderCatalog(app.catalog, "public")) {
              await admin.unsafe(statement);
            }
            for (const statement of INSERTS) await admin.unsafe(statement);
            await admin.unsafe(STORED_DDL);
            for (const statement of storedRows()) await admin.unsafe(statement);
          } finally {
            await admin.end({ timeout: 5 });
          }
          const db = connectDriver(driver, isolated.url, app);
          const bad = connectDriver(driver, isolated.url, storedApp);
          try {
            await db.connected;
            await bad.connected;
            if (check === checks[0]) await reads(db as unknown as Db);
            else await hidden(bad as unknown as StoredDb);
          } finally {
            await bad.close();
            await db.close();
          }
        } finally {
          await isolated.close();
        }
      },
      60_000,
    );
  }
}

/** One row per unreadable value, each in its own field with valid text in the others. */
function storedRows(): string[] {
  return BAD.map(
    ([field, value], index) =>
      `insert into stored (id, exact, approx, span) values (${String(index + 1)}, ${FIELDS.map(
        (name, at) => (name === field ? `'${value.replaceAll("'", "''")}'` : (GOOD[at] ?? "''")),
      ).join(", ")})`,
  );
}

function connectDriver<S extends typeof app | typeof storedApp>(
  driver: "postgresjs" | "pg" | "bun",
  url: string,
  schemaOf: S,
) {
  if (driver === "postgresjs") {
    return connectPostgres(openPostgres({ url, max: 1 }), { schema: schemaOf });
  }
  if (driver === "pg") return connectPg(openPg({ url, max: 1 }), { schema: schemaOf });
  return connectBun(openBun({ url, max: 1 }), { schema: schemaOf });
}

async function reads(db: Db): Promise<void> {
  // One table read returns every row, the three odd ones among the ordinary ones.
  const rows = await db.readings.find({ orderBy: { id: "asc" }, limit: 100 });
  expect(rows).toHaveLength(EXPECTED.length);
  for (const [index, want] of EXPECTED.entries()) {
    const row = rows[index];
    expect(row?.id).toBe(want.id);
    expect(row?.exact).toBe(want.exact);
    expect(row?.fixed).toBe(want.fixed);
    expect(row?.approx).toEqual(want.approx);
    expect(row?.span).toMatchObject(want.span);
    expect(row?.spans).toHaveLength(want.spans.length);
    for (const [at, range] of want.spans.entries()) {
      expect(row?.spans[at]).toMatchObject(range);
    }
  }
  expect(rows[0]?.approx).toBeNaN();
  expect(rows[1]?.approx).toBe(Number.POSITIVE_INFINITY);
  expect(rows[2]?.approx).toBe(Number.NEGATIVE_INFINITY);
  // A single row and a filtered read take the same path.
  expect(await db.readings.one({ where: { id: 2 } })).toMatchObject({ exact: "Infinity" });
  expect(await db.readings.count()).toBe(EXPECTED.length);
  // A write still refuses the three values, and says so before the server is asked.
  for (const value of ["NaN", "Infinity", "-Infinity"]) {
    const error = await db.readings
      .insert({
        id: 90,
        exact: value,
        fixed: "1",
        approx: 1,
        span: ["1", "2"],
        spans: [],
      })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1210");
  }
  expect(await db.readings.count()).toBe(EXPECTED.length);
}

async function hidden(db: StoredDb): Promise<void> {
  for (const [index, [field, value]] of BAD.entries()) {
    const error = await db.stored.one({ where: { id: index + 1 } }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OkmError);
    const refusal = error as OkmError;
    expect(refusal.code).toBe("OKM1210");
    expect(refusal.message).toStartWith(`Column stored.${field}: `);
    expect(refusal.message).toContain(" read from the server ");
    expect(refusal.message).toEndWith("The value is not shown.");
    expect(refusal.table).toBe("stored");
    expect(refusal.columns).toEqual([field]);
    expect(refusal.cause).toBeUndefined();
    const everything = JSON.stringify([refusal.message, refusal.fix, refusal.columns]);
    expect(everything).not.toContain(MARK);
    if (value === "nan") expect(everything).not.toContain('"nan"');
  }
}
