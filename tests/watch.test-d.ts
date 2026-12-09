/**
 * `watch` and `until` exist only on a table that sets `watch`.
 * `tx.notify` exists on a transaction. A channel is `listen(db, channel, handler)`,
 * so no client has a `watch` of its own.
 */

import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import type { Connected, TxClient } from "../src/runtime/types.js";
import { listen } from "../src/runtime/pg/listen.js";
import { From, watch } from "../src/runtime/pg/watch.js";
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
db.products.watch("bulk", { onResync: "restart", ops: ["delete"] }, () => undefined);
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

// A channel is a function over the client. No table, no declaration, no payload.
expectTypeOf(listen(db, "orders_changed", () => undefined)).toEqualTypeOf<WatchSubscription>();
listen(db, "orders_changed", async () => undefined, {
  every: "5s",
  onError: () => undefined,
});
// @ts-expect-error the handler takes no payload
listen(db, "orders_changed", (payload: string) => payload);
// @ts-expect-error a table watch option is not a channel option
listen(db, "orders_changed", () => undefined, { feed: "search" });
declare const tx: Tx;
// @ts-expect-error a transaction is not a client to listen on
listen(tx, "orders_changed", () => undefined);
