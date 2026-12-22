/**
 * The feed lease is a fenced row (decision:feed-lease-is-a-fenced-row).
 *
 * No connection is held for a name, a second client is a standby until the
 * holder leaves, and a holder that lost the row cannot move the cursor.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { feedLease } from "../src/runtime/watch-feed.js";
import { watchDoctorText } from "../src/tooling/migrate/doctor-watch.js";

const gate = await loadPostgresGate();

const products = table(
  "products",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watch({ notify: false, feed: { keep: "1d" } }) },
);
const audit = table("audit", { id: t.integer().primaryKey(), note: t.text() });
const app = schema({ casing: "snake", tables: [products, audit] });

type Client = ReturnType<typeof client>;

function client(url: string, max: number) {
  return connect(url, { schema: app, max });
}

async function withDatabase(
  run: (url: string, sql: ReturnType<typeof openPostgres>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await sql.unsafe(statement);
    await run(database.url, sql);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** Runs passes until `done`: a transaction open elsewhere in the cluster holds the horizon. */
async function settle(sub: { run(): Promise<void> }, done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await sub.run();
    if (done()) return;
    await Bun.sleep(30);
  }
  throw new Error("timed out waiting for the feed");
}

function collect(db: Client, name: string, seen: number[]) {
  return db.products.watch(name, { from: From.start, maxLag: "30s" }, (changes) => {
    for (const change of changes) seen.push(change.key.id as number);
  });
}

postgresTest(gate, "a named watch runs on max: 1 and resumes after stop()", async () => {
  await withDatabase(async (url) => {
    await using db = client(url, 1);
    const index = new Map<number, string>();
    const start = () =>
      db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        {
          upsert: (row) => void index.set(row.id, row.name),
          delete: (key) => void index.delete(key.id as number),
        },
      );
    const first = start();
    await db.products.insert({ id: 1, name: "Lamp" });
    await db.products.insert({ id: 2, name: "Desk" });
    await settle(first, () => index.size === 2);
    await db.products.update({ where: { id: 1 }, set: { name: "Light" } });
    await db.products.delete({ where: { id: 2 } });
    await settle(first, () => index.size === 1 && index.get(1) === "Light");
    await first.stop();
    await db.products.insert({ id: 3, name: "Chair" });
    const second = start();
    await settle(second, () => index.get(3) === "Chair");
    await second.stop();
  });
});

postgresTest(gate, "five named feeds hold no connection", async () => {
  await withDatabase(async (url, sql) => {
    await using db = client(url, 2);
    await db.products.insert({ id: 1, name: "Lamp" });
    const seen: number[] = [];
    const feeds = [];
    for (let at = 0; at < 5; at += 1) {
      const sub = collect(db, `feed-${String(at)}`, seen);
      feeds.push(sub);
      await settle(sub, () => seen.length === at + 1);
    }
    const backends = await sql.unsafe(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and pid <> pg_backend_pid()
         and backend_type = 'client backend'`,
    );
    expect(backends[0]?.n).toBeLessThanOrEqual(2);
    const locks = await sql.unsafe(
      `select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database
       where d.datname = current_database() and l.locktype = 'advisory'`,
    );
    expect(locks[0]?.n).toBe(0);
    // Both pool connections are free: two transactions can be open at once.
    let open = 0;
    const both = async () =>
      db.tx(async () => {
        open += 1;
        for (let wait = 0; wait < 100 && open < 2; wait += 1) await Bun.sleep(10);
        expect(open).toBe(2);
      });
    await Promise.all([both(), both()]);
    for (const sub of feeds) await sub.stop();
  });
});

postgresTest(gate, "a second client is a standby until the holder stops", async () => {
  await withDatabase(async (url, sql) => {
    await using one = client(url, 2);
    await using two = client(url, 2);
    const first: number[] = [];
    const second: number[] = [];
    await one.products.insert({ id: 1, name: "Lamp" });
    const holder = collect(one, "search", first);
    await settle(holder, () => first.length === 1);
    const standby = collect(two, "search", second);
    await one.products.insert({ id: 2, name: "Desk" });
    await standby.run();
    expect(second).toEqual([]);
    await settle(holder, () => first.length === 2);

    const doctor = await watchDoctorText(url);
    expect(doctor).toMatch(
      /feed products\/search: lease holder [0-9a-f]{8}, expires in \d+s, epoch 1\./,
    );

    await holder.stop();
    await one.products.insert({ id: 3, name: "Chair" });
    await settle(standby, () => second.length === 1);
    expect(second).toEqual([3]);
    await standby.stop();
    const rows = await sql.unsafe(`select count(*)::int as n from okm_feed_leases`);
    expect(rows[0]?.n).toBe(0);
  });
});

for (const transaction of [true, false]) {
  postgresTest(
    gate,
    `a holder whose lease was taken cannot move the cursor (transaction: ${String(transaction)})`,
    async () => {
      await withDatabase(async (url, sql) => {
        await using one = client(url, 3);
        await using two = client(url, 3);
        await one.products.insert({ id: 1, name: "Lamp" });
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const errors: unknown[] = [];
        let stalledCalls = 0;
        let takerCalls = 0;
        const options = {
          from: From.start,
          maxLag: "30s",
          onError: (error: unknown) => void errors.push(error),
        } as const;
        const stalled = transaction
          ? one.products.watch("search", { ...options, transaction }, async (_changes, { tx }) => {
              stalledCalls += 1;
              await tx.audit.insert({ id: 1, note: "stalled" });
              entered.resolve();
              await resume.promise;
            })
          : one.products.watch("search", options, async () => {
              stalledCalls += 1;
              entered.resolve();
              await resume.promise;
            });
        const running = stalled.run();
        await entered.promise;
        // Expiry by hand: the holder stalled past its lease.
        await sql.unsafe(`update okm_feed_leases set until = '-infinity'`);
        // The taker's handler fails, so the cursor stays where the holder read it: only the lease
        // can refuse the holder.
        const taker = two.products.watch("search", { from: From.start, maxLag: "30s" }, () => {
          takerCalls += 1;
          throw new Error("taker");
        });
        await settle(taker, () => takerCalls >= 1);
        const cursor = () => sql.unsafe(`select xid::text, seq::text from okm_cursors`);
        const lease = () => sql.unsafe(`select holder::text, epoch::int from okm_feed_leases`);
        const before = [...(await cursor())];
        const taken = [...(await lease())];
        expect(taken[0]?.epoch).toBe(2);
        resume.resolve();
        await running;
        expect(errors).toEqual([]);
        // The refused holder left the cursor and the lease as the taker has them.
        expect([...(await cursor())]).toEqual(before);
        expect([...(await lease())]).toEqual(taken);
        const notes = await sql.unsafe(`select note from audit`);
        expect(notes.length).toBe(0);
        // It is a standby now.
        await stalled.run();
        expect(stalledCalls).toBe(1);
        await stalled.stop();
        await taker.stop();
      });
    },
    30_000,
  );
}

postgresTest(
  gate,
  "a running handler renews the lease, so a standby does not take it",
  async () => {
    await withDatabase(async (url, sql) => {
      await using one = client(url, 3);
      await using two = client(url, 3);
      await one.products.insert({ id: 1, name: "Lamp" });
      const ttl = feedLease.ttlMs;
      feedLease.ttlMs = 900;
      try {
        let taken = 0;
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const holder = one.products.watch(
          "search",
          { from: From.start, maxLag: "30s" },
          async () => {
            entered.resolve();
            await resume.promise;
          },
        );
        const running = holder.run();
        await entered.promise;
        await Bun.sleep(2_000);
        const standby = two.products.watch("search", { from: From.start, maxLag: "30s" }, () => {
          taken += 1;
        });
        await standby.run();
        expect(taken).toBe(0);
        const lease = await sql.unsafe(`select epoch::int from okm_feed_leases`);
        expect(lease[0]?.epoch).toBe(1);
        resume.resolve();
        await running;
        await holder.stop();
        await standby.stop();
      } finally {
        feedLease.ttlMs = ttl;
      }
    });
  },
);

postgresTest(gate, "a pass writes the lease row only to take it or near expiry", async () => {
  await withDatabase(async (url, sql) => {
    await using db = client(url, 2);
    const seen: number[] = [];
    await db.products.insert({ id: 1, name: "Lamp" });
    const sub = collect(db, "search", seen);
    await settle(sub, () => seen.length === 1);
    const row = async (): Promise<{ xmin: string; left: number; epoch: string }> => {
      const rows = await sql.unsafe(
        `select xmin::text as xmin, extract(epoch from (until - clock_timestamp()))::float8 as left,
           epoch::text as epoch from okm_feed_leases`,
      );
      return rows[0] as unknown as { xmin: string; left: number; epoch: string };
    };
    const held = await row();
    for (let pass = 0; pass < 3; pass += 1) await sub.run();
    expect((await row()).xmin).toBe(held.xmin);

    // Two thirds or less left: the next pass renews, and the epoch stays.
    await sql.unsafe(`update okm_feed_leases set until = clock_timestamp() + interval '9 seconds'`);
    const short = await row();
    await sub.run();
    const renewed = await row();
    expect(renewed.xmin).not.toBe(short.xmin);
    expect(renewed.left).toBeGreaterThan(12);
    expect(renewed.epoch).toBe("1");

    // Another holder's expired row is taken over, and the epoch counts it.
    await sql.unsafe(
      `update okm_feed_leases set holder = gen_random_uuid(), until = clock_timestamp() - interval '1 second'`,
    );
    await db.products.insert({ id: 2, name: "Desk" });
    await settle(sub, () => seen.length === 2);
    expect((await row()).epoch).toBe("2");
    await sub.stop();
  });
});
