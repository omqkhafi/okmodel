/**
 * The request boundary: `validators(app)`.
 *
 * One implementation builds every validator. A validator reads the built
 * schema and nothing else, so it needs no client and no connection. It exists
 * for every table, with or without a rule on it.
 */

import type { TableModel } from "../../dialects/pg/model.js";
import type { AnyTable, FilterSpec } from "../../dialects/pg/table.js";
import { effectiveTable } from "../../dialects/pg/constraint-index.js";
import { stand, tenantKeys } from "./engine.js";
import { filterValidator } from "./filters.js";
import { jsonSchemaOf } from "./jsonschema.js";
import type { Held } from "./kinds.js";
import { named } from "./names.js";
import { route } from "./route.js";
import { tablesOf } from "./tables.js";

/** What a validator reads from a built schema. */
export type Base = {
  readonly table: string;
  readonly model: TableModel;
  readonly source: AnyTable;
  /** The effective columns by field: what `schema()` built after traits and defaults. */
  readonly held: Held;
  /** Tenant key field names. */
  readonly tenant: readonly string[];
};

/** Narrowing a validator carries: `pick`, `omit`, and `strip`. */
export type Shape = {
  readonly pick?: readonly string[];
  readonly omit?: readonly string[];
  readonly strip?: boolean;
};

/** The part of a built schema this module reads. */
export type Built = {
  readonly tables: readonly AnyTable[];
  readonly model: Readonly<Record<string, TableModel>>;
  readonly tenancy?: { readonly key: string; readonly keys?: readonly string[] };
};

type Op = "insert" | "update";

/**
 * Reads what one table's validators need.
 *
 * @param schema - The built schema
 * @param table - Table name
 * @returns The base, or `undefined` for a name the schema does not have or a value `schema()` did not return
 */
export function baseOf(schema: Built, table: string): Base | undefined {
  const source = schema.tables.find((item) => item.name === table);
  const model = schema.model[table];
  const held = effectiveTable(schema, table)?.byField;
  if (source === undefined || model === undefined || held === undefined) return undefined;
  return { table, model, source, held, tenant: tenantKeys(schema.tenancy) };
}

/**
 * Runs a call that may answer now or later and always returns a promise.
 *
 * A throw becomes a rejection, as it would in an `async` function.
 *
 * @param call - The engine call
 * @returns A promise of what the call returns
 */
function settled<T>(call: () => T | PromiseLike<T>): Promise<T> {
  try {
    return Promise.resolve(call());
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Builds the validator for one operation.
 *
 * It is a Standard Schema (`~standard.validate`) and has `validate`, `check`,
 * `pick`, `omit`, `strip`, and `jsonSchema`. `pick` and `omit` return the same
 * kind of object, so the result of `insert.pick("title")` is a Standard Schema
 * too.
 *
 * @param base - The table
 * @param op - Insert or update
 * @param shape - Fields kept, fields dropped, and whether an unknown key is dropped
 * @returns The validator
 */
export function validator(base: Base, op: Op, shape: Shape = {}): Record<string, unknown> {
  const spec = { ...base, op, ...shape };
  const json = (io: "input" | "output", options: unknown): Record<string, unknown> =>
    jsonSchemaOf(spec, io, options);
  const run = (body: unknown, mode: "valid" | "check" | "standard"): Promise<unknown> =>
    settled(() => stand(spec, body, mode));
  return {
    validate: (body: unknown) => run(body, "valid"),
    check: (body: unknown) => run(body, "check"),
    pick: (...fields: string[]) =>
      validator(base, op, { ...shape, pick: narrow(base, shape.pick, fields) }),
    omit: (...fields: string[]) =>
      validator(base, op, { ...shape, omit: [...(shape.omit ?? []), ...named(base, fields)] }),
    strip: () => validator(base, op, { ...shape, strip: true }),
    jsonSchema: (target?: string) => json("input", { target: target ?? "draft-2020-12" }),
    // A body with no async rule is answered without a promise.
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: (value: unknown): unknown => {
        try {
          return stand(spec, value, "standard");
        } catch (error) {
          return Promise.reject(error);
        }
      },
      jsonSchema: {
        input: (options: unknown) => json("input", options),
        output: (options: unknown) => json("output", options),
      },
    },
  };
}

function narrow(
  base: Base,
  kept: readonly string[] | undefined,
  fields: readonly string[],
): readonly string[] {
  named(base, fields);
  return kept === undefined ? fields : kept.filter((field) => fields.includes(field));
}

/**
 * Builds the validator for what a read returns.
 *
 * A read is trusted: `validate` returns the value unchanged and `check` finds
 * no issue. The object exists to be a Standard Schema with a JSON Schema.
 *
 * @param base - The table
 * @param shape - Fields kept and dropped
 * @returns The validator
 */
export function reader(base: Base, shape: Shape = {}): Record<string, unknown> {
  const json = (options: unknown): Record<string, unknown> =>
    jsonSchemaOf({ ...base, op: "read", ...shape }, "output", options);
  return {
    validate: (body: unknown) => Promise.resolve(body),
    check: () => Promise.resolve([]),
    pick: (...fields: string[]) =>
      reader(base, { ...shape, pick: narrow(base, shape.pick, fields) }),
    omit: (...fields: string[]) =>
      reader(base, { ...shape, omit: [...(shape.omit ?? []), ...named(base, fields)] }),
    jsonSchema: (target?: string) => json({ target: target ?? "draft-2020-12" }),
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: json, output: json },
    },
  };
}

/**
 * The request boundary of a schema.
 *
 * Each table has `insert`, `update`, `row`, `filters(spec)`, and the route shapes
 * `key`, `updateBy`, `insertIn`, and `scope`, built on first read. A route shape is
 * built when it is called. The schema is read once, here, and never again.
 *
 * @param built - The schema value `schema()` returned
 * @returns One entry per table
 */
export function validators(built: object): object {
  const schema = built as Built;
  const found: Record<string, unknown> = {};
  for (const source of schema.tables) {
    const base = baseOf(schema, source.name);
    if (base === undefined) continue;
    let one: object | undefined;
    Object.defineProperty(found, source.name, {
      enumerable: true,
      get: () =>
        (one ??= Object.freeze({
          insert: validator(base, "insert"),
          update: validator(base, "update"),
          row: reader(base),
          key: (...args: unknown[]) => route(base, "key", args),
          updateBy: (...args: unknown[]) => route(base, "updateBy", args),
          insertIn: (...args: unknown[]) => route(base, "insertIn", args),
          scope: (...args: unknown[]) => route(base, "scope", args),
          filters: (spec: FilterSpec) => filterValidator(tablesOf(schema), source.name, spec),
        })),
    });
  }
  return Object.freeze(found);
}
