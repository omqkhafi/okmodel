/**
 * The typed validation surface.
 *
 * This program includes `okmodel/validate`, so the augmentation is active.
 * `tests/validate-surface.test.ts` compiles a program that does not import it
 * and checks that the members are absent.
 *
 * The effective setting is the table's `validation`, else the schema's, in
 * boolean or object form. Guarded fields and the tenant key stay off the body.
 */

import { expectTypeOf } from "expect-type";

import type { Input, ValidationIssue } from "../src/contracts/index.js";
import { schema, table, text, uuid } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import type { InputBody } from "../src/runtime/validate/surface.js";
import type { Connected } from "../src/runtime/types.js";

const columns = {
  id: uuid(),
  title: text(),
  secret: text().guarded(),
};

const on = schema({ tables: [table("tasks", columns)], validation: true });
const off = schema({ tables: [table("tasks", columns)] });
const objectOn = schema({
  tables: [table("tasks", columns)],
  validation: { onRead: false, style: "section" },
});
const objectOff = schema({ tables: [table("tasks", columns)], validation: { enabled: false } });
const tableOff = schema({
  tables: [table("tasks", columns, { validation: false })],
  validation: true,
});
const tableOn = schema({ tables: [table("tasks", columns, { validation: true })] });
const tableObject = schema({
  tables: [table("tasks", columns, { validation: { enabled: true, style: "inline" } })],
});
const tableObjectOff = schema({
  tables: [table("tasks", columns, { validation: { enabled: false } })],
  validation: true,
});
const tenant = schema({
  tables: [table("tasks", { id: uuid(), title: text() })],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  validation: true,
});

type HasValidate<T> = T extends { readonly validate: (...args: never[]) => unknown } ? true : false;

expectTypeOf<HasValidate<Connected<typeof on>["tasks"]["insert"]>>().toEqualTypeOf<true>();
expectTypeOf<HasValidate<Connected<typeof off>["tasks"]["insert"]>>().toEqualTypeOf<false>();
expectTypeOf<HasValidate<Connected<typeof objectOn>["tasks"]["insert"]>>().toEqualTypeOf<true>();
expectTypeOf<HasValidate<Connected<typeof objectOff>["tasks"]["insert"]>>().toEqualTypeOf<false>();
expectTypeOf<HasValidate<Connected<typeof tableOff>["tasks"]["insert"]>>().toEqualTypeOf<false>();
expectTypeOf<HasValidate<Connected<typeof tableOn>["tasks"]["insert"]>>().toEqualTypeOf<true>();
expectTypeOf<HasValidate<Connected<typeof tableObject>["tasks"]["insert"]>>().toEqualTypeOf<true>();
expectTypeOf<
  HasValidate<Connected<typeof tableObjectOff>["tasks"]["insert"]>
>().toEqualTypeOf<false>();
expectTypeOf<HasValidate<Connected<typeof on>["tasks"]["update"]>>().toEqualTypeOf<true>();
expectTypeOf<HasValidate<Connected<typeof off>["tasks"]["update"]>>().toEqualTypeOf<false>();
expectTypeOf<HasValidate<Connected<typeof tableOn>["tasks"]["update"]>>().toEqualTypeOf<true>();

type OnInsert = Connected<typeof on>["tasks"]["insert"];
type OnBody = InputBody<typeof on, "tasks">;
type Mark = { readonly "~input"?: true };

expectTypeOf<OnBody>().toEqualTypeOf<
  { readonly id: string; readonly title: string } & Mark extends infer B ? B : never
>();
expectTypeOf<OnBody>().toMatchTypeOf<Input<"tasks", typeof on>>();
expectTypeOf<Extract<keyof OnBody, "secret">>().toEqualTypeOf<never>();
expectTypeOf<Extract<keyof InputBody<typeof tenant, "tasks">, "tenantId">>().toEqualTypeOf<never>();

declare const insert: OnInsert;
expectTypeOf(insert.validate({ id: "a", title: "b" })).resolves.toEqualTypeOf<{
  readonly id: "a";
  readonly title: "b";
}>();
expectTypeOf(insert.validate([{ id: "a", title: "b" }])).resolves.toMatchTypeOf<
  readonly { readonly id: string; readonly title: string }[]
>();
expectTypeOf(insert.check({})).resolves.toEqualTypeOf<readonly ValidationIssue[]>();
expectTypeOf(insert.pick("title").validate({})).resolves.toEqualTypeOf<
  { readonly title: string } & Mark
>();
expectTypeOf(insert.omit("title").validate({})).resolves.toEqualTypeOf<
  { readonly id: string } & Mark
>();
expectTypeOf(insert["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(insert["~standard"].version).toEqualTypeOf<1>();

declare const update: Connected<typeof on>["tasks"]["update"];
expectTypeOf(update.validate({ title: "x" })).resolves.toEqualTypeOf<{ readonly title: "x" }>();
expectTypeOf(update.validate({ set: { title: "x" } })).resolves.toEqualTypeOf<{
  readonly set: { readonly title: "x" };
}>();

// The write methods keep their own signatures.
declare const plain: Connected<typeof off>["tasks"]["insert"];
expectTypeOf(plain).toBeFunction();
expectTypeOf(insert).toBeFunction();

// @ts-expect-error a field the table does not have
insert.pick("missing");

// The schema value carries the validators, and no connection is needed to type them.
expectTypeOf(on.input.tasks.insert.validate({})).resolves.toMatchTypeOf<{
  readonly id: string;
  readonly title: string;
}>();
expectTypeOf(on.input.tasks.insert["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(on.input.tasks.insert.pick("title").validate({})).resolves.toEqualTypeOf<
  { readonly title: string } & Mark
>();
expectTypeOf(on.input.tasks.insert.omit("title").pick("id").validate({})).resolves.toEqualTypeOf<
  { readonly id: string } & Mark
>();
expectTypeOf(on.input.tasks.insert.pick("title").strip().validate({})).resolves.toEqualTypeOf<
  { readonly title: string } & Mark
>();
expectTypeOf(on.input.tasks.update.validate({})).resolves.toHaveProperty("title");
expectTypeOf<Extract<keyof typeof on.input.tasks.insert.pick, "secret">>().toEqualTypeOf<never>();
expectTypeOf<Parameters<(typeof on.output.tasks)["validate"]>[0]>().toMatchTypeOf<{
  readonly id: string;
  readonly title: string;
}>();

// A table whose validation is off is not on `input`, and `output` has every table.
// @ts-expect-error validation is off for this table
void tableOff.input.tasks;
expectTypeOf<(typeof tableOff.output.tasks)["check"]>().toBeFunction();

// @ts-expect-error a guarded field is not in the body
on.input.tasks.insert.pick("secret");

// `filters(spec)` is a Standard Schema for the request of a list endpoint.
const listing = on.input.tasks.filters({ allow: { title: ["eq"] }, sort: ["title"] });
expectTypeOf(listing["~standard"].vendor).toEqualTypeOf<"okmodel">();
expectTypeOf(listing["~standard"].jsonSchema.input({ target: "draft-07" })).toEqualTypeOf<
  Record<string, unknown>
>();
expectTypeOf(listing["~standard"].validate({})).toMatchTypeOf<
  { readonly value: unknown } | { readonly issues: readonly ValidationIssue[] } | Promise<unknown>
>();
// @ts-expect-error a hidden or unknown operator is not a filter operator
on.input.tasks.filters({ allow: { title: ["path"] } });
