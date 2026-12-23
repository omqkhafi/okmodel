/**
 * `close()` with a connection whose replies are lost (decision:close-ends-what-is-still-open-after-five-seconds).
 *
 * The proxy forwards a statement and drops everything that comes back, so the statement is
 * in flight for good. `close()` still returns, the statement rejects, and no socket stays open.
 * The startup check is the client's own query and gets one second. A statement of the
 * caller gets five. A `watch` or `listen` handler waiting on such a statement gets the same
 * five: `close()` then leaves it, the statement rejects, and every later one is refused.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { DriverError } from "../src/adapters/error.js";
import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { Neon, open as openNeon } from "../src/adapters/pg/neon.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectNeon } from "../src/runtime/pg/neon.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";
import { startNeonLocal } from "../packages/harness/src/neon-local.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { tcpProxy, type TcpProxy } from "./tcp-proxy.js";

const gate = await loadPostgresGate();
const name = `okm_dead_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
const rows = table(name, { id: t.integer().primaryKey() }, { watch: watch() });
const app = schema({ casing: "snake", tables: [rows] });

/** The client's own queries are abandoned after one second. */
const CHECK_BOUND_MS = 4_000;
/** The caller's statements are ended after five seconds. */
const GRACE_BOUND_MS = 9_000;

/** A proxy and the URL a client should connect to behind it. */
type Path = { readonly proxy: TcpProxy; readonly url: string; readonly end: () => Promise<void> };

async function direct(): Promise<Path> {
  const proxy = await tcpProxy(Number(new URL(primaryUrl()).port));
  return { proxy, url: proxy.through(primaryUrl()), end: () => proxy.close() };
}

/** The Neon driver talks to a local endpoint, and the proxy is between that and Postgres. */
async function neon(): Promise<Path> {
  const behind = await direct();
  const local = startNeonLocal(behind.url);
  return {
    proxy: behind.proxy,
    url: local.url,
    end: async () => {
      await behind.proxy.close();
      await local.close();
    },
  };
}

type Connect = (url: string) => Promise<ReturnType<typeof connectPg<typeof app>>>;
type Open = (url: string) => unknown;
type Client = Awaited<ReturnType<Connect>>;

const socket = (connect: unknown): Connect =>
  (async (url: string) => (connect as typeof connectPg)(url, { schema: app })) as Connect;

const DRIVERS: readonly {
  readonly label: string;
  readonly path: () => Promise<Path>;
  readonly connect: Connect;
  readonly open: Open | undefined;
}[] = [
  { label: "pg", path: direct, connect: socket(connectPg), open: (url) => openPg({ url }) },
  {
    label: "postgres.js",
    path: direct,
    connect: socket(connectPostgresJs),
    open: (url) => openPostgresJs({ url }),
  },
  { label: "bun", path: direct, connect: socket(connectBun), open: (url) => openBun({ url }) },
  {
    label: "neon ws",
    path: neon,
    connect: (async (url: string) => connectNeon(url, { schema: app })) as unknown as Connect,
    open: (url) => openNeon({ url }),
  },
  {
    label: "neon http",
    path: neon,
    connect: (async (url: string) =>
      connectNeon(url, { schema: app, transport: Neon.http })) as unknown as Connect,
    open: undefined,
  },
];

beforeAll(async () => {
  if (!gate.run) return;
  await onPrimary(`create table ${name} (id integer primary key)`);
}, 30_000);

afterAll(async () => {
  if (!gate.run) return;
  await onPrimary(`drop table if exists ${name}`);
});

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.label}: close() returns when the reply of the startup check is lost`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const sent = proxy.loseReplyTo("server_version_num");
        const db = await driver.connect(url);
        await sent;
        await within(db.close(), CHECK_BOUND_MS, "close()");
        expectClosed(await failure(db.connected));
        if (driver.path === direct) await until(() => proxy.openClients() === 0);
      }),
    30_000,
  );

  postgresTest(
    gate,
    `${driver.label}: a read in flight on a dead connection is OKM1805 once close() ends it`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        const sent = proxy.loseReplyTo(name);
        const read = failure(find(db));
        await sent;
        await within(db.close(), GRACE_BOUND_MS, "close()");
        const error = await within(read, 1_000, "the read");
        expectClosed(error);
        expect((error as OkmError).message).toContain("ended the connection");
        if (driver.path === direct) await until(() => proxy.openClients() === 0);
      }),
    30_000,
  );

  postgresTest(
    gate,
    `${driver.label}: a write in flight on a dead connection is OKM1402, not "never sent"`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        const sent = proxy.loseReplyTo(name);
        const write = failure(db[rows.name]!.insert({ id: 1 }).then((row) => row));
        await sent;
        await within(db.close(), GRACE_BOUND_MS, "close()");
        const error = await within(write, 1_000, "the write");
        expect(error).toBeInstanceOf(OkmError);
        expect([(error as OkmError).code, (error as OkmError).kind]).toEqual([
          "OKM1402",
          "outcome_unknown",
        ]);
        await onPrimary(`delete from ${name}`);
      }),
    30_000,
  );

  const open = driver.open;
  if (open === undefined) continue;

  postgresTest(
    gate,
    `${driver.label}: a reserved connection that is never released does not hold close()`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const pool = (await open(url)) as import("../src/contracts/driver.js").DriverPool;
        const held = await pool.reserve!();
        const sent = proxy.loseReplyTo("dead_marker");
        const running = failure(held.execute("select 'dead_marker'"));
        await sent;
        await within(pool.close(), GRACE_BOUND_MS, "close()");
        const error = await within(running, 1_000, "the statement");
        expect(error).toBeInstanceOf(DriverError);
        expect((error as DriverError).sqlstate).toBe("08006");
        await within(held.release(), 2_000, "release()");
        if (driver.path === direct) await until(() => proxy.openClients() === 0);
      }),
    30_000,
  );
}

for (const driver of DRIVERS.slice(0, 3)) {
  postgresTest(
    gate,
    `${driver.label}: close() returns when a watch's own read is lost`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        let calls = 0;
        const subscription = db[rows.name]!.watch(() => {
          calls += 1;
        });
        await subscription.run();
        expect(calls).toBe(1);
        const sent = proxy.loseReplyTo("pg_current_wal");
        void subscription.run().catch(() => undefined);
        await sent;
        await within(db.close(), GRACE_BOUND_MS, "close()");
        expect(calls).toBe(1);
        await until(() => proxy.openClients() === 0);
      }),
    30_000,
  );
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.label}: a watch handler waiting on a dead read does not hold close()`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        const handler = stuck(proxy, db, () => find(db));
        const subscription = db[rows.name]!.watch(handler.run);
        await handler.waiting;
        await within(db.close(), GRACE_BOUND_MS, "close()");
        const { first, read, write } = await within(handler.done, 2_000, "the handler");
        expectClosed(first);
        expect((first as OkmError).message).toContain("ended the connection");
        expectClosed(read);
        expectClosed(write);
        expect(subscription.state).toBe("stopped");
        if (driver.path === direct) await until(() => proxy.openClients() === 0);
      }),
    30_000,
  );

  postgresTest(
    gate,
    `${driver.label}: a listen handler waiting on a dead write does not hold close()`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        const handler = stuck(proxy, db, () => insert(db));
        listen(db, `${name}_jobs`, handler.run);
        await handler.waiting;
        await within(db.close(), GRACE_BOUND_MS, "close()");
        const { first, read, write } = await within(handler.done, 2_000, "the handler");
        expect([(first as OkmError).code, (first as OkmError).kind]).toEqual([
          "OKM1402",
          "outcome_unknown",
        ]);
        expectClosed(read);
        expectClosed(write);
        if (driver.path === direct) await until(() => proxy.openClients() === 0);
        await onPrimary(`delete from ${name}`);
      }),
    30_000,
  );
}

// The drivers with a listen connection of their own here. Neon polls.
for (const driver of DRIVERS.slice(0, 3)) {
  postgresTest(
    gate,
    `${driver.label}: close() resolves with a dead listen socket already closed`,
    () =>
      behind(driver.path, async ({ proxy, url }) => {
        const db = await driver.connect(url);
        await db.connected;
        const subscription = listen(db, `${name}_jobs`, () => undefined);
        await subscription.run();
        expect(subscription.state).toBe("push");
        void proxy.loseReplyTo("UNLISTEN");
        await within(db.close(), GRACE_BOUND_MS, "close()");
        // No three second wait: the sockets are down when close() resolves.
        await until(() => proxy.openClients() === 0, 250);
      }),
    30_000,
  );
}

test("pglite: a handler that never returns does not hold close()", async () => {
  const db = await connectPglite(undefined, { schema: app });
  await db.connected;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let later: Promise<unknown> | undefined;
  listen(db, "jobs", async () => {
    entered();
    await held;
    later = failure((db as unknown as Client)[rows.name]!.find({ limit: 1 }).then((row) => row));
  });
  await waiting;
  await within(db.close(), GRACE_BOUND_MS, "close()");
  release();
  await until(() => later !== undefined);
  expectClosed(await later);
}, 30_000);

/** A handler that waits on a statement whose reply is lost, then makes two more calls. */
function stuck(proxy: TcpProxy, db: Client, first: () => Promise<unknown>) {
  let entered: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish: (seen: Record<"first" | "read" | "write", unknown>) => void = () => undefined;
  const done = new Promise<Record<"first" | "read" | "write", unknown>>((resolve) => {
    finish = resolve;
  });
  let ran = false;
  const run = async (): Promise<void> => {
    if (ran) return;
    ran = true;
    // The table as a statement names it. The watch and listen channels hold the bare name, and
    // their `LISTEN` can still be on its way: it must not take the trap meant for `first`.
    const sent = proxy.loseReplyTo(`"public"."${name}"`);
    const pending = failure(first());
    await sent;
    entered();
    const seen = await pending;
    finish({ first: seen, read: await failure(find(db)), write: await failure(insert(db)) });
  };
  return { run, waiting, done };
}

function insert(db: Client): Promise<unknown> {
  return db[rows.name]!.insert({ id: 1 }).then((row) => row);
}

async function behind(
  path: () => Promise<Path>,
  body: (opened: Path) => Promise<void>,
): Promise<void> {
  const opened = await path();
  try {
    await body(opened);
  } finally {
    await opened.end();
  }
}

/** The lazy builder starts when `.then` is called. */
function find(db: Client): Promise<unknown> {
  return db[rows.name]!.find({ limit: 1 }).then((found) => found);
}

async function onPrimary(text: string): Promise<void> {
  const admin = openPostgres(primaryUrl());
  try {
    await admin.unsafe(text);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

function expectClosed(error: unknown): void {
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect([error.code, error.kind, error.retryable]).toEqual(["OKM1805", "unavailable", false]);
}

/** Fails, naming `what`, when `work` is still pending after `ms`. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} is still pending after ${String(ms)} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(done: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("a socket is still open");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}
