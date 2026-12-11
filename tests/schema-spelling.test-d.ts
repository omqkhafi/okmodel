/**
 * Types for the schema and DDL spellings.
 */

import { expectTypeOf } from "expect-type";

import type { Row } from "../src/contracts/rows.js";
import "../src/dialects/pg/event/index.js";
import { eventTriggerType, fn, trigger } from "../src/dialects/pg/fn/index.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { hstore } from "../src/dialects/pg/ext/hstore.js";
import { ltree } from "../src/dialects/pg/ext/ltree.js";
import {
  external,
  index,
  manyThrough,
  morph,
  schema,
  sql,
  t,
  table,
} from "../src/dialects/pg/index.js";
import { okid } from "../src/runtime/ids/okid-generator.js";

const trgm = pgTrgm();
expectTypeOf(trgm.ops.gin).toEqualTypeOf<"gin_trgm_ops">();
expectTypeOf(trgm.ops.gist).toEqualTypeOf<"gist_trgm_ops">();
expectTypeOf(hstore().ops.gin).toEqualTypeOf<"gin_hstore_ops">();
expectTypeOf(ltree().ops.gist).toEqualTypeOf<"gist_ltree_ops">();

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const guard = fn("guard", {
  returns: eventTriggerType,
  language: "plpgsql",
  body: sql`begin end`,
  dependsOn: [notes],
});

expectTypeOf(
  trigger("no_drops", { kind: "event", event: "sql_drop", tags: ["DROP TABLE"], calls: guard }),
).toHaveProperty("name");

const payments = table("payments", {
  id: t.identity(),
  cents: t.bigint({ as: "string" }),
});
const app = schema({
  tables: [payments],
  defaults: { bigint: "number", numeric: "string", time: "date", id: okid({ length: 21 }) },
});
type Payment = Row<"payments", typeof app>;
expectTypeOf<Payment["id"]>().toEqualTypeOf<number>();
expectTypeOf<Payment["cents"]>().toEqualTypeOf<string>();

const users = table("users", { id: t.integer().primaryKey() });
expectTypeOf(external(users)).not.toBeNever();

const teams = table("teams", { id: t.identity(), name: t.text() });
expectTypeOf(
  manyThrough("teams", "memberships", { owner: "authorId", target: "teamId" }),
).toHaveProperty("through");
expectTypeOf(morph(["tasks", "lists"])).toHaveProperty("morph");

const indexed = table(
  "docs",
  { title: t.text() },
  { indexes: (column) => [index(column.title.ops(trgm.ops.gin)).using("gin")] },
);
expectTypeOf(indexed).toHaveProperty("name");
expectTypeOf(schema({ tables: [notes, teams] })).toHaveProperty("catalog");
