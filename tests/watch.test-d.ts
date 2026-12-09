/**
 * `watch` and `until` exist only on a table that sets `watch`.
 * `tx.notify` exists on a transaction. A channel is `listen(db, channel, handler)`,
 * so no client has a `watch` of its own.
 */

import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import type { Connected, TxClient } from "../src/runtime/types.js";
import { listen } from "../src/runtime/pg/listen.js";
import { watch } from "../src/runtime/pg/watch.js";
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
db.products.watch({ feed: "search" }, (changes) => {
  expectTypeOf(changes[0]?.op).toEqualTypeOf<
    "insert" | "update" | "delete" | "truncate" | undefined
  >();
});

// `transaction: true` is what gives the handler `{ tx }`. Without it there is no second argument.
db.products.watch({ feed: "search", transaction: true }, async (changes, { tx: inner }) => {
  expectTypeOf(changes.length).toEqualTypeOf<number>();
  expectTypeOf(inner).toEqualTypeOf<Connected<typeof app>>();
});
// @ts-expect-error without transaction: true the handler has no context
db.products.watch({ feed: "search" }, (changes, { tx: inner }) => inner);
db.products.watch({ feed: "search", onResync: "restart" }, () => undefined);
// @ts-expect-error an unknown option is not accepted
db.products.watch({ feed: "search", bogus: 1 }, () => undefined);

// A channel is a function over the client. No table, no declaration, no payload.
expectTypeOf(listen(db, "orders_changed", () => undefined)).toEqualTypeOf<WatchSubscription>();
listen(db, "orders_changed", async () => undefined, { every: "5s", onError: () => undefined });
// @ts-expect-error the handler takes no payload
listen(db, "orders_changed", (payload: string) => payload);
// @ts-expect-error a table watch option is not a channel option
listen(db, "orders_changed", () => undefined, { feed: "search" });
declare const tx: Tx;
// @ts-expect-error a transaction is not a client to listen on
listen(tx, "orders_changed", () => undefined);
