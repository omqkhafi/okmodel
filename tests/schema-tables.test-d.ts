/**
 * Types of `schemaTables(app)` and `filtersJsonSchema(tables, table, spec)`.
 *
 * Table and field names come from the schema value. The same facts read back from JSON are
 * untyped data, and `filtersJsonSchema` takes both.
 */

import { expectTypeOf } from "expect-type";

import { one, schema, t, table } from "../src/dialects/pg/index.js";
import {
  filtersJsonSchema,
  schemaTables,
  type FieldFacts,
  type TableData,
  type TableFacts,
  type TablesInput,
} from "../src/runtime/validate/index.js";

const owners = table("owners", { id: t.text().primaryKey(), name: t.text() });
const tasks = table(
  "tasks",
  {
    id: t.uuid().primaryKey(),
    title: t.text(),
    dueAt: t.timestamptz().nullable(),
    ownerId: t.text().references("owners"),
  },
  { relations: { owner: one("owners", "ownerId") } },
);
const app = schema({ tables: [tasks, owners] });
const tables = schemaTables(app);

// One entry per table, keyed by the name the schema gives it.
expectTypeOf(tables).toHaveProperty("tasks");
expectTypeOf(tables).toHaveProperty("owners");
expectTypeOf<keyof typeof tables>().toEqualTypeOf<"tasks" | "owners">();

// The known field names are exact. A name the type leaves out reads as possibly missing.
expectTypeOf(tables.tasks.fields.dueAt).toEqualTypeOf<FieldFacts>();
expectTypeOf(tables.tasks.fields.dueAt.sqlName).toBeString();
expectTypeOf(tables.tasks.fields.dueAt.nullable).toBeBoolean();
expectTypeOf(tables.tasks.fields.dueAt.hidden).toEqualTypeOf<boolean | "filter">();
expectTypeOf(tables.tasks.fields.unknown).toEqualTypeOf<FieldFacts | undefined>();
expectTypeOf(tables.tasks.sqlName).toBeString();
expectTypeOf(tables.tasks.primaryKey).toEqualTypeOf<readonly string[]>();
expectTypeOf(tables.tasks.search).toEqualTypeOf<readonly string[]>();
expectTypeOf(tables.tasks.relations).toEqualTypeOf<Readonly<Record<string, string>>>();

// `field` gives a field name or nothing.
expectTypeOf(tables.tasks.field("due_at")).toEqualTypeOf<string | undefined>();
expectTypeOf<TableFacts>().toExtend<TableData>();
// A parsed JSON table has no `field`.
expectTypeOf<keyof TableData>().not.toEqualTypeOf<keyof TableFacts>();
expectTypeOf(tables).toExtend<TablesInput>();

// A table that is not in the schema is a compile error.
// @ts-expect-error no table named nope
void tables.nope;

// `filtersJsonSchema` takes the typed facts and the same value read back from JSON.
expectTypeOf(filtersJsonSchema(tables, "tasks", { allow: { title: ["eq"] } })).toEqualTypeOf<
  Record<string, unknown>
>();
expectTypeOf(
  filtersJsonSchema(tables, "tasks", { sort: ["title"] }, { target: "draft-07" }),
).toEqualTypeOf<Record<string, unknown>>();
const stored: TablesInput = JSON.parse(JSON.stringify(tables)) as TablesInput;
filtersJsonSchema(stored, "tasks", { relations: { owner: ["name"] } });
// @ts-expect-error an operator that filters() does not apply
filtersJsonSchema(tables, "tasks", { allow: { title: ["nope"] } });
// @ts-expect-error the table is a string
filtersJsonSchema(tables, 1, {});
