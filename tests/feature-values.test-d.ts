/**
 * The old plain-data forms of `watch` and `partition` are compile errors.
 *
 * Types follow the value: a table without `watch()` has no `watch` handle, a
 * table without `partition()` takes no partition, and a partition key must be a
 * column of its own table.
 */

import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { watch } from "../src/runtime/pg/watch.js";
import type { Connected } from "../src/runtime/types.js";

const columns = { id: t.integer(), tenantId: t.integer() };

const hash = { by: "hash", key: "tenantId", count: 2 } as const;
const external = { by: "range", key: "tenantId", children: "external" } as const;
const keys = ["id", "tenantId"] as const;

// @ts-expect-error `watch: true` is no longer an option
table("a", { id: t.integer().primaryKey() }, { watch: true });
// @ts-expect-error `watch: { push: false }` is no longer an option
table("b", { id: t.integer().primaryKey() }, { watch: { push: false } });
// @ts-expect-error `watch: { feed }` is no longer an option
table("c", { id: t.integer().primaryKey() }, { watch: { feed: { keep: "7d" } } });
// @ts-expect-error `partition: { by: "hash" }` is no longer an option
table("d", columns, { primaryKey: keys, partition: hash });
// @ts-expect-error `partition: { by: "range", children: "external" }` is no longer an option
table("e", columns, { primaryKey: keys, partition: external });
// @ts-expect-error a watch value is not a partition value
table("f", columns, { primaryKey: keys, partition: watch() });
// @ts-expect-error a partition value is not a watch value
table("g", columns, { watch: partition(hash) });
table("h", columns, {
  primaryKey: keys,
  // @ts-expect-error the partition key must be a column of this table
  partition: partition({ by: "hash", key: "nope", count: 2 }),
});

const watched = table("watched", { id: t.integer().primaryKey() }, { watch: watch() });
const plain = table("plain", { id: t.integer().primaryKey() });
const split = table("split", columns, {
  primaryKey: ["id", "tenantId"],
  partition: partition({ by: "hash", key: "tenantId", count: 2 }),
});
const pair = table("pair", columns, {
  primaryKey: ["id", "tenantId"],
  partition: partition({ by: "list", key: ["id", "tenantId"] }),
});

const app = schema({ tables: [watched, plain, split, pair] });
type Db = Connected<typeof app>;
type Has<T, K extends string> = K extends keyof T ? true : false;

expectTypeOf<Has<Db["watched"], "watch">>().toEqualTypeOf<true>();
expectTypeOf<Has<Db["watched"], "until">>().toEqualTypeOf<true>();
expectTypeOf<Has<Db["plain"], "watch">>().toEqualTypeOf<false>();
expectTypeOf<Has<Db["split"], "watch">>().toEqualTypeOf<false>();
expectTypeOf<Has<Db["plain"], "until">>().toEqualTypeOf<false>();
