/**
 * Validators that need no connection.
 *
 * One implementation builds every validator: the ones on the client's table
 * handle (`db.notes.insert.pick(...)`) and the ones on the schema value
 * (`app.input.notes.insert`, `app.output.notes`). A validator reads the built
 * schema and nothing else. The engine loads on the first call.
 */

import { OkmError, throwNamed } from "../../contracts/error.js";
import type { TableModel } from "../../dialects/pg/model.js";
import type { AnyTable, FilterSpec } from "../../dialects/pg/table.js";
import { filterValidator } from "./filters.js";
import { jsonSchemaOf } from "./jsonschema.js";
import { loadedEngine, loadEngine, settled } from "./load.js";
import { validationGate } from "./places.js";

/** What a validator reads from a built schema. */
export type Base = {
  readonly table: string;
  readonly model: TableModel;
  readonly source: AnyTable;
  /** The schema's `validation` option, as stored. */
  readonly flag: unknown;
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
  readonly validation?: unknown;
  readonly tables: readonly AnyTable[];
  readonly model: Readonly<Record<string, TableModel>>;
  readonly tenancy?: { readonly key: string; readonly keys?: readonly string[] };
};

type Op = "insert" | "update";

/**
 * Tenant key field names of a schema.
 *
 * @param schema - The built schema
 * @returns The key fields, or none without tenancy
 */
export function tenantKeys(schema: Built): readonly string[] {
  const tenancy = schema.tenancy;
  if (tenancy === undefined) return [];
  if (tenancy.keys !== undefined && tenancy.keys.length > 0) return tenancy.keys;
  return [tenancy.key];
}

/**
 * Reads what one table's validators need.
 *
 * @param schema - The built schema
 * @param table - Table name
 * @returns The base, or `undefined` for a name the schema does not have
 */
export function baseOf(schema: Built, table: string): Base | undefined {
  const source = schema.tables.find((item) => item.name === table);
  const model = schema.model[table];
  if (source === undefined || model === undefined) return undefined;
  return { table, model, source, flag: schema.validation, tenant: tenantKeys(schema) };
}

/**
 * Builds the validator for one operation.
 *
 * It is a Standard Schema (`~standard.validate`) and has `validate`, `check`,
 * `pick`, `omit`, and `strip`. `pick` and `omit` return the same kind of
 * object, so the result of `insert.pick("title")` is a Standard Schema too.
 *
 * @param base - The table
 * @param op - Insert or update
 * @param shape - Fields kept, fields dropped, and whether an unknown key is dropped
 * @param patchSet - Treat a `{ set }` body as its `set`, as `update.validate` always has
 * @returns The validator
 */
export function validator(
  base: Base,
  op: Op,
  shape: Shape = {},
  patchSet = false,
): Record<string, unknown> {
  const spec = { ...base, op, ...shape };
  const json = (io: "input" | "output", options: unknown): Record<string, unknown> =>
    jsonSchemaOf(spec, io, options);
  const run = (body: unknown, mode: "valid" | "check" | "standard"): Promise<unknown> => {
    const given = patchSet && mode !== "standard" ? patchOf(body) : body;
    const ready = loadedEngine();
    if (ready !== undefined) return settled(() => ready.stand(spec, given, mode));
    return loadEngine().then((engine) => engine.stand(spec, given, mode));
  };
  // Once the engine has loaded, a body with no async rule is answered without a promise.
  const standard = (value: unknown): unknown => {
    const ready = loadedEngine();
    if (ready === undefined) return run(value, "standard");
    try {
      return ready.stand(spec, value, "standard");
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return {
    validate: (body: unknown) => run(body, "valid"),
    check: (body: unknown) => run(body, "check"),
    pick: (...fields: string[]) =>
      validator(base, op, { ...shape, pick: narrow(base, shape.pick, fields) }, patchSet),
    omit: (...fields: string[]) =>
      validator(
        base,
        op,
        { ...shape, omit: [...(shape.omit ?? []), ...named(base, fields)] },
        patchSet,
      ),
    strip: () => validator(base, op, { ...shape, strip: true }, patchSet),
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: standard,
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
 * Checks that every name is a column of the table.
 *
 * A name the table does not have is OKM1120 with the accepted names and the
 * nearest column, so `pick("titel")` fails where it is written.
 *
 * @param base - The table
 * @param fields - Names given to `pick` or `omit`
 * @returns The same names
 */
function named(base: Base, fields: readonly string[]): readonly string[] {
  const names = base.model.columns.map((column) => column.field);
  for (const field of fields) {
    if (names.includes(field)) continue;
    throwNamed(
      "OKM1120",
      field,
      names,
      `Field ${field} is not on ${base.table}. Accepted names: ${[...names].sort().join(", ")}.`,
    );
  }
  return fields;
}

function patchOf(body: unknown): unknown {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const set = (body as { readonly set?: unknown }).set;
    if (typeof set === "object" && set !== null && !Array.isArray(set)) return set;
  }
  return body;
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
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: json, output: json },
    },
  };
}

/**
 * Adds `input` and `output` to a built schema.
 *
 * Both are read on first use. `input.<table>` has `insert`, `update`, and `filters`.
 * A table whose validation is off is on `input` but not enumerable, and
 * reading it throws OKM1202, because a boundary that validates nothing is a
 * mistake to find now and not in production.
 *
 * @param built - The schema value `schema()` is about to return
 */
export function attachBoundary(built: object): void {
  const schema = built as Built;
  let input: object | undefined;
  let output: object | undefined;
  Object.defineProperties(built, {
    input: {
      configurable: true,
      get: () => (input ??= inputOf(schema)),
    },
    output: {
      configurable: true,
      get: () => (output ??= outputOf(schema)),
    },
  });
}

function inputOf(schema: Built): object {
  const found: Record<string, unknown> = {};
  for (const source of schema.tables) {
    const base = baseOf(schema, source.name);
    if (base === undefined) continue;
    const on = validationGate(schema.validation, source) !== undefined;
    let pair: object | undefined;
    Object.defineProperty(found, source.name, {
      enumerable: on,
      get: () => {
        if (!on) refuseOff(source.name);
        return (pair ??= Object.freeze({
          insert: validator(base, "insert"),
          update: validator(base, "update"),
          filters: (spec: FilterSpec) =>
            filterValidator(base, spec, (name) => baseOf(schema, name)),
        }));
      },
    });
  }
  return Object.freeze(found);
}

function outputOf(schema: Built): object {
  const found: Record<string, unknown> = {};
  for (const source of schema.tables) {
    const base = baseOf(schema, source.name);
    if (base === undefined) continue;
    let one: object | undefined;
    Object.defineProperty(found, source.name, {
      enumerable: true,
      get: () => (one ??= reader(base)),
    });
  }
  return Object.freeze(found);
}

function refuseOff(table: string): never {
  throw new OkmError(
    "OKM1202",
    `Table ${table} has validation off, so it has no input validators.`,
    {
      kind: "invalid",
      table,
      fix: {
        summary: `Set validation: true on table ${table} or on schema(), or leave this table out of the boundary.`,
      },
    },
  );
}
