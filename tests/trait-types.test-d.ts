/**
 * Sealed and guarded trait keys are not writable in the insert and update types.
 */

import { expectTypeOf } from "expect-type";

import { index, schema, table, t } from "../src/dialects/pg/index.js";
import { trait } from "../src/runtime/traits/index.js";

const owned = trait("owned", {
  fields: {
    owner: t.text().default("me"),
    note: t.text().nullable(),
    shadow: t.bigint().nullable().hidden().guarded(),
  },
  sealed: ["owner"],
  indexes: (c) => [index(c.shadow)],
  meta: { weights: { note: 1 } },
});

const posts = table("posts", { id: t.id(), title: t.text() }, { traits: [owned] });
const app = schema({ tables: [posts] });
const viaSchema = schema({
  traits: [owned],
  tables: [table("plain", { id: t.id(), title: t.text() })],
});

type PostInsert = (typeof app)["~byName"]["posts"]["~insert"];
type PostUpdate = (typeof app)["~byName"]["posts"]["~update"];
type PostRow = (typeof app)["~byName"]["posts"]["~row"];

expectTypeOf<keyof PostInsert>().toEqualTypeOf<"title" | "note">();
expectTypeOf<keyof PostUpdate>().toEqualTypeOf<"title" | "note">();
expectTypeOf<keyof PostRow>().toEqualTypeOf<"id" | "title" | "owner" | "note">();

type PlainInsert = (typeof viaSchema)["~byName"]["plain"]["~insert"];
type PlainUpdate = (typeof viaSchema)["~byName"]["plain"]["~update"];
expectTypeOf<keyof PlainInsert>().toEqualTypeOf<"title" | "note">();
expectTypeOf<keyof PlainUpdate>().toEqualTypeOf<"title" | "note">();

// @ts-expect-error indexes sees the trait's own fields only
trait("bad", { fields: { a: t.text() }, indexes: (c) => [index(c.nope)] });
// @ts-expect-error meta must be JSON
trait("bad", { fields: { a: t.text() }, meta: { at: new Date() } });
