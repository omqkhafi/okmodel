/**
 * What the change feed writes as a key, on real Postgres.
 *
 * A key that changes leaves the old key behind unless the trigger says so. A
 * key must be one text whatever the writer's session says, and it must reach
 * the handler with every digit.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { From, watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

type Change = {
  readonly op: string;
  readonly key: Readonly<Record<string, unknown>>;
};
type Handle = {
  readonly state: string;
  run(): Promise<void>;
  stop(): Promise<void>;
};
type Sql = ReturnType<typeof openPostgres>;
type TableApi = {
  watch(name: string, options: object, handler: (changes: readonly Change[]) => unknown): Handle;
  find(options?: object): Promise<readonly Record<string, unknown>[]>;
};
type Db = Record<string, TableApi> & { close(): Promise<void> };

const fed = { watch: watch({ notify: false, feed: { keep: "1d" } }) };

/** The stored rows of one table, oldest first, as `op:key` text. */
async function stored(sql: Sql, rel: string): Promise<string[]> {
  const rows = await sql.unsafe(
    `select op, key::text as key from okm_changes where rel = '${rel}' order by seq`,
  );
  return rows.map((row) => `${String(row.op)}:${String(row.key)}`);
}

async function withDb(
  built: { readonly catalog: Catalog },
  run: (db: Db, sql: Sql, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = connect(database.url, {
    schema: built as never,
    max: 4,
  }) as unknown as Db;
  try {
    const plan = planMigration({
      before: catalog([]),
      after: built.catalog,
      schema: "public",
      name: "create",
    });
    for (const step of plan.steps) await sql.unsafe(step.sql);
    await run(db, sql, database.url);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** Reads every pending change of one consumer until none is left. */
async function drain(sub: Handle, seen: string[], want: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && seen.length < want; attempt += 1) {
    await sub.run();
    if (seen.length < want) await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

postgresTest(
  gate,
  "a key change writes a delete for the key that left, and a key another row took is not gone",
  async () => {
    const built = schema({
      casing: "snake",
      tables: [table("products", { id: t.integer().primaryKey(), name: t.text() }, fed)],
    });
    await withDb(built, async (db, sql) => {
      await sql.unsafe(`insert into products (id, name) values (1, 'a'), (5, 'b'), (7, 'c')`);
      await sql.unsafe("truncate okm_changes");

      // One row, one key.
      await sql.unsafe(`update products set id = 2 where id = 7`);
      expect(await stored(sql, "products")).toEqual(['update:{"id": 2}', 'delete:{"id": 7}']);

      // Two rows shift at once: four rows.
      await sql.unsafe("truncate okm_changes");
      await sql.unsafe(`update products set id = id + 100 where id in (1, 5)`);
      expect((await stored(sql, "products")).sort()).toEqual(
        ['delete:{"id": 1}', 'delete:{"id": 5}', 'update:{"id": 101}', 'update:{"id": 105}'].sort(),
      );

      // A key moves onto a key another row of the same statement just left: only the key nobody holds is gone.
      await sql.unsafe("truncate okm_changes");
      await sql.unsafe(`update products set id = id + 100 where id in (101, 105)`);
      await sql.unsafe(`insert into products (id, name) values (10, 'p'), (11, 'q')`);
      await sql.unsafe("truncate okm_changes");
      await sql.unsafe(`update products set id = id - 1 where id in (10, 11)`);
      expect((await stored(sql, "products")).sort()).toEqual(
        ['update:{"id": 9}', 'update:{"id": 10}', 'delete:{"id": 11}'].sort(),
      );

      // A write that keeps the key writes the update only.
      await sql.unsafe("truncate okm_changes");
      await sql.unsafe(`update products set name = 'z' where id = 2`);
      expect(await stored(sql, "products")).toEqual(['update:{"id": 2}']);

      // The consumer sees the same rows, and the old key is a delete it can drop from its index.
      await sql.unsafe("truncate okm_changes");
      const seen: string[] = [];
      const sub = db.products!.watch("index", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) seen.push(`${change.op}:${String(change.key.id)}`);
      });
      await sub.run();
      await sql.unsafe(`update products set id = 50 where id = 2`);
      await drain(sub, seen, 2);
      expect(seen).toEqual(["update:50", "delete:2"]);
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a row that moves to another partition leaves a delete for its old key",
  async () => {
    const events = table(
      "events",
      { id: t.integer(), tenantId: t.integer(), body: t.text() },
      {
        primaryKey: ["id", "tenantId"],
        watch: watch({ notify: false, feed: { keep: "1d" } }),
        partition: partition({ by: "hash", key: "tenantId", modulus: 4 }),
      },
    );
    const built = schema({ casing: "snake", tables: [events] });
    await withDb(built, async (db, sql) => {
      // Find two tenants that hash to different partitions, so the update moves the row.
      await sql.unsafe(
        `insert into events (id, tenant_id, body) select 0, g, 'x' from generate_series(1, 8) g union all select 1, 1, 'x'`,
      );
      const homes = await sql.unsafe(
        `select tenant_id::int as tenant, tableoid::regclass::text as part from events where id = 0 order by tenant_id`,
      );
      const from = homes[0]!;
      const to = homes.find((row) => row.part !== from.part)!;
      expect(to).toBeDefined();
      await sql.unsafe("truncate okm_changes");

      const seen: string[] = [];
      const sub = db.events!.watch("index", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes)
          seen.push(`${change.op}:${String(change.key.id)}/${String(change.key.tenantId)}`);
      });
      await sub.run();
      await sql.unsafe(
        `update events set tenant_id = ${String(to.tenant)} where id = 1 and tenant_id = ${String(from.tenant)}`,
      );
      const moved = await sql.unsafe(
        `select tableoid::regclass::text as part from events where id = 1 and tenant_id = ${String(to.tenant)}`,
      );
      expect(moved[0]?.part).not.toBe(from.part);
      await drain(sub, seen, 2);
      expect(seen.sort()).toEqual(
        [`update:1/${String(to.tenant)}`, `delete:1/${String(from.tenant)}`].sort(),
      );
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "two writers with different TimeZone store one key for one timestamptz",
  async () => {
    const built = schema({
      casing: "snake",
      tables: [table("ticks", { at: t.timestamptz().primaryKey(), n: t.integer() }, fed)],
    });
    await withDb(built, async (_db, sql) => {
      const write = async (zone: string, statement: string): Promise<void> => {
        await sql.begin(async (tx) => {
          await tx.unsafe(`set local time zone '${zone}'`);
          await tx.unsafe(statement);
        });
      };
      await write("UTC", `insert into ticks (at, n) values ('2024-03-10 12:00:00.5+00', 1)`);
      await write("America/New_York", `update ticks set n = 2`);
      await write("Asia/Kolkata", `update ticks set n = 3`);
      await write("Pacific/Kiritimati", `update ticks set n = 4`);
      const keys = await sql.unsafe(`select distinct key::text as key from okm_changes`);
      expect(keys.map((row) => row.key)).toEqual(['{"at": "2024-03-10T12:00:00.500000Z"}']);
      // The key names the instant and its zone: it parses to the row's own value.
      const row = await sql.unsafe(
        `select floor(extract(epoch from t.at) * 1000)::text as ms, c.key ->> 'at' as key from ticks t, okm_changes c limit 1`,
      );
      expect(String(row[0]?.key).endsWith("Z")).toBe(true);
      expect(new Date(String(row[0]?.key)).getTime()).toBe(Number(row[0]?.ms));

      // A key that is not finite prints the same in every session.
      await sql.unsafe("truncate okm_changes");
      await write("Asia/Kolkata", `insert into ticks (at, n) values ('infinity', 9)`);
      expect((await stored(sql, "ticks"))[0]).toBe('insert:{"at": "infinity"}');
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a timestamptz key reaches the handler as an instant: new Date(key) is right under a non-UTC TZ",
  async () => {
    const built = schema({
      casing: "snake",
      tables: [table("ticks", { at: t.timestamptz().primaryKey(), n: t.integer() }, fed)],
    });
    const before = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      await withDb(built, async (db, sql) => {
        await sql.begin(async (tx) => {
          await tx.unsafe(`set local time zone 'America/New_York'`);
          await tx.unsafe(`insert into ticks (at, n) values ('2026-12-09 14:27:50.040501+03', 1)`);
        });
        const got: Change[] = [];
        const sub = db.ticks!.watch("clock", { from: From.start, maxLag: "30s" }, (changes) => {
          got.push(...changes);
        });
        for (let attempt = 0; attempt < 100 && got.length < 1; attempt += 1) {
          await sub.run();
          if (got.length < 1) await new Promise((resolve) => setTimeout(resolve, 30));
        }
        await sub.stop();
        const key = String(got[0]?.key.at);
        expect(key).toBe("2026-12-09T11:27:50.040501Z");
        // Milliseconds are what a Date keeps; the host zone does not move the instant.
        expect(new Date(key).getTime()).toBe(Date.UTC(2026, 11, 9, 11, 27, 50, 40));
        const stored = await sql.unsafe(
          `select floor(extract(epoch from at) * 1000)::text as ms from ticks`,
        );
        expect(new Date(key).getTime()).toBe(Number(stored[0]?.ms));
      });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  },
  30_000,
);

postgresTest(
  gate,
  "a bigint or numeric key above 2^53 reaches the handler exactly, as find returns it",
  async () => {
    const built = schema({
      casing: "snake",
      tables: [
        table("ledger", { id: t.bigint().primaryKey(), note: t.text() }, fed),
        table("wide", { id: t.bigint({ as: "bigint" }).primaryKey() }, fed),
        table("prices", { id: t.numeric(30, 2).primaryKey() }, fed),
        table("small", { id: t.bigint({ as: "number" }).primaryKey() }, fed),
      ],
    });
    await withDb(built, async (db, sql) => {
      await sql.unsafe(`insert into ledger values (9007199254740993, 'a')`);
      await sql.unsafe(`insert into wide values (9223372036854775807)`);
      await sql.unsafe(`insert into prices values (12345678901234567890123.50)`);
      await sql.unsafe(`insert into small values (7)`);
      const first = async (name: string, feed: string): Promise<Change | undefined> => {
        const got: Change[] = [];
        const sub = db[name]!.watch(feed, { from: From.start, maxLag: "30s" }, (changes) => {
          got.push(...changes);
        });
        for (let attempt = 0; attempt < 100 && got.length < 1; attempt += 1) {
          await sub.run();
          if (got.length < 1) await new Promise((resolve) => setTimeout(resolve, 30));
        }
        await sub.stop();
        return got[0];
      };
      for (const name of ["ledger", "wide", "prices", "small"] as const) {
        const change = await first(name, "index");
        const found = await db[name]!.find({ limit: 1 });
        // The key is the primary-key value `find` returns for that row, type and digits.
        expect(change?.key.id).toEqual(found[0]?.id as never);
        expect(typeof change?.key.id).toBe(typeof found[0]?.id);
      }
      expect((await first("ledger", "again"))?.key.id).toBe("9007199254740993");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an option the feed does not know is OKM1120 and names the accepted keys",
  async () => {
    const built = schema({
      casing: "snake",
      tables: [table("products", { id: t.integer().primaryKey() }, fed)],
    });
    await withDb(built, async (db) => {
      const refused = async (run: () => Handle): Promise<OkmError> => {
        let error: unknown;
        try {
          error = await run()
            .run()
            .then(
              () => undefined,
              (caught: unknown) => caught,
            );
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(OkmError);
        return error as OkmError;
      };
      const feedError = await refused(() =>
        db.products!.watch("x", { from: From.start, bogus: 1 }, () => undefined),
      );
      expect(feedError.code).toBe("OKM1120");
      expect(feedError.message).toContain("bogus");
      expect(feedError.fix.summary).toContain(
        "maxLag, throttle, signal, onError, requirePush, where, select, from, transaction, truncate, onResync, ops",
      );
      const plain = await refused(() =>
        (db.products as unknown as { watch(...args: unknown[]): Handle }).watch(
          { maxLag: "5s", transaction: true },
          () => undefined,
        ),
      );
      expect(plain.code).toBe("OKM1120");
      expect(plain.message).toContain("transaction");
      expect(plain.fix.summary).not.toContain("onResync");
    });
  },
  30_000,
);
