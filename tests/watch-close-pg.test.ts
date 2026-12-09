/**
 * `close()` and a table `watch()` on real Postgres.
 *
 * A table watch and a channel listener share one registry on the client. `close()`
 * stops them, waits for the handler that is running, and refuses every later watch,
 * `listen`, and `until` with OKM1805. A pool the caller passed in stays open.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

const app = schema({
  casing: "snake",
  tables: [table("orders", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() })],
});

type Handle = {
  readonly state: string;
  run(): Promise<void>;
  stop(): Promise<void>;
};
type Db = {
  orders: {
    insert(row: object): Promise<unknown>;
    watch(handler: () => unknown): Handle;
    watch(options: object, handler: () => unknown): Handle;
    until(options: {
      query: object;
      timeout: string | number;
      signal?: AbortSignal;
    }): Promise<unknown>;
    count(): Promise<number>;
  };
  close(): Promise<void>;
};

const channel = listen as unknown as (db: Db, name: string, handler: () => unknown) => Handle;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(ready: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(20);
  }
}

/** What `run()` rejected with, or `undefined` when it resolved. */
function refusal(sub: Handle): Promise<unknown> {
  return sub.run().then(
    () => undefined,
    (error: unknown) => error,
  );
}

/**
 * Counts the listen backends. The client closes its socket before `close()` returns,
 * and the server drops the backend a moment later, so this settles for up to a second.
 */
async function listenSockets(admin: ReturnType<typeof openPostgres>, want = 0): Promise<number> {
  let n = 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const rows = await admin.unsafe(
      "select count(*)::int as n from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
    );
    n = Number(rows[0]?.n);
    if (n === want) return n;
    await sleep(50);
  }
  return n;
}

async function withDatabase(
  run: (url: string, admin: ReturnType<typeof openPostgres>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await run(database.url, admin);
  } finally {
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

postgresTest(
  gate,
  "close() waits for a table watch's handler, then every later call is OKM1805",
  async () => {
    await withDatabase(async (url, admin) => {
      const db = connect(url, { schema: app, max: 4 }) as unknown as Db;
      try {
        let started = 0;
        let finished = 0;
        let release: () => void = () => undefined;
        const gateOpen = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sub = db.orders.watch({ maxLag: "1s" }, async () => {
          started += 1;
          if (started === 1) return;
          await gateOpen;
          finished += 1;
        });
        await sub.run();
        expect(sub.state).toBe("push");
        await db.orders.insert({ id: 1, status: "open" });
        await waitFor(() => started === 2);

        let closed = false;
        const closing = db.close().then(() => {
          closed = true;
        });
        await sleep(300);
        // The handler is still running, so close() is still waiting for it.
        expect(closed).toBe(false);
        release();
        await closing;
        expect(finished).toBe(1);
        expect(sub.state).toBe("stopped");

        // A wake-up that lands after close() is ignored: no run, no error.
        await admin.unsafe("select pg_notify('okm_w_orders', '')");
        await admin.unsafe("insert into orders (id, status) values (2, 'late')");
        await sleep(1_500);
        expect(started).toBe(2);
        expect(await listenSockets(admin)).toBe(0);

        const watched = db.orders.watch(() => undefined);
        const watchError = await refusal(watched);
        expect(watchError).toBeInstanceOf(OkmError);
        expect((watchError as OkmError).code).toBe("OKM1805");

        const listened = channel(db, "after", () => undefined);
        expect(((await refusal(listened)) as OkmError).code).toBe("OKM1805");

        const waited = await db.orders.until({ query: { where: { id: 2 } }, timeout: "1s" }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(waited).toBeInstanceOf(OkmError);
        expect((waited as OkmError).code).toBe("OKM1805");
        expect(await listenSockets(admin)).toBe(0);
      } finally {
        await db.close();
      }
    });
  },
  30_000,
);

postgresTest(
  gate,
  "close() on a client over the caller's pool and a listenUrl stops its listeners and leaves the pool open",
  async () => {
    await withDatabase(async (url, admin) => {
      const pool = open({ url, max: 4 });
      const db = connect(pool, {
        schema: app,
        listenUrl: url,
      }) as unknown as Db;
      try {
        let tableRuns = 0;
        let channelRuns = 0;
        const rows = db.orders.watch({ maxLag: "1s" }, () => {
          tableRuns += 1;
        });
        const signal = channel(db, "adopted", () => {
          channelRuns += 1;
        });
        await rows.run();
        await signal.run();
        expect(rows.state).toBe("push");
        expect(await listenSockets(admin, 1)).toBe(1);

        await db.close();
        expect(rows.state).toBe("stopped");
        expect(await listenSockets(admin)).toBe(0);
        const before = [tableRuns, channelRuns];
        await admin.unsafe("select pg_notify('okm_w_orders', '')");
        await admin.unsafe("select pg_notify('adopted', '')");
        await sleep(1_500);
        expect([tableRuns, channelRuns]).toEqual(before);

        // The pool is the caller's: it still answers, and the caller closes it.
        const answer = await pool.execute("select 1");
        expect(answer.rows[0]?.[0]).toBe("1");
        const refused = await refusal(db.orders.watch(() => undefined));
        expect((refused as OkmError).code).toBe("OKM1805");
        expect(((await refusal(channel(db, "adopted", () => undefined))) as OkmError).code).toBe(
          "OKM1805",
        );
      } finally {
        await pool.close();
      }
    });
  },
  30_000,
);
