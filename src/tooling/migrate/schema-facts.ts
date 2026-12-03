/**
 * What a schema says about each column besides its catalog type.
 *
 * `describe` returns these next to the catalog and outside it: the catalog
 * hash does not change with them, and `buildCatalog` ignores them. They come
 * from the built schema value, with no database and no client.
 */

import type { ColumnModel, TableModel, ValidationModel } from "../../dialects/pg/model.js";
import { ColumnBuilder } from "../../dialects/pg/column.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import { kindOf, type Kind } from "../../runtime/validate/kinds.js";
import { validationGate } from "../../runtime/validate/places.js";
import { isStandard, isTransform, stepsOf } from "../../runtime/validate/steps.js";

/** One column's flags, and the keys its validation can report. */
export type ColumnFacts = {
  /** `true` is never read by default. `"filter"` is also usable in `where` and `orderBy`. */
  readonly hidden: boolean | "filter";
  readonly guarded: boolean;
  readonly sensitive: boolean;
  /** The database or the client fills the column when an insert leaves it out. */
  readonly hasDefault: boolean;
  /** How a date or time column reads and writes. Absent on other columns. */
  readonly time?: "iso" | "date" | "temporal";
  /** Every issue key validation can report for the field, sorted. Empty when validation is off. */
  readonly issues: readonly string[];
  /** Vendors of the Standard Schemas on the field. Their issue keys are their own messages. */
  readonly libraries: readonly string[];
};

/** One table's columns, and the keys its `$row` rules report. */
export type TableFacts = {
  readonly columns: Readonly<Record<string, ColumnFacts>>;
  readonly row: readonly string[];
};

/** The part of a schema value or a description this module reads. */
export type FactsSource = {
  readonly model?: Readonly<Record<string, TableModel>> | undefined;
  readonly tables?: readonly AnyTable[] | undefined;
  readonly validation?: unknown;
  readonly boundary?: Readonly<Record<string, TableFacts>> | undefined;
};

/**
 * Reads the facts of every table.
 *
 * A schema value gives them from its model. A description carries them, so
 * `describe(describe(schema))` keeps them. Anything else has none.
 *
 * @param schema - A schema value, a description, or a catalog-only value
 * @returns Facts by table name
 */
export function factsOf(schema: FactsSource): Readonly<Record<string, TableFacts>> {
  const { model, tables } = schema;
  if (model !== undefined && Array.isArray(tables)) {
    const found: Record<string, TableFacts> = {};
    for (const source of tables as readonly AnyTable[]) {
      const one = model[source.name];
      if (one !== undefined) found[source.name] = tableFacts(one, source, schema.validation);
    }
    return found;
  }
  return schema.boundary ?? {};
}

function tableFacts(model: TableModel, source: AnyTable, flag: unknown): TableFacts {
  const gate = validationGate(flag, source);
  const columns: Record<string, ColumnFacts> = {};
  for (const column of model.columns) columns[column.field] = columnFacts(column, source, gate);
  return { columns, row: gate === undefined ? [] : ruleKeys(gate.row).keys };
}

function columnFacts(
  column: ColumnModel,
  source: AnyTable,
  gate: ValidationModel | undefined,
): ColumnFacts {
  const builder = source.columns[column.field];
  const defined = builder instanceof ColumnBuilder ? builder : undefined;
  const kind = kindOf(column, defined);
  const rules =
    gate === undefined ? { keys: [], libraries: [] } : ruleKeys(gate.fields[column.field]);
  const issues = new Set<string>(rules.keys);
  if (gate !== undefined) {
    for (const key of typeKeys(kind)) issues.add(key);
    if (gate.pick[column.field] !== undefined) issues.add("picklist");
    if (gate.notNull.includes(column.field) || gate.required.includes(column.field)) {
      issues.add("required");
    }
  }
  return {
    hidden: column.hidden,
    guarded: column.guarded,
    sensitive: column.sensitive,
    hasDefault: defined?.state.hasDefault === true || column.fill !== undefined,
    ...(column.time === undefined ? {} : { time: column.time }),
    issues: gate === undefined ? [] : [...issues].sort(),
    libraries: rules.libraries,
  };
}

/** The keys of the rules in one list, on either operation, and the Standard Schema vendors. */
function ruleKeys(rules: readonly unknown[] | undefined): {
  readonly keys: string[];
  readonly libraries: string[];
} {
  const keys = new Set<string>();
  const libraries = new Set<string>();
  for (const op of ["insert", "update"] as const) {
    for (const step of stepsOf(rules, op)) {
      if (isTransform(step)) continue;
      if (isStandard(step)) libraries.add(step["~standard"].vendor ?? "unknown");
      else if (typeof step.key === "string") keys.add(step.key);
    }
  }
  return { keys: [...keys].sort(), libraries: [...libraries].sort() };
}

/** The keys a column's type alone can report on the Standard Schema call. */
function typeKeys(kind: Kind): readonly string[] {
  switch (kind.k) {
    case "any":
      return [];
    case "json":
      return ["json"];
    case "text":
      return [
        "type",
        ...(kind.max === undefined ? [] : ["too_long"]),
        ...(kind.values === undefined ? [] : ["picklist"]),
      ];
    case "uuid":
      return ["type", "uuid"];
    case "int":
      return ["type", "integer_range"];
    case "numeric":
    case "float":
      return ["type", "precision"];
    default:
      return ["type"];
  }
}
