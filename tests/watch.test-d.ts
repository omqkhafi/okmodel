/**
 * `watch` and `until` exist only on a table that sets `watch`.
 * `tx.notify` exists on a transaction. A channel is `listen(db, channel, handler)`,
 * so no client has a `watch` of its own.
 */

import { Resync } from "../src/runtime/watch-from.js";
import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import type { Connected, TxClient } from "../src/runtime/types.js";
import { listen } from "../src/runtime/pg/listen.js";
import { From, watch, type WakeCause, type WatchWake } from "../src/runtime/pg/watch.js";
import { columnTenancy, compositeTenancy, global } from "../src/runtime/tenancy/index.js";
import type { FeedChange } from "../src/runtime/types.js";
import type { WatchSubscription } from "../src/runtime/types.js";

type Has<T, K extends string> = K extends keyof T ? true : false;

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const notes = table("notes", { id: t.integer().primaryKey() });
const products = table(
  "products",
  { id: t.integer().primaryKey() },
  { watch: watch({ feed: { keep: "7d" } }) },
);
const app = schema({ casing: "snake", tables: [orders, notes, products] });

type Db = Connected<typeof app>;

expectTypeOf<Has<Db["orders"], "watch">>().toEqualTypeOf<true>();
expectTypeOf<Has<Db["orders"], "until">>().toEqualTypeOf<true>();
expectTypeOf<Has<Db["notes"], "watch">>().toEqualTypeOf<false>();
expectTypeOf<Has<Db["notes"], "until">>().toEqualTypeOf<false>();
expectTypeOf<Has<Db, "watch">>().toEqualTypeOf<false>();

expectTypeOf<Has<Db, "notify">>().toEqualTypeOf<false>();
type Tx = TxClient<typeof app>;
expectTypeOf<Has<Tx, "notify">>().toEqualTypeOf<true>();
expectTypeOf<Has<Tx, "watch">>().toEqualTypeOf<false>();
expectTypeOf<Has<Tx["orders"], "watch">>().toEqualTypeOf<true>();

declare const db: Db;

// A function: the raw changes, and `read` for their rows.
db.products.watch("search", async (changes, { read }) => {
  expectTypeOf(changes[0]?.op).toEqualTypeOf<
    "insert" | "update" | "delete" | "truncate" | undefined
  >();
  const { rows, gone, truncated } = await read();
  expectTypeOf(rows[0]?.id).toEqualTypeOf<number | undefined>();
  expectTypeOf(gone[0]).toEqualTypeOf<Readonly<Record<string, unknown>> | undefined>();
  expectTypeOf(truncated).toEqualTypeOf<boolean>();
});

// `transaction: true` is what gives the handler `{ tx }`. Without it there is no `tx`.
db.products.watch("bulk", { transaction: true }, async (changes, { read, tx: inner }) => {
  expectTypeOf(changes.length).toEqualTypeOf<number>();
  expectTypeOf(inner).toEqualTypeOf<Connected<typeof app>>();
  await read();
});
// @ts-expect-error without transaction: true the handler has no transaction
db.products.watch("bulk", (changes, { tx: inner }) => inner);
db.products.watch("bulk", { onResync: Resync.restart, ops: ["delete"] }, () => undefined);
// @ts-expect-error an unknown option is not accepted
db.products.watch("bulk", { bogus: 1 }, () => undefined);
// @ts-expect-error a start point is one of the From constants, not a string
db.products.watch("bulk", { from: "start" }, () => undefined);
db.products.watch("bulk", { from: From.snapshot }, () => undefined);

// Per-row handlers. `select` shapes the row like `find`.
db.orders.watch("receipts", {
  insert: (order) => expectTypeOf(order.status).toEqualTypeOf<string>(),
});
db.orders.watch(
  "narrow",
  { where: { status: "open" }, select: ["id"] },
  {
    upsert: (row) => {
      expectTypeOf(row).toEqualTypeOf<{ readonly id: number }>();
    },
    delete: (key) => expectTypeOf(key).toEqualTypeOf<Readonly<Record<string, unknown>>>(),
    truncate: () => undefined,
  },
);
// @ts-expect-error upsert is not combined with insert
db.orders.watch("both", { upsert: () => undefined, insert: () => undefined });
// @ts-expect-error a handler object has no option keys
db.orders.watch("opts", { where: { status: "open" } });
// @ts-expect-error ops is for the function form: a handler object derives it
db.orders.watch("ops", { ops: ["insert"] }, { insert: () => undefined });
db.orders.watch(
  "tx",
  { transaction: true },
  {
    insert: (_row, { tx: inner }) => expectTypeOf(inner).toEqualTypeOf<Connected<typeof app>>(),
  },
);

// The old form is not a table watch any more.
// @ts-expect-error the name is the first argument
db.products.watch({ feed: "search" }, () => undefined);

// A wake: a handler, or options and then the handler. The handler is always last.
expectTypeOf(db.orders.watch(() => undefined)).toEqualTypeOf<WatchSubscription>();
db.orders.watch({ maxLag: "30s", throttle: "1s", onError: () => undefined }, () => undefined);
// @ts-expect-error the options come before the handler
db.orders.watch(() => undefined, { maxLag: "30s" });
// @ts-expect-error an unknown option is not a wake option
db.orders.watch({ maxLag: "30s", bogus: 1 }, () => undefined);
// @ts-expect-error options alone are not a watch: the handler is last
db.orders.watch({ maxLag: "30s" });

// A live query: the find options are the `query` option, and the rows are typed from it.
db.orders.watch({ query: { where: { status: "open" }, limit: 10 } }, (rows) => {
  expectTypeOf(rows[0]?.id).toEqualTypeOf<number | undefined>();
  expectTypeOf(rows[0]?.status).toEqualTypeOf<string | undefined>();
});
db.orders.watch({ query: { select: ["id"], limit: 10 }, maxLag: "30s" }, (rows) => {
  expectTypeOf(rows).toEqualTypeOf<readonly { readonly id: number }[]>();
});
// @ts-expect-error select narrows the row: status is not read
db.orders.watch({ query: { select: ["id"], limit: 1 } }, (rows) => rows[0]?.status);
// @ts-expect-error a find key beside `query` is not a watch option
db.orders.watch({ query: { limit: 1 }, where: { status: "open" } }, () => undefined);
// @ts-expect-error find options at the top level are not a live query any more
db.orders.watch({ where: { status: "open" }, limit: 10 }, () => undefined);
// @ts-expect-error the query takes what find takes: an unknown key is refused
db.orders.watch({ query: { limit: 1, bogus: 1 } }, () => undefined);
// @ts-expect-error the query names a field of this table
db.orders.watch({ query: { where: { nope: 1 }, limit: 1 } }, () => undefined);
// @ts-expect-error watch(query, options, handler) is gone
db.orders.watch({ limit: 5 }, { maxLag: "30s" }, () => undefined);
// @ts-expect-error a live query has a handler
db.orders.watch({ query: { limit: 1 } });

// A channel is a function over the client. No table, no declaration, no payload.
expectTypeOf(listen(db, "orders_changed", () => undefined)).toEqualTypeOf<WatchSubscription>();
listen(db, "orders_changed", { maxLag: "5s", onError: () => undefined }, async () => undefined);
// @ts-expect-error the handler takes no payload
listen(db, "orders_changed", (payload: string) => payload);
// @ts-expect-error a table watch option is not a channel option
listen(db, "orders_changed", { feed: "search" }, () => undefined);
// @ts-expect-error a channel has no live query
listen(db, "orders_changed", { query: { limit: 1 } }, () => undefined);
// @ts-expect-error the options come before the handler
listen(db, "orders_changed", () => undefined, { maxLag: "5s" });
declare const tx: Tx;
// @ts-expect-error a transaction is not a client to listen on
listen(tx, "orders_changed", () => undefined);

// `change.tenant` is the scope `for()` takes, typed from the tenancy keys.
const fedTable = { watch: watch({ feed: { keep: "7d" } }) };
const scoped = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [
    table("docs", { id: t.integer().primaryKey() }, fedTable),
    table("plans", { id: t.integer().primaryKey() }, { ...fedTable, tenancy: global("shared") }),
  ],
});
declare const tenanted: Connected<typeof scoped>;
tenanted.unscoped("cdc").docs.watch("cdc", (changes) => {
  const change = changes[0]!;
  expectTypeOf(change.tenant).toEqualTypeOf<{ readonly tenantId: string } | undefined>();
  tenanted.for(change.tenant!);
});
tenanted.unscoped("cdc").docs.watch("rows", {
  upsert: (_row, { tenant }) =>
    expectTypeOf(tenant).toEqualTypeOf<{ readonly tenantId: string } | undefined>(),
  delete: (_key, ctx) => {
    expectTypeOf(ctx.tenant).toEqualTypeOf<{ readonly tenantId: string } | undefined>();
  },
});
tenanted.plans.watch("shared", (changes) => {
  expectTypeOf(changes[0]!.tenant).toEqualTypeOf<undefined>();
});
// A handler typed with the exported `FeedChange` still fits.
tenanted.unscoped("cdc").docs.watch("loose", (changes: readonly FeedChange[]) => changes);

const two = schema({
  casing: "snake",
  tenancy: compositeTenancy({ key: ["orgId", "region"], type: "integer" }),
  tables: [table("docs", { id: t.integer().primaryKey() }, fedTable)],
});
declare const paired: Connected<typeof two>;
paired.unscoped("cdc").docs.watch("cdc", (changes) => {
  const tenant = changes[0]!.tenant!;
  expectTypeOf(tenant.orgId).toEqualTypeOf<number>();
  expectTypeOf(tenant.region).toEqualTypeOf<number>();
  paired.for(tenant);
});

// A wake handler is told why. A live read is still given its rows.
db.orders.watch((wake) => {
  expectTypeOf(wake).toEqualTypeOf<WatchWake>();
  expectTypeOf(wake.cause).toEqualTypeOf<WakeCause>();
});
db.orders.watch({ maxLag: "30s" }, (wake) => {
  expectTypeOf(wake).toEqualTypeOf<WatchWake>();
});
db.orders.watch(() => undefined);
db.orders.watch({ query: { limit: 10 }, maxLag: "30s" }, (rows) => {
  expectTypeOf(rows[0]?.id).toEqualTypeOf<number | undefined>();
});
listen(db, "jobs", (wake) => {
  expectTypeOf(wake).toEqualTypeOf<WatchWake>();
});
listen(db, "jobs", { maxLag: "30s" }, (wake) => {
  expectTypeOf(wake).toEqualTypeOf<WatchWake>();
});
declare const subscription: WatchSubscription;
expectTypeOf(subscription.stats.skips).toEqualTypeOf<number>();
