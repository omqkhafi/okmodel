/**
 * What the first call of a postgres.js pool costs: its connections and its round trips.
 *
 * The adapter types every parameter as OID 705 (`unknown`), and postgres.js loads `pg_type`,
 * over a second connection, before it sends a type it has no serializer for. The adapter
 * registers 705, so the first call is the statement and nothing else. `wire-counts-pg.test.ts`
 * counts warm calls, which cannot see this.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/postgresjs-first-call-pg.test.ts`.
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

const items = table("fc_items", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ casing: "snake", tables: [items] });

type Items = {
  find(query: object): Promise<unknown[]>;
  insert(row: object): Promise<unknown>;
  count(): Promise<unknown>;
};
type Db = {
  fc_items: Items;
  tx<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

/** A caller's own type: an object with cents, bound to a `numeric` parameter. */
const money = {
  to: 1700,
  from: [1700],
  serialize: (value: { cents: number }) => (value.cents / 100).toFixed(2),
  parse: (text: string) => text,
};

const FIRST_CALLS: readonly {
  readonly name: string;
  readonly roundTrips: number;
  readonly run: (db: Db) => Promise<unknown>;
}[] = [
  { name: "find", roundTrips: 1, run: (db) => db.fc_items.find({ where: { id: "a" }, limit: 1 }) },
  { name: "insert", roundTrips: 1, run: (db) => db.fc_items.insert({ id: "b", title: "B" }) },
  { name: "count", roundTrips: 1, run: (db) => db.fc_items.count() },
  {
    name: "tx",
    // `begin`, the statement, `commit`.
    roundTrips: 3,
    run: (db) => db.tx((tx) => tx.fc_items.find({ where: { id: "a" }, limit: 1 })),
  },
];

type Admin = ReturnType<typeof openPostgres>;

/** A database with the schema, one row, an enum, and an admin client on it. */
async function withDatabase(run: (url: string, admin: Admin) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe("insert into fc_items (id, title) values ('a', 'A')");
    await admin.unsafe("create type fc_mood as enum ('happy', 'sad')");
    await run(database.url, admin);
  } finally {
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

/** The URL with an `application_name` of its own, which postgres.js sends over the adapter's. */
function tagged(url: string, name: string): string {
  const out = new URL(url);
  out.searchParams.set("application_name", name);
  return out.toString();
}

async function backends(admin: Admin, name: string): Promise<number> {
  const rows = await admin`
    select count(*)::int as n from pg_stat_activity
    where datname = current_database() and application_name = ${name}`;
  return (rows[0] as { n: number }).n;
}

for (const withTypes of [false, true]) {
  const caller = withTypes ? ", with driver types of the caller's" : "";
  for (const call of FIRST_CALLS) {
    postgresTest(
      gate,
      `a first ${call.name} opens one connection and loads no type${caller}`,
      async () => {
        await withDatabase(async (url, admin) => {
          const relay = await startWireCounter(url);
          const name = `first-${call.name}`;
          const pool = open({
            url: tagged(relay.url, name),
            max: 10,
            ...(withTypes ? { driver: { types: { money } } } : {}),
          });
          const db = connect(pool, { schema: app }) as unknown as Db;
          try {
            await db.connected;
            relay.reset();
            await call.run(db);
            expect(relay.count().roundTrips).toBe(call.roundTrips);
            expect(relay.statements().filter((text) => text.includes("pg_type"))).toEqual([]);
            // A second connection is dialled while the call runs. Give it time to show.
            await Bun.sleep(200);
            expect(relay.connections()).toBe(1);
            expect(await backends(admin, name)).toBe(1);
          } finally {
            await db.close();
            await pool.close();
            await relay.close();
          }
        });
      },
    );
  }
}

async function withPool(
  config: Parameters<typeof open>[0],
  run: (pool: DriverPool) => Promise<void>,
): Promise<void> {
  const pool = open(config);
  try {
    await run(pool);
  } finally {
    await pool.close();
  }
}

postgresTest(
  gate,
  "a caller's driver types keep their own entry and the wire entries",
  async () => {
    await withDatabase(async (url) => {
      // postgres.js' own boolean codec, which sends the wire text `t` as `f`, under two names:
      // the adapter's and another.
      const boolean = {
        to: 16,
        from: [16],
        serialize: (value: unknown) => (value === true ? "t" : "f"),
        parse: (text: string) => text === "t",
      };
      for (const types of [
        { money, boolean },
        { money, flag: boolean },
      ]) {
        // A named statement is described first, so the OID the server names picks the serializer.
        await withPool({ url, prepared: named(), driver: { types } }, async (pool) => {
          const own = await pool.execute("select $1::numeric", [{ cents: 150 } as never]);
          expect(own.rows).toEqual([["1.50"]]);
          const wire = await pool.execute("select $1::boolean", ["t"]);
          expect(wire.rows).toEqual([["t"]]);
        });
      }
    });
  },
);

postgresTest(gate, "a statement that needs the type list still loads it", async () => {
  await withDatabase(async (url) => {
    const relay = await startWireCounter(url);
    try {
      await withPool({ url: relay.url }, async (pool) => {
        // A JavaScript array is not wire text: the server names `fc_mood[]`, which the driver
        // has to look up before it can write the array.
        const result = await pool.execute("select $1::fc_mood[]", [["happy", "sad"] as never]);
        expect(result.rows).toEqual([["{happy,sad}"]]);
        expect(relay.statements().filter((text) => text.includes("pg_type"))).toHaveLength(1);
      });
    } finally {
      await relay.close();
    }
  });
});

postgresTest(gate, "ten calls at the same time still open up to max", async () => {
  await withDatabase(async (url, admin) => {
    await withPool({ url: tagged(url, "ten-calls"), max: 4 }, async (pool) => {
      const calls = Array.from({ length: 10 }, () =>
        pool.execute("select pg_sleep(0.3), $1::text", ["x"]),
      );
      let most = 0;
      let done = false;
      const all = Promise.all(calls).finally(() => {
        done = true;
      });
      while (!done) {
        most = Math.max(most, await backends(admin, "ten-calls"));
        await Bun.sleep(20);
      }
      await all;
      expect(most).toBe(4);
    });
  });
});
