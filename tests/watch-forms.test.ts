/**
 * The forms of `watch` and `listen`, on PGlite, with no database server.
 *
 * The first argument says which form a call is: a function is a wake, a string is a named
 * subscription, an object is options. The key `query` in the options marks a live query. The handler
 * is last. Every removed form is OKM1120 with a fix that shows the replacement.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { listen } from "../src/runtime/pg/listen.js";
import { watch } from "../src/runtime/pg/watch.js";

const app = schema({
  tables: [table("orders", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() })],
});

type Handle = {
  readonly state: string;
  readonly stats: { readonly runs: number; readonly queries: number };
  run(): Promise<void>;
  stop(): Promise<void>;
};
type Orders = {
  insert(row: object): Promise<unknown>;
  watch(...args: unknown[]): Handle;
};
type Client = { readonly orders: Orders; tx(fn: (tx: Tx) => Promise<void>): Promise<void> };
type Tx = { notify(channel: string): Promise<void> };

const open = listen as unknown as (db: object, channel: string, ...rest: unknown[]) => Handle;
const nothing = (): undefined => undefined;

/** What a call throws. A bad argument throws at the call and does not wait for `run()`. */
async function refusal(call: () => Handle): Promise<OkmError> {
  let error: unknown;
  try {
    const handle = call();
    error = await handle.run().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    await handle.stop().catch(() => undefined);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(OkmError);
  return error as OkmError;
}

async function waitUntil(done: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!done()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const REMOVED: readonly (readonly [string, (orders: Orders) => Handle, string, string])[] = [
  [
    "watch(handler, options)",
    (orders) => orders.watch(nothing, { maxLag: "30s" }),
    "watch(handler, options) is not a form",
    'watch({ maxLag: "30s" }, handler)',
  ],
  [
    "watch(query, handler)",
    (orders) => orders.watch({ where: { status: "open" }, limit: 10 }, nothing),
    "does not accept the option `where`",
    "Find options go under `query`.",
  ],
  [
    "watch(query, handler) with a key that is not the first one",
    (orders) => orders.watch({ maxLag: "30s", orderBy: { id: "asc" } }, nothing),
    "does not accept the option `orderBy`",
    "Find options go under `query`",
  ],
  [
    "watch(query, options, handler)",
    (orders) => orders.watch({ where: { status: "open" }, limit: 10 }, { maxLag: "30s" }, nothing),
    "watch(query, options, handler) is not a form",
    'watch({ query: { where }, maxLag: "30s" }, (rows) => render(rows))',
  ],
  [
    "a find key beside query",
    (orders) => orders.watch({ query: { limit: 1 }, where: { status: "open" } }, nothing),
    "does not accept the option `where`",
    "Find options go under `query`",
  ],
  [
    "query with no handler",
    (orders) => orders.watch({ query: { limit: 1 } }),
    "without one handler last is not a form",
    "(rows) => render(rows)",
  ],
  [
    "options with no handler",
    (orders) => orders.watch({ maxLag: "30s" }),
    "without one handler last is not a form",
    'watch({ maxLag: "30s" }, handler)',
  ],
  [
    "a handler after the handler",
    (orders) => orders.watch({ maxLag: "30s" }, nothing, nothing),
    "without one handler last is not a form",
    'watch({ maxLag: "30s" }, handler)',
  ],
  [
    "the old { feed } form",
    (orders) => orders.watch({ feed: "search" }, nothing),
    "watch({ feed: ... }) is not a form any more",
    'watch("search", options, handler)',
  ],
  [
    "a query that is not an object",
    (orders) => orders.watch({ query: "open" }, nothing),
    'does not accept `"open"` for the option `query`',
    "what find takes",
  ],
  [
    "a null query",
    (orders) => orders.watch({ query: null }, nothing),
    "does not accept `null` for the option `query`",
    "what find takes",
  ],
  [
    "the old poll floor every",
    (orders) => orders.watch({ every: "30s" } as never, nothing),
    "does not accept the option `every`",
    "Use `maxLag`.",
  ],
  [
    "an unknown option, with the accepted set",
    (orders) => orders.watch({ maxLg: "30s" }, nothing),
    "does not accept the option `maxLg`",
    "Accepted options: maxLag, throttle, signal, onError, requirePush, query. Did you mean `maxLag`?",
  ],
  [
    "a first argument that is none of the three",
    (orders) => orders.watch(5, nothing),
    "watch(value, ...) is not a form: watch takes (handler), (options, handler), or (name, ...)",
    'watch({ maxLag: "30s" }, handler)',
  ],
];

for (const [label, call, message, fix] of REMOVED) {
  test(`${label} is OKM1120 with the replacement in the fix`, async () => {
    await withClient("PGlite", app, async (db) => {
      const error = await refusal(() => call((db as unknown as Client).orders));
      expect(error.code).toBe("OKM1120");
      expect(error.message).toContain(message);
      expect(error.fix?.summary).toContain(fix);
    });
  });
}

test("listen(db, channel, handler, options) is OKM1120 and listen(db, channel, options, handler) works", async () => {
  await withClient("PGlite", app, async (db) => {
    const error = await refusal(() => open(db, "jobs", nothing, { maxLag: "30s" }));
    expect(error.code).toBe("OKM1120");
    expect(error.message).toContain(
      "listen() takes (db, channel, handler) or (db, channel, options, handler)",
    );
    expect(error.fix?.summary).toContain('listen(db, "jobs", { maxLag: "30s" }, () => poll())');
    const crowded = await refusal(() => open(db, "jobs", { maxLag: "30s" }, nothing, nothing));
    expect(crowded.code).toBe("OKM1120");
    expect(crowded.message).toContain("(db, channel, handler) or (db, channel, options, handler)");
    const stray = await refusal(() => open(db, "jobs", { query: { limit: 1 } }, nothing));
    expect(stray.code).toBe("OKM1120");
    expect(stray.message).toContain("listen() does not accept the option `query`");
    expect(stray.fix?.summary).toContain(
      "Accepted options: maxLag, throttle, signal, onError, requirePush.",
    );
    let runs = 0;
    const slow = open(db, "jobs", { maxLag: "10m", throttle: 0 }, () => {
      runs += 1;
    });
    await slow.run();
    expect(runs).toBe(1);
    await slow.stop();
    const bare = open(db, "jobs", () => {
      runs += 1;
    });
    await bare.run();
    expect(runs).toBe(2);
    await bare.stop();
  });
});

test("a wake takes a handler, or options and then a handler, and runs at start", async () => {
  await withClient("PGlite", app, async (db) => {
    const { orders } = db as unknown as Client;
    let plain = 0;
    let slow = 0;
    const bare = orders.watch(() => {
      plain += 1;
    });
    const withOptions = orders.watch({ maxLag: "10m", throttle: "1s" }, () => {
      slow += 1;
    });
    await bare.run();
    await withOptions.run();
    expect([plain, slow]).toEqual([1, 1]);
    // No `query` key: a wake, so the handler is called with no rows.
    const seen: unknown[][] = [];
    const wake = orders.watch({ maxLag: "10m" }, (...args: unknown[]) => {
      seen.push(args);
    });
    await wake.run();
    expect(seen).toEqual([[{ cause: "start" }]]);
    await Promise.all([bare.stop(), withOptions.stop(), wake.stop()]);
  });
});

test("a live query is the `query` option: rows at start, a re-read on a change, one shared read", async () => {
  await withClient("PGlite", app, async (db) => {
    const { orders } = db as unknown as Client;
    await orders.insert({ id: 1, status: "open" });
    const left: number[] = [];
    const right: number[] = [];
    const query = { where: { status: "open" }, orderBy: { id: "asc" }, limit: 10 };
    const first = orders.watch({ query, maxLag: "10m" }, (rows: readonly { id: number }[]) => {
      left.push(rows.length);
    });
    const second = orders.watch({ query }, (rows: readonly { id: number }[]) => {
      right.push(rows.length);
    });
    await Promise.all([first.run(), second.run()]);
    expect(left).toEqual([1]);
    expect(right).toEqual([1]);
    // The same query in one process is one read, whatever the other options say.
    expect(first.stats.queries + second.stats.queries).toBe(1);
    await orders.insert({ id: 2, status: "open" });
    await waitUntil(() => left.at(-1) === 2 && right.at(-1) === 2);
    await orders.insert({ id: 3, status: "paid" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(left.at(-1)).toBe(2);
    await Promise.all([first.stop(), second.stop()]);
  });
});

test("the query is what find takes: select shapes the rows, and a bad read goes to onError", async () => {
  await withClient("PGlite", app, async (db) => {
    const { orders } = db as unknown as Client;
    await orders.insert({ id: 1, status: "open" });
    let got: readonly unknown[] = [];
    const picked = orders.watch({ query: { select: ["id"], limit: 5 } }, (rows: unknown) => {
      got = rows as readonly unknown[];
    });
    await picked.run();
    expect(got).toEqual([{ id: 1 }]);
    await picked.stop();
    // A read that fails goes to onError, like a handler that throws. It does not escape the watch.
    const errors: unknown[] = [];
    const bad = orders.watch(
      { query: { where: { nope: 1 }, limit: 1 }, onError: (error: unknown) => errors.push(error) },
      nothing,
    );
    await bad.run();
    expect(errors[0]).toBeInstanceOf(OkmError);
    await bad.stop();
  });
});

test("a bad argument throws at the call, and run() is never required", async () => {
  await withClient("PGlite", app, async (db) => {
    const { orders } = db as unknown as Client;
    expect(() => orders.watch({ bogus: 1 }, nothing)).toThrow(OkmError);
    let named: unknown;
    try {
      orders.watch("search", nothing);
    } catch (error) {
      named = error;
    }
    expect(named).toBeInstanceOf(OkmError);
    expect((named as OkmError).code).toBe("OKM1121");
    expect((named as OkmError).message).toContain("has no watch feed");
    let live: unknown;
    try {
      orders.watch({ query: { where: { id: 1 } } }, nothing);
    } catch (error) {
      live = error;
    }
    expect(live).toBeInstanceOf(OkmError);
    expect((live as OkmError).code).toBe("OKM1101");
  });
});

test("a channel listener wakes on a notify, with options before the handler", async () => {
  await withClient("PGlite", app, async (db) => {
    let calls = 0;
    const sub = open(db, "ticks", { maxLag: "10m" }, () => {
      calls += 1;
    });
    await sub.run();
    expect(calls).toBe(1);
    await (db as unknown as Client).tx((tx) => tx.notify("ticks"));
    await waitUntil(() => calls === 2);
    await sub.stop();
  });
});
