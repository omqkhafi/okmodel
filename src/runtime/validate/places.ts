/**
 * Reads the validation rules of a table's effective columns.
 *
 * `schema()` does not call this. The engine does on the first validated call,
 * and `describe()` does. A field's rules come from `.validate([...])` on its
 * column, and the row rules from the table `validate` option.
 */

import type { ValidationModel } from "../../dialects/pg/model.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { Held } from "./kinds.js";

/** The gate of each effective table, built once. A table value in two schemas has two. */
const gates = new WeakMap<Held, ValidationModel>();

/**
 * Builds one table's validation model from its effective columns.
 *
 * The columns are the ones `schema()` built, after traits and `defaults`, so a column a trait
 * added counts. The row rules come from the table's `validate` option.
 *
 * The model is the same for a write and for `validators(app)`: the rules, and
 * what the column types imply (a required field, a null a column refuses, a
 * picklist). A write runs it only when the table declares a rule. A boundary
 * runs it for every table, with or without one.
 *
 * @param table - The table as declared, for its `validate` option
 * @param held - The effective columns of that table in one schema
 * @returns The model
 */
export function validationGate(table: AnyTable, held: Held): ValidationModel {
  let gate = gates.get(held);
  if (gate === undefined) {
    gate = buildGate(table, held);
    gates.set(held, gate);
  }
  return gate;
}

function buildGate(table: AnyTable, held: Held): ValidationModel {
  const row = (table.options as { readonly validate?: readonly unknown[] } | undefined)?.validate;
  // No prototype: a column named `__proto__` is a key, not the prototype.
  const fields: Record<string, readonly unknown[]> = Object.create(null);
  const required: string[] = [];
  const notNull: string[] = [];
  const pick: Record<string, readonly string[]> = Object.create(null);
  for (const [field, { state }] of held) {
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
