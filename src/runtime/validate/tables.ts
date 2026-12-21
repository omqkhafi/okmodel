/**
 * `schemaTables(app)`: the facts of a schema that a tool needs and no query does.
 *
 * Field and SQL names, column facts, the fields `search:` accepts, and the relation names, read
 * from the effective column state `schema()` already keeps (after traits, casing, and `defaults`),
 * never from the declared builders. Nothing runs inside `schema()` or `connect()`: the facts are
 * built on the first call, once per schema value, and a query never reads them.
 *
 * The result is plain data that `JSON.stringify` writes and `JSON.parse` reads back, so
 * {@link filtersJsonSchema} works from a stored facts file with no app code. The one method,
 * `field`, is on the prototype and is not in the JSON.
 */

import { OkmError } from "../../contracts/error.js";
import { effectiveTable } from "../../dialects/pg/constraint-index.js";
import type { Named } from "./surface.js";

/** Time mode of a date or time column, after `defaults.time`. */
type TimeMode = "iso" | "date" | "temporal";

/**
 * What one column is.
 *
 * `dataType` is the printed SQL type, so a vector column reads `vector(1536)` and an array reads
 * `text[]`.
 */
export type FieldFacts = {
  /** SQL column name, after casing and `.sqlName()`. */
  readonly sqlName: string;
  /** Printed SQL type. */
  readonly dataType: string;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  /** The database or the client fills the column when an insert leaves it out. */
  readonly hasDefault: boolean;
  /** `true` is never read by default. `"filter"` is also usable in `where` and `orderBy`. */
  readonly hidden: boolean | "filter";
  readonly sensitive: boolean;
  /** A `json` or `jsonb` column. */
  readonly json: boolean;
  /** Input may set the column on insert: it is not generated, hidden from writes, guarded, or sealed. */
  readonly insertable: boolean;
  /** Name of the trait that added the column. Absent on the table's own columns. */
  readonly trait?: string;
  /** `true` when the database computes the column. Absent otherwise. It is not `hasDefault`. */
  readonly generated?: true;
  /** Mode of a date or time column. Absent on other columns. */
  readonly time?: TimeMode;
  /** How a `bigint` or `numeric` column reads when it is not the default text. Absent otherwise. */
  readonly as?: "number" | "bigint";
  /** Labels of a Postgres enum column. Absent otherwise. */
  readonly values?: readonly string[];
};

/**
 * One table as plain data: what {@link filtersJsonSchema} reads, and what JSON keeps.
 *
 * `Field` names the columns the table type knows. A column the type leaves out, such as a hidden
 * one or one a trait added, is in `fields` at runtime, so an unknown name reads as possibly
 * missing.
 *
 * @typeParam Field - The field names the table type knows
 */
export type TableData<Field extends string = string> = {
  /** SQL table name, after casing and `.sqlName()`. */
  readonly sqlName: string;
  /** Schema the table sets with its `namespace` option. Absent on a table that does not set one. */
  readonly namespace?: string;
  /** Primary key field names, in key order. */
  readonly primaryKey: readonly string[];
  readonly fields: Readonly<Record<Field, FieldFacts>> &
    Readonly<Record<string, FieldFacts | undefined>>;
  /** Relation name to the key of the related table. */
  readonly relations: Readonly<Record<string, string>>;
  /** The fields `search:` accepts: `tsvector` columns that are not closed by `.hidden()`. */
  readonly search: readonly string[];
  /**
   * Traits that apply to the table, by name, with the `meta` each one declared.
   *
   * A trait without `meta` is `null`. Not in the catalog or its hash.
   */
  readonly traits: Readonly<Record<string, unknown>>;
};

/**
 * One table of {@link schemaTables}.
 *
 * @typeParam Field - The field names the table type knows
 */
export type TableFacts<Field extends string = string> = TableData<Field> & {
  /**
   * The field a SQL column name belongs to.
   *
   * @param sqlName - SQL column name
   * @returns The field name, or `undefined` when no column has that SQL name
   */
  field(sqlName: string): string | undefined;
};

/** The names a table type lists: its row, and the columns it was declared with. */
type FieldsOf<T> =
  | (T extends { readonly "~row": infer R } ? keyof R : never)
  | (T extends { readonly columns: infer C } ? keyof C : never);

/**
 * What `schemaTables(app)` returns: one entry per table, keyed by the name the schema gives it.
 *
 * @typeParam S - The built schema
 */
export type SchemaTables<S extends Named> = {
  readonly [K in keyof S["~byName"] & string]: TableFacts<FieldsOf<S["~byName"][K]> & string>;
};

/**
 * What {@link filtersJsonSchema} takes: `schemaTables(app)`, or the same value read back from
 * JSON. It reads the fields and the relations of each table.
 */
export type TablesInput = Readonly<
  Record<
    string,
    {
      readonly fields: Readonly<Record<string, FieldFacts | undefined>>;
      readonly relations: Readonly<Record<string, string>>;
    }
  >
>;

/** The model a built schema keeps for each table. */
type BuiltModel = {
  readonly model: Readonly<
    Record<
      string,
      {
        readonly sql: string;
        readonly namespace?: string;
        readonly primary: readonly string[];
        readonly columns: readonly {
          readonly field: string;
          readonly sql: string;
          readonly dataType: string;
          readonly nullable?: boolean;
          readonly hidden: boolean | "filter";
          readonly sensitive: boolean;
          readonly time?: TimeMode;
          readonly fill?: unknown;
        }[];
        readonly relations: readonly { readonly name: string; readonly table: string }[];
        readonly traits?: readonly {
          readonly name: string;
          readonly sealed?: readonly string[];
          readonly meta?: unknown;
        }[];
      }
    >
  >;
};

const built = new WeakMap<object, object>();
const reverse = new WeakMap<object, ReadonlyMap<string, string>>();

/** The one method a table has. It lives here, so a table object is plain data. */
const TABLE: { field(this: TableData, sqlName: string): string | undefined } = {
  field(sqlName) {
    let names = reverse.get(this);
    if (names === undefined) {
      const found = new Map<string, string>();
      for (const [field, facts] of Object.entries(this.fields)) found.set(facts.sqlName, field);
      names = found;
      reverse.set(this, names);
    }
    return names.get(sqlName);
  },
};

/**
 * The facts of every table of a schema.
 *
 * Built on the first call and kept per schema value. The result is deep-frozen and
 * JSON-serializable, and reading it touches no catalog.
 *
 * @param app - The value `schema()` returned
 * @returns One entry per table
 * @throws OkmError OKM1120 for a value `schema()` did not return
 */
export function schemaTables<const S extends Named>(app: S): SchemaTables<S> {
  return tablesOf(app) as unknown as SchemaTables<S>;
}

/** {@link schemaTables} for a value the boundary holds as a plain object. */
export function tablesOf(app: object): TablesInput {
  let held = built.get(app);
  if (held === undefined) {
    held = make(app);
    built.set(app, held);
  }
  return held as TablesInput;
}

function refuse(): never {
  throw new OkmError("OKM1120", "schemaTables() takes a schema() value.", {
    fix: { summary: "Pass the value schema() returns." },
  });
}

function make(app: object): object {
  const model = (app as Partial<BuiltModel>).model;
  if (typeof model !== "object" || model === null) return refuse();
  const tables: Record<string, object> = Object.create(null) as Record<string, object>;
  for (const name of Object.keys(model)) {
    const one = model[name];
    const held = effectiveTable(app, name);
    if (one === undefined || held === undefined) return refuse();
    const fields: Record<string, FieldFacts> = Object.create(null) as Record<string, FieldFacts>;
    const search: string[] = [];
    const sealed = new Set<string>();
    const traits: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const applied of one.traits ?? []) {
      for (const field of applied.sealed ?? []) sealed.add(field);
      traits[applied.name] = deepFreeze(applied.meta === undefined ? null : applied.meta);
    }
    for (const column of one.columns) {
      const state = held.byField.get(column.field)?.state;
      const type = column.dataType;
      const label = state?.typeLabel;
      const as =
        (type === "bigint" || type.startsWith("numeric")) &&
        (label === "number" || label === "bigint")
          ? label
          : undefined;
      const facts: {
        -readonly [K in keyof FieldFacts]: FieldFacts[K];
      } = {
        sqlName: column.sql,
        dataType: type,
        nullable: column.nullable === true,
        primaryKey: one.primary.includes(column.field),
        hasDefault: state?.hasDefault === true || column.fill !== undefined,
        hidden: column.hidden,
        sensitive: column.sensitive,
        json: type === "json" || type === "jsonb",
        insertable:
          state !== undefined &&
          state.generated === undefined &&
          !state.guarded &&
          !state.omitWrite &&
          !sealed.has(column.field),
      };
      const from = held.columns.find((one) => one.field === column.field)?.provenance;
      if (from?.origin === "trait") facts.trait = from.name;
      if (state?.generated !== undefined) facts.generated = true;
      // The rare members are added after the literal, so the common column keeps one shape.
      if (column.time !== undefined) facts.time = column.time;
      if (as !== undefined) facts.as = as;
      if (state?.enumLabels !== undefined) facts.values = Object.freeze([...state.enumLabels]);
      fields[column.field] = Object.freeze(facts);
      if (type === "tsvector" && column.hidden !== true) search.push(column.field);
    }
    const relations: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const relation of one.relations) relations[relation.name] = relation.table;
    tables[name] = Object.freeze({
      __proto__: TABLE,
      sqlName: one.sql,
      ...(one.namespace !== undefined ? { namespace: one.namespace } : {}),
      primaryKey: Object.freeze([...one.primary]),
      fields: Object.freeze(fields),
      relations: Object.freeze(relations),
      search: Object.freeze(search),
      traits: Object.freeze(traits),
    });
  }
  return Object.freeze(tables);
}

/** Freezes a JSON value and everything under it. */
function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
