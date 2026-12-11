/**
 * An identity column in a composite primary key.
 *
 * `primaryKey: ["orgId", "seq"]` accepts the identity column, insert still omits it, update takes
 * neither key column, and the key type of the table is the pair.
 */

import { expectTypeOf } from "expect-type";

import { table, t, type BigintText } from "../src/dialects/pg/index.js";

/** The key columns of a table type: the row's columns that update leaves out. */
type KeyOf<T extends { readonly "~row": object; readonly "~update": object }> = Exclude<
  keyof T["~row"],
  keyof T["~update"]
>;

const entries = table(
  "entries",
  { orgId: t.integer(), seq: t.identity(), note: t.text() },
  { primaryKey: ["orgId", "seq"] },
);

const integerEntries = table(
  "integer_entries",
  { orgId: t.integer(), seq: t.integerIdentity(), note: t.text() },
  { primaryKey: ["orgId", "seq"] },
);

expectTypeOf<(typeof entries)["~insert"]>().toEqualTypeOf<{
  readonly orgId: number;
  readonly note: string;
}>();
expectTypeOf<(typeof entries)["~row"]>().toEqualTypeOf<{
  readonly orgId: number;
  readonly seq: BigintText;
  readonly note: string;
}>();
expectTypeOf<(typeof entries)["~update"]>().toEqualTypeOf<{ readonly note: string | undefined }>();
expectTypeOf<(typeof integerEntries)["~row"]["seq"]>().toEqualTypeOf<number>();
expectTypeOf<keyof (typeof integerEntries)["~insert"]>().toEqualTypeOf<"orgId" | "note">();

// The key type is the pair of columns the list names.
expectTypeOf<KeyOf<typeof entries>>().toEqualTypeOf<"orgId" | "seq">();

table(
  "bad",
  { orgId: t.integer(), seq: t.identity() },
  // @ts-expect-error a column that is not in the table is not a key column
  { primaryKey: ["orgId", "nope"] },
);
