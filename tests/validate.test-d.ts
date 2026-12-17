/**
 * The typed validation surface.
 *
 * `validators(app)` is the boundary. It types one entry per table from the
 * schema value, so no declaration is merged into any other type and the
 * handles of a connected client carry no validation member.
 * `tests/validate-surface.test.ts` compiles the removed forms and checks that
 * each is a compile error.
 *
 * Guarded fields and the tenant key stay off the body.
 */

import { expectTypeOf } from "expect-type";

import type { Input, ValidationIssue } from "../src/contracts/index.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { v, validators, type Infer } from "../src/runtime/validate/index.js";
import type { Connected } from "../src/runtime/types.js";

const columns = {
  id: t.uuid(),
  title: t.text().validate([v.trim()]),
  secret: t.text().guarded(),
};

const app = schema({ tables: [table("tasks", columns), table("notes", { id: t.uuid() })] });
const tenant = schema({
  tables: [table("tasks", { id: t.uuid(), title: t.text() })],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
});

const shapes = validators(app);
const tenantApi = validators(tenant);

type Mark = { readonly "~input"?: true };

// One entry per table, with or without a rule on it.
expectTypeOf(shapes).toHaveProperty("tasks");
expectTypeOf(shapes).toHaveProperty("notes");
// @ts-expect-error a table that is not in the schema has no entry
void shapes.nope;

// The handle of a connected client has no validation member.
type Handle = Connected<typeof app>["tasks"];
expectTypeOf<
  Extract<keyof Handle["insert"], "validate" | "check" | "pick" | "omit">
>().toEqualTypeOf<never>();
expectTypeOf<Extract<keyof Handle["update"], "validate">>().toEqualTypeOf<never>();
expectTypeOf<Extract<keyof Handle["insert"], "~standard">>().toEqualTypeOf<never>();

// Insert body: the table's insert shape, without a guarded field.
type InsertBody = Infer<typeof shapes.tasks.insert>;
expectTypeOf<InsertBody>().toMatchTypeOf<{ readonly id: string; readonly title: string }>();
expectTypeOf<InsertBody>().toMatchTypeOf<Input<"tasks", typeof app>>();
expectTypeOf<Extract<keyof InsertBody, "secret">>().toEqualTypeOf<never>();
expectTypeOf<
  Extract<keyof Infer<typeof tenantApi.tasks.insert>, "tenantId">
>().toEqualTypeOf<never>();

expectTypeOf(shapes.tasks.insert.validate({ id: "a", title: "b" })).resolves.toMatchTypeOf<
  { readonly id: string; readonly title: string } & Mark
>();
expectTypeOf(shapes.tasks.insert.check({})).resolves.toEqualTypeOf<readonly ValidationIssue[]>();
expectTypeOf(shapes.tasks.insert.pick("title").validate({})).resolves.toEqualTypeOf<
  { readonly title: string } & Mark
>();
expectTypeOf(shapes.tasks.insert.omit("title").validate({})).resolves.toEqualTypeOf<
  { readonly id: string } & Mark
>();
expectTypeOf(shapes.tasks.insert.omit("title").pick("id").validate({})).resolves.toEqualTypeOf<
  { readonly id: string } & Mark
>();
expectTypeOf(shapes.tasks.insert.pick("title").strip().validate({})).resolves.toEqualTypeOf<
  { readonly title: string } & Mark
>();
expectTypeOf(shapes.tasks.insert["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(shapes.tasks.insert["~standard"].version).toEqualTypeOf<1>();
expectTypeOf(shapes.tasks.insert.pick("title")["~standard"].vendor).toEqualTypeOf<"okmodel">();

// @ts-expect-error a field the table does not have
shapes.tasks.insert.pick("missing");
// @ts-expect-error a guarded field is not in the body
shapes.tasks.insert.pick("secret");

// Update takes the patch itself, every field optional.
expectTypeOf(shapes.tasks.update.validate({ title: "x" })).resolves.toHaveProperty("title");
expectTypeOf(shapes.tasks.update.validate({})).resolves.toHaveProperty("title");

// Row: a read is trusted, and `validate` returns its input.
type Row = Infer<typeof shapes.tasks.row>;
expectTypeOf<Parameters<(typeof shapes.tasks.row)["validate"]>[0]>().toEqualTypeOf<Row>();
expectTypeOf<Row>().toMatchTypeOf<{ readonly id: string; readonly title: string }>();
expectTypeOf(shapes.tasks.row.jsonSchema("draft-07")).toEqualTypeOf<Record<string, unknown>>();

// `filters(spec)` is a Standard Schema for the request of a list endpoint.
const listing = shapes.tasks.filters({ allow: { title: ["eq"] }, sort: ["title"] });
expectTypeOf(listing["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(listing["~standard"].jsonSchema.input({ target: "draft-07" })).toEqualTypeOf<
  Record<string, unknown>
>();
expectTypeOf(listing.jsonSchema("openapi-3.0")).toEqualTypeOf<Record<string, unknown>>();
expectTypeOf(listing["~standard"].validate({})).toMatchTypeOf<
  { readonly value: unknown } | { readonly issues: readonly ValidationIssue[] } | Promise<unknown>
>();
// @ts-expect-error a hidden or unknown operator is not a filter operator
shapes.tasks.filters({ allow: { title: ["path"] } });
