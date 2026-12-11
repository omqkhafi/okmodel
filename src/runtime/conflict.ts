/**
 * `onConflict` planning.
 *
 * Loaded only when a write passes `onConflict` other than `"error"`.
 * A plain insert does not import this module.
 */

import { throwNamed } from "../contracts/error.js";
import { closedKeys, refuseValue } from "../contracts/option.js";
import type { ColumnModel, TableModel } from "../dialects/pg/model.js";
import { isRecord, fail, list, projectExpr, quote, registerFailFix, type Indexed } from "./plan.js";
import { primaryKeyReason } from "../dialects/pg/misuse.js";
import { fieldSealed, touchFields } from "./trait-read.js";

/** How a conflict should be written. `"error"` never reaches here. */
export type ConflictPlan = {
  readonly kind: "ignore" | "update" | "return";
  readonly columns: readonly ColumnModel[];
  /** Columns copied from the rejected row. Empty when {@link ConflictPlan.set} is set. */
  readonly update: readonly ColumnModel[];
  /**
   * Assignments for `do update set`, the same values `update`'s `set` takes.
   *
   * Present only when `onConflict.update` is an object. A column list leaves this unset
   * and copies `excluded`.
   */
  readonly set?: Record<string, unknown>;
};

registerFailFix("OKM1104", "Set on to the columns of a unique constraint or the primary key.");
registerFailFix("OKM1190", "Remove the guarded field. Input cannot set it.");

const NO_ALLOW: ReadonlySet<string> = new Set();
const SHAPE_FIX =
  'Pass onConflict: "ignore", { on: ["email"], update: ["name"] }, or { on: ["email"], return: true }.';
const UPDATE_FIX =
  'Pass update: ["name"], the columns to copy from the new row, or an object such as { name: "x" }.';

/**
 * Reads `onConflict` and checks `on` against unique constraints (OKM1104).
 *
 * @param table - Target table
 * @param value - The option the caller passed
 * @param allow - Guarded fields this write may set
 * @param tenantKey - The tenant key, or every tenant key when the schema has several. A unique that includes them matches when `on` names the other columns. The target keeps the keys, in the unique's order. Naming a key is OKM1104.
 * @param resolveSet - Validates an object `update` the way `update`'s `set` is validated. A column list does not call it.
 * @returns The plan, or `undefined` for the default `"error"`
 */
export function readConflict(
  table: Indexed,
  value: unknown,
  allow: ReadonlySet<string> = NO_ALLOW,
  tenantKey?: string | readonly string[],
  resolveSet?: (value: unknown) => Record<string, unknown>,
): ConflictPlan | undefined {
  if (value === undefined || value === "error") return undefined;
  if (value === "ignore") return { kind: "ignore", columns: [], update: [] };
  if (!isRecord(value)) {
    fail(
      "OKM1120",
      'onConflict must be "error", "ignore", { on, update }, or { on, return: true }.',
      SHAPE_FIX,
    );
  }
  const update = value.update;
  const ret = value.return;
  if (update !== undefined && ret !== undefined) {
    fail(
      "OKM1120",
      "onConflict takes update or return, not both.",
      "Pass update to change the existing row, or return: true to read it. Not both.",
    );
  }
  closedKeys(
    "onConflict",
    value,
    update !== undefined
      ? ["on", "update"]
      : ret !== undefined
        ? ["on", "return"]
        : ["on", "update", "return"],
  );
  if (ret !== undefined && ret !== true) {
    refuseValue("onConflict", "the option `return`", ret, "Pass return: true, or leave it out.");
  }
  if (ret === true) {
    return { kind: "return", columns: uniqueColumns(table, value.on, tenantKey), update: [] };
  }
  if (update !== undefined) {
    const columns = uniqueColumns(table, value.on, tenantKey);
    if (isRecord(update)) {
      if (resolveSet === undefined) {
        fail("OKM1120", "onConflict update must name at least one column.", UPDATE_FIX);
      }
      const set = resolveSet(update);
      if (Object.keys(set).length === 0) {
        fail("OKM1120", "onConflict update must name at least one column.", UPDATE_FIX);
      }
      return { kind: "update", columns, update: [], set };
    }
    return {
      kind: "update",
      columns,
      update: updateColumns(table, update, allow, tenantKey),
    };
  }
  fail(
    "OKM1120",
    'onConflict must be "error", "ignore", { on, update }, or { on, return: true }.',
    SHAPE_FIX,
  );
}

/**
 * Refuses a row whose conflict key is `undefined` (OKM1129).
 *
 * An `undefined` value is left out of the insert, so a row with it never meets
 * the row it was meant to update and a new one is inserted. The caller names the
 * key and passes a value, or leaves it out of the row when a new row is meant.
 *
 * @param table - Target table name
 * @param columns - The conflict key
 * @param rows - Rows as the caller wrote them, before `undefined` is dropped
 */
export function refuseUndefinedKey(
  table: string,
  columns: readonly ColumnModel[],
  rows: readonly unknown[],
): void {
  for (const row of rows) {
    if (!isRecord(row)) continue;
    for (const column of columns) {
      if (!Object.hasOwn(row, column.field) || row[column.field] !== undefined) continue;
      fail(
        "OKM1129",
        `upsert on ${table} has ${column.field} set to undefined in its conflict key. An undefined key is left out of the insert and never conflicts, so this would insert a new row instead of updating one. Pass a value for ${column.field}, or leave ${column.field} out of the row when a new row is meant.`,
        "Pass a value for the key, or leave the key out of the row. .all(reason) is the only way to write every row.",
      );
    }
  }
}

/**
 * Refuses a list in which two rows have the same conflict key.
 *
 * PostgreSQL cannot change one row twice in one `on conflict do update`. It
 * says so as a bare cardinality error, so the list is checked first, on the
 * wire text of each key. A row with a null key part never conflicts.
 *
 * @param table - Target table name
 * @param columns - The conflict key
 * @param keys - Wire text of each row's key, in list order
 * @throws OkmError OKM1120 naming the key and the first two rows that share it
 */
export function refuseRepeatedKeys(
  table: string,
  columns: readonly ColumnModel[],
  keys: readonly (readonly (string | null)[])[],
): void {
  const seen = new Map<string, number>();
  for (let row = 0; row < keys.length; row += 1) {
    const key = keys[row] as readonly (string | null)[];
    if (key.includes(null)) continue;
    const joined = JSON.stringify(key);
    const first = seen.get(joined);
    if (first === undefined) {
      seen.set(joined, row);
      continue;
    }
    fail(
      "OKM1120",
      `onConflict on ${table} (${columns.map((column) => column.field).join(", ")}) sees the same key in rows ${String(first)} and ${String(row)} of this list, and one statement cannot change a row twice.`,
      "Merge those rows into one, or drop the repeat, then insert again.",
    );
  }
}

/**
 * Appends the conflict clause.
 *
 * First-or-create is `on conflict do nothing`. It does not read the existing
 * row here: that lookup is a later statement, so it sees a row another
 * transaction committed while this insert waited (D246).
 *
 * @param head - `insert into … values …` without `returning`
 * @param returning - ` returning …`, including the leading space
 * @param params - Insert parameters
 * @param plan - Conflict plan
 * @param table - Target table
 * @returns Statement text and parameters
 */
export function finishInsert(
  head: string,
  returning: string,
  params: readonly (string | null)[],
  plan: ConflictPlan,
  table: Indexed,
): { readonly text: string; readonly params: (string | null)[] } {
  if (plan.kind === "ignore") {
    return { text: `${head} on conflict do nothing${returning}`, params: [...params] };
  }
  const intro = conflictIntro(table, plan.columns);
  if (plan.kind === "update" && plan.set === undefined) {
    const assignments = plan.update.map(
      (column) => `${quote(column.sql)} = excluded.${quote(column.sql)}`,
    );
    const touch = touchFields(table.model);
    if (touch !== undefined) {
      for (const field of touch) {
        const column = table.columns.get(field);
        if (column !== undefined) assignments.push(`${quote(column.sql)} = now()`);
      }
    }
    return {
      text: `${head}${intro} do update set ${assignments.join(", ")}${returning}`,
      params: [...params],
    };
  }
  if (plan.kind === "update") {
    fail("OKM1120", "onConflict update must name at least one column.", UPDATE_FIX);
  }
  return {
    text: `${head}${intro} do nothing${returning}`,
    params: [...params],
  };
}

/**
 * Reads rows a first-or-create insert did not return.
 *
 * The conflict target is the same unique, including the tenant key. A partial
 * unique on an archivable table only matches the active row.
 *
 * @param table - Target table
 * @param keys - Conflict columns, in constraint order
 * @param returningColumns - Columns the insert returns, in that order
 * @param keyRows - Encoded conflict-key tuples that the insert did not return
 * @returns One select
 */
export function lookupExisting(
  table: Indexed,
  keys: readonly ColumnModel[],
  returningColumns: readonly ColumnModel[],
  keyRows: readonly (readonly (string | null)[])[],
): { readonly text: string; readonly params: (string | null)[] } {
  const params: (string | null)[] = [];
  const tuples: string[] = [];
  for (const row of keyRows) {
    const slots: string[] = [];
    for (let index = 0; index < keys.length; index += 1) {
      const column = keys[index];
      if (column === undefined) continue;
      params.push(row[index] ?? null);
      slots.push(`$${String(params.length)}::${column.dataType}`);
    }
    tuples.push(keys.length === 1 ? (slots[0] ?? "null") : `(${slots.join(", ")})`);
  }
  const left =
    keys.length === 1
      ? `t.${quote(keys[0]?.sql ?? "")}`
      : `(${keys.map((column) => `t.${quote(column.sql)}`).join(", ")})`;
  const projected = returningColumns
    .map((column) => projectExpr(`t.${quote(column.sql)}`, column.dataType, column.encode))
    .join(", ");
  const text = `select ${projected} from ${quote(table.model.sql)} t where ${left} in (${tuples.join(", ")})${activeAnd(table, keys)}`;
  return { text, params };
}

function activeAnd(table: Indexed, columns: readonly ColumnModel[]): string {
  const clause = conflictWhere(table, columns);
  if (clause === "") return "";
  return ` and t.${clause.replace(/^ where /, "")}`;
}

/**
 * `on conflict (…)` plus the archive predicate a partial unique needs.
 *
 * The column-list form and a `set` object share this text so the target stays
 * the unique, tenant key included.
 *
 * @param table - Target table
 * @param columns - Conflict target, in constraint order
 * @returns The clause, with a leading space, and no `do update` / `do nothing`
 */
export function conflictIntro(table: Indexed, columns: readonly ColumnModel[]): string {
  const target = columns.map((column) => quote(column.sql)).join(", ");
  return ` on conflict (${target})${conflictWhere(table, columns)}`;
}

function conflictWhere(table: Indexed, columns: readonly ColumnModel[]): string {
  const archive = table.model.archive;
  if (archive === undefined || samePrimary(table, columns)) return "";
  return ` where ${quote(archive.at)} is null`;
}

function samePrimary(table: Indexed, columns: readonly ColumnModel[]): boolean {
  const primary = table.model.primary;
  if (columns.length !== primary.length) return false;
  for (const field of primary) {
    let found = false;
    for (const column of columns) if (column.field === field) found = true;
    if (!found) return false;
  }
  return true;
}

function uniqueColumns(
  table: Indexed,
  on: unknown,
  tenantKey: string | readonly string[] | undefined,
): readonly ColumnModel[] {
  const names = conflictNames(on);
  const keys = keyList(tenantKey);
  for (const unique of table.model.uniques) {
    const fields = fieldsOf(unique, names, keys);
    if (fields === undefined) continue;
    const columns: ColumnModel[] = [];
    for (const name of fields) {
      const column = table.columns.get(name);
      if (column === undefined) {
        fail("OKM1104", `onConflict column ${name} is not on ${table.model.name}.`);
      }
      columns.push(column);
    }
    return columns;
  }
  const accepted = acceptedConstraints(table.model, keys);
  const implicit =
    keys.length === 0
      ? ""
      : ` The tenant key ${keys.join(", ")} is part of each one and is not named here.`;
  throwNamed(
    "OKM1104",
    names.join(", "),
    accepted,
    `onConflict on ${table.model.name} names ${names.join(", ")}, which is not a unique constraint. Accepted: ${list(accepted)}.${implicit}`,
    `Name a unique constraint of ${table.model.name}.`,
  );
}

/**
 * Each unique constraint once, without the tenant key (QA-L11).
 *
 * A tenant table widens every unique with the tenant key, and the primary key
 * can repeat as a unique. The list shows each set of named columns once. A
 * multi-column set is in parentheses.
 *
 * @param model - Table model
 * @returns Display names, in declaration order
 */
function acceptedConstraints(model: TableModel, keys: readonly string[]): readonly string[] {
  const shown = new Set<string>();
  for (const fields of model.uniques) {
    const named = keys.length === 0 ? fields : fields.filter((field) => !keys.includes(field));
    if (named.length === 0) continue;
    shown.add(named.length > 1 ? `(${named.join(", ")})` : named.join(""));
  }
  return [...shown];
}

function updateColumns(
  table: Indexed,
  value: unknown,
  allow: ReadonlySet<string>,
  tenantKey?: string | readonly string[],
): readonly ColumnModel[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail("OKM1120", "onConflict update must name at least one column.", UPDATE_FIX);
  }
  const columns: ColumnModel[] = [];
  const shown = writeNames(table, tenantKey);
  for (const name of value) {
    if (typeof name !== "string")
      fail(
        "OKM1120",
        "onConflict update must name columns.",
        "Write each column of update as a string.",
      );
    const column = table.columns.get(name);
    if (column === undefined) {
      throwNamed(
        "OKM1120",
        name,
        table.names,
        `Field ${name} is not on ${table.model.name}. Accepted names: ${list(shown)}.`,
        `Name a field of ${table.model.name} in onConflict, or remove \`${name}\`.`,
      );
    }
    if (
      fieldSealed(table.model, name) ||
      column.guardUpdate ||
      (!column.writable && !(column.guarded && allow.has(name)))
    ) {
      refuseWrite(table, column);
    }
    columns.push(column);
  }
  return columns;
}

/** Column names an upsert update may name. The tenant key stays in the hint list. */
function writeNames(
  table: Indexed,
  tenantKey: string | readonly string[] | undefined,
): readonly string[] {
  const keys =
    tenantKey === undefined ? [] : typeof tenantKey === "string" ? [tenantKey] : tenantKey;
  if (keys.length === 0) return table.names;
  const names: string[] = [];
  for (const name of table.names) if (!keys.includes(name)) names.push(name);
  return names;
}

function conflictNames(on: unknown): readonly string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on) && on.length > 0 && on.every((name) => typeof name === "string")) {
    return on as readonly string[];
  }
  fail("OKM1104", "onConflict on must name a unique constraint's columns.");
}

/**
 * The conflict target for one unique.
 *
 * A unique that includes the tenant key matches the other columns only. The
 * target is that unique, tenant key included, in constraint order. Any other
 * unique matches the names the caller wrote, in that order.
 *
 * @param unique - Field names of one unique constraint
 * @param names - Columns named in `on`
 * @param tenantKeys - Tenant fields, when the schema has them
 * @returns Target fields, or `undefined` when this unique is not the target
 */
function fieldsOf(
  unique: readonly string[],
  names: readonly string[],
  tenantKeys: readonly string[],
): readonly string[] | undefined {
  if (tenantKeys.some((key) => unique.includes(key))) {
    const rest: string[] = [];
    for (const field of unique) {
      if (!tenantKeys.includes(field)) rest.push(field);
    }
    if (!same(rest, names)) return undefined;
    return unique;
  }
  if (!same(unique, names)) return undefined;
  return names;
}

function keyList(tenantKey: string | readonly string[] | undefined): readonly string[] {
  if (tenantKey === undefined) return [];
  if (typeof tenantKey === "string") return [tenantKey];
  return tenantKey;
}

function same(unique: readonly string[], names: readonly string[]): boolean {
  if (unique.length !== names.length) return false;
  const left = [...unique].sort();
  const right = [...names].sort();
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function refuseWrite(table: Indexed, column: ColumnModel): never {
  if (fieldSealed(table.model, column.field)) {
    fail(
      "OKM1190",
      `Field ${table.model.name}.${column.field} is set by a trait. Input cannot set it.`,
    );
  }
  if (column.guardUpdate) {
    fail(
      "OKM1190",
      `Field ${table.model.name}.${column.field} ${primaryKeyReason(table.model, column, true)}. Input cannot change it.`,
      column.move === true
        ? "Move the row with update and its current value in where. The server refuses an upsert that changes the partition key (0A000)."
        : "Remove the primary key from the update list. A row's key does not change.",
    );
  }
  if (column.guarded) {
    fail("OKM1190", `Field ${table.model.name}.${column.field} is guarded. Input cannot set it.`);
  }
  fail(
    "OKM1120",
    `Field ${table.model.name}.${column.field} cannot be written.`,
    `Remove ${column.field} from the list. The database fills it.`,
  );
}
