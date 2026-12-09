/**
 * Named `watch(name, ...)` on Postgres: per-row handlers, `read()`, and `From`.
 *
 * Every test runs against a real database. A change is written with SQL, so the trigger and the
 * feed are the ones an app has, and a pass is `run()`.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { OkmError } from "../src/contracts/error.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { queryObserver } from "../src/runtime/observe.js";
import type { QueryEvent } from "../src/runtime/observe-types.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { partition } from "../src/dialects/pg/partition.js";
import { From, watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

type Sql = ReturnType<typeof openPostgres>;
type Handle = {
  readonly state: string;
  run(): Promise<void>;
  stop(): Promise<void>;
};
type Api = {
  insert(row: object): Promise<unknown>;
  find(options?: object): Promise<readonly Record<string, unknown>[]>;
  watch(...args: unknown[]): Handle;
};
type Db = Record<string, Api> & {
  for(scope: object): Db;
  close(): Promise<void>;
};

const fed = { watch: watch({ notify: false, feed: { keep: "1d" } }) };

const products = table("products", { id: t.integer().primaryKey(), name: t.text() }, fed);

async function withDb(
  built: { readonly catalog: Catalog },
  run: (db: Db, sql: Sql, queries: QueryEvent[]) => Promise<void>,
  options: object = {},
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const queries: QueryEvent[] = [];
  const db = connect(database.url, {
    schema: built as never,
    max: 12,
    onQuery: queryObserver({ query: (event) => void queries.push(event) }),
    ...options,
  }) as unknown as Db;
  try {
    const plan = planMigration({
      before: catalog([]),
      after: built.catalog,
      schema: "public",
      name: "create",
    });
    for (const step of plan.steps) await sql.unsafe(step.sql);
    await run(db, sql, queries);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Runs passes until `done`. A transaction open anywhere in the cluster holds the horizon back. */
async function settle(sub: Handle | readonly Handle[], done: () => boolean): Promise<void> {
  const subs = Array.isArray(sub) ? (sub as readonly Handle[]) : [sub as Handle];
  for (let attempt = 0; attempt < 200 && !done(); attempt += 1) {
    for (const one of subs) await one.run();
    if (!done()) await sleep(25);
  }
  expect(done()).toBe(true);
}

/** Writes with `statements`, then runs until `log` holds `expected`, and once more to see nothing extra. */
async function step(
  sub: Handle,
  sql: Sql,
  log: string[],
  statements: readonly string[],
  expected: readonly string[],
): Promise<void> {
  log.length = 0;
  for (const statement of statements) await sql.unsafe(statement);
  await settle(sub, () => log.length >= expected.length).catch((error: unknown) => {
    throw new Error(`log ${JSON.stringify(log)}: ${String(error)}`);
  });
  await sub.run();
  expect(log).toEqual([...expected]);
}

async function refusal(run: () => Handle): Promise<OkmError> {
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
}

const cursorOf = async (sql: Sql, name: string): Promise<string> => {
  const rows = await sql.unsafe(
    `select xid::text || '/' || seq::text as c from okm_cursors where name = $1`,
    [name],
  );
  return String(rows[0]?.c ?? "none");
};

const built = schema({ casing: "snake", tables: [products] });

postgresTest(
  gate,
  "each handler key, the classification rules, and the order inside a batch",
  async () => {
    await withDb(built, async (db, sql) => {
      const log: string[] = [];
      const sub = db.products!.watch("all", {
        insert: (row: { id: number; name: string }) => log.push(`insert:${row.id}:${row.name}`),
        update: (row: { id: number; name: string }) => log.push(`update:${row.id}:${row.name}`),
        delete: (key: { id: number }) => log.push(`delete:${key.id}`),
        truncate: () => log.push("truncate"),
      });
      await sub.run();

      // An insert then an update of one key is one insert, with the row as it is now.
      await step(
        sub,
        sql,
        log,
        [
          `insert into products values (1, 'a')`,
          `insert into products values (2, 'b')`,
          `update products set name = 'b2' where id = 2`,
        ],
        ["insert:1:a", "insert:2:b2"],
      );
      // An update alone is an update.
      await step(sub, sql, log, [`update products set name = 'a2' where id = 1`], ["update:1:a2"]);
      // An insert then a delete in one batch gives a delete and nothing else.
      await step(
        sub,
        sql,
        log,
        [`insert into products values (3, 'c')`, `delete from products where id = 3`],
        ["delete:3"],
      );
      // A delete then a re-insert: the key is there now, so it is an insert and not a delete.
      await step(
        sub,
        sql,
        log,
        [`delete from products where id = 1`, `insert into products values (1, 'again')`],
        ["insert:1:again"],
      );
      // The rows come before the deletes, whatever order the statements ran in.
      await step(
        sub,
        sql,
        log,
        [
          `delete from products where id = 2`,
          `insert into products values (4, 'd')`,
          `update products set name = 'a3' where id = 1`,
        ],
        ["insert:4:d", "update:1:a3", "delete:2"],
      );
      // A truncate runs first. Only what comes after it is read.
      await step(
        sub,
        sql,
        log,
        [
          `truncate products`,
          `insert into products values (5, 'e')`,
          `insert into products values (6, 'f')`,
          `delete from products where id = 6`,
        ],
        ["truncate", "insert:5:e", "delete:6"],
      );
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "upsert takes inserts and updates, and only the keys present cost a read",
  async () => {
    await withDb(built, async (db, sql, queries) => {
      const log: string[] = [];
      const upsert = db.products!.watch("up", {
        upsert: (row: { id: number; name: string }) => log.push(`upsert:${row.id}:${row.name}`),
      });
      await upsert.run();
      await step(
        upsert,
        sql,
        log,
        [`insert into products values (1, 'a')`, `update products set name = 'b' where id = 1`],
        ["upsert:1:b"],
      );
      // An upsert-only consumer does not see a delete: it has no handler for it.
      await step(upsert, sql, log, [`delete from products where id = 1`], []);
      await upsert.stop();

      // A delete-only consumer reads the key columns, never the row.
      await sql.unsafe(`insert into products values (7, 'seven'), (8, 'eight'), (9, 'nine')`);
      const seen: string[] = [];
      const gone = db.products!.watch("gone", {
        delete: (key: { id: number }) => seen.push(`delete:${key.id}`),
      });
      await gone.run();
      queries.length = 0;
      await sql.unsafe(`delete from products where id = 7`);
      await settle(gone, () => seen.length >= 1);
      // Deleted then put back in one batch: it is there, so it is not a delete.
      await sql.unsafe(`delete from products where id = 8`);
      await sql.unsafe(`insert into products values (8, 'back')`);
      await sql.unsafe(`delete from products where id = 9`);
      await settle(gone, () => seen.length >= 2);
      await gone.run();
      expect(seen).toEqual(["delete:7", "delete:9"]);
      const reads = queries.filter((event) => event.op === "find");
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(read.text).toContain('"id"');
        expect(read.text).not.toContain('"name"');
      }
      await gone.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a where is membership: a row that leaves it is a delete, and select shapes the row",
  async () => {
    const listed = schema({
      casing: "snake",
      tables: [
        table(
          "items",
          { id: t.integer().primaryKey(), label: t.text(), published: t.boolean() },
          fed,
        ),
      ],
    });
    await withDb(listed, async (db, sql) => {
      const log: string[] = [];
      const sub = db.items!.watch(
        "index",
        { where: { published: true }, select: ["label"] },
        {
          upsert: (row: Record<string, unknown>) => log.push(`upsert:${JSON.stringify(row)}`),
          delete: (key: { id: number }) => log.push(`delete:${key.id}`),
        },
      );
      await sub.run();
      await step(
        sub,
        sql,
        log,
        [`insert into items values (1, 'lamp', true)`],
        // The key columns are read to match the row, and they are not in what the handler gets.
        ['upsert:{"label":"lamp"}'],
      );
      // The row leaves the where: it is not found now, so it is a delete.
      await step(sub, sql, log, [`update items set published = false where id = 1`], ["delete:1"]);
      // It comes back.
      await step(
        sub,
        sql,
        log,
        [`update items set published = true where id = 1`],
        ['upsert:{"label":"lamp"}'],
      );
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "on a scoped client a row it cannot see is a delete",
  async () => {
    const tenanted = schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
      tables: [table("notes", { id: t.integer().primaryKey(), body: t.text() }, fed)],
    });
    await withDb(tenanted, async (db, sql) => {
      const log: string[] = [];
      const sub = db.for({ tenantId: "acme" }).notes!.watch(
        "mine",
        { from: From.start },
        {
          upsert: (row: { id: number; body: string }) => log.push(`upsert:${row.id}:${row.body}`),
          delete: (key: { id: number }) => log.push(`delete:${key.id}`),
        },
      );
      await sub.run();
      // Written for acme, then handed to beta in the same batch: acme's feed has the insert, and its
      // client cannot see the row now.
      await step(
        sub,
        sql,
        log,
        [
          `insert into notes (id, body, tenant_id) values (1, 'x', 'acme')`,
          `insert into notes (id, body, tenant_id) values (2, 'y', 'acme')`,
          `update notes set tenant_id = 'beta' where id = 1`,
        ],
        ["upsert:2:y", "delete:1"],
      );
      await sub.stop();
    });
  },
  60_000,
);

const finds = (queries: readonly QueryEvent[], name: string): number =>
  queries.filter((event) => event.op === "find" && event.table === name).length;

postgresTest(
  gate,
  "read(): 450 keys are three queries, a handler that never reads pays none, and a second read is free",
  async () => {
    await withDb(built, async (db, sql, queries) => {
      const batches: { rows: number; gone: number; truncated: boolean }[] = [];
      let reading = true;
      const sub = db.products!.watch(
        "bulk",
        async (_changes: unknown, ctx: { read: () => Promise<Record<string, unknown>> }) => {
          if (!reading) return;
          const first = (await ctx.read()) as {
            rows: unknown[];
            gone: unknown[];
            truncated: boolean;
          };
          const again = await ctx.read();
          expect(again).toBe(first);
          batches.push({
            rows: first.rows.length,
            gone: first.gone.length,
            truncated: first.truncated,
          });
        },
      );
      await sub.run();
      queries.length = 0;
      await sql.unsafe(`insert into products select g, 'n' || g from generate_series(1, 450) g`);
      await sql.unsafe(`delete from products where id in (7, 300, 449)`);
      await settle(sub, () => batches.length >= 1);
      // 447 rows exist, 3 keys are gone, and 450 keys cost ceil(450 / 200) = 3 reads.
      expect(batches).toEqual([{ rows: 447, gone: 3, truncated: false }]);
      expect(finds(queries, "products")).toBe(3);

      reading = false;
      queries.length = 0;
      await sql.unsafe(`insert into products values (1000, 'x')`);
      await sub.run();
      await sleep(50);
      await sub.run();
      expect(finds(queries, "products")).toBe(0);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "read(): a composite key, a bigint key above 2^53, and a numeric key",
  async () => {
    const events = table(
      "events",
      { id: t.integer(), tenantId: t.integer(), body: t.text() },
      { primaryKey: ["id", "tenantId"], ...fed },
    );
    const ledger = table("ledger", { id: t.bigint().primaryKey(), note: t.text() }, fed);
    const wide = table("wide", { id: t.bigint({ as: "bigint" }).primaryKey() }, fed);
    const prices = table("prices", { id: t.numeric(30, 2).primaryKey(), note: t.text() }, fed);
    const typed = schema({ casing: "snake", tables: [events, ledger, wide, prices] });
    await withDb(typed, async (db, sql) => {
      const seen = new Map<string, { rows: Record<string, unknown>[]; gone: unknown[] }>();
      const open = (name: string): Handle =>
        db[name]!.watch(
          `read-${name}`,
          async (_changes: unknown, ctx: { read: () => Promise<never> }) => {
            const got = (await ctx.read()) as {
              rows: Record<string, unknown>[];
              gone: unknown[];
            };
            seen.set(name, got);
          },
        );
      const subs = ["events", "ledger", "wide", "prices"].map(open);
      for (const sub of subs) await sub.run();
      await sql.unsafe(
        `insert into events (id, tenant_id, body) values (1, 1, 'a'), (1, 2, 'b'), (2, 1, 'c'), (2, 2, 'd')`,
      );
      await sql.unsafe(`delete from events where id = 2 and tenant_id = 1`);
      await sql.unsafe(
        `insert into ledger values (9007199254740993, 'exact'), (9007199254740995, 'two')`,
      );
      await sql.unsafe(`insert into wide values (9223372036854775807), (9007199254740993)`);
      await sql.unsafe(`insert into prices values (12345678901234567890123.50, 'big')`);
      try {
        await settle(subs, () => seen.size === 4);

        const events$ = seen.get("events")!;
        expect(
          events$.rows
            .map((row) => `${String(row.id)}/${String(row.tenantId)}:${String(row.body)}`)
            .sort(),
        ).toEqual(["1/1:a", "1/2:b", "2/2:d"]);
        expect(events$.gone).toEqual([{ id: 2, tenantId: 1 }]);
        // A bigint key above 2^53 is matched digit for digit, as a string by default.
        expect(
          seen
            .get("ledger")!
            .rows.map((row) => `${String(row.id)}:${String(row.note)}`)
            .sort(),
        ).toEqual(["9007199254740993:exact", "9007199254740995:two"]);
        expect(
          seen
            .get("wide")!
            .rows.map((row) => row.id as bigint)
            .sort((left, right) => (left < right ? -1 : 1)),
        ).toEqual([9007199254740993n, 9223372036854775807n]);
        expect(seen.get("prices")!.rows).toEqual([
          { id: "12345678901234567890123.50", note: "big" },
        ]);
        for (const name of ["events", "ledger", "wide", "prices"]) {
          expect(seen.get(name)!.gone.length).toBe(name === "events" ? 1 : 0);
        }
      } finally {
        for (const sub of subs) await sub.stop();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "read(): a truncate then an insert reads only what comes after the truncate",
  async () => {
    await withDb(built, async (db, sql) => {
      type Got = {
        rows: { id: number; name: string }[];
        gone: { id: number }[];
        truncated: boolean;
      };
      let got: Got | undefined;
      let ops = "";
      const sub = db.products!.watch(
        "cut",
        async (
          changes: readonly { op: string }[],
          ctx: { read: (options?: object) => Promise<Got> },
        ) => {
          ops = changes.map((change) => change.op).join(",");
          got = await ctx.read();
          // `{ select }` overrides select for this call: the key is kept to match the row, then taken off.
          const narrow = await ctx.read({ select: ["name"] });
          expect(narrow.rows.map((row) => Object.keys(row).join())).toEqual(
            got.rows.map(() => "name"),
          );
        },
      );
      await sub.run();
      await sql.unsafe(`insert into products values (1, 'a'), (2, 'b')`);
      await sql.unsafe(`truncate products`);
      await sql.unsafe(`insert into products values (3, 'c'), (4, 'd')`);
      await sql.unsafe(`delete from products where id = 4`);
      await settle(sub, () => got !== undefined);
      expect(ops).toBe("insert,insert,truncate,insert,insert,delete");
      expect(got).toEqual({
        rows: [{ id: 3, name: "c" }],
        gone: [{ id: 4 }],
        truncated: true,
      });
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "ops filters what the function sees while the cursor moves over everything",
  async () => {
    await withDb(built, async (db, sql) => {
      const seen: string[] = [];
      const sub = db.products!.watch(
        "only-deletes",
        { ops: ["delete"] },
        (changes: readonly { op: string }[]) => {
          for (const change of changes) seen.push(change.op);
        },
      );
      await sub.run();
      const before = await cursorOf(sql, "only-deletes");
      await sql.unsafe(`insert into products values (1, 'a'), (2, 'b')`);
      await sql.unsafe(`delete from products where id = 1`);
      await settle(sub, () => seen.length >= 1);
      expect(seen).toEqual(["delete"]);
      expect(await cursorOf(sql, "only-deletes")).not.toBe(before);
      // A batch with nothing the function asked for does not call it, and the cursor still moves.
      const moved = await cursorOf(sql, "only-deletes");
      await sql.unsafe(`insert into products values (3, 'c')`);
      for (
        let attempt = 0;
        attempt < 100 && (await cursorOf(sql, "only-deletes")) === moved;
        attempt += 1
      ) {
        await sub.run();
        await sleep(25);
      }
      expect(seen).toEqual(["delete"]);
      expect(await cursorOf(sql, "only-deletes")).not.toBe(moved);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "transaction: true gives read() and the handler one transaction, and a throw rolls both back",
  async () => {
    const audited = schema({
      casing: "snake",
      tables: [products, table("audit", { id: t.identity(), note: t.text() })],
    });
    await withDb(audited, async (db, sql) => {
      await sql.unsafe(`insert into products values (1, 'a')`);
      let fail = true;
      const inside: string[] = [];
      const sub = db.products!.watch(
        "tx",
        { transaction: true },
        async (
          _changes: unknown,
          ctx: {
            read: () => Promise<{ rows: { name: string }[] }>;
            tx: {
              products: { update(options: object): Promise<unknown> };
              audit: { insert(row: object): Promise<unknown> };
            };
          },
        ) => {
          await ctx.tx.products.update({ where: { id: 1 }, set: { name: "inside" } });
          // The read goes through the same transaction: it sees the write that is not committed.
          inside.push(...(await ctx.read()).rows.map((row) => row.name));
          await ctx.tx.audit.insert({ note: "seen" });
          if (fail) throw new Error("roll back");
        },
      );
      await sub.run();
      const before = await cursorOf(sql, "tx");
      await sql.unsafe(`update products set name = 'b' where id = 1`);
      for (let attempt = 0; attempt < 100 && inside.length === 0; attempt += 1) {
        await sub.run();
        await sleep(25);
      }
      expect(inside[0]).toBe("inside");
      // The handler threw: its writes and the cursor rolled back together.
      expect((await sql.unsafe(`select name from products`))[0]?.name).toBe("b");
      expect((await sql.unsafe(`select count(*)::int as n from audit`))[0]?.n).toBe(0);
      expect(await cursorOf(sql, "tx")).toBe(before);
      fail = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await sub.run();
        if ((await sql.unsafe(`select count(*)::int as n from audit`))[0]?.n === 1) break;
        await sleep(25);
      }
      expect((await sql.unsafe(`select name from products`))[0]?.name).toBe("inside");
      expect(await cursorOf(sql, "tx")).not.toBe(before);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a row handler gets { tx } in transaction mode",
  async () => {
    const audited = schema({
      casing: "snake",
      tables: [products, table("audit", { id: t.identity(), note: t.text() })],
    });
    await withDb(audited, async (db, sql) => {
      const sub = db.products!.watch(
        "rows-tx",
        { transaction: true },
        {
          insert: async (
            row: { id: number },
            ctx: { tx: { audit: { insert(row: object): Promise<unknown> } } },
          ) => {
            await ctx.tx.audit.insert({ note: `row ${String(row.id)}` });
          },
        },
      );
      await sub.run();
      await sql.unsafe(`insert into products values (5, 'e')`);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await sub.run();
        if ((await sql.unsafe(`select count(*)::int as n from audit`))[0]?.n === 1) break;
        await sleep(25);
      }
      expect((await sql.unsafe(`select note from audit`))[0]?.note).toBe("row 5");
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "From.now is the default: a new consumer gets nothing from before, and the cursor exists after a pass that read nothing",
  async () => {
    await withDb(built, async (db, sql) => {
      await sql.unsafe(`insert into products values (1, 'old')`);
      const log: string[] = [];
      const sub = db.products!.watch("later", {
        insert: (row: { id: number }) => log.push(`insert:${row.id}`),
      });
      await sub.run();
      // The first pass read nothing, and it still wrote the cursor, at (the oldest open transaction, 0).
      const rows = await sql.unsafe(
        `select (xid = pg_snapshot_xmin(pg_current_snapshot())) or (xid < pg_snapshot_xmin(pg_current_snapshot())) as ok, seq::text as seq
         from okm_cursors where name = 'later'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.ok).toBe(true);
      expect(rows[0]?.seq).toBe("0");
      expect(log).toEqual([]);
      // A change between the first pass and the second is delivered.
      await step(sub, sql, log, [`insert into products values (2, 'new')`], ["insert:2"]);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "From.start delivers everything the feed retains, and a pruned floor is not a resync for a new consumer",
  async () => {
    const brief = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey(), name: t.text() },
          { watch: watch({ notify: false, feed: { keep: "1s" } }) },
        ),
      ],
    });
    await withDb(brief, async (db, sql) => {
      await sql.unsafe(`insert into products values (1, 'a'), (2, 'b')`);
      const log: string[] = [];
      const first = db.products!.watch(
        "one",
        { from: From.start },
        {
          insert: (row: { id: number }) => log.push(`one:${row.id}`),
        },
      );
      await settle(first, () => log.length >= 2);
      expect(log.sort()).toEqual(["one:1", "one:2"]);
      await first.stop();
      // Retention drops those rows, which writes a floor. A new consumer from the start is not behind it.
      await sleep(1_200);
      const prune = db.products!.watch("prune", { from: From.start }, () => undefined);
      await prune.run();
      await prune.stop();
      expect((await sql.unsafe(`select count(*)::int as n from okm_feed_floor`))[0]?.n).toBe(1);
      await sql.unsafe(`insert into products values (3, 'c')`);
      const late: string[] = [];
      const fresh = db.products!.watch(
        "fresh",
        { from: From.start },
        {
          insert: (row: { id: number }) => late.push(`fresh:${row.id}`),
        },
      );
      await settle(fresh, () => late.length >= 1);
      expect(late).toEqual(["fresh:3"]);
      await fresh.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "From.snapshot reads a table larger than a page while a writer commits, and the mirror equals the table",
  async () => {
    await withDb(built, async (db, sql, queries) => {
      await sql.unsafe(`insert into products select g, 'n' || g from generate_series(1, 1300) g`);
      await sql.unsafe(`truncate okm_changes`);
      const mirror = new Map<number, string>();
      let wrote = false;
      const sub = db.products!.watch(
        "snap",
        { from: From.snapshot },
        {
          upsert: async (row: { id: number; name: string }) => {
            mirror.set(row.id, row.name);
            if (wrote) return;
            wrote = true;
            // A writer commits in the middle of the scan: an update, an insert, and a delete.
            await sql.unsafe(`update products set name = 'changed' where id = 5`);
            await sql.unsafe(`insert into products values (2000, 'late')`);
            await sql.unsafe(`delete from products where id = 1100`);
          },
          delete: (key: { id: number }) => void mirror.delete(key.id),
        },
      );
      await sub.run();
      expect(wrote).toBe(true);
      // More than one page: 1300 keys at 500 a page.
      expect(finds(queries, "products")).toBeGreaterThanOrEqual(3 + 7);
      const table$ = new Map(
        (await sql.unsafe(`select id, name from products`)).map((row) => [
          row.id as number,
          row.name as string,
        ]),
      );
      await settle(
        sub,
        () =>
          mirror.size === table$.size && [...table$].every(([id, name]) => mirror.get(id) === name),
      );
      expect(mirror.get(5)).toBe("changed");
      expect(mirror.has(1100)).toBe(false);
      expect(mirror.get(2000)).toBe("late");
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "From.snapshot applies where, with a function, and a consumer that has a cursor does not scan again",
  async () => {
    const listed = schema({
      casing: "snake",
      tables: [
        table(
          "items",
          { id: t.integer().primaryKey(), label: t.text(), published: t.boolean() },
          fed,
        ),
      ],
    });
    await withDb(listed, async (db, sql) => {
      await sql.unsafe(
        `insert into items select g, 'l' || g, g % 2 = 0 from generate_series(1, 600) g`,
      );
      const ids = new Set<number>();
      const sub = db.items!.watch(
        "pub",
        { from: From.snapshot, where: { published: true } },
        async (_changes: unknown, ctx: { read: () => Promise<{ rows: { id: number }[] }> }) => {
          for (const row of (await ctx.read()).rows) ids.add(row.id);
        },
      );
      await sub.run();
      expect(ids.size).toBe(300);
      expect([...ids].every((id) => id % 2 === 0)).toBe(true);
      await sub.stop();

      // The same name again has a cursor: `From.snapshot` is for a consumer with none.
      const again: number[] = [];
      const next = db.items!.watch(
        "pub",
        { from: From.snapshot },
        {
          upsert: (row: { id: number }) => again.push(row.id),
        },
      );
      await next.run();
      expect(again).toEqual([]);
      await next.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a snapshot that fails starts over on the next run, because the cursor is written when it finishes",
  async () => {
    await withDb(built, async (db, sql) => {
      await sql.unsafe(`insert into products select g, 'n' || g from generate_series(1, 700) g`);
      const mirror = new Set<number>();
      const errors: unknown[] = [];
      let calls = 0;
      const sub = db.products!.watch(
        "flaky",
        { from: From.snapshot, onError: (e: unknown) => errors.push(e) },
        {
          upsert: (row: { id: number }) => {
            calls += 1;
            if (calls === 650) throw new Error("fail mid-scan");
            mirror.add(row.id);
          },
        },
      );
      await sub.run();
      expect(errors).toHaveLength(1);
      expect(await cursorOf(sql, "flaky")).toBe("none");
      await sub.run();
      expect(mirror.size).toBe(700);
      expect(await cursorOf(sql, "flaky")).not.toBe("none");
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "at least once: a handler that throws retries the whole batch, and the cursor did not move",
  async () => {
    await withDb(built, async (db, sql) => {
      const seen: string[] = [];
      const errors: unknown[] = [];
      let fail = true;
      const sub = db.products!.watch(
        "retry",
        { onError: (e: unknown) => errors.push(e) },
        {
          insert: (row: { id: number }) => {
            seen.push(`insert:${row.id}`);
            if (fail) {
              fail = false;
              throw new Error("once");
            }
          },
        },
      );
      await sub.run();
      const before = await cursorOf(sql, "retry");
      await sql.unsafe(`insert into products values (1, 'a'), (2, 'b')`);
      for (let attempt = 0; attempt < 100 && errors.length === 0; attempt += 1) {
        await sub.run();
        await sleep(25);
      }
      expect(errors).toHaveLength(1);
      expect(await cursorOf(sql, "retry")).toBe(before);
      await settle(sub, () => seen.length >= 3);
      // The first key threw, so the whole batch came again: 1, then 1 and 2.
      expect(seen).toEqual(["insert:1", "insert:1", "insert:2"]);
      expect(await cursorOf(sql, "retry")).not.toBe(before);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "close() waits for a handler that is running and then ends the subscription",
  async () => {
    await withDb(built, async (db, sql) => {
      let release: () => void = () => undefined;
      const gate$ = new Promise<void>((resolve) => {
        release = resolve;
      });
      const log: string[] = [];
      let entered = false;
      const sub = db.products!.watch("closing", {
        insert: async (row: { id: number }) => {
          entered = true;
          await gate$;
          log.push(`done:${row.id}`);
        },
      });
      await sub.run();
      await sql.unsafe(`insert into products values (1, 'a')`);
      const running = (async () => {
        for (let attempt = 0; attempt < 100 && !entered; attempt += 1) {
          await sub.run();
          await sleep(25);
        }
      })();
      for (let attempt = 0; attempt < 200 && !entered; attempt += 1) await sleep(10);
      expect(entered).toBe(true);
      let closed = false;
      const closing = db.close().then(() => {
        closed = true;
      });
      await sleep(150);
      expect(closed).toBe(false);
      release();
      await closing;
      await running.catch(() => undefined);
      expect(log).toEqual(["done:1"]);
      expect(sub.state).toBe("stopped");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a truncate with no truncate handler stops the subscription, and truncate: false ignores it",
  async () => {
    await withDb(built, async (db, sql) => {
      const log: string[] = [];
      const errors: unknown[] = [];
      const stops = db.products!.watch(
        "stops",
        { onError: (e: unknown) => errors.push(e) },
        {
          insert: (row: { id: number }) => log.push(`stops:${row.id}`),
        },
      );
      const ignores = db.products!.watch(
        "ignores",
        { truncate: false },
        {
          insert: (row: { id: number }) => log.push(`ignores:${row.id}`),
        },
      );
      await stops.run();
      await ignores.run();
      const before = await cursorOf(sql, "stops");
      await sql.unsafe(`truncate products`);
      const ended = await stops.run().then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(ended).toBeInstanceOf(OkmError);
      expect((ended as OkmError).code).toBe("OKM1120");
      expect((ended as OkmError).message).toContain("truncate");
      expect((ended as OkmError).fix?.summary).toContain("truncate: false");
      expect(errors).toEqual([ended]);
      expect(stops.state).toBe("stopped");
      // Nothing was skipped: the cursor is where it was.
      expect(await cursorOf(sql, "stops")).toBe(before);

      await sql.unsafe(`insert into products values (1, 'a')`);
      await settle(ignores, () => log.includes("ignores:1"));
      expect(log.filter((line) => line.startsWith("stops"))).toEqual([]);
      await ignores.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "every refusal is OKM1120 with a fix, including the old { feed } form",
  async () => {
    await withDb(built, async (db) => {
      const api = db.products as unknown as { watch(...args: unknown[]): Handle };
      const nothing = (): undefined => undefined;
      const cases: readonly (readonly [string, unknown[], string, string])[] = [
        [
          "the old feed form",
          [{ feed: "search" }, nothing],
          "feed",
          'Pass the name first: watch("search"',
        ],
        [
          "the old feed form with options",
          [{ feed: "x", maxLag: "30s" }, nothing],
          "feed",
          "Pass the name first",
        ],
        [
          "an option in the handler position",
          ["n", { where: { id: 1 } }],
          "where",
          "Options go in the middle",
        ],
        [
          "transaction in the handler position",
          ["n", { transaction: true }],
          "transaction",
          "Options go in the middle",
        ],
        ["a string for from", ["n", { from: "now" }, nothing], "from", "From.snapshot"],
        ["an empty ops", ["n", { ops: [] }, nothing], "ops", "ops"],
        ["an unknown op", ["n", { ops: ["bogus"] }, nothing], "ops", "ops"],
        [
          "ops with handlers",
          ["n", { ops: ["insert"] }, { insert: nothing }],
          "ops",
          "handler keys",
        ],
        ["an empty name", ["", nothing], "name", "name"],
        ["a name over 63 bytes", ["x".repeat(64), nothing], "name", "name"],
        ["no handler at all", ["n"], "handler", "handler"],
        ["an empty handler object", ["n", {}], "handler", "Pass one of"],
        ["an unknown handler key", ["n", { insrt: nothing }], "insrt", "insert"],
        ["a handler that is not a function", ["n", { insert: 1 }], "insert", "function"],
        ["upsert with insert", ["n", { upsert: nothing, insert: nothing }], "upsert", "insert"],
        ["upsert with update", ["n", { upsert: nothing, update: nothing }], "upsert", "update"],
        [
          "a truncate handler and truncate: false",
          ["n", { truncate: false }, { truncate: nothing }],
          "truncate",
          "truncate: false",
        ],
        ["truncate: true", ["n", { truncate: true }, nothing], "truncate", "false"],
        ["an unknown option", ["n", { bogus: 1 }, nothing], "bogus", "Accepted options"],
        ["a select that is not a list", ["n", { select: "id" }, nothing], "select", "list"],
        [
          "a transaction that is not a boolean",
          ["n", { transaction: "yes" }, nothing],
          "transaction",
          "true or false",
        ],
      ];
      for (const [label, args, message, fix] of cases) {
        const error = await refusal(() => api.watch(...args));
        expect([label, error.code]).toEqual([label, "OKM1120"]);
        expect([label, error.message.includes(message)]).toEqual([label, true]);
        expect([label, (error.fix?.summary ?? "").includes(fix)]).toEqual([label, true]);
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "MERGE, COPY, ON CONFLICT DO UPDATE and a cross-partition UPDATE all reach the feed",
  async () => {
    const events = table(
      "events",
      { id: t.integer(), tenantId: t.integer(), body: t.text() },
      {
        primaryKey: ["id", "tenantId"],
        ...fed,
        partition: partition({ by: "hash", key: "tenantId", modulus: 4 }),
      },
    );
    const wide = schema({
      casing: "snake",
      tables: [
        table("m", { id: t.integer().primaryKey(), n: t.integer() }, fed),
        table("src", { id: t.integer().primaryKey(), n: t.integer() }),
        events,
      ],
    });
    await withDb(wide, async (_db, sql) => {
      const took = async (statement: string, rel: string): Promise<string[]> => {
        await sql.unsafe(`truncate okm_changes`);
        await sql.unsafe(statement);
        const rows = await sql.unsafe(
          `select op, key::text as key from okm_changes where rel = $1 order by seq`,
          [rel],
        );
        return rows.map((row) => `${String(row.op)}:${String(row.key)}`).sort();
      };
      await sql.unsafe(`insert into m values (1, 1), (2, 2), (3, 3)`);
      await sql.unsafe(`insert into src values (2, 20), (3, 30), (4, 40), (5, 50)`);

      // MERGE fires the statement triggers once per action: an update, a delete, and inserts.
      expect(
        await took(
          `merge into m using src on m.id = src.id
           when matched and src.id = 3 then delete
           when matched then update set n = src.n
           when not matched then insert values (src.id, src.n)`,
          "m",
        ),
      ).toEqual(['delete:{"id": 3}', 'insert:{"id": 4}', 'insert:{"id": 5}', 'update:{"id": 2}']);
      // A MERGE update that moves the key writes the new key as an update and the old key as a delete.
      expect(
        await took(
          `merge into m using (values (1)) as s(id) on m.id = s.id when matched then update set id = 100`,
          "m",
        ),
      ).toEqual(['delete:{"id": 1}', 'update:{"id": 100}']);

      // ON CONFLICT DO UPDATE: the key that conflicted is an update, the new key an insert, DO NOTHING nothing.
      expect(
        await took(
          `insert into m values (2, 99), (7, 7) on conflict (id) do update set n = excluded.n`,
          "m",
        ),
      ).toEqual(['insert:{"id": 7}', 'update:{"id": 2}']);
      expect(await took(`insert into m values (2, 1) on conflict (id) do nothing`, "m")).toEqual(
        [],
      );

      // COPY writes inserts.
      expect(
        await took(`copy m (id, n) from program 'printf "20\\t200\\n21\\t210\\n"'`, "m"),
      ).toEqual(['insert:{"id": 20}', 'insert:{"id": 21}']);

      // A cross-partition UPDATE moves the row: the new key is an update, the old key a delete.
      await sql.unsafe(
        `insert into events (id, tenant_id, body) select 0, g, 'x' from generate_series(1, 8) g union all select 1, 1, 'x'`,
      );
      const homes = await sql.unsafe(
        `select tenant_id::int as tenant, tableoid::regclass::text as part from events where id = 0 order by tenant_id`,
      );
      const from = homes[0]!;
      const to = homes.find((row) => row.part !== from.part)!;
      expect(
        await took(
          `update events set tenant_id = ${String(to.tenant)} where id = 1 and tenant_id = ${String(from.tenant)}`,
          "events",
        ),
      ).toEqual(
        [
          `delete:{"id": 1, "tenantId": ${String(from.tenant)}}`,
          `update:{"id": 1, "tenantId": ${String(to.tenant)}}`,
        ].sort(),
      );
    });
  },
  60_000,
);

postgresTest(
  gate,
  "read(): a timestamptz, timestamp, or date key matches its row, and keys a microsecond apart stay two",
  async () => {
    const times = schema({
      casing: "snake",
      tables: [
        table("ticks", { at: t.timestamptz().primaryKey(), n: t.integer() }, fed),
        table("stamps", { at: t.timestamp().primaryKey(), n: t.integer() }, fed),
        table("days", { day: t.date().primaryKey(), n: t.integer() }, fed),
      ],
    });
    await withDb(times, async (db, sql) => {
      type Got = { rows: { n: number }[]; gone: Record<string, unknown>[] };
      const seen = new Map<string, Got>();
      const subs = ["ticks", "stamps", "days"].map((name) =>
        db[name]!.watch(
          `time-${name}`,
          async (_changes: unknown, ctx: { read: () => Promise<Got> }) => {
            seen.set(name, await ctx.read());
          },
        ),
      );
      for (const sub of subs) await sub.run();
      await sql.unsafe(
        `insert into ticks values ('2026-12-09 14:27:50.040501+03', 1), ('2026-12-09 14:27:50.040502+03', 2), ('2026-12-09 14:27:51+03', 3)`,
      );
      await sql.unsafe(`delete from ticks where n = 3`);
      await sql.unsafe(
        `insert into stamps values ('2026-12-09 11:27:50.5', 1), ('2026-12-09 11:27:51', 2)`,
      );
      await sql.unsafe(`delete from stamps where n = 2`);
      await sql.unsafe(`insert into days values ('2026-12-09', 1), ('2026-12-10', 2)`);
      await sql.unsafe(`delete from days where n = 2`);
      await settle(subs, () => seen.size === 3);
      // Two instants a microsecond apart are two rows, and the deleted one is the only one gone.
      expect(
        seen
          .get("ticks")
          ?.rows.map((row) => row.n)
          .sort(),
      ).toEqual([1, 2]);
      expect(seen.get("ticks")?.gone).toHaveLength(1);
      expect(seen.get("stamps")?.rows.map((row) => row.n)).toEqual([1]);
      expect(seen.get("stamps")?.gone).toHaveLength(1);
      expect(seen.get("days")?.rows.map((row) => row.n)).toEqual([1]);
      expect(seen.get("days")?.gone).toHaveLength(1);
      for (const sub of subs) await sub.stop();
    });
  },
  60_000,
);
