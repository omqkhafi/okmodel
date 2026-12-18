/**
 * Types of the route shapes: `key`, `updateBy`, `insertIn`, and `scope`.
 *
 * A column name is checked against the table, and the value a shape returns
 * has the columns' types under the column names.
 */

import { expectTypeOf } from "expect-type";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { validators, type Infer } from "../src/runtime/validate/index.js";

const projects = table("projects", { id: t.integer().primaryKey(), name: t.text() });
const tasks = table("tasks", {
  id: t.uuid().primaryKey(),
  projectId: t.integer().references("projects"),
  slug: t.text().unique(),
  title: t.text(),
  done: t.boolean().default(false),
});
const loose = table("loose", { code: t.text().primaryKey() });
const app = schema({ tables: [projects, tasks, loose] });
const shapes = validators(app);

// key
const primary = shapes.tasks.key();
expectTypeOf<Infer<typeof primary>>().toEqualTypeOf<{ readonly id: string }>();
const bySlug = shapes.tasks.key("slug");
expectTypeOf<Infer<typeof bySlug>>().toEqualTypeOf<{ readonly slug: string }>();
const mapped = shapes.tasks.key({ taskId: "id", pid: "projectId" });
expectTypeOf<Infer<typeof mapped>>().toEqualTypeOf<{
  readonly id: string;
  readonly projectId: number;
}>();
expectTypeOf(mapped.path[0]?.param).toEqualTypeOf<"taskId" | "pid" | undefined>();
expectTypeOf(mapped.path[0]?.column).toEqualTypeOf<"id" | "projectId" | undefined>();
const plain = shapes.projects.key();
expectTypeOf<Infer<typeof plain>>().toEqualTypeOf<{ readonly id: number }>();
// a table with no `id` column falls back to loose keys
const fallback = shapes.loose.key();
expectTypeOf<Infer<typeof fallback>>().toEqualTypeOf<{ readonly [field: string]: unknown }>();

// @ts-expect-error a column the table does not have
shapes.tasks.key("nope");
// @ts-expect-error a mapped column the table does not have
shapes.tasks.key({ taskId: "nope" });
// @ts-expect-error a table that is not in the schema has no route shapes
shapes.nope.key();

// updateBy: the key and the patch, and the patch leaves the mapped columns out
const patch = shapes.tasks.updateBy({ pid: "projectId", taskId: "id" });
expectTypeOf<Infer<typeof patch>>().toMatchTypeOf<{
  readonly id: string;
  readonly projectId: number;
}>();
expectTypeOf<Infer<typeof patch>["title"]>().toEqualTypeOf<string | undefined>();
const plainPatch = shapes.tasks.updateBy();
expectTypeOf<Infer<typeof plainPatch>["title"]>().toEqualTypeOf<string | undefined>();
// @ts-expect-error a column the table does not have
shapes.tasks.updateBy({ taskId: "nope" });

// insertIn: the insert body with the mapped column typed from the row
const body = shapes.tasks.insertIn({ pid: "projectId" });
expectTypeOf<Infer<typeof body>["projectId"]>().toEqualTypeOf<number>();
expectTypeOf<Infer<typeof body>["title"]>().toEqualTypeOf<string>();
// @ts-expect-error insertIn needs the map
shapes.tasks.insertIn();
// @ts-expect-error a column the table does not have
shapes.tasks.insertIn({ pid: "nope" });

// scope: the mapped fields only
const parent = shapes.tasks.scope({ pid: "projectId" });
expectTypeOf<Infer<typeof parent>>().toEqualTypeOf<{ readonly projectId: number }>();
// @ts-expect-error scope needs the map
shapes.tasks.scope();

// Each is a Standard Schema with a JSON Schema and a path
expectTypeOf(parent["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(parent.jsonSchema()).toEqualTypeOf<Record<string, unknown>>();
