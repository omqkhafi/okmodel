/**
 * inet and cidr round-trip IPv4-mapped and mixed IPv6 addresses, and a stored network or range
 * value that OKM cannot read stays out of the error.
 *
 * Real PostgreSQL on postgres.js, node-postgres, and Bun.sql; PGlite always runs. Before this
 * change `::ffff:10.1.2.3` was refused on write, and `::ffff:a01:203` was accepted, stored, and
 * then refused on the read-back, so the insert threw with the row left in the table.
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

const visits = table("visits", {
  id: t.integer().primaryKey(),
  ip: t.inet(),
  net: t.cidr(),
});
const app = schema({ casing: "snake", tables: [visits] });

/** The text written, and what PostgreSQL prints back. */
const INET: readonly (readonly [string, string])[] = [
  ["::ffff:1.2.3.4", "::ffff:1.2.3.4"],
  ["::ffff:10.1.2.3", "::ffff:10.1.2.3"],
  ["::FFFF:10.1.2.3", "::ffff:10.1.2.3"],
  ["::ffff:a01:203", "::ffff:10.1.2.3"],
  ["::1.2.3.4", "::1.2.3.4"],
  ["64:ff9b::192.0.2.1", "64:ff9b::c000:201"],
  ["64:ff9b::c000:201", "64:ff9b::c000:201"],
  ["0:0:0:0:0:ffff:255.255.255.255", "::ffff:255.255.255.255"],
  ["1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:102:304"],
  ["::ffff:1.2.3.4/96", "::ffff:1.2.3.4/96"],
  ["::ffff:1.2.3.4/128", "::ffff:1.2.3.4"],
  ["64:ff9b::192.0.2.1/120", "64:ff9b::c000:201/120"],
];
const CIDR: readonly (readonly [string, string])[] = [
  ["::ffff:1.2.3.4/128", "::ffff:1.2.3.4/128"],
  ["::ffff:0.0.0.0/96", "::ffff:0.0.0.0/96"],
  ["::ffff:10.1.2.3/128", "::ffff:10.1.2.3/128"],
  ["::ffff:a01:203/128", "::ffff:10.1.2.3/128"],
  ["::1.2.3.4/128", "::1.2.3.4/128"],
  ["64:ff9b::192.0.2.1/128", "64:ff9b::c000:201/128"],
  ["64:ff9b::/96", "64:ff9b::/96"],
];
const MALFORMED = [
  "::ffff:1.2.3.256",
  "::ffff:1.2.3",
  "::ffff:1.2.3.4.5",
  "1.2.3.4::1",
  "1:2:3:4:5:6:7:1.2.3.4",
];

const stored = table("stored", {
  id: t.integer().primaryKey(),
  ip: t.inet(),
  net: t.cidr(),
  mac: t.macaddr(),
  mac8: t.macaddr8(),
  span: t.daterange(),
});
const storedApp = schema({ casing: "snake", tables: [stored] });

/** The same table with every column as text, so a row can hold what the codec cannot read. */
const STORED_DDL = `create table stored (id integer primary key, ip text not null, net text not null, mac text not null, mac8 text not null, span text not null)`;
const GOOD = [
  "'10.0.0.1'",
  "'10.0.0.0/8'",
  "'08:00:2b:01:02:03'",
  "'08:00:2b:01:02:03:04:05'",
  "'[2020-01-01,2021-01-01)'",
];
const MARK = "leak-7f3a";
/** One unreadable value per column. cidr gets an inet value, and macaddr8 a macaddr. */
const BAD: readonly (readonly [string, string, string])[] = [
  ["ip", MARK, "inet"],
  ["net", "10.1.2.3", "cidr"],
  ["mac", MARK, "macaddr"],
  ["mac8", "aa:bb:cc:dd:ee:ff", "macaddr8"],
  ["span", `["${MARK}"x,2021-01-01)`, "range"],
];
const FIELDS = BAD.map(([field]) => field);

type Db = Awaited<ReturnType<typeof connectPglite<typeof app>>>;
type StoredDb = Awaited<ReturnType<typeof connectPglite<typeof storedApp>>>;

const checks = ["round-trips mixed addresses", "hides an unreadable stored value"] as const;

for (const check of checks) {
  test(`pglite ${check}`, async () => {
    const pool = await openPglite();
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
      await pool.execute(STORED_DDL);
      for (const statement of storedRows()) await pool.execute(statement);
      const db = await connectPglite(pool, { schema: app });
      const bad = await connectPglite(pool, { schema: storedApp });
      if (check === checks[0]) await roundTrip(db);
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
            if (check === checks[0]) await roundTrip(db as unknown as Db);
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

/** One row per column of `stored`, each holding one value its codec cannot read. */
function storedRows(): string[] {
  return BAD.map(
    ([field, value], index) =>
      `insert into stored values (${String(index + 1)}, ${rowOf(field, value)})`,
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

/** A row of valid text with `value` in `field`. */
function rowOf(field: string, value: string): string {
  return FIELDS.map((name, index) =>
    name === field ? `'${value.replaceAll("'", "''")}'` : (GOOD[index] ?? "''"),
  ).join(", ");
}

async function roundTrip(db: Db): Promise<void> {
  let id = 0;
  for (const [written, printed] of INET) {
    id += 1;
    const row = await db.visits.insert({ id, ip: written, net: "10.0.0.0/8" });
    expect(row.ip).toBe(printed);
    expect(await db.visits.one({ where: { id } })).toMatchObject({ ip: printed });
  }
  for (const [written, printed] of CIDR) {
    id += 1;
    const row = await db.visits.insert({ id, ip: "10.0.0.1", net: written });
    expect(row.net).toBe(printed);
    expect(await db.visits.one({ where: { id } })).toMatchObject({ net: printed });
  }
  expect(await db.visits.count()).toBe(INET.length + CIDR.length);
  // A cidr still needs its prefix, and a malformed mixed form never reaches the server.
  await expectCode(db.visits.insert({ id: 900, ip: "10.0.0.1", net: "::ffff:1.2.3.4" }));
  for (const address of MALFORMED) {
    await expectCode(db.visits.insert({ id: 901, ip: address, net: "10.0.0.0/8" }));
    await expectCode(db.visits.insert({ id: 902, ip: "10.0.0.1", net: `${address}/128` }));
  }
  expect(await db.visits.count()).toBe(INET.length + CIDR.length);
}

async function expectCode(pending: Promise<unknown>): Promise<void> {
  const error = await pending.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(OkmError);
  expect((error as OkmError).code).toBe("OKM1210");
}

async function hidden(db: StoredDb): Promise<void> {
  for (const [index, [field, value, type]] of BAD.entries()) {
    const error = await db.stored.one({ where: { id: index + 1 } }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OkmError);
    const refusal = error as OkmError;
    expect(refusal.code).toBe("OKM1210");
    expect(refusal.message).toStartWith(`Column stored.${field}: ${type} read from the server `);
    expect(refusal.message).toEndWith("The value is not shown.");
    expect(refusal.table).toBe("stored");
    expect(refusal.columns).toEqual([field]);
    expect(refusal.cause).toBeUndefined();
    const everything = JSON.stringify([refusal.message, refusal.fix, refusal.columns]);
    expect(everything).not.toContain(MARK);
    expect(everything).not.toContain(value);
  }
}
