/**
 * Reads the validation rules a table declares.
 *
 * `schema()` does not call this. The engine does on the first validated call,
 * and `describe()` does. A field's rules come from `.validate([...])` on its
 * column, and the row rules from the table `validate` option.
 */

import { ColumnBuilder } from "../../dialects/pg/column.js";
import type { ValidationModel } from "../../dialects/pg/model.js";
import type { AnyTable } from "../../dialects/pg/table.js";

/** The gate of each table, built once. */
const gates = new WeakMap<AnyTable, ValidationModel>();

/**
 * Builds one table's validation model from the rules stored on it.
 *
 * The model is the same for a write and for `validators(app)`: the rules, and
 * what the column types imply (a required field, a null a column refuses, a
 * picklist). A write runs it only when the table declares a rule. A boundary
 * runs it for every table, with or without one.
 *
 * @param table - The table, with its column rules and `validate` option
 * @returns The model
 */
export function validationGate(table: AnyTable): ValidationModel {
  let gate = gates.get(table);
  if (gate === undefined) {
    gate = buildGate(table);
    gates.set(table, gate);
  }
  return gate;
}

function buildGate(table: AnyTable): ValidationModel {
  const row = (table.options as { readonly validate?: readonly unknown[] } | undefined)?.validate;
  // No prototype: a column named `__proto__` is a key, not the prototype.
  const fields: Record<string, readonly unknown[]> = Object.create(null);
  const required: string[] = [];
  const notNull: string[] = [];
  const pick: Record<string, readonly string[]> = Object.create(null);
  for (const [field, builder] of Object.entries(table.columns)) {
    if (!(builder instanceof ColumnBuilder)) continue;
    const state = builder.state;
    const rules = state.validate?.rules;
    if (rules !== undefined && rules.length > 0) fields[field] = rules;
    const writable =
      state.guarded !== true && state.omitWrite !== true && state.generated === undefined;
    if (writable) {
      if (!state.nullable && state.hasDefault !== true) required.push(field);
      if (!state.nullable) notNull.push(field);
      if (state.picklist !== undefined) pick[field] = state.picklist.values;
    }
  }
  return { row: row ?? [], fields, required, notNull, pick };
}
