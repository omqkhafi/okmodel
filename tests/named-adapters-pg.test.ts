/**
 * What `prepared: named()` does on every adapter that names, against a real server.
 *
 * - Cap: 1,000 distinct statement shapes name exactly 512, the rest run unnamed with the reason
 *   `cap`, and every value is right.
 * - Names: a statement name carries a random part and stays under `NAMEDATALEN` (63).
 * - Fallback: `42P05` and `26000` on a named call run it again unnamed, print one warning, and
 *   keep later calls unnamed.
 *
 * node-postgres, postgres.js, Neon (through its local endpoint), and Bun.sql each run the cap test.
 * A TCP frame relay answers the refused statement the way a transaction-mode pooler does
 * (node-postgres and Neon). `tests/named-pooler-pg.test.ts` runs the real PgBouncer on all four.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/named-adapters-pg.test.ts`.
 */

import { expect, spyOn } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { startFrameProxy, type FrameProxy } from "../packages/harness/src/frame-proxy.js";
import { startNeonLocal } from "../packages/harness/src/neon-local.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";

const gate = await loadPostgresGate();

const COLUMNS = 10;
const names = Array.from({ length: COLUMNS }, (_, index) => `c${String(index)}`);
const wide = table("wide", {
  id: t.text().primaryKey(),
  ...Object.fromEntries(names.map((name) => [name, t.text()])),
});
const app = schema({ casing: "snake", tables: [wide] });

type Statements = {
  readonly mode: string;
  readonly breaker: string;
  readonly routed: { readonly named: number; readonly unnamed: number; readonly fallback: number };
  readonly unnamedBecause: Readonly<Record<string, number>>;
};

type Db = {
  wide: {
    one(query: { where: { id: string }; select?: object }): Promise<Record<string, string> | null>;
  };
  tx<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  statements(): Promise<Statements>;
  close(): Promise<void>;
};

class Count {
  n = "";
}

class Listed {
  name = "";
}

type Adapter = {
  readonly name: string;
  /** Opens a client on `url` with one connection. */
  open(url: string): Promise<{ db: Db; close(): Promise<void> }>;
};

async function connectWith(
  load: () => Promise<{ connect: unknown }>,
  url: string,
  extra: object = {},
): Promise<Db> {
  const { connect } = await load();
  return (await (connect as (url: string, options: object) => unknown)(url, {
    schema: app,
    max: 1,
    prepared: named({ max: 1 }),
    ...extra,
  })) as Db;
}

const ADAPTERS: readonly Adapter[] = [
  {
    name: "pg",
    open: async (url) => {
      const db = await connectWith(() => import("../src/runtime/pg/pg.js"), url);
      return { db, close: () => db.close() };
    },
  },
  {
    name: "postgresjs",
    open: async (url) => {
      const db = await connectWith(() => import("../src/runtime/pg/postgresjs.js"), url);
      return { db, close: () => db.close() };
    },
  },
  {
    name: "neon",
    open: async (url) => {
      const local = startNeonLocal(url);
      const db = await connectWith(() => import("../src/runtime/pg/neon.js"), local.url);
      return {
        db,
        close: async () => {
          await db.close();
          await local.close();
        },
      };
    },
  },
  {
    name: "bun",
    open: async (url) => {
      const db = await connectWith(() => import("../src/runtime/pg/bun.js"), url);
      return { db, close: () => db.close() };
    },
  },
];

/** A database with `wide` and one row, `c<i>` holding `v<i>`. */
async function fresh(): Promise<{ url: string; close(): Promise<void> }> {
  const database = await createIsolatedDatabase();
  const admin = openAdmin(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe(
      `insert into wide (id, ${names.join(", ")}) values ('a', ${names.map((_, i) => `'v${String(i)}'`).join(", ")})`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
  return database;
}

/** Prepared statements of the connection the pool holds. `postgresjs` and `pg` name them there. */
async function prepared(db: Db): Promise<string[]> {
  const rows = await raw(
    db.wide as never,
    Listed,
    "read",
    fragment`select name from pg_prepared_statements order by name`,
  );
  return rows.map((row) => row.name);
}

async function preparedCount(db: Db): Promise<number> {
  const [row] = await raw(
    db.wide as never,
    Count,
    "read",
    fragment`select count(*)::text as n from pg_prepared_statements`,
  );
  return Number(row?.n ?? 0);
}

const SHAPES = 1_000;

for (const adapter of ADAPTERS) {
  postgresTest(
    gate,
    `${adapter.name}: ${String(SHAPES)} distinct shapes name exactly 512, the rest run unnamed for cap, and every value is right`,
    async () => {
      const database = await fresh();
      const client = await adapter.open(database.url);
      try {
        for (let mask = 1; mask <= SHAPES; mask += 1) {
          const picked = names.filter((_, bit) => (mask >> bit) & 1);
          const row = await client.db.wide.one({
            where: { id: "a" },
            select: Object.fromEntries(picked.map((name) => [name, true])),
          });
          expect(row).toEqual(
            Object.fromEntries(picked.map((name) => [name, `v${name.slice(1)}`])),
          );
        }
        const report = await client.db.statements();
        expect(report.mode).toBe("named");
        expect(report.breaker).toBe("closed");
        expect(report.routed).toEqual({ named: 512, unnamed: SHAPES - 512, fallback: 0 });
        expect(report.unnamedBecause).toEqual({ cap: SHAPES - 512 });
        // Bun.sql names on its own client. The others name on the one connection the pool holds.
        if (adapter.name !== "bun") {
          const list = await prepared(client.db);
          expect(list).toHaveLength(512);
          if (adapter.name !== "postgresjs") {
            // `okm_`, ten characters, `_`, the shape's number: far under NAMEDATALEN.
            for (const name of list) expect(name).toMatch(/^okm_[0-9a-z]{10}_\d{1,3}$/);
            expect(new Set(list.map((name) => name.slice(0, 15))).size).toBe(1);
          }
        }
      } finally {
        await client.close();
        await database.close();
      }
    },
    120_000,
  );
}

const REFUSED = {
  "42P05": 'prepared statement "okm_x_0" already exists',
  "26000": 'prepared statement "okm_x_0" does not exist',
} as const;

/** One named call, so the pool holds a warm statement. */
const read = (db: Db, columns: readonly string[] = ["c0"]) =>
  db.wide.one({
    where: { id: "a" },
    select: Object.fromEntries(columns.map((name) => [name, true])),
  });

async function withRelay(
  adapter: Adapter,
  body: (db: Db, relay: FrameProxy) => Promise<void>,
): Promise<void> {
  const database = await fresh();
  const relay = await startFrameProxy(database.url);
  const client = await adapter.open(relay.url);
  try {
    await read(client.db);
    await body(client.db, relay);
  } finally {
    await client.close();
    await relay.close();
    await database.close();
  }
}

// Bun.sql's refusals are in `tests/bunsql-named-policy-pg.test.ts`. postgres.js answers a refused
// name itself, once, before okmodel sees it, so the relay cannot refuse it twice; its real
// refusals are in `tests/named-pooler-pg.test.ts`.
for (const adapter of ADAPTERS.filter((candidate) => ["pg", "neon"].includes(candidate.name))) {
  postgresTest(
    gate,
    `${adapter.name}: 42P05 on a named call runs it unnamed, warns once, and keeps later calls unnamed`,
    async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await withRelay(adapter, async (db, relay) => {
          const printed = warn.mock.calls.length;
          relay.inject("42P05", REFUSED["42P05"]);
          expect(await read(db, ["c1"])).toEqual({ c1: "v1" });
          let report = await db.statements();
          expect(report.breaker).toBe("open");
          expect(report.routed.fallback).toBe(1);
          for (const columns of [["c0"], ["c2"], ["c1", "c3"]]) {
            expect(await read(db, columns)).toEqual(
              Object.fromEntries(columns.map((name) => [name, `v${name.slice(1)}`])),
            );
          }
          report = await db.statements();
          expect(report.unnamedBecause).toEqual({ breaker: 3 });
          const lines = warn.mock.calls.slice(printed).map((call) => String(call[0]));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain("42P05");
          expect(lines[0]).toContain("max_prepared_statements");
        });
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${adapter.name}: 26000 on a named call runs it unnamed, and the second inside a minute turns naming off`,
    async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await withRelay(adapter, async (db, relay) => {
          const printed = warn.mock.calls.length;
          relay.inject("26000", REFUSED["26000"]);
          expect(await read(db)).toEqual({ c0: "v0" });
          expect((await db.statements()).breaker).toBe("closed");
          relay.inject("26000", REFUSED["26000"]);
          expect(await read(db)).toEqual({ c0: "v0" });
          const report = await db.statements();
          expect(report.breaker).toBe("open");
          expect(report.routed.fallback).toBe(2);
          for (let run = 0; run < 3; run += 1) expect(await read(db)).toEqual({ c0: "v0" });
          expect((await db.statements()).unnamedBecause).toEqual({ breaker: 3 });
          const lines = warn.mock.calls.slice(printed).map((call) => String(call[0]));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain("26000");
        });
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a pool without prepared reports mode unnamed and sends no named statement",
  async () => {
    const database = await fresh();
    try {
      for (const adapter of ["pg", "postgresjs", "neon"] as const) {
        const url = database.url;
        const local = adapter === "neon" ? startNeonLocal(url) : undefined;
        const { connect } = await import(`../src/runtime/pg/${adapter}.js`);
        const db = (await (connect as (url: string, options: object) => unknown)(
          local?.url ?? url,
          { schema: app, max: 1 },
        )) as Db;
        try {
          expect(await read(db)).toEqual({ c0: "v0" });
          expect(await preparedCount(db)).toBe(0);
          expect((await db.statements()).mode).toBe("unnamed");
        } finally {
          await db.close();
          await local?.close();
        }
      }
    } finally {
      await database.close();
    }
  },
  60_000,
);
