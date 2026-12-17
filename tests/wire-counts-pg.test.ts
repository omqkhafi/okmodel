/**
 * Messages and round trips of the typed calls, per adapter and prepared mode, on real Postgres.
 *
 * A counting relay (`tests/helpers/wire-counter.ts`) sits between each adapter and the server.
 * Every row of `tests/fixtures/wire-counts.json` is what one call put on the wire: the round
 * trips, the frontend messages by name, and the backend messages by name. The test fails on any
 * difference. A count that rose is a regression. A count that fell updates the fixture in the
 * same pull request, with the reason in its decision. `OKM_WIRE_COUNTS=update` rewrites the
 * fixture rows of the modes it runs.
 *
 * `ParameterStatus` and `NoticeResponse` are left out of the backend counts: a server sends them
 * when a setting it reports changes, and that differs between majors. The rest is the protocol.
 *
 * Every parameter of a typed call reaches the driver as `null` or a string. Bun.sql describes a
 * statement first when a parameter is an array, a typed array, or an object with its own
 * `toString()` (see `decision:hidden-round-trips-are-counted-and-tested`), so a test here fails
 * when one appears.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/wire-counts-pg.test.ts`.
 */

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import type { NamedFeature } from "../src/contracts/feature.js";
import type { DriverConnection, DriverPool, WireValue } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { inList, schema, t, table } from "../src/dialects/pg/index.js";
import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { named } from "../src/runtime/pg/named.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { startWireCounter, type WireCount } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

/** Text and bigint only: the columns a named Bun statement may return. */
const items = table("wc_items", {
  id: t.text().primaryKey(),
  title: t.text(),
  slug: t.text().unique().nullable(),
  big: t.bigint().nullable(),
});
/** An array, jsonb, and a number: the parameters that Bun.sql describes when they are not text. */
const rich = table("wc_rich", {
  id: t.text().primaryKey(),
  n: t.integer(),
  tags: t.text().array().nullable(),
  meta: t.jsonb().nullable(),
  at: t.timestamptz({ mode: "date" }).nullable(),
});
const app = schema({ casing: "snake", tables: [items, rich] });
const settings = sessionSettings({ actor: { name: "app.actor", type: "text" } });

type Row = Record<string, unknown>;
type Items = {
  one(query: object): Promise<Row | null>;
  find(query: object): Promise<Row[]> & { stream(options?: object): AsyncIterable<Row> };
  insert(row: object, options?: object): Promise<unknown>;
  update(query: object): Promise<unknown>;
  delete(query: object): Promise<unknown>;
};
type Db = {
  wc_items: Items;
  wc_rich: Items;
  with(values: { actor: string }): Db;
  tx<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

type Mode = {
  readonly name: string;
  readonly open: (config: { url: string; max: number; prepared?: NamedFeature }) => DriverPool;
  readonly connect: (pool: DriverPool, options: object) => unknown;
  readonly named: boolean;
};

const MODES: readonly Mode[] = [
  { name: "postgresjs", open: openPostgres, connect: connectPostgres as never, named: false },
  { name: "postgresjs named", open: openPostgres, connect: connectPostgres as never, named: true },
  { name: "pg", open: openPg, connect: connectPg as never, named: false },
  { name: "pg named", open: openPg, connect: connectPg as never, named: true },
  { name: "bun", open: openBun, connect: connectBun as never, named: false },
  { name: "bun named", open: openBun, connect: connectBun as never, named: true },
];

const FIXTURE = new URL("./fixtures/wire-counts.json", import.meta.url);

/** What one operation put on the wire, as the fixture stores it. */
type Row3 = {
  readonly roundTrips: number;
  readonly frontend: Readonly<Record<string, number>>;
  readonly backend: Readonly<Record<string, number>>;
};
type Fixture = Record<string, Record<string, Row3>>;

const SERVER_DEPENDENT = new Set(["ParameterStatus", "NoticeResponse"]);

function comparable(count: WireCount): Row3 {
  return {
    roundTrips: count.roundTrips,
    frontend: sorted(count.frontend),
    backend: sorted(
      Object.fromEntries(
        Object.entries(count.backend).filter(([name]) => !SERVER_DEPENDENT.has(name)),
      ),
    ),
  };
}

function sorted(counts: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** Each operation. `prepare` runs before each of the two executions and is not counted. */
type Operation = {
  readonly name: string;
  readonly prepare?: (db: Db, step: number) => Promise<unknown>;
  readonly run: (db: Db, step: number) => Promise<unknown>;
};

const OPERATIONS: readonly Operation[] = [
  { name: "get hit", run: (db) => db.wc_items.one({ where: { id: "a" } }) },
  { name: "get miss", run: (db) => db.wc_items.one({ where: { id: "missing" } }) },
  {
    name: "insert",
    run: (db, step) => db.wc_items.insert({ id: `ins${String(step)}`, title: "t", big: "1" }),
  },
  {
    name: "update",
    run: (db, step) =>
      db.wc_items.update({ where: { id: "b" }, set: { title: `u${String(step)}` } }),
  },
  {
    name: "delete",
    prepare: (db, step) => db.wc_items.insert({ id: `del${String(step)}`, title: "t" }),
    run: (db, step) => db.wc_items.delete({ where: { id: `del${String(step)}` } }),
  },
  {
    name: "upsert",
    run: (db, step) =>
      db.wc_items.insert(
        { id: "a", title: `up${String(step)}` },
        { onConflict: { on: ["id"], update: ["title"] } },
      ),
  },
  {
    name: "inList read",
    run: (db) => db.wc_items.find({ where: { id: inList(["a", "b", "c"]) }, limit: 10 }),
  },
  {
    name: "tx one statement",
    run: (db) =>
      db.tx(async (tx) => {
        await tx.wc_items.one({ where: { id: "a" } });
      }),
  },
  {
    name: "tx three statements",
    run: (db, step) =>
      db.tx(async (tx) => {
        await tx.wc_items.one({ where: { id: "a" } });
        await tx.wc_items.update({ where: { id: "c" }, set: { title: `x${String(step)}` } });
        await tx.wc_items.find({ limit: 2 });
      }),
  },
  // A scoped unit sets `app.actor` in its own transaction: begin, set_config, the statement, and
  // a commit that clears the connection in the same message.
  { name: "scoped find", run: (db) => db.with({ actor: "ada" }).wc_items.find({ limit: 2 }) },
  {
    name: "scoped update",
    run: (db, step) =>
      db
        .with({ actor: "ada" })
        .wc_items.update({ where: { id: "b" }, set: { title: `s${String(step)}` } }),
  },
  {
    name: "scoped stream",
    run: async (db) => {
      for await (const _row of db.with({ actor: "ada" }).wc_items.find({ limit: 2 }).stream()) {
        // Draining the stream is the measured call.
      }
    },
  },
  {
    name: "insert array jsonb",
    run: (db, step) =>
      db.wc_rich.insert({
        id: `r${String(step)}`,
        n: 1,
        tags: ["a", "b"],
        meta: { k: step },
        at: new Date(0),
      }),
  },
  {
    name: "update array jsonb",
    run: (db, step) =>
      db.wc_rich.update({
        where: { id: "r0" },
        set: { n: step, tags: ["z", "y"], meta: { k: step } },
      }),
  },
  { name: "get hit array jsonb", run: (db) => db.wc_rich.one({ where: { id: "r0" } }) },
];

/** Replaces `execute` of the pool and of every connection it reserves with one that checks its parameters. */
function checkParameters(pool: DriverPool, seen: { bad: string[] }): void {
  const check = (text: string, params: readonly WireValue[] | undefined): void => {
    for (const param of params ?? []) {
      if (param !== null && typeof param !== "string")
        seen.bad.push(`${text} <- ${typeof param} ${String(param)}`);
    }
  };
  const target = pool as unknown as {
    execute: DriverPool["execute"];
    reserve: NonNullable<DriverPool["reserve"]>;
  };
  const execute = target.execute.bind(pool);
  target.execute = (text, params, options) => {
    check(text, params);
    return execute(text, params, options);
  };
  const reserve = target.reserve.bind(pool);
  target.reserve = async () => {
    const connection = (await reserve()) as DriverConnection;
    const run = connection.execute.bind(connection);
    (connection as { execute: DriverConnection["execute"] }).execute = (text, params, options) => {
      check(text, params);
      return run(text, params, options);
    };
    return connection;
  };
}

async function measure(mode: Mode): Promise<Record<string, Row3>> {
  const database = await createIsolatedDatabase();
  const admin = openAdmin(database.url);
  const relay = await startWireCounter(database.url);
  const seen = { bad: [] as string[] };
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe(
      "insert into wc_items (id, title, slug) values ('a', 'A', 'sa'), ('b', 'B', 'sb'), ('c', 'C', 'sc')",
    );
    await admin.unsafe("insert into wc_rich (id, n, tags, meta) values ('r0', 0, '{x}', '{}')");
    const pool = mode.open({
      url: relay.url,
      max: 1,
      ...(mode.named ? { prepared: named() } : {}),
    });
    checkParameters(pool, seen);
    const db = mode.connect(pool, { schema: app, session: settings }) as Db;
    await db.connected;
    const counts: Record<string, Row3> = {};
    try {
      for (const operation of OPERATIONS) {
        let step = 0;
        for (let pass = 0; pass < 2; pass += 1) {
          step += 1;
          await operation.prepare?.(db, step);
          relay.reset();
          await operation.run(db, step);
          // The first pass warms the statement caches, the second is what a running app sends.
          if (pass === 1) counts[operation.name] = comparable(relay.count());
        }
      }
    } finally {
      await db.close();
      await pool.close();
    }
    expect(seen.bad).toEqual([]);
    return counts;
  } finally {
    await relay.close();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

for (const mode of MODES) {
  postgresTest(
    gate,
    `${mode.name}: every typed call sends the messages and round trips of the fixture`,
    async () => {
      const counts = await measure(mode);
      const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
      if (process.env.OKM_WIRE_COUNTS === "update") {
        fixture[mode.name] = counts;
        const ordered = Object.fromEntries(
          Object.entries(fixture).sort(([a], [b]) => a.localeCompare(b)),
        );
        writeFileSync(FIXTURE, `${JSON.stringify(ordered, null, 2)}\n`);
        return;
      }
      const expected = fixture[mode.name] ?? {};
      expect(Object.keys(counts)).toEqual(Object.keys(expected));
      for (const [name, got] of Object.entries(counts)) {
        const want = expected[name] as Row3;
        // A rise is a regression. A fall is a gain that the fixture has to record.
        expect({ name, trips: got.roundTrips }).toEqual({ name, trips: want.roundTrips });
        expect({ name, frontend: got.frontend }).toEqual({ name, frontend: want.frontend });
        expect({ name, backend: got.backend }).toEqual({ name, backend: want.backend });
      }
    },
    60_000,
  );
}
