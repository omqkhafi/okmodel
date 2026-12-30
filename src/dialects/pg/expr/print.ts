/**
 * Prints an `okmodel/expr` node as parameter-free SQL.
 *
 * `okmodel/migrate` and the view compiler share this so a node has one
 * spelling. A `where` object inside `and()` is printed by the caller.
 */

import { OkmError } from "../../../contracts/error.js";
import { compositeAccess } from "../path-sql.js";
import { quoteLiteral } from "../quote.js";
import type { Cond, SettingTypes } from "./index.js";
import type { Node } from "./node.js";

/**
 * Prints one node.
 *
 * @param node - Expression node
 * @param column - SQL text of a `col` key, already quoted
 * @param cond - Prints a where object nested in `and()`
 * @param typed - Prints a node that carries a typed call, and returns `undefined` for any other.
 * The policy and index printer passes it, at every depth
 * @returns SQL text
 */
export function printNode(
  node: Node,
  column: (name: string) => string,
  cond: (part: Cond) => string,
  typed?: (node: Node) => string | undefined,
): string {
  const print = (part: Node): string => printNode(part, column, cond, typed);
  const each = (part: Cond | Node): string => (isNode(part) ? print(part) : cond(part));
  const call = typed?.(node);
  if (call !== undefined) return call;
  switch (node.k) {
    case "col":
      return column(node.name);
    case "field":
      return compositeAccess(print(node.e), [node.name]);
    case "lit":
      return literalSql(node.v);
    case "op":
      return `(${print(node.a)} ${node.op} ${print(node.b)})`;
    case "fn":
      return `${node.name}(${node.args.map(print).join(", ")})`;
    case "range":
      return `${node.ctor}(${print(node.a)}, ${print(node.b)}, ${quoteLiteral(node.bounds)})`;
    case "concat":
      return `(${node.args.map((arg) => `coalesce(${print(arg)}, '')`).join(" || ")})`;
    case "cast":
      return `(${print(node.e)})::${node.to}`;
    case "json":
      return `(${print(node.e)} ->> ${quoteLiteral(node.key)})`;
    case "extract":
      return `extract(${node.field} from ${print(node.e)})`;
    case "tz":
      return `(${print(node.e)} at time zone ${quoteLiteral(node.zone)})`;
    case "case": {
      const arms = node.branches.map(([when, then]) => `when ${each(when)} then ${print(then)}`);
      return `case ${arms.join(" ")} else ${print(node.otherwise)} end`;
    }
    case "setting":
      return settingSql(node.name, node.type);
    case "user":
      return "(select current_user)";
    case "call":
      return `(select ${node.name}())`;
    case "includes": {
      const list = print(node.list);
      // `any ((select ...))` is a subquery of rows. The cast outside makes it an array value.
      const array = node.list.k === "call" ? `${list}::${node.list.array}` : list;
      return `${print(node.value)} = any (${array})`;
    }
    case "and":
    case "or":
      return node.parts.map((part) => `(${each(part)})`).join(node.k === "and" ? " and " : " or ");
  }
}

function settingSql(name: string, type: keyof SettingTypes): string {
  const read = `current_setting(${quoteLiteral(name)}, true)`;
  if (type.endsWith("[]")) {
    return `((select coalesce(nullif(${read}, ''), '{}'))::${type})`;
  }
  return `(select nullif(${read}, '')::${type})`;
}

function isNode(value: Cond | Node): value is Node {
  return typeof (value as { k?: unknown }).k === "string";
}

function literalSql(value: string | number | bigint | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    if (value.includes("\0")) {
      throw new OkmError("OKM1120", "A value with a NUL character cannot be written into SQL.", {
        fix: { summary: "Postgres text cannot hold NUL. Remove it from the value." },
      });
    }
    return quoteLiteral(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  const text = String(value);
  return text.startsWith("-") ? `(${text})` : text;
}
