/**
 * What the first call of a postgres.js client costs: its connections and its round trips.
 *
 * postgres.js needs the type list for a result column of a type it does not know (an enum, a
 * composite), and loads it mid-response over a second connection. `connect()` sets `eager_types`,
 * so the list is asked for on the first connection, in one write with its first statement, the
 * server check. No call waits an extra round trip for it. `open()` does not set it: postgres.js
 * never resumes a connection that meets an unknown type while that query is unanswered.
 * `wire-counts-pg.test.ts` counts warm calls, which cannot see any of this.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/postgresjs-first-call-pg.test.ts`.
 * The PgBouncer cases need Docker.
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { PGBOUNCER_IMAGES, startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  readInsertLsn,
  waitForReplayLsn,
  withReplicationLock,
} from "../packages/harness/src/replication.js";
import { replicaUrl } from "../packages/harness/src/topology.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

// The client reads and writes text. The database gives `fc_moods.v` and `fc_pairs.v` their own types.
const items = table("fc_items", { id: t.text().primaryKey(), title: t.text() });
const moods = table("fc_moods", { id: t.text().primaryKey(), v: t.text() });
const tags = table("fc_tags", { id: t.text().primaryKey(), v: t.text().array() });
const pairs = table("fc_pairs", { id: t.text().primaryKey(), v: t.text() });
const app = schema({ casing: "snake", tables: [items, moods, pairs, tags] });

type Rows = {
  find(query: object): Promise<unknown[]>;
  insert(row: object): Promise<unknown>;
  count(): Promise<unknown>;
};
type Db = {
  fc_items: Rows;
  fc_moods: Rows;
  fc_pairs: Rows;
  fc_tags: Rows;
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

const ONE = { where: { id: "a" }, limit: 1 };
const MOOD = [{ id: "a", v: "happy" }];
const PAIR = [{ id: "a", v: "(1,x)" }];
const TAGS = [{ id: "a", v: ["happy", "sad"] }];

// Round trips count from before `connect()`: its server check is one, the statement another, and
// a transaction adds `begin` and `commit`.
const FIRST_CALLS: readonly {
  readonly name: string;
  readonly roundTrips: number;
  readonly want?: unknown;
  readonly run: (db: Db) => Promise<unknown>;
}[] = [
  { name: "find", roundTrips: 2, run: (db) => db.fc_items.find(ONE) },
  {
    name: "find, enum column",
    roundTrips: 2,
    want: MOOD,
    run: (db) => db.fc_moods.find(ONE),
  },
  {
    name: "find, composite column",
    roundTrips: 2,
    want: PAIR,
    run: (db) => db.fc_pairs.find(ONE),
  },
  { name: "find, enum array column", roundTrips: 2, want: TAGS, run: (db) => db.fc_tags.find(ONE) },
  {
    name: "insert",
    roundTrips: 2,
    run: (db) => db.fc_items.insert({ id: "b", title: "B" }),
  },
  { name: "count", roundTrips: 2, run: (db) => db.fc_items.count() },
  {
    name: "tx",
    roundTrips: 4,
    run: (db) => db.tx((tx) => tx.fc_items.find(ONE)),
  },
  {
    name: "tx, enum column",
    roundTrips: 4,
    want: MOOD,
    run: (db) => db.tx((tx) => tx.fc_moods.find(ONE)),
  },
  {
    name: "tx, composite column",
    roundTrips: 4,
    want: PAIR,
    run: (db) => db.tx((tx) => tx.fc_pairs.find(ONE)),
  },
];

/** The `pg_type` statements the relay saw. */
const typeQueries = (relay: { statements(): readonly string[] }): readonly string[] =>
  relay.statements().filter((text) => text.includes("pg_type"));

type Admin = ReturnType<typeof openPostgres>;

/** A database with the schema, one row, an enum, and an admin client on it. */
async function withDatabase(run: (url: string, admin: Admin) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe("insert into fc_items (id, title) values ('a', 'A')");
    await admin.unsafe("create type fc_mood as enum ('happy', 'sad')");
    await admin.unsafe("create type fc_pair as (a int, b text)");
    await admin.unsafe("alter table fc_moods alter column v type fc_mood using v::fc_mood");
    await admin.unsafe("alter table fc_pairs alter column v type fc_pair using v::fc_pair");
    await admin.unsafe("alter table fc_tags alter column v type fc_mood[] using v::fc_mood[]");
    await admin.unsafe("insert into fc_moods (id, v) values ('a', 'happy')");
    await admin.unsafe("insert into fc_tags (id, v) values ('a', '{happy,sad}')");
    await admin.unsafe("insert into fc_pairs (id, v) values ('a', row(1, 'x'))");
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
      `a first ${call.name} takes one connection and no extra round trip${caller}`,
      async () => {
        await withDatabase(async (url, admin) => {
          const relay = await startWireCounter(url);
          const name = `first-${call.name}`;
          const db = client(tagged(relay.url, name), withTypes ? { types: { money } } : undefined);
          try {
            const rows = await call.run(db);
            if (call.want !== undefined) expect(rows).toEqual(call.want);
            expect(relay.count().roundTrips).toBe(call.roundTrips);
            // One type query, ahead of every other statement.
            expect(typeQueries(relay)).toHaveLength(1);
            expect(relay.statements()[0]).toBe(typeQueries(relay)[0]!);
            // A second connection would be dialled while the call runs. Give it time to show.
            await Bun.sleep(200);
            expect(relay.connections()).toBe(1);
            expect(await backends(admin, name)).toBe(1);
          } finally {
            await db.close();
            await relay.close();
          }
        });
      },
    );
  }
}

/** A client that owns its pool, as `connect(url)` opens it. */
const client = (url: string, driver?: Readonly<Record<string, unknown>>, max = 10): Db =>
  connect(url, { schema: app, max, ...(driver ? { driver } : {}) }) as unknown as Db;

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

for (const { option, queries, connections } of [
  // Off, the list is loaded only when a result column needs it, on a connection of its own.
  { option: { eager_types: false }, queries: 1, connections: 2 },
  { option: { fetch_types: false }, queries: 0, connections: 1 },
]) {
  postgresTest(gate, `the caller's ${JSON.stringify(option)} wins`, async () => {
    await withDatabase(async (url) => {
      const relay = await startWireCounter(url);
      const db = client(relay.url, option);
      try {
        await db.fc_items.find(ONE);
        expect(typeQueries(relay)).toEqual([]);
        expect(await db.fc_moods.find(ONE)).toEqual(MOOD);
        await Bun.sleep(200);
        expect(typeQueries(relay)).toHaveLength(queries);
        expect(relay.connections()).toBe(connections);
      } finally {
        await db.close();
        await relay.close();
      }
    });
  });
}

/** An enum array, both ways, as the first statement of a raw pool. */
for (const [what, text, params] of [
  ["takes", "select $1::fc_mood[]", [["happy", "sad"] as never]],
  ["returns", "select array['happy', 'sad']::fc_mood[]", undefined],
] as const) {
  postgresTest(gate, `a first open() statement that ${what} an enum array answers`, async () => {
    await withDatabase(async (url) => {
      await withPool({ url }, async (pool) => {
        const result = await pool.execute(text, params);
        expect(result.rows).toEqual([["{happy,sad}"]]);
      });
    });
  });
}

postgresTest(
  gate,
  "a first read on a replica takes one connection",
  () =>
    withReplicationLock(() =>
      withDatabase(async (url) => {
        await waitForReplayLsn("a", await readInsertLsn());
        const standby = new URL(replicaUrl("a"));
        standby.pathname = new URL(url).pathname;
        const primary = await startWireCounter(url);
        const replica = await startWireCounter(standby.toString());
        const routed: string[] = [];
        const db = (await connect(topology({ primary: primary.url, replicas: [replica.url] }), {
          schema: app,
          onRoute: (event) => void routed.push(event.endpoint),
        })) as unknown as Db;
        try {
          expect(await db.fc_tags.find(ONE)).toEqual(TAGS);
          await Bun.sleep(200);
          expect(routed.at(-1)).toBe("replica-1");
          expect(typeQueries(replica)).toHaveLength(1);
          expect(replica.connections()).toBe(1);
        } finally {
          await db.close();
          await primary.close();
          await replica.close();
        }
      }),
    ),
  120_000,
);

postgresTest(gate, "a role that may not read pg_type still gets its first calls", async () => {
  await withDatabase(async (url, admin) => {
    // Roles are cluster-wide. The name is this database's, so parallel files cannot meet on it.
    const role = `fc_blind_${new URL(url).pathname.slice(1).replaceAll(/\W/g, "_")}`;
    await admin.unsafe(`create role ${role} login password 'okm' nosuperuser`);
    try {
      await admin.unsafe(`grant usage on schema public to ${role}`);
      await admin.unsafe(`grant select, insert on all tables in schema public to ${role}`);
      await admin.unsafe("revoke select on pg_catalog.pg_type from public");
      const limited = new URL(url);
      limited.username = role;
      limited.password = "okm";
      for (const call of FIRST_CALLS) {
        const relay = await startWireCounter(limited.toString());
        const db = client(relay.url);
        try {
          if (call.name === "insert") await admin.unsafe("delete from fc_items where id = 'b'");
          const rows = await call.run(db);
          if (call.want !== undefined) expect(rows).toEqual(call.want);
          // Refused once, and not asked again.
          await db.fc_items.count();
          expect(typeQueries(relay)).toHaveLength(1);
          expect(relay.count().backend["ErrorResponse"]).toBe(1);
          expect(relay.connections()).toBe(1);
        } finally {
          await db.close();
          await relay.close();
        }
      }
    } finally {
      await admin.unsafe(`drop owned by ${role}`);
      await admin.unsafe(`drop role ${role}`);
    }
  });
});

function freePort(): number {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = probe;
  probe.stop(true);
  return port;
}

for (const version of Object.keys(PGBOUNCER_IMAGES) as (keyof typeof PGBOUNCER_IMAGES)[]) {
  postgresTest(
    gate,
    `first calls answer through a stock PgBouncer ${version} in transaction mode`,
    async () => {
      await withDatabase(async (url) => {
        const pooler = await startPgbouncer(version, 0, freePort(), url, true);
        try {
          for (const call of FIRST_CALLS) {
            // `insert` runs once per database.
            if (call.name === "insert") continue;
            const db = client(pooler.url);
            try {
              const rows = await call.run(db);
              if (call.want !== undefined) expect(rows).toEqual(call.want);
              // Ten at once, over the pooler's two server connections.
              const many = await Promise.all(
                Array.from({ length: 10 }, () => db.fc_moods.find(ONE)),
              );
              expect(many).toEqual(Array.from({ length: 10 }, () => MOOD));
            } finally {
              await db.close();
            }
          }
        } finally {
          await pooler.stop();
        }
      });
    },
    60_000,
  );
}

postgresTest(gate, "ten first calls at once open up to max and no more", async () => {
  await withDatabase(async (url, admin) => {
    const relay = await startWireCounter(url);
    const holder = openPostgres(url);
    const locker = await holder.reserve();
    const db = client(tagged(relay.url, "ten-calls"), undefined, 4);
    try {
      // The server check reads no table, so it answers. The ten reads then wait on the lock.
      await locker.unsafe("begin");
      await locker.unsafe("lock table fc_items in access exclusive mode");
      const all = Promise.all(Array.from({ length: 10 }, () => db.fc_items.find(ONE)));
      while ((await backends(admin, "ten-calls")) < 4) await Bun.sleep(20);
      await Bun.sleep(200);
      expect(await backends(admin, "ten-calls")).toBe(4);
      expect(relay.connections()).toBe(4);
      await locker.unsafe("commit");
      expect(await all).toHaveLength(10);
      expect(typeQueries(relay)).toHaveLength(1);
    } finally {
      locker.release();
      await holder.end({ timeout: 5 });
      await db.close();
      await relay.close();
    }
  });
});
