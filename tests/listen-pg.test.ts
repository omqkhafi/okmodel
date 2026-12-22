/**
 * `listen(db, channel, handler)` on real Postgres.
 *
 * A channel is a LISTEN/NOTIFY name. It needs no table, no `watch()` declaration,
 * and no schema member. NOTIFY is a hint: the handler takes no payload and runs at
 * start, after each committed wake, and at least every `every`.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

/** Every driver that owns a listen socket. The same call runs on each. */
const DRIVERS: readonly (readonly [string, typeof connect])[] = [
  ["postgres.js", connect],
  ["pg", connectPg],
  ["bun", connectBun as unknown as typeof connect],
];

/** A schema with no `watch()` anywhere. A channel does not need one. */
const plain = schema({
  casing: "snake",
  tables: [table("notes", { id: t.integer().primaryKey(), body: t.text() })],
});

const watched = schema({
  casing: "snake",
  tables: [table("orders", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() })],
});

type Handle = {
  readonly state: string;
  readonly stats: { readonly runs: number; readonly wakes: number; readonly errors: number };
  run(): Promise<void>;
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
};
type Db = {
  notes: { insert(row: object): Promise<unknown> };
  orders: {
    insert(row: object): Promise<unknown>;
    watch(handler: () => unknown): Handle;
    watch(options: object, handler: () => unknown): Handle;
  };
  tx<T>(fn: (tx: { notify(channel: string): Promise<void> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  watch?: unknown;
};

/** The shape `listen` takes, so the test does not depend on the schema type. */
const open = listen as unknown as (db: Db, channel: string, ...rest: unknown[]) => Handle;

for (const [name, driver] of DRIVERS) {
  postgresTest(
    gate,
    `a channel listener works with no watch() declared (${name})`,
    async () => {
      await withApp(plain, driver, async (db) => {
        let calls = 0;
        const sub = open(db, "orders_changed", () => {
          calls += 1;
        });
        await sub.run();
        expect(calls).toBe(1);
        expect(sub.state).toBe("push");
        await db.tx((tx) => tx.notify("orders_changed"));
        await waitFor(() => calls === 2);
        await sub.stop();
        expect(sub.state).toBe("stopped");
      });
    },
    30_000,
  );

  postgresTest(
    gate,
    `a quoted channel name wakes the listener (${name})`,
    async () => {
      await withApp(plain, driver, async (db) => {
        for (const channel of ["cache:users", "Cache", 'a"b', "with space"]) {
          let calls = 0;
          const sub = open(db, channel, () => {
            calls += 1;
          });
          await sub.run();
          await db.tx((tx) => tx.notify(channel));
          await waitFor(() => calls === 2);
          expect(sub.state).toBe("push");
          await sub.stop();
        }
      });
    },
    30_000,
  );
}

postgresTest(
  gate,
  "each committed notify wakes the handler once, in order, with no payload",
  async () => {
    await withApp(plain, connect, async (db, url) => {
      const seen: unknown[][] = [];
      let live = 0;
      let overlap = false;
      const sub = open(db, "ticks", ((...args: unknown[]) => {
        seen.push(args);
        live += 1;
        if (live > 1) overlap = true;
        live -= 1;
      }) as () => unknown);
      await sub.run();
      const sql = openPostgres(url);
      try {
        for (let tick = 1; tick <= 3; tick += 1) {
          // The payload is sent and ignored: the handler is told why it runs, never what was sent.
          await sql.unsafe("select pg_notify('ticks', $1)", [`payload-${tick}`]);
          await waitFor(() => seen.length === tick + 1);
        }
      } finally {
        await sql.end({ timeout: 5 });
      }
      const notified = [{ cause: "notify" }];
      expect(seen).toEqual([[{ cause: "start" }], notified, notified, notified]);
      expect(overlap).toBe(false);
      expect(sub.stats.runs).toBe(4);
      expect(sub.stats.wakes).toBeGreaterThanOrEqual(3);
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "tx.notify is delivered after commit and not on rollback",
  async () => {
    await withApp(plain, connect, async (db) => {
      let calls = 0;
      const sub = open(db, "after_commit", () => {
        calls += 1;
      });
      await sub.run();
      expect(calls).toBe(1);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inTx = db.tx(async (tx) => {
        await tx.notify("after_commit");
        await held;
      });
      await sleep(300);
      expect(calls).toBe(1);
      release();
      await inTx;
      await waitFor(() => calls === 2);
      let rolledBack = false;
      try {
        await db.tx(async (tx) => {
          await tx.notify("after_commit");
          throw new Error("rollback");
        });
      } catch {
        rolledBack = true;
      }
      expect(rolledBack).toBe(true);
      await sleep(300);
      expect(calls).toBe(2);
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "signal and stop end the listener",
  async () => {
    await withApp(plain, connect, async (db) => {
      let calls = 0;
      const controller = new AbortController();
      const bySignal = open(db, "ended", { signal: controller.signal }, () => {
        calls += 1;
      });
      await bySignal.run();
      expect(calls).toBe(1);
      controller.abort();
      await waitFor(() => bySignal.state === "stopped");
      await db.tx((tx) => tx.notify("ended"));
      await sleep(300);
      expect(calls).toBe(1);

      let more = 0;
      const byStop = open(db, "ended", () => {
        more += 1;
      });
      await byStop.run();
      await byStop.stop();
      await db.tx((tx) => tx.notify("ended"));
      await sleep(300);
      expect(more).toBe(1);
      expect(byStop.state).toBe("stopped");

      // `await using` stops it at the end of the block.
      let scoped = 0;
      {
        await using sub = open(db, "ended", () => {
          scoped += 1;
        });
        await sub.run();
      }
      await db.tx((tx) => tx.notify("ended"));
      await sleep(300);
      expect(scoped).toBe(1);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "db.close() ends the listener and lets a running handler finish",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const db = connect(database.url, { schema: plain, max: 4 }) as unknown as Db;
    try {
      let started = 0;
      let finished = 0;
      let errors = 0;
      let release: () => void = () => undefined;
      const gateOpen = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sub = open(
        db,
        "closing",
        {
          maxLag: "1s",
          onError: () => {
            errors += 1;
          },
        },
        async () => {
          started += 1;
          if (started === 1) return;
          await gateOpen;
          finished += 1;
        },
      );
      await sub.run();
      await db.tx((tx) => tx.notify("closing"));
      await waitFor(() => started === 2);
      expect(finished).toBe(0);

      let closed = false;
      const closing = db.close().then(() => {
        closed = true;
      });
      await sleep(300);
      // The handler is still running, so close() is still waiting for it.
      expect(closed).toBe(false);
      expect(finished).toBe(0);
      release();
      await closing;
      expect(finished).toBe(1);
      expect(sub.state).toBe("stopped");

      await sleep(2_200);
      expect(started).toBe(2);
      expect(errors).toBe(0);
      const left = await admin.unsafe(
        "select count(*)::int as n from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
      );
      expect(left[0]?.n).toBe(0);
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

/** Listen sockets this database still has open. */
async function listenSockets(admin: ReturnType<typeof openPostgres>): Promise<number> {
  const rows = await admin.unsafe(
    "select count(*)::int as n from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
  );
  return Number(rows[0]?.n);
}

/** What `run()` rejected with, or `undefined` when it resolved. */
function refusal(sub: Handle): Promise<unknown> {
  return sub.run().then(
    () => undefined,
    (error: unknown) => error,
  );
}

postgresTest(
  gate,
  "listen() while close() is pending is refused, and close() still resolves",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const db = connect(database.url, { schema: plain, max: 4 }) as unknown as Db;
    try {
      let started = 0;
      let finished = 0;
      let release: () => void = () => undefined;
      const gateOpen = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = open(db, "pending", async () => {
        started += 1;
        if (started === 1) return;
        await gateOpen;
        finished += 1;
      });
      await first.run();
      await db.tx((tx) => tx.notify("pending"));
      await waitFor(() => started === 2);

      let closed = false;
      const closing = db.close().then(() => {
        closed = true;
      });
      await sleep(100);
      expect(closed).toBe(false);

      let late = 0;
      const sub = open(db, "pending_late", () => {
        late += 1;
      });
      const error = await refusal(sub);
      expect(error).toBeInstanceOf(OkmError);
      expect((error as OkmError).code).toBe("OKM1805");
      expect(closed).toBe(false);

      release();
      await closing;
      expect(finished).toBe(1);
      expect(late).toBe(0);
      expect(first.state).toBe("stopped");
      await sleep(300);
      expect(late).toBe(0);
      expect(await listenSockets(admin)).toBe(0);
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "listen() from a handler running at close is refused, and the handler finishes",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const db = connect(database.url, { schema: plain, max: 4 }) as unknown as Db;
    try {
      let started = 0;
      let finished = 0;
      let late = 0;
      let refused: unknown;
      let release: () => void = () => undefined;
      const gateOpen = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = open(db, "inside", async () => {
        started += 1;
        if (started === 1) return;
        await gateOpen;
        const sub = open(db, "inside_late", () => {
          late += 1;
        });
        refused = await refusal(sub);
        finished += 1;
      });
      await first.run();
      await db.tx((tx) => tx.notify("inside"));
      await waitFor(() => started === 2);

      const closing = db.close();
      await sleep(100);
      release();
      await closing;
      expect(finished).toBe(1);
      expect(refused).toBeInstanceOf(OkmError);
      expect((refused as OkmError).code).toBe("OKM1805");
      await sleep(300);
      expect(late).toBe(0);
      expect(await listenSockets(admin)).toBe(0);
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "listen() after close() resolved is refused and opens no socket",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const db = connect(database.url, { schema: plain, max: 4 }) as unknown as Db;
    try {
      await db.close();
      let calls = 0;
      const sub = open(db, "after", () => {
        calls += 1;
      });
      const error = await refusal(sub);
      expect(error).toBeInstanceOf(OkmError);
      expect((error as OkmError).code).toBe("OKM1805");
      await sleep(300);
      expect(calls).toBe(0);
      expect(await listenSockets(admin)).toBe(0);
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "a listener and a plain app share a process without touching each other",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    for (const statement of renderCatalog(watched.catalog, "public")) await sql.unsafe(statement);
    // `listening` calls listen(). `plain` never does: it only watches a table.
    const listening = connect(database.url, { schema: plain, max: 2 }) as unknown as Db;
    const other = connect(database.url, { schema: watched, max: 2 }) as unknown as Db;
    try {
      let heard = 0;
      let rows = 0;
      const sub = open(listening, "shared", () => {
        heard += 1;
      });
      const feed = other.orders.watch(() => {
        rows += 1;
      });
      await Promise.all([sub.run(), feed.run()]);
      expect([heard, rows]).toEqual([1, 1]);

      // A notify from the other app reaches the listener. An insert wakes only the table watch.
      await other.tx((tx) => tx.notify("shared"));
      await waitFor(() => heard === 2);
      await other.orders.insert({ id: 1, status: "open" });
      await waitFor(() => rows === 2);
      await sleep(200);
      expect([heard, rows]).toEqual([2, 2]);

      // The plain app has no db.watch(channel). The removed call is a native TypeError.
      expect(() =>
        (other as unknown as { watch: (...a: unknown[]) => unknown }).watch("shared", () => 0),
      ).toThrow(TypeError);

      // Closing the listening app ends its listener and leaves the other app's watch alone.
      await listening.close();
      expect(sub.state).toBe("stopped");
      await other.orders.insert({ id: 2, status: "open" });
      await waitFor(() => rows === 3);
      expect(feed.state).toBe("push");
      await other.tx((tx) => tx.notify("shared"));
      await sleep(300);
      expect(heard).toBe(2);
      await feed.stop();
    } finally {
      await other.close();
      await listening.close();
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

async function withApp(
  built: { readonly catalog: Parameters<typeof renderCatalog>[0] },
  open: typeof connect,
  run: (db: Db, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = open(database.url, { schema: built as never, max: 4 }) as unknown as Db;
  try {
    for (const statement of renderCatalog(built.catalog, "public")) await sql.unsafe(statement);
    await run(db, database.url);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

async function waitFor(ready: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(20);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
