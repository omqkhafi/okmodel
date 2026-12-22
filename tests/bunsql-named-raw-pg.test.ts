/**
 * Class raw and typed raw on a `named()` Bun.sql pool.
 *
 * The rows are the default pool's rows for every column type, a json parameter stays unnamed, the
 * server is asked about a statement only after it ran once, raw text has its own share of the
 * names, and the rows survive a transaction-mode pooler.
 *
 * `decision:raw-statements-run-named-under-named-on-bun`
 */

import { expect } from "bun:test";

import type { StatementsReport } from "../src/adapters/pg/bunsql-shared.js";
import { fragment, raw, registerRawLock, schema, t, table } from "../src/dialects/pg/index.js";
import { rawStatementKey } from "../src/dialects/pg/raw-key.js";
import { named } from "../src/runtime/pg/named.js";
import { openNamed, type NamedBench } from "../packages/harness/src/bun-named.js";
import { startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const every = table("every", {
  id: t.text().primaryKey(),
  small: t.smallint().nullable(),
  whole: t.integer().nullable(),
  big: t.bigint().nullable(),
  exact: t.numeric().nullable(),
  single: t.real().nullable(),
  wide: t.double().nullable(),
  flag: t.boolean().nullable(),
  bytes: t.bytea().nullable(),
  words: t.text().nullable(),
  short: t.varchar(20).nullable(),
  fixed: t.char(4).nullable(),
  doc: t.json().nullable(),
  docb: t.jsonb().nullable(),
  key: t.uuid().nullable(),
  instant: t.timestamptz().nullable(),
  wall: t.timestamp().nullable(),
  day: t.date().nullable(),
  clock: t.time().nullable(),
  zoned: t.timetz().nullable(),
  span: t.interval().nullable(),
  mood: t.enum("mood", ["open", "closed"]).nullable(),
  addr: t.inet().nullable(),
  net: t.cidr().nullable(),
  mac: t.macaddr().nullable(),
  mac8: t.macaddr8().nullable(),
  spot: t.point().nullable(),
  edge: t.line().nullable(),
  vector: t.tsvector().nullable(),
  during: t.tstzrange().nullable(),
  days: t.daterange().nullable(),
  ints: t.int4range().nullable(),
  longs: t.int8range().nullable(),
  nums: t.numrange().nullable(),
  duringmany: t.tstzmultirange().nullable(),
  daysmany: t.datemultirange().nullable(),
  intsmany: t.int4multirange().nullable(),
  longsmany: t.int8multirange().nullable(),
  numsmany: t.nummultirange().nullable(),
  wholes: t.integer().array().nullable(),
  singles: t.real().array().nullable(),
  wides: t.double().array().nullable(),
  flags: t.boolean().array().nullable(),
  exacts: t.numeric().array().nullable(),
  instants: t.timestamptz().array().nullable(),
  texts: t.text().array().nullable(),
});
const app = schema({ casing: "snake", tables: [every] });
const COLUMNS = app.model.every!.columns.map((column) => column.field);
const LIST = COLUMNS.join(", ");

/** A class with one field per column, in the select order. Each decodes as its column does. */
const Row = class {
  constructor() {
    for (const column of COLUMNS) (this as Record<string, unknown>)[column] = "";
  }
} as new () => Record<string, unknown>;

const FULL = [
  "'full'",
  "-7",
  "-2147483648",
  "9007199254740993",
  "-12345.678900",
  "0.1",
  "1e15",
  "true",
  "'\\x0001feff'",
  "'héllo'",
  "'ab'",
  "'ab'",
  `'{"a": 1}'`,
  `'{"b": [1, null]}'`,
  "'6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f'",
  "'2026-11-03 09:00:53.5+00'",
  "'2026-11-03 09:00:53.000001'",
  "'2026-11-03'",
  "'24:00:00'",
  "'09:00:53.5+05:30'",
  "'1 day 02:00:00'",
  "'closed'",
  "'10.0.0.1'",
  "'10.0.0.0/8'",
  "'08:00:2b:01:02:03'",
  "'08:00:2b:01:02:03:04:05'",
  "'(1.5,2)'",
  "'{1,2,3}'",
  "'a b'",
  "'[2026-01-01 00:00+00,2026-01-02 00:00+00)'",
  "'[2026-01-01,2026-01-02)'",
  "'[1,5)'",
  "'[1,5)'",
  "'[1.5,2.5)'",
  "'{[2026-01-01 00:00+00,2026-01-02 00:00+00)}'",
  "'{[2026-01-01,2026-01-02)}'",
  "'{[1,5)}'",
  "'{[1,5)}'",
  "'{[1.5,2.5)}'",
  "'{1,NULL,-3}'",
  "'{1.5,-0.1,33554432}'",
  "'{0.1,1e300}'",
  "'{t,f}'",
  "'{1.50,NaN}'",
  "'{\"2026-01-01 00:00:00+00\",infinity}'",
  `'{a,"b c",NULL}'`,
];
const EMPTY = ["'none'", ...COLUMNS.slice(1).map(() => "null")];

type Db = {
  every: object;
  statements(): Promise<StatementsReport>;
};

const readAll = (db: object, id: string) =>
  raw(
    (db as Db).every,
    Row,
    "read",
    fragment`select id, small, whole, big, exact, single, wide, flag, bytes, words, short, fixed, doc, docb, key, instant, wall, day, clock, zoned, span, mood, addr, net, mac, mac8, spot, edge, vector, during, days, ints, longs, nums, duringmany, daysmany, intsmany, longsmany, numsmany, wholes, singles, wides, flags, exacts, instants, texts from every where id = ${id}`,
  );
const writeAll = (db: object, id: string) =>
  raw(
    (db as Db).every,
    Row,
    "write",
    fragment`update every set words = words where id = ${id} returning id, small, whole, big, exact, single, wide, flag, bytes, words, short, fixed, doc, docb, key, instant, wall, day, clock, zoned, span, mood, addr, net, mac, mac8, spot, edge, vector, during, days, ints, longs, nums, duringmany, daysmany, intsmany, longsmany, numsmany, wholes, singles, wides, flags, exacts, instants, texts`,
  );

const report = (b: { db: { statements(): Promise<StatementsReport> } }) => b.db.statements();

/** Runs `call` until the named client answers it: a first call and a describe run unnamed. */
async function untilNamed(
  b: { db: { statements(): Promise<StatementsReport> } },
  call: () => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const before = (await report(b)).routed.named;
    await call();
    if ((await report(b)).routed.named > before) return;
    await Bun.sleep(10);
  }
  throw new Error(`never ran named: ${JSON.stringify(await report(b))}`);
}

async function seed(b: NamedBench<typeof app>): Promise<void> {
  await b.admin.unsafe(`set search_path to ${b.schemaName}`);
  for (const values of [FULL, EMPTY]) {
    await b.admin.unsafe(`insert into every (${LIST}) values (${values.join(", ")})`);
  }
}

postgresTest(
  gate,
  "a class raw read and returning write give the default pool's rows for every column type",
  async () => {
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    try {
      await seed(b);
      const plain = b.plain();
      await plain.connected;
      for (const id of ["full", "none"]) {
        const read = await readAll(plain, id);
        const written = await writeAll(plain, id);
        expect(read).toHaveLength(1);
        await untilNamed(b, () => readAll(b.db, id));
        await untilNamed(b, () => writeAll(b.db, id));
        expect(await readAll(b.db, id)).toEqual(read);
        expect(await writeAll(b.db, id)).toEqual(written);
      }
      const after = await report(b);
      expect(after.routed.named).toBeGreaterThanOrEqual(8);
      expect(after.routed.fallback).toBe(0);
      expect(after.unnamedBecause["first-call"]).toBe(2);
    } finally {
      await b.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a raw write with a json parameter, or a domain over one, stays unnamed and stores an object",
  async () => {
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    try {
      await seed(b);
      await b.admin.unsafe(`create domain ${b.schemaName}.jdoc as jsonb`);
      await b.admin.unsafe(
        `create table ${b.schemaName}.docs (id text, body ${b.schemaName}.jdoc)`,
      );
      await b.admin.unsafe(`insert into ${b.schemaName}.docs values ('d', null)`);
      const db = b.db as unknown as Db;
      class Id {
        id = "";
      }
      const body = '{"ticket":1}';
      const writes = [
        () =>
          raw(
            db.every,
            Id,
            "write",
            fragment`update every set docb = ${body} where id = 'full' returning id`,
          ),
        () =>
          raw(
            db.every,
            Id,
            "write",
            fragment`update every set doc = ${body}::json where id = 'full' returning id`,
          ),
        () =>
          raw(
            db.every,
            Id,
            "write",
            fragment`update docs set body = ${body} where id = 'd' returning id`,
          ),
      ];
      for (const write of writes) {
        for (let run = 0; run < 4; run += 1) {
          expect(await write()).toHaveLength(1);
          await Bun.sleep(20);
        }
      }
      const rows = await b.admin.unsafe(
        `select jsonb_typeof(docb) as a, json_typeof(doc) as b, (select jsonb_typeof(body) from ${b.schemaName}.docs) as c from ${b.schemaName}.every where id = 'full'`,
      );
      expect(rows[0]).toMatchObject({ a: "object", b: "object", c: "object" });
      const after = await report(b);
      expect(after.routed.named).toBe(0);
      expect(after.unnamedBecause).toEqual({ "first-call": 3, "parameter-type": 9 });
    } finally {
      await b.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a text whose first call failed is never described, so its second statement never runs",
  async () => {
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    try {
      await seed(b);
      // `fragment` refuses a semicolon, so the hint is given to the pool directly.
      const text = "update every set words = $1 where id = 'full'; delete from every";
      for (let run = 0; run < 3; run += 1) {
        await expect(
          b.pool.execute(text, ["x"], { named: { text, rows: true, write: true } } as never),
        ).rejects.toThrow();
        await Bun.sleep(20);
      }
      const rows = await b.admin.unsafe(`select count(*)::int as n from ${b.schemaName}.every`);
      expect(rows[0]?.n).toBe(2);
      const after = await report(b);
      expect(after.routed.named).toBe(0);
      // Never `describing` or `describe-failed`: the server was not asked about the text.
      expect(after.unnamedBecause).toEqual({ "first-call": 3 });
    } finally {
      await b.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a statement PREPARE refuses stays unnamed as describe-failed",
  async () => {
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    try {
      const text = "explain select $1::text";
      const run = () =>
        b.pool.execute(text, ["x"], { named: { text, rows: true, write: false } } as never);
      for (let index = 0; index < 4; index += 1) {
        await run();
        await Bun.sleep(20);
      }
      expect((await report(b)).unnamedBecause).toEqual({ "first-call": 1, "describe-failed": 3 });
    } finally {
      await b.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "raw text past its 128 names is raw-cap, and a typed key lookup still runs named",
  async () => {
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    try {
      await seed(b);
      for (let index = 0; index < 200; index += 1) {
        const text = `select $1::text as c${String(index)}`;
        const result = await b.pool.execute(text, ["x"], {
          named: { text, rows: true, write: false, params: ["text"] },
        } as never);
        expect(result.rows).toEqual([["x"]]);
      }
      const capped = await report(b);
      expect(capped.routed.named).toBe(128);
      expect(capped.unnamedBecause).toEqual({ "raw-cap": 72 });
      const lookup = b.db as unknown as { every: { one(query: unknown): Promise<unknown> } };
      expect(await lookup.every.one({ where: { id: "full" } })).toMatchObject({ id: "full" });
      expect((await report(b)).routed.named).toBe(129);
    } finally {
      await b.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "typed raw takes its parameter types from the lock: named at once, and a jsonb one unnamed",
  async () => {
    const read = "select whole, flag, single, exact, bytes, instant from every where id = $1";
    const write = "update every set docb = $1 where id = $2 returning id";
    const column = (name: string, pgType: string) => ({ name, pgType, nullable: true });
    const lock = {
      version: 1,
      dialect: "postgres",
      catalogHash: "h",
      statements: {
        [rawStatementKey(read)]: {
          sql: read,
          kind: "read",
          params: [{ pgType: "text" }],
          columns: [
            column("whole", "integer"),
            column("flag", "boolean"),
            column("single", "real"),
            column("exact", "numeric"),
            column("bytes", "bytea"),
            column("instant", "timestamptz"),
          ],
        },
        [rawStatementKey(write)]: {
          sql: write,
          kind: "write",
          params: [{ pgType: "jsonb" }, { pgType: "text" }],
          columns: [column("id", "text")],
        },
      },
    };
    const b = await openNamed(app, { prepared: named({ max: 1 }) });
    const run = raw as unknown as (db: object, sql: string, params: unknown) => Promise<unknown>;
    try {
      registerRawLock(lock);
      await seed(b);
      const plain = b.plain();
      await plain.connected;
      const expected = await run(plain, read, ["full"]);
      expect(await run(b.db, read, ["full"])).toEqual(expected);
      expect((await report(b)).routed.named).toBe(1);
      await run(b.db, write, [{ ticket: 1 }, "full"]);
      const after = await report(b);
      expect(after.routed.named).toBe(1);
      expect(after.unnamedBecause).toEqual({ "parameter-type": 1 });
      const rows = await b.admin.unsafe(
        `select jsonb_typeof(docb) as kind from ${b.schemaName}.every where id = 'full'`,
      );
      expect(rows[0]?.kind).toBe("object");
    } finally {
      registerRawLock(undefined);
      await b.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "behind PgBouncer in transaction mode the raw rows match and are named",
  async () => {
    const pooler = await startPgbouncer("1.22", 200, 65043, primaryUrl());
    try {
      const b = await openNamed(
        app,
        { max: 3, prepared: named({ max: 3 }) },
        {
          fresh: true,
          route(url) {
            const routed = new URL(url);
            routed.port = "65043";
            return routed.toString();
          },
        },
      );
      try {
        await seed(b);
        const first = await readAll(b.db, "full");
        await untilNamed(b, () => readAll(b.db, "full"));
        const rows = await Promise.all(Array.from({ length: 30 }, () => readAll(b.db, "full")));
        for (const row of rows) expect(row).toEqual(first);
        const after = await report(b);
        expect(after.breaker).toBe("closed");
        expect(after.routed.fallback).toBe(0);
      } finally {
        await b.close();
      }
    } finally {
      await pooler.stop();
    }
  },
  120_000,
);
