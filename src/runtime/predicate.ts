/**
 * What a write `where` must hold before any SQL: a predicate, and no `undefined`.
 *
 * Write and archive load this module. A read does not: a read keeps "`undefined`
 * adds no predicate". A write cannot, because a dropped key widens the rows
 * it changes.
 */

import {
  isOperator,
  operatorName,
  operatorValue,
  type AnyTagged,
} from "../dialects/pg/operators.js";
import { fail, isRecord, orFail, registerFailFix } from "./plan.js";

registerFailFix(
  "OKM1129",
  "Pass a value for the key, or leave the key out of where. .all(reason) is the only way to write every row.",
);

/**
 * Refuses a write that has no filter, or whose filter holds an `undefined`.
 *
 * `.all(reason)` skips both checks: it is the one way to write every row.
 *
 * @param table - Table name, for the message
 * @param where - Caller filter
 * @param all - Reason from `.all(reason)`, when the call has one
 * @param op - `update`, `delete`, `archive`, or `restore`
 * @throws OkmError OKM1129 for an `undefined` key, OKM1102 for no predicate
 */
export function requireFilter(
  table: string,
  where: unknown,
  all: string | undefined,
  op: string,
): void {
  if (all !== undefined) {
    if (all.trim().length === 0)
      fail("OKM1102", `${op} on ${table} needs a where. .all needs a reason.`);
    return;
  }
  refuseUndefined(table, where, op);
  if (!effectivePredicate(where))
    fail("OKM1102", `${op} on ${table} needs a where. Pass a filter.`);
}

/**
 * Refuses a key whose value is `undefined`, at any depth of the filter.
 *
 * @param table - Table name, for the message
 * @param where - Caller filter, or one operand of it
 * @param op - The write, for the message
 * @throws OkmError OKM1129 naming the table and the key
 */
export function refuseUndefined(table: string, where: unknown, op: string): void {
  const key = undefinedKey(where);
  if (key === undefined) return;
  fail(
    "OKM1129",
    `${op} on ${table} has where.${key} set to undefined. A read drops that key, so the write would reach more rows than it names. Pass a value for ${key}, or leave ${key} out of where. To ${op} every row on purpose, call .all(reason).`,
  );
}

/**
 * The first key whose value is `undefined`.
 *
 * It walks the where object's keys, `and`, `or`, and `not`, the operand of every
 * operator, and an array operand. A json value is a leaf and is not entered.
 *
 * @param where - A filter or one operand of it
 * @returns The key, or `undefined` when there is none
 */
function undefinedKey(where: unknown): string | undefined {
  if (isOperator(where)) {
    const name = operatorName(where);
    const value = operatorValue(where);
    if (name === "and" || name === "or") {
      if (!Array.isArray(value)) return undefined;
      for (const branch of value) {
        const found = undefinedKey(branch);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (name === "not") return undefinedKey(value);
    return undefined;
  }
  if (!isRecord(where)) return undefined;
  for (const key of Object.keys(where)) {
    const value = where[key];
    if (value === undefined) return key;
    if (isOperator(value)) {
      const inner = operandKey(value);
      if (inner !== undefined) return inner === true ? key : inner;
    }
  }
  return undefined;
}

/**
 * Whether an operator on a field holds an `undefined`.
 *
 * @param operator - A tagged operator
 * @returns `true` for an `undefined` operand, the inner key of a relation filter that has one, or `undefined`
 */
function operandKey(operator: AnyTagged): string | true | undefined {
  const name = operatorName(operator);
  const value = operatorValue(operator);
  if (value === undefined) return true;
  if (name === "has" || name === "none" || name === "every") return undefinedKey(value);
  if (isOperator(value)) return operandKey(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === undefined) return true;
      if (isOperator(item) && operandKey(item) !== undefined) return true;
    }
  }
  return undefined;
}

/**
 * Whether `where` constrains a row.
 *
 * A field value is a leaf. Anything other than `undefined` counts, including
 * `null`, objects, arrays, and operators. The walk does not enter a field value.
 * It enters the where object's own keys, `and`, `or`, and `not` when `not` is
 * the where itself. An `or()` branch with no predicate is OKM1121. `or([])`
 * matches nothing.
 *
 * @param where - Caller filter, or one `and` / `or` / `not` operand
 * @returns `false` when the filter matches every row
 */
export function effectivePredicate(where: unknown): boolean {
  if (where === undefined) return false;
  if (isOperator(where)) {
    const name = operatorName(where);
    const value = operatorValue(where);
    if (name === "or") {
      if (!Array.isArray(value)) orFail(false);
      if (value.length === 0) return true;
      for (const branch of value) {
        if (!effectivePredicate(branch)) orFail(true);
      }
      return true;
    }
    if (name === "and") {
      return Array.isArray(value) && value.some((part) => effectivePredicate(part));
    }
    if (name === "not") return effectivePredicate(value);
    return true;
  }
  if (!isRecord(where)) return true;
  for (const key of Object.keys(where)) {
    if (where[key] !== undefined) return true;
  }
  return false;
}
