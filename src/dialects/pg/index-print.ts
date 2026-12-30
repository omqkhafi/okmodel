/**
 * Prints an index predicate or expression.
 *
 * Imported only by `index()` and `.where()`, so an application that never
 * builds an index does not load it. The catalog stores the SQL text.
 */

import { refuseValue } from "../../contracts/option.js";
import { isExpr, nodeOf, printerOf, type ExprPrinter } from "./expr/brand.js";
import type { Node } from "./expr/node.js";
import { definition } from "./misuse.js";
import { filled, isSqlText } from "./sql-text.js";
import { isOperator, operatorName, operatorValue } from "./operators.js";
import { quoteLiteral, quoteIdent } from "./quote.js";
import { callMark, type CallArg, type CallMark } from "./fn/call-mark.js";

type NameOf = (field: string) => string;

/**
 * The printer of the expression being printed.
 *
 * The nodes `okmodel/expr` makes (`concat`, `range`, `setting`, `user`, `call`, `includes`) are
 * printed by the printer their value carries, so this file does not import it. It is set while
 * one expression prints and put back after.
 */
let carried: ExprPrinter | undefined;

/** One function a printed predicate calls. */
export type PrintedCall = {
  readonly schema: string;
  readonly name: string;
  readonly argTypes: readonly string[];
};

/** The calls the print in progress has met, or `undefined` when nothing collects them. */
let met: PrintedCall[] | undefined;

/**
 * Runs a print and returns the typed calls it printed.
 *
 * A policy stores them as `calls`, so a plan can link the policy to the function.
 *
 * @param run - A print that calls {@link printIndexText}
 * @returns What `run` returned, and each function called, once, in order
 */
export function collectCalls<T>(run: () => T): {
  readonly value: T;
  readonly calls: readonly PrintedCall[];
} {
  const outer = met;
  const seen: PrintedCall[] = [];
  met = seen;
  try {
    const value = run();
    return { value, calls: seen };
  } finally {
    met = outer;
    if (outer !== undefined) outer.push(...seen);
  }
}

/** Prints a typed call as `"schema"."name"(args)`. */
function printCall(mark: CallMark, sqlName: NameOf, columnName: NameOf): string {
  if (met !== undefined && !met.some((one) => sameCall(one, mark))) {
    met.push({ schema: mark.schema, name: mark.name, argTypes: mark.argTypes });
  }
  const args = mark.args.map((arg) => printCallArg(arg, mark.name, sqlName, columnName));
  const text = `${quoteIdent(mark.schema)}.${quoteIdent(mark.name)}(${args.join(", ")})`;
  return mark.select === true ? `(select ${text})` : text;
}

function sameCall(left: PrintedCall, right: CallMark): boolean {
  return (
    left.schema === right.schema &&
    left.name === right.name &&
    left.argTypes.length === right.argTypes.length &&
    left.argTypes.every((type, index) => type === right.argTypes[index])
  );
}

function printCallArg(arg: CallArg, name: string, sqlName: NameOf, columnName: NameOf): string {
  switch (arg.k) {
    case "null":
      return "null";
    case "lit":
      return printLiteral(arg.v);
    case "col":
      return quoteIdent(columnName(arg.n));
    case "call":
      return printCall(arg.mark, sqlName, columnName);
    case "expr":
      return printExpr(arg.e as Parameters<typeof nodeOf>[0], sqlName, columnName);
    default:
      definition(
        `A call to ${name} in an index or a policy takes columns, literals, handles, null, or another call.`,
      );
  }
}

/**
 * Prints what holds a typed call: an `fn()` call, an expression, or a node of one. The one place
 * that reads the mark.
 *
 * @returns The SQL, or `undefined` when `value` carries no call
 */
function printTyped(value: unknown, sqlName: NameOf, columnName: NameOf): string | undefined {
  const call = callMark(value);
  return call === undefined ? undefined : printCall(call, sqlName, columnName);
}

/** Prints a typed call or an expression. `undefined` for any other value. */
function printMade(value: unknown, sqlName: NameOf, columnName: NameOf): string | undefined {
  return (
    printTyped(value, sqlName, columnName) ??
    (isExpr(value) ? printExpr(value, sqlName, columnName) : undefined)
  );
}

/** Prints an expression value with the printer it carries. */
function printExpr(
  value: Parameters<typeof nodeOf>[0],
  sqlName: NameOf,
  columnName: NameOf,
): string {
  const outer = carried;
  carried = printerOf(value) ?? outer;
  try {
    return printNode(nodeOf(value), sqlName, columnName);
  } finally {
    carried = outer;
  }
}

/**
 * Turns a where object, an expression, `true`, `false`, or `sql` text into SQL.
 *
 * `columnName` qualifies `col()` references. It defaults to `sqlName`, which
 * is the where-key column. A membership subquery passes the outer table here.
 *
 * @param value - Predicate
 * @param sqlName - SQL name of a where key
 * @param columnName - SQL name of a `col()` reference. Defaults to `sqlName`
 * @param what - Names the fragment when `sql` text is empty: `An index where`
 * @returns SQL text
 */
export function printIndexText(
  value: unknown,
  sqlName: NameOf,
  columnName: NameOf = sqlName,
  what = "A sql fragment",
): string {
  if (typeof value === "string") {
    refuseValue(
      "index()",
      "SQL text",
      value,
      "Pass a sql fragment: sql`...`. A bare string is not SQL.",
    );
  }
  if (value === true) return "true";
  if (value === false) return "false";
  if (isSqlText(value)) return filled(value.text, what);
  const made = printMade(value, sqlName, columnName);
  if (made !== undefined) return made;
  if (value !== null && typeof value === "object") {
    return printWhere(value as Readonly<Record<string, unknown>>, sqlName, columnName);
  }
  definition("An index predicate must be a where object, an expression, or sql.");
}

function printWhere(
  where: Readonly<Record<string, unknown>>,
  sqlName: NameOf,
  columnName: NameOf,
): string {
  const parts: string[] = [];
  for (const key of Object.keys(where)) {
    parts.push(printClause(sqlName(key), where[key], sqlName, columnName));
  }
  if (parts.length === 0) definition("An index predicate where object is empty.");
  return parts.join(" and ");
}

function printClause(column: string, value: unknown, sqlName: NameOf, columnName: NameOf): string {
  const quoted = quoteIdent(column);
  if (value === null) return `${quoted} is null`;
  const made = printMade(value, sqlName, columnName);
  if (made !== undefined) return `${quoted} = ${made}`;
  if (!isOperator(value)) return `${quoted} = ${printLiteral(value)}`;
  const name = operatorName(value);
  const operand = operatorValue(value);
  if (name === "eq") return `${quoted} = ${printOperand(operand, sqlName, columnName)}`;
  if (name === "lt") return `${quoted} < ${printOperand(operand, sqlName, columnName)}`;
  if (name === "lte") return `${quoted} <= ${printOperand(operand, sqlName, columnName)}`;
  if (name === "gt") return `${quoted} > ${printOperand(operand, sqlName, columnName)}`;
  if (name === "gte") return `${quoted} >= ${printOperand(operand, sqlName, columnName)}`;
  if (name === "not") {
    if (operand === null) return `${quoted} is not null`;
    return `not (${printClause(column, operand, sqlName, columnName)})`;
  }
  if (name === "inList" && Array.isArray(operand)) {
    return `${quoted} in (${operand.map((item) => printOperand(item, sqlName, columnName)).join(", ")})`;
  }
  if (name === "between" && Array.isArray(operand) && operand.length === 2) {
    return `${quoted} between ${printOperand(operand[0], sqlName, columnName)} and ${printOperand(operand[1], sqlName, columnName)}`;
  }
  if (name === "or" && Array.isArray(operand)) {
    return `(${operand.map((item) => printPart(item, sqlName, columnName)).join(" or ")})`;
  }
  if (name === "and" && Array.isArray(operand)) {
    return `(${operand.map((item) => printPart(item, sqlName, columnName)).join(" and ")})`;
  }
  definition(
    `Index predicate operator ${name} is not printed. Pass sql\`...\` for that predicate.`,
  );
}

/** One member of an `or` or `and` operand: a where object, or a value. */
function printPart(item: unknown, sqlName: NameOf, columnName: NameOf): string {
  const made = printMade(item, sqlName, columnName);
  if (made !== undefined) return made;
  // A fragment is an object with a `text` key, which is not a column.
  if (isSqlText(item)) return filled(item.text, "A sql fragment");
  return item !== null && typeof item === "object"
    ? printWhere(item as Readonly<Record<string, unknown>>, sqlName, columnName)
    : printLiteral(item);
}

function printOperand(value: unknown, sqlName: NameOf, columnName: NameOf): string {
  return printMade(value, sqlName, columnName) ?? printLiteral(value);
}

function printLiteral(value: unknown): string {
  if (typeof value === "string") return quoteLiteral(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  definition("An index predicate literal must be a string, number, boolean, or null.");
}

function printNode(node: Node, sqlName: NameOf, columnName: NameOf): string {
  const typed = printTyped(node, sqlName, columnName);
  if (typed !== undefined) return typed;
  switch (node.k) {
    case "col":
      return quoteIdent(columnName(node.name));
    case "field":
      return `(${printNode(node.e, sqlName, columnName)}).${quoteIdent(node.name)}`;
    case "lit":
      return node.v === null ? "null" : printLiteral(node.v);
    case "op":
      return `(${printNode(node.a, sqlName, columnName)} ${node.op} ${printNode(node.b, sqlName, columnName)})`;
    case "fn":
      return `${node.name}(${node.args.map((arg) => printNode(arg, sqlName, columnName)).join(", ")})`;
    case "cast":
      return `cast(${printNode(node.e, sqlName, columnName)} as ${node.to})`;
    case "json":
      return `${printNode(node.e, sqlName, columnName)}->>${quoteLiteral(node.key)}`;
    case "extract":
      return `extract(${node.field} from ${printNode(node.e, sqlName, columnName)})`;
    case "tz":
      return `${printNode(node.e, sqlName, columnName)} at time zone ${quoteLiteral(node.zone)}`;
    case "case":
      return `case ${node.branches
        .map(
          ([when, then]) =>
            `when ${printPart(when, sqlName, columnName)} then ${printNode(then, sqlName, columnName)}`,
        )
        .join(" ")} else ${printNode(node.otherwise, sqlName, columnName)} end`;
    case "includes": {
      // The element beside a signed list has always printed here, and beside any other list with
      // the carried printer. The two spell a cast differently, and a policy in a database holds
      // that text, so each keeps its own.
      const list = node.list.k === "call" ? printTyped(node.list, sqlName, columnName) : undefined;
      if (node.list.k !== "call" || list === undefined) {
        return printCarried(node, sqlName, columnName);
      }
      return `${printNode(node.value, sqlName, columnName)} = any (${list}::${node.list.array})`;
    }
    case "concat":
    case "range":
    case "setting":
    case "user":
    case "call":
      return printCarried(node, sqlName, columnName);
    case "and":
    case "or": {
      const each = (part: Node | Readonly<Record<string, unknown>>): string =>
        isNode(part) ? printNode(part, sqlName, columnName) : printPart(part, sqlName, columnName);
      // An `or` part is parenthesised so a where object of several keys stays one operand.
      const wrapped = (part: Node | Readonly<Record<string, unknown>>): string =>
        isNode(part) && (part.k === "and" || part.k === "or" || part.k === "op")
          ? each(part)
          : `(${each(part)})`;
      return node.k === "or"
        ? `(${node.parts.map(wrapped).join(" or ")})`
        : `(${node.parts.map(each).join(" and ")})`;
    }
    default:
      definition("This expression cannot be printed as an index.");
  }
}

/** Prints a node with the printer its expression carries. */
function printCarried(node: Node, sqlName: NameOf, columnName: NameOf): string {
  if (carried === undefined) definition("This expression was not made by okmodel/expr.");
  return carried(
    node,
    (name) => quoteIdent(columnName(name)),
    (part) => printPart(part, sqlName, columnName),
    (part) => printTyped(part, sqlName, columnName),
  );
}

function isNode(value: Node | Readonly<Record<string, unknown>>): value is Node {
  return value !== null && typeof value === "object" && "k" in value;
}
