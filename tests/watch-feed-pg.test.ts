/**
 * Durable change feed on Postgres.
 *
 * The horizon hides a later commit while an earlier transaction is open.
 * A lease fails over. The cursor commits with `{ tx }`. Retention calls
 * `onResync`. Statement triggers insert once per statement.
 */

import { Resync } from "../src/runtime/watch-from.js";
import { expect } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { OkmError } from "../src/contracts/error.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { watchDoctorText } from "../src/tooling/migrate/doctor-watch.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { partition } from "../src/dialects/pg/partition.js";
import { repoRoot } from "../scripts/root.js";

const gate = await loadPostgresGate();

const products = table(
  "products",
  { id: t.integer().primaryKey() },
  { watch: watch({ feed: { keep: "1d" } }) },
);
const audit = table("audit", { id: t.integer().primaryKey(), note: t.text() });
const app = schema({ casing: "snake", tables: [products, audit] });

type Change = { readonly op: string; readonly key: { readonly id?: unknown } };
type Handle = {
  readonly state: string;
  run(): Promise<void>;
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};
type FeedRows = {
  products: {
    watch(
      name: string,
      options: object,
      handlers: { readonly insert: (row: { readonly id: number }) => unknown },
    ): Handle;
  };
};
type Db = {
  products: {
    insert(row: object): Promise<unknown>;
    find(options?: object): Promise<readonly { readonly id: number }[]>;
    watch(
      name: string,
      options: object,
      handler: (changes: readonly Change[], ctx: { readonly tx: Db }) => unknown,
    ): Handle;
  };
  audit: {
    insert(row: object): Promise<unknown>;
    find(options?: object): Promise<readonly { readonly id: number }[]>;
  };
  for(input: { tenantId: string }): Db;
  close(): Promise<void>;
};

postgresTest(gate, "proof:watch.feed", async () => {
  await withFeed(app, async (db, url, sql) => {
    const hold = openPostgres(url);
    const seen: number[] = [];
    try {
      await hold.unsafe("begin");
      await hold.unsafe("insert into products (id) values (1)");
      await sql.unsafe("insert into products (id) values (2)");
      const sub = db.products.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes)
          if (typeof change.key.id === "number") seen.push(change.key.id);
      });
      await sub.run();
      expect(seen).toEqual([]);
      await hold.unsafe("commit");
      await sub.run();
      expect(seen).toEqual([1, 2]);
      await sub.stop();
    } finally {
      await hold.end({ timeout: 5 });
    }
  });
});

postgresTest(gate, "a lower xid that commits later is still delivered once", async () => {
  const quiet = schema({
    casing: "snake",
    tables: [
      table(
        "products",
        { id: t.integer().primaryKey() },
        { watch: watch({ notify: false, feed: { keep: "1d" } }) },
      ),
      table("scratch", { id: t.integer().primaryKey() }),
    ],
  });
  await withFeed(quiet, async (db, url) => {
    const early = openPostgres(url);
    const late = openPostgres(url);
    const seen: number[] = [];
    try {
      await early.unsafe("begin");
      await early.unsafe("insert into scratch (id) values (1)");
      await late.unsafe("begin");
      await late.unsafe("insert into products (id) values (1)");
      await early.unsafe("insert into products (id) values (2)");
      await early.unsafe("commit");
      const sub = db.products.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) {
          if (typeof change.key.id === "number") seen.push(change.key.id);
        }
      });
      await sub.run();
      expect(seen).toEqual([2]);
      await late.unsafe("commit");
      await sub.run();
      expect(seen).toEqual([2, 1]);
      await sub.run();
      expect(seen).toEqual([2, 1]);
      await sub.stop();
    } finally {
      await early.end({ timeout: 5 });
      await late.end({ timeout: 5 });
    }
  });
});

postgresTest(
  gate,
  "three writers deliver every committed change once in xid, seq order",
  async () => {
    const quiet = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ notify: false, feed: { keep: "1d" } }) },
        ),
        table("scratch", { id: t.integer().primaryKey() }),
      ],
    });
    await withFeed(quiet, async (db, url, sql) => {
      const writers = [openPostgres(url), openPostgres(url), openPostgres(url)];
      const open = [false, false, false];
      const seen: number[] = [];
      const roll = mulberry32(16);
      try {
        const sub = db.products.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
          for (const change of changes) {
            if (typeof change.key.id === "number") seen.push(change.key.id);
          }
        });
        await sub.run();
        let next = 1;
        for (let step = 0; step < 24; step += 1) {
          const index = Math.floor(roll() * writers.length);
          const writer = writers[index];
          if (writer === undefined) continue;
          if (!open[index]) {
            await writer.unsafe("begin");
            open[index] = true;
            if (roll() < 0.6) {
              await writer.unsafe(`insert into scratch (id) values (${String(next)})`);
            }
          }
          await writer.unsafe(`insert into products (id) values (${String(next)})`);
          next += 1;
          if (index !== 0 && roll() < 0.55) {
            await writer.unsafe("commit");
            open[index] = false;
          }
          if (step % 4 === 3) await sub.run();
        }
        for (let index = 0; index < writers.length; index += 1) {
          if (!open[index]) continue;
          await writers[index]?.unsafe("commit");
          open[index] = false;
        }
        await sub.run();
        const rows = await sql.unsafe(
          `select (key->>'id') as id from okm_changes where op = 'insert' order by okm_changes.xid, okm_changes.seq`,
        );
        const expected = rows.map((row) => Number(row.id));
        expect(seen).toEqual(expected);
        expect(new Set(seen).size).toBe(seen.length);
        await sub.stop();
      } finally {
        for (const writer of writers) {
          await writer.unsafe("rollback").catch(() => undefined);
          await writer.end({ timeout: 5 });
        }
      }
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a slow feed handler does not skip a concurrent write",
  async () => {
    await withFeed(app, async (db) => {
      let release: () => void = () => undefined;
      let blocked = false;
      const seen: number[] = [];
      const sub = db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        async (changes) => {
          for (const change of changes) {
            if (typeof change.key.id === "number") seen.push(change.key.id);
          }
          if (!blocked) {
            blocked = true;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
        },
      );
      await sub.run();
      await db.products.insert({ id: 1 });
      const running = sub.run();
      await waitFor(() => seen.length === 1);
      await db.products.insert({ id: 2 });
      await db.products.insert({ id: 3 });
      release();
      await running;
      await sub.run();
      expect(seen).toEqual([1, 2, 3]);
      await sub.stop();
    });
  },
  20_000,
);

postgresTest(
  gate,
  "two feed names each see every change",
  async () => {
    await withFeed(app, async (db) => {
      const left: number[] = [];
      const right: number[] = [];
      const take = (into: number[]) => (changes: readonly Change[]) => {
        for (const change of changes) {
          if (typeof change.key.id === "number") into.push(change.key.id);
        }
      };
      const a = db.products.watch("search", { from: From.start, maxLag: "30s" }, take(left));
      const b = db.products.watch("cache", { from: From.start, maxLag: "30s" }, take(right));
      await a.run();
      await b.run();
      await db.products.insert({ id: 1 });
      await db.products.insert({ id: 2 });
      await a.run();
      await b.run();
      expect(left).toEqual([1, 2]);
      expect(right).toEqual([1, 2]);
      await a.stop();
      await b.stop();
    });
  },
  20_000,
);

postgresTest(
  gate,
  "the feed cursor commits and rolls back with the handler transaction",
  async () => {
    const quiet = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ notify: false, feed: { keep: "1d" } }) },
        ),
        table("audit", { id: t.integer().primaryKey(), note: t.text() }),
      ],
    });
    await withFeed(quiet, async (db) => {
      let fail = true;
      const seen: number[] = [];
      const sub = db.products.watch(
        "audit",
        { from: From.start, maxLag: "30s", transaction: true },
        async (changes, { tx }) => {
          const id = changes[0]?.key.id;
          if (typeof id !== "number") return;
          seen.push(id);
          await tx.audit.insert({ id, note: "seen" });
          if (fail) throw new Error("rollback the cursor");
        },
      );
      await sub.run();
      await db.products.insert({ id: 7 });
      await sub.run();
      expect(seen).toEqual([7]);
      expect(await db.audit.find({ limit: 10 })).toEqual([]);
      fail = false;
      await sub.run();
      expect(seen).toEqual([7, 7]);
      expect((await db.audit.find({ limit: 10 })).map((row) => row.id)).toEqual([7]);
      await sub.run();
      expect(seen).toEqual([7, 7]);
      await sub.stop();
    });
  },
  20_000,
);

postgresTest(
  gate,
  "feed stop from outside, inside, onError, signal, and await using releases the lease",
  async () => {
    await withFeed(app, async (db, url) => {
      let release: () => void = () => undefined;
      let calls = 0;
      const outside = db.products.watch("out", { from: From.start, maxLag: "30s" }, async () => {
        calls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await outside.run();
      await db.products.insert({ id: 1 });
      const running = outside.run();
      await waitFor(() => calls === 1);
      const stopping = outside.stop();
      await db.products.insert({ id: 2 });
      release();
      await running;
      await stopping;
      await sleep(200);
      expect(calls).toBe(1);
      expect(outside.state).toBe("stopped");
      await expectLeaseFree(url);

      let inside: Handle | undefined;
      let inner = 0;
      inside = db.products.watch("in", { from: From.start, maxLag: "30s" }, async (changes) => {
        inner += 1;
        if (changes.length > 0) await inside?.stop();
      });
      await inside.run();
      await db.products.insert({ id: 3 });
      await inside.run();
      expect(inside.state).toBe("stopped");
      expect(inner).toBe(1);
      await expectLeaseFree(url);

      let broken: Handle | undefined;
      let errors = 0;
      broken = db.products.watch(
        "err",
        {
          from: From.start,
          maxLag: "30s",
          onError() {
            errors += 1;
            void broken?.stop();
          },
        },
        async () => {
          throw new Error("handler failed");
        },
      );
      await broken.run();
      await db.products.insert({ id: 4 });
      await broken.run();
      expect(errors).toBe(1);
      expect(broken.state).toBe("stopped");
      await expectLeaseFree(url);

      const ac = new AbortController();
      let signals = 0;
      const flagged = db.products.watch(
        "sig",
        { from: From.start, maxLag: "1s", signal: ac.signal },
        () => {
          signals += 1;
        },
      );
      await flagged.run();
      const settled = signals;
      await db.products.insert({ id: 5 });
      await flagged.run();
      expect(signals).toBe(settled + 1);
      ac.abort();
      await sleep(50);
      await db.products.insert({ id: 6 });
      await sleep(1_200);
      expect(signals).toBe(settled + 1);
      expect(flagged.state).toBe("stopped");
      await expectLeaseFree(url);

      let disposed = 0;
      let held = 0;
      {
        await using scoped = db.products.watch("use", { from: From.start, maxLag: "30s" }, () => {
          disposed += 1;
        });
        await scoped.run();
        const base = disposed;
        await db.products.insert({ id: 8 });
        await scoped.run();
        expect(disposed).toBe(base + 1);
        held = disposed;
      }
      await db.products.insert({ id: 9 });
      await sleep(200);
      expect(disposed).toBe(held);
      await expectLeaseFree(url);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a stale feed cursor resyncs, and the default error is OKM1935",
  async () => {
    const brief = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ feed: { keep: "1s" } }) },
        ),
      ],
    });
    await withFeed(brief, async (db, _url, sql) => {
      const sub = db.products.watch("search", { from: From.start, maxLag: "30s" }, () => undefined);
      await sub.run();
      await db.products.insert({ id: 1 });
      await sub.run();
      await sub.stop();
      await sleep(1_200);
      const prune = db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        () => undefined,
      );
      await prune.run();
      await prune.stop();
      const left = await sql.unsafe(`select count(*)::text as n from okm_changes`);
      expect(left[0]?.n).toBe("0");
      await sql.unsafe(`update okm_cursors set xid = '0', seq = 0 where name = 'search'`);
      let info = "";
      const again = db.products.watch(
        "search",
        {
          from: From.start,
          maxLag: "30s",
          onResync(resync: { readonly feed: string; readonly cursor: string }) {
            info = `${resync.feed} ${resync.cursor}`;
          },
        },
        () => undefined,
      );
      await again.run();
      expect(info).toBe("search 0");
      await again.stop();
      await db.products.insert({ id: 2 });
      const after: number[] = [];
      const next = db.products.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) {
          if (typeof change.key.id === "number") after.push(change.key.id);
        }
      });
      await next.run();
      expect(after).toEqual([2]);
      await next.stop();

      const errors: unknown[] = [];
      // A new consumer has no cursor, and `From.start` is not behind anything. A stale one is a cursor at zero.
      await sql.unsafe(
        `insert into okm_cursors (rel, name, xid, seq) values ('products', 'other', '0', 0)`,
      );
      const stale = db.products.watch(
        "other",
        {
          from: From.start,
          maxLag: "30s",
          onError(error: unknown) {
            errors.push(error);
          },
        },
        () => undefined,
      );
      // The subscription ends with the error: `run()` rejects, `onError` hears it once.
      const ended = await stale.run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(ended).toBeInstanceOf(OkmError);
      if (ended instanceof OkmError) expect(ended.code).toBe("OKM1935");
      expect(errors).toEqual([ended]);
      expect(stale.state).toBe("stopped");
      await sleep(300);
      expect(errors.length).toBe(1);
      await stale.stop();
    });
  },
  20_000,
);

postgresTest(
  gate,
  "feed triggers are one insert per statement, including truncate, rollback, tenant, and a partitioned parent",
  async () => {
    await withFeed(app, async (_db, _url, sql) => {
      const superuser = await sql.unsafe(`select current_setting('is_superuser') as s`);
      if (superuser[0]?.s === "on")
        await sql.unsafe(`select set_config('track_functions', 'all', false)`);
      await sql.unsafe(`insert into products (id) select g from generate_series(1, 10000) g`);
      await sql.unsafe(`update products set id = id where id <= 10000`);
      await sql.unsafe(`delete from products where id <= 10000`);
      const counts = await sql.unsafe(
        `select op, count(*)::text as n, count(distinct xid)::text as xids
         from okm_changes group by op order by op`,
      );
      expect(counts.map((row) => `${String(row.op)} ${String(row.n)} ${String(row.xids)}`)).toEqual(
        ["delete 10000 1", "insert 10000 1", "update 10000 1"],
      );
      if (superuser[0]?.s === "on") {
        await sql.unsafe(`select pg_stat_force_next_flush()`);
        const calls = await sql.unsafe(
          `select sum(calls)::text as calls from pg_stat_user_functions where funcname like 'okm_watch_%'`,
        );
        expect(Number(calls[0]?.calls)).toBe(3);
      }
      const mark = await sql.unsafe(`select coalesce(max(seq), 0)::text as seq from okm_changes`);
      await sql.unsafe("begin");
      await sql.unsafe(`insert into products (id) values (42)`);
      await sql.unsafe("rollback");
      const afterRollback = await sql.unsafe(
        `select count(*)::text as n from okm_changes where seq > $1::bigint`,
        [mark[0]?.seq ?? "0"],
      );
      expect(afterRollback[0]?.n).toBe("0");
      await sql.unsafe("truncate products");
      const truncated = await sql.unsafe(
        `select op, key::text as key from okm_changes where op = 'truncate'`,
      );
      expect(truncated.map((row) => `${String(row.op)} ${String(row.key)}`)).toEqual([
        "truncate {}",
      ]);
    });

    const tenanted = schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ feed: { keep: "1d" } }) },
        ),
      ],
    });
    await withFeed(tenanted, async (db) => {
      await db.for({ tenantId: "acme" }).products.insert({ id: 1 });
      await db.for({ tenantId: "beta" }).products.insert({ id: 2 });
      const seen: string[] = [];
      const sub = db
        .for({ tenantId: "acme" })
        .products.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
          for (const change of changes) seen.push(`${change.op}:${shownId(change.key.id)}`);
        });
      await sub.run();
      expect(seen).toEqual(["insert:1"]);
      await sub.stop();
    });

    const events = table(
      "events",
      { id: t.integer(), tenantId: t.integer(), body: t.text() },
      {
        primaryKey: ["id", "tenantId"],
        watch: watch({ feed: { keep: "1d" } }),
        partition: partition({ by: "hash", key: "tenantId", modulus: 4 }),
      },
    );
    const partitioned = schema({ casing: "snake", tables: [events] });
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const db = connect(database.url, {
      schema: partitioned,
      max: 4,
    }) as unknown as Db & {
      events: {
        insert(row: object): Promise<unknown>;
        watch(
          name: string,
          options: object,
          handler: (changes: readonly Change[]) => unknown,
        ): Handle;
      };
    };
    try {
      const plan = planMigration({
        before: catalog([]),
        after: partitioned.catalog,
        schema: "public",
        name: "create",
      });
      for (const step of plan.steps) await sql.unsafe(step.sql);
      await sql.unsafe(
        `insert into events (id, tenant_id, body) values (1, 1, 'a'), (2, 2, 'b'), (3, 1, 'c')`,
      );
      const seen: string[] = [];
      const sub = db.events.watch("search", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) seen.push(`${change.op}:${shownId(change.key.id)}`);
      });
      await sub.run();
      expect(seen.filter((item) => item.startsWith("insert:")).sort()).toEqual([
        "insert:1",
        "insert:2",
        "insert:3",
      ]);
      await sql.unsafe("truncate events");
      await sub.run();
      expect(seen).toContain("truncate:");
      await sub.stop();
      const live = await introspectSchema(queryOf(sql), "public", "public");
      const again = planMigration({
        before: live,
        after: partitioned.catalog,
        schema: "public",
        name: "again",
      });
      expect(again.steps.map((step) => step.sql)).toEqual([]);
      await db.close();
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "feed and notify write overhead against no trigger",
  async () => {
    const plain = schema({
      casing: "snake",
      tables: [table("products", { id: t.integer().primaryKey() })],
    });
    const wake = schema({
      casing: "snake",
      tables: [table("products", { id: t.integer().primaryKey() }, { watch: watch() })],
    });
    const fed = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ feed: { keep: "1d" } }) },
        ),
      ],
    });
    const samples = 500;
    const none = await timedInserts(plain, samples);
    const notified = await timedInserts(wake, samples);
    const stored = await timedInserts(fed, samples);
    const line = `feed overhead sample ${String(samples)} single-row inserts: none ${String(none)}ms, notify ${String(notified)}ms, feed ${String(stored)}ms`;
    console.info(line);
    appendFileSync("/tmp/feed-overhead.txt", `${line}\n`);
  },
  60_000,
);

postgresTest(
  gate,
  "doctor reports a healthy feed, a lagging feed, and a held horizon",
  async () => {
    await withFeed(app, async (db, url, sql) => {
      await db.products.insert({ id: 1 });
      const sub = db.products.watch("search", { from: From.start, maxLag: "30s" }, () => undefined);
      await sub.run();
      await sub.stop();
      const healthy = await watchDoctorText(url);
      expect(healthy).toContain("feed products/search: cursor ");
      expect(healthy).toContain("lag 0s.");
      expect(healthy).toContain("feed horizon: no open transaction holds the snapshot.");
      await db.products.insert({ id: 2 });
      await db.products.insert({ id: 3 });
      await sleep(1_100);
      const lagging = await watchDoctorText(url);
      expect(lagging).toContain("feed products/search:");
      expect(lagging).not.toContain("lag 0s.");
      const hold = openPostgres(url);
      try {
        await hold.unsafe("begin");
        await hold.unsafe("insert into products (id) values (9)");
        const held = await watchDoctorText(url);
        expect(held).toContain("feed horizon: oldest open transaction is pid ");
        await hold.unsafe("rollback");
      } finally {
        await hold.end({ timeout: 5 });
      }
      await sql.unsafe(`delete from okm_cursors`);
      const empty = await watchDoctorText(url);
      expect(empty).toContain("feed: no consumers.");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "behind a transaction pooler, transaction: true delivers and moves the cursor once",
  async () => {
    await withFeed(app, async (db, url, sql) => {
      const pooled = await bouncer("transaction", url);
      const client = connect(pooled.url, {
        schema: app,
        max: 2,
        listen: url,
      }) as unknown as Db;
      try {
        await db.products.insert({ id: 1 });
        const errors: unknown[] = [];
        let calls = 0;
        const audited = client.products.watch(
          "audit",
          {
            from: From.start,
            maxLag: "30s",
            transaction: true,
            onError(error: unknown) {
              errors.push(error);
            },
          },
          async (changes, { tx }) => {
            calls += 1;
            await tx.audit.insert({ id: 7, note: String(changes.length) });
          },
        );
        for (let attempt = 0; attempt < 100 && calls === 0; attempt += 1) {
          await audited.run();
          if (calls === 0) await sleep(30);
        }
        await audited.run();
        expect(errors).toEqual([]);
        expect(calls).toBe(1);
        expect((await db.audit.find({ limit: 10 })).map((row) => row.id)).toEqual([7]);
        const cursor = await sql.unsafe(`select seq::int as seq from okm_cursors`);
        expect(cursor[0]?.seq).toBe(1);
        await audited.stop();
      } finally {
        await client.close();
        await pooled.close();
      }
    });
  },
  40_000,
);

postgresTest(
  gate,
  "behind a transaction pooler watch polls and names listen, and with listen it pushes",
  async () => {
    await withFeed(app, async (_db, url) => {
      const pooled = await bouncer("transaction", url);
      try {
        const alone = watchState(pooled.url);
        expect(alone.state).toBe("poll");
        expect(alone.warnings).toEqual([
          'okmodel: watch is polling (the delivery self-test received nothing). Pass connect({ listen: "<session URL>" }).',
        ]);
        expect(watchState(pooled.url, url)).toEqual({ state: "push", warnings: [] });
        expect(await watchDoctorText(pooled.url)).toContain("Set `listen` to a session URL.");
      } finally {
        await pooled.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "two bouncers started together keep their own name and port",
  async () => {
    await withFeed(app, async (_db, url) => {
      const [first, second] = await Promise.all([
        bouncer("transaction", url),
        bouncer("transaction", url),
      ]);
      try {
        expect(first.url).not.toBe(second.url);
        for (const pooled of [first, second]) {
          const sql = openPostgres(pooled.url);
          try {
            expect((await sql`select 1 as one`)[0]?.one).toBe(1);
          } finally {
            await sql.end({ timeout: 5 });
          }
        }
      } finally {
        await first.close();
        await second.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a killed feed holder hands the lease to the standby in order",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const db = connect(database.url, { schema: app, max: 4 }) as unknown as Db;
    const dir = mkdtempSync(join(tmpdir(), "okm-feed-lease-"));
    const log = join(dir, "seen.log");
    const procs: Bun.Subprocess[] = [];
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await sql.unsafe(statement);
      for (let index = 0; index < 2; index += 1) {
        procs.push(
          Bun.spawn([process.execPath, "tests/feed-lease.worker.ts", database.url, log], {
            cwd: join(import.meta.dir, ".."),
            stdout: "ignore",
            stderr: "pipe",
          }),
        );
      }
      await sleep(800);
      await db.products.insert({ id: 1 });
      await db.products.insert({ id: 2 });
      await db.products.insert({ id: 3 });
      await waitFor(() => readLog(log).some((row) => row.id === "3"), 8_000);
      const active = readLog(log).find((row) => row.id === "1")?.pid;
      const victim = procs.find((proc) => String(proc.pid) === active);
      victim?.kill("SIGKILL");
      await db.products.insert({ id: 4 });
      await db.products.insert({ id: 5 });
      await waitFor(() => readLog(log).some((row) => row.id === "5"), 8_000);
      const ids = readLog(log).map((row) => row.id);
      expect(ids.filter((id, index) => ids.indexOf(id) === index)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
      ]);
      const standby = readLog(log).find((row) => row.id === "5")?.pid;
      expect(standby).not.toBe(active);
      let matched = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const cursor = await sql.unsafe(
          `select xid::text as xid, seq::text as seq from okm_cursors where name = 'search'`,
        );
        const head = await sql.unsafe(
          `select xid::text as xid, seq::text as seq from okm_changes order by okm_changes.xid desc, okm_changes.seq desc limit 1`,
        );
        matched = cursor[0]?.xid === head[0]?.xid && cursor[0]?.seq === head[0]?.seq;
        if (matched && cursor[0]?.xid !== undefined) break;
        await sleep(50);
      }
      expect(matched).toBe(true);
    } finally {
      for (const proc of procs) proc.kill("SIGKILL");
      await db.close();
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "onResync: Resync.restart continues from the floor, and the default error stops the subscription once",
  async () => {
    const brief = schema({
      casing: "snake",
      tables: [
        table(
          "products",
          { id: t.integer().primaryKey() },
          { watch: watch({ notify: false, feed: { keep: "1s" } }) },
        ),
      ],
    });
    await withFeed(brief, async (db, _url, sql) => {
      const first = db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        () => undefined,
      );
      await first.run();
      await db.products.insert({ id: 1 });
      await first.run();
      await first.stop();
      await sleep(1_200);
      const prune = db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        () => undefined,
      );
      await prune.run();
      await prune.stop();
      await sql.unsafe(`update okm_cursors set xid = '0', seq = 0 where name = 'search'`);

      const errors: unknown[] = [];
      let resyncs = 0;
      const seen: number[] = [];
      const restart = db.products.watch(
        "search",
        {
          from: From.start,
          maxLag: "30s",
          onResync: Resync.restart,
          onError(error: unknown) {
            errors.push(error);
          },
        },
        (changes) => {
          resyncs += 1;
          for (const change of changes) {
            if (typeof change.key.id === "number") seen.push(change.key.id);
          }
        },
      );
      await restart.run();
      expect(errors).toEqual([]);
      expect(restart.state).not.toBe("stopped");
      await db.products.insert({ id: 2 });
      for (let attempt = 0; attempt < 100 && seen.length < 1; attempt += 1) {
        await restart.run();
        if (seen.length < 1) await sleep(30);
      }
      expect(seen).toEqual([2]);
      expect(resyncs).toBe(1);
      await restart.stop();

      // Without onResync the subscription ends on the first stale pass and never tries again.
      await sql.unsafe(`update okm_cursors set xid = '0', seq = 0 where name = 'search'`);
      const heard: unknown[] = [];
      const ended = db.products.watch(
        "search",
        {
          from: From.start,
          maxLag: "1s",
          onError(error: unknown) {
            heard.push(error);
          },
        },
        () => undefined,
      );
      const rejected = await ended.run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejected).toBeInstanceOf(OkmError);
      expect((rejected as OkmError).code).toBe("OKM1935");
      expect(heard).toEqual([rejected]);
      expect(ended.state).toBe("stopped");
      await sleep(2_300);
      expect(heard.length).toBe(1);
      await ended.stop();
    });
  },
  30_000,
);

/** A watch in its own process, since the polling warning prints once per process. */
function watchState(...urls: string[]): { state: string; warnings: string[] } {
  const proc = Bun.spawnSync(["bun", "tests/watch-reason.worker.ts", "postgres.js", ...urls], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const out = proc.stdout.toString();
  expect(proc.exitCode, `${out}${proc.stderr.toString()}`).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
    state: string;
    warnings: string[];
  };
}

postgresTest(
  gate,
  "close() leaves a hung row handler, calls no further one, and keeps the cursor",
  async () => {
    await withFeed(app, async (db, _url, sql) => {
      const seen: number[] = [];
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      await sql.unsafe("insert into products (id) values (1), (2)");
      (db as unknown as FeedRows).products.watch(
        "rows",
        { from: From.start },
        {
          insert: async (row) => {
            seen.push(row.id);
            entered();
            await held;
          },
        },
      );
      await waiting;
      const cursor = async () =>
        (await sql.unsafe("select xid::text, seq::text from okm_cursors where name = 'rows'"))[0];
      const before = await cursor();
      const started = performance.now();
      await db.close();
      expect(performance.now() - started).toBeLessThan(9_000);
      release();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(seen).toEqual([1]);
      expect(await cursor()).toEqual(before);
    });
  },
  30_000,
);

async function withFeed(
  built: { readonly catalog: Catalog },
  run: (db: Db, url: string, sql: ReturnType<typeof openPostgres>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = connect(database.url, {
    schema: built as never,
    max: 4,
  }) as unknown as Db;
  try {
    for (const statement of renderCatalog(built.catalog, "public")) await sql.unsafe(statement);
    await run(db, database.url, sql);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

async function timedInserts(
  built: { readonly catalog: Catalog },
  samples: number,
): Promise<number> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(built.catalog, "public")) await sql.unsafe(statement);
    const started = Date.now();
    for (let id = 1; id <= samples; id += 1) {
      await sql.unsafe(`insert into products (id) values (${String(id)})`);
    }
    return Date.now() - started;
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

async function expectLeaseFree(url: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe(
      `select count(*)::text as n from pg_locks l join pg_database d on d.oid = l.database
       where d.datname = current_database() and l.locktype = 'advisory' and l.granted`,
    );
    expect(rows[0]?.n).toBe("0");
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function queryOf(sql: ReturnType<typeof openPostgres>): CatalogQuery {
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

function readLog(path: string): { readonly pid: string; readonly id: string }[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [pid, id] = line.split("\t");
      return { pid: pid ?? "", id: id ?? "" };
    });
}

/**
 * A PgBouncer container on a host port Docker picks, under a name of its own.
 *
 * A fixed name and port collide when two runs of this file share a Docker
 * daemon (a full `bun test` beside a Postgres shard). The URL carries
 * `pgbouncer=true`, which is the pooler signal a free port does not give.
 */
async function bouncer(
  mode: "transaction" | "session",
  upstream: string,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const parsed = new URL(upstream);
  const name = `okm-feed-bouncer-${crypto.randomUUID().slice(0, 8)}`;
  const created = await run([
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "--add-host=host.docker.internal:host-gateway",
    "-p",
    "127.0.0.1::5432",
    "-e",
    `DATABASE_URL=postgres://${parsed.username}:${parsed.password}@host.docker.internal:${parsed.port}${parsed.pathname}`,
    "-e",
    `POOL_MODE=${mode}`,
    "-e",
    "AUTH_TYPE=plain",
    "-e",
    `DB_USER=${parsed.username}`,
    "-e",
    `DB_PASSWORD=${parsed.password}`,
    "-e",
    "IGNORE_STARTUP_PARAMETERS=extra_float_digits,pgbouncer",
    "edoburu/pgbouncer:latest",
  ]);
  if (created.code !== 0) throw new Error(`pgbouncer ${mode} did not start`);
  const port = await hostPort(name);
  const url = `postgres://${parsed.username}:${parsed.password}@127.0.0.1:${String(port)}${parsed.pathname}?pgbouncer=true`;
  const deadline = Date.now() + 15_000;
  let last = "";
  while (Date.now() < deadline) {
    const probe = openPostgres(url);
    try {
      await probe`select 1`;
      await probe.end({ timeout: 5 });
      return {
        url,
        async close() {
          await run(["docker", "rm", "-f", name]);
        },
      };
    } catch (error) {
      last = error instanceof Error ? error.message : "not ready";
      await probe.end({ timeout: 1 }).catch(() => undefined);
      await sleep(200);
    }
  }
  throw new Error(`pgbouncer ${mode} did not accept a connection (${last})`);
}

/** The host port Docker mapped to the container's 5432. */
async function hostPort(name: string): Promise<number> {
  const child = Bun.spawn(["docker", "port", name, "5432/tcp"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(child.stdout).text();
  const port = Number(/:(\d+)\s*$/m.exec(text)?.[1]);
  if (!Number.isInteger(port)) throw new Error(`no host port for ${name}: ${text}`);
  return port;
}

function run(args: string[]): Promise<{ readonly code: number }> {
  return new Promise((resolve) => {
    Bun.spawn(args, {
      stdout: "ignore",
      stderr: "ignore",
      onExit(_proc, code) {
        resolve({ code: code ?? 1 });
      },
    });
  });
}

function shownId(value: unknown): string {
  if (typeof value === "number" || typeof value === "string") return String(value);
  return "";
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(ready: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(20);
  }
}
