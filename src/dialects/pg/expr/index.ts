/**
 * `okmodel/expr`.
 *
 * Typed SQL expressions as plain data. A helper returns a node that carries
 * its result type, whether it can be null, and its volatility in its
 * TypeScript type. The SQL is printed in tooling (`okmodel/migrate`), never
 * here, so importing this file adds no SQL printer to an application.
 *
 * A place that needs an immutable expression, such as a generated column or an
 * expression index, takes {@link ImmutableExpr}. A stable helper like `now()`
 * or `setting()` is then a compile error. Comparisons are the `where`
 * operators (`eq`, `lt`, `between`, `or`, `not`), and a column operand
 * compares one column with another: `{ a: lt(col("b")) }`.
 *
 * A helper that reads a value of the row also takes the column handle of a
 * table callback, such as `c.title`, which follows a rename where `col()` names
 * the SQL column. A handle does not know its TypeScript type, so it counts as
 * immutable, not null, and fitting any type. Postgres judges the column.
 */

import type { TextSearchLanguage } from "../operators.js";
import { OkmError } from "../../../contracts/error.js";
import { closedKeys, refuseValue } from "../../../contracts/option.js";
import { callMark } from "../fn/call-mark.js";
import { isColumnHandle } from "../handles.js";
import type { ColumnHandle } from "../table.js";
import { arrayElement } from "../quote.js";
import { EXPR, EXPR_AS, EXPR_PRINT, isExpr } from "./brand.js";
import type { Node } from "./node.js";
import { printNode } from "./print.js";

/** How much the database may change the answer for the same inputs. */
export type Volatility = "immutable" | "stable" | "volatile";

declare const meta: unique symbol;

/** A timestamp with a time zone. Reading its parts depends on the session zone. */
export type Timestamptz = string & { readonly "~pg": "timestamptz" };
/** A timestamp without a time zone. */
export type Timestamp = string & { readonly "~pg": "timestamp" };
/** A calendar date. */
export type DateText = string & { readonly "~pg": "date" };

/** A where object. Its operands are checked by the scratch database, not by the compiler. */
export type Cond = Readonly<Record<string, unknown>> & { readonly [EXPR]?: never };

/**
 * One expression: a plain data node plus its types.
 *
 * `T` is the TypeScript type, `N` whether the result can be null, and `V`
 * the volatility. The three live only in the type.
 */
export type Expr<T = unknown, N extends boolean = boolean, V extends Volatility = Volatility> = {
  readonly [EXPR]: Node;
  readonly [meta]?: { readonly type: T; readonly nullable: N; readonly volatility: V };
  /**
   * Names this expression as a select column.
   *
   * @param name - Output column name
   * @returns The same expression, named
   */
  as<const Name extends string>(name: Name): Expr<T, N, V> & { readonly "~as": Name };
};

/** An expression a generated column or an index expression accepts. */
export type ImmutableExpr<T = unknown, N extends boolean = boolean> = Expr<T, N, "immutable">;

/** An expression that is stable or better. Fixed per statement, not per row. */
export type StableExpr<T = unknown, N extends boolean = boolean> = Expr<
  T,
  N,
  "immutable" | "stable"
>;

type Operand = Expr | ColumnHandle | string | number | bigint | boolean | null;
/** A column handle. `name` is the SQL name. */
type Named = { readonly name: string };

type Num = Expr<number, boolean, Volatility> | number | Named;
type Text = Expr<string, boolean, Volatility> | string | Named;

type VolOf<A> = A extends Expr<unknown, boolean, infer V> ? V : "immutable";
type NullOf<A> = A extends Expr<unknown, infer N, Volatility> ? N : A extends null ? true : false;
type TypeOf<A> =
  A extends Expr<infer T, boolean, Volatility>
    ? T
    : A extends string
      ? string
      : A extends number
        ? number
        : A extends bigint
          ? bigint
          : A extends boolean
            ? boolean
            : never;
type Worst<U extends Volatility> = "volatile" extends U
  ? "volatile"
  : "stable" extends U
    ? "stable"
    : "immutable";
type Any<U extends boolean> = true extends U ? true : false;
type TimeLike = Timestamptz | Timestamp | DateText;

/** Types `cast` can produce. */
export type CastTypes = {
  readonly smallint: number;
  readonly integer: number;
  readonly bigint: bigint;
  readonly numeric: string;
  readonly real: number;
  readonly "double precision": number;
  readonly text: string;
  readonly boolean: boolean;
  readonly date: DateText;
  readonly timestamp: Timestamp;
  readonly timestamptz: Timestamptz;
};
type CastTo = keyof CastTypes;
const CAST_TYPES: ReadonlySet<string> = new Set([
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "double precision",
  "text",
  "boolean",
  "date",
  "timestamp",
  "timestamptz",
]);

/** Parts `extract` reads. */
export type ExtractField =
  | "year"
  | "quarter"
  | "month"
  | "week"
  | "day"
  | "dow"
  | "doy"
  | "hour"
  | "minute"
  | "second"
  | "epoch";
const EXTRACT_FIELDS: ReadonlySet<string> = new Set([
  "year",
  "quarter",
  "month",
  "week",
  "day",
  "dow",
  "doy",
  "hour",
  "minute",
  "second",
  "epoch",
]);

/** Types `setting` reads. A list type ends in `[]`. */
export type SettingTypes = {
  readonly text: string;
  readonly integer: number;
  readonly bigint: bigint;
  readonly boolean: boolean;
  readonly uuid: string;
  readonly "text[]": readonly string[];
  readonly "integer[]": readonly number[];
  readonly "uuid[]": readonly string[];
};
type SettingType = keyof SettingTypes;
const SETTING_TYPES: ReadonlySet<string> = new Set([
  "text",
  "integer",
  "bigint",
  "boolean",
  "uuid",
  "text[]",
  "integer[]",
  "uuid[]",
]);

function isNamed(value: unknown): value is Named {
  return isColumnHandle(value);
}

function make<T, N extends boolean, V extends Volatility>(node: Node): Expr<T, N, V> {
  const expr = { [EXPR]: node } as Expr<T, N, V>;
  Object.defineProperty(expr, EXPR_PRINT, { value: printNode, enumerable: false });
  Object.defineProperty(expr, "as", {
    enumerable: false,
    writable: false,
    value<const Name extends string>(name: Name): Expr<T, N, V> & { readonly "~as": Name } {
      if (typeof name !== "string" || name.length === 0) {
        throw new OkmError("OKM1120", "as() needs a column name.", {
          fix: { summary: 'Pass the output column name, as in .as("total").' },
        });
      }
      const named = make<T, N, V>(node);
      Object.defineProperty(named, EXPR_AS, { value: name, enumerable: false });
      return named as Expr<T, N, V> & { readonly "~as": Name };
    },
  });
  return expr;
}

function lift(value: unknown): Node {
  if (isExpr(value)) return value[EXPR];
  if (isNamed(value)) return { k: "col", name: value.name };
  if (value === null || typeof value === "boolean" || typeof value === "bigint") {
    return { k: "lit", v: value };
  }
  if (typeof value === "string" && !value.includes("\0")) return { k: "lit", v: value };
  if (typeof value === "number" && Number.isFinite(value)) return { k: "lit", v: value };
  throw new OkmError(
    "OKM1120",
    "An expression operand is an expression, a column, a string, a finite number, a bigint, a boolean, or null.",
    {
      fix: { summary: "Pass one of those. Dates and other objects go through cast or a column." },
    },
  );
}

/**
 * A column of the table the expression sits on.
 *
 * @typeParam T - TypeScript type of the column
 * @typeParam N - `true` when the column can be null
 * @param name - Column name
 * @returns An immutable expression
 */
export function col<T = unknown, N extends boolean = false>(name: string): Expr<T, N, "immutable"> {
  return make({ k: "col", name });
}

/**
 * One field of a composite expression.
 *
 * Prints `(expr)."name"`. Indexes, checks, and generated columns use this.
 * `db.*` names the same field as `"home.city"`.
 *
 * @param expr - Composite expression, usually a column, or its handle
 * @param name - Field name
 * @returns An immutable expression of the field
 */
export function field<T = unknown, N extends boolean = boolean>(
  expr: Expr<unknown, N, "immutable"> | ColumnHandle,
  name: string,
): Expr<T, N, "immutable"> {
  return make({ k: "field", e: lift(expr), name });
}

function binary(op: "+" | "-" | "*" | "/" | "%", a: unknown, b: unknown): Expr {
  return make({ k: "op", op, a: lift(a), b: lift(b) });
}

/**
 * `a + b`.
 *
 * @param a - Left number
 * @param b - Right number
 * @returns The sum
 */
export function add<const A extends Num, const B extends Num>(
  a: A,
  b: B,
): Expr<number, Any<NullOf<A> | NullOf<B>>, Worst<VolOf<A> | VolOf<B>>> {
  return binary("+", a, b) as never;
}

/**
 * `a - b`.
 *
 * @param a - Left number
 * @param b - Right number
 * @returns The difference
 */
export function sub<const A extends Num, const B extends Num>(
  a: A,
  b: B,
): Expr<number, Any<NullOf<A> | NullOf<B>>, Worst<VolOf<A> | VolOf<B>>> {
  return binary("-", a, b) as never;
}

/**
 * `a * b`.
 *
 * @param a - Left number
 * @param b - Right number
 * @returns The product
 */
export function mul<const A extends Num, const B extends Num>(
  a: A,
  b: B,
): Expr<number, Any<NullOf<A> | NullOf<B>>, Worst<VolOf<A> | VolOf<B>>> {
  return binary("*", a, b) as never;
}

/**
 * `a / b`.
 *
 * Integer operands divide as integers. A zero divisor fails when the statement runs.
 *
 * @param a - Dividend
 * @param b - Divisor
 * @returns The quotient
 */
export function div<const A extends Num, const B extends Num>(
  a: A,
  b: B,
): Expr<number, Any<NullOf<A> | NullOf<B>>, Worst<VolOf<A> | VolOf<B>>> {
  return binary("/", a, b) as never;
}

/**
 * `a % b`.
 *
 * @param a - Dividend
 * @param b - Divisor
 * @returns The remainder
 */
export function mod<const A extends Num, const B extends Num>(
  a: A,
  b: B,
): Expr<number, Any<NullOf<A> | NullOf<B>>, Worst<VolOf<A> | VolOf<B>>> {
  return binary("%", a, b) as never;
}

/** Reads the parts of `and()` or `or()`: a non-empty array of where objects and boolean expressions. */
function partsOf(
  name: "and" | "or",
  parts: readonly (Cond | Expr<boolean> | ColumnHandle)[],
): readonly (Cond | Node)[] {
  const fix = `Pass an array with at least one part: ${name}([a, b]).`;
  if (!Array.isArray(parts) || parts.length === 0) {
    refuseValue(`${name}()`, "its parts", parts, fix);
  }
  return parts.map((part) => (isExpr(part) || isNamed(part) ? lift(part) : part));
}

/**
 * Every part holds. A part is a where object, a boolean expression, or the
 * handle of a boolean column.
 *
 * Operands inside a where object are not tracked by the type, so Postgres is
 * the judge of those (see `checkScratch`).
 *
 * `okmodel/pg` also exports an `and` operator for where objects. This one is
 * `okmodel/expr`'s and takes boolean expressions too.
 *
 * @param parts - Where objects, boolean expressions, and boolean column handles. At least one
 * @returns A boolean expression
 */
export function and<const P extends readonly (Cond | Expr<boolean> | ColumnHandle)[]>(
  parts: P,
): Expr<boolean, false, Worst<VolOf<P[number]>>> {
  return make({ k: "and", parts: partsOf("and", parts) });
}

/**
 * Some part holds. A part is a where object or a boolean expression, and each
 * is parenthesised, so `or` nests in `and` and the other way round.
 *
 * This is `or` from `okmodel/expr`. `okmodel/pg` exports an operator also
 * called `or`, which joins where objects inside a `where`. That one cannot
 * hold an expression member; this one can, so use it in a policy `using` or
 * `check`, an index predicate, or a generated column.
 *
 * @param parts - Where objects, boolean expressions, and boolean column handles. At least one
 * @returns A boolean expression
 */
export function or<const P extends readonly (Cond | Expr<boolean> | ColumnHandle)[]>(
  parts: P,
): Expr<boolean, false, Worst<VolOf<P[number]>>> {
  return make({ k: "or", parts: partsOf("or", parts) });
}

/**
 * `lower(text)` or `lower(anyrange)`.
 *
 * @param value - Text or a range
 * @returns The lowercased text, or the range's lower bound
 */
export function lower<const A extends Text>(value: A): Expr<string, NullOf<A>, Worst<VolOf<A>>>;
export function lower<T, N extends boolean, V extends Volatility>(
  value: T extends {
    readonly empty: boolean;
    readonly lower: unknown;
    readonly lowerInclusive: boolean;
  }
    ? Expr<T, N, V>
    : never,
): T extends { readonly lower: infer L } ? Expr<L | null, N, V> : never;
export function lower(value: Text | { readonly [EXPR]: Node }): Expr<unknown, boolean, Volatility> {
  return make({ k: "fn", name: "lower", args: [lift(value as Text)] }) as Expr<
    unknown,
    boolean,
    Volatility
  >;
}

/**
 * `upper(text)` or `upper(anyrange)`.
 *
 * @param value - Text or a range
 * @returns The uppercased text, or the range's upper bound
 */
export function upper<const A extends Text>(value: A): Expr<string, NullOf<A>, Worst<VolOf<A>>>;
export function upper<T, N extends boolean, V extends Volatility>(
  value: T extends {
    readonly empty: boolean;
    readonly upper: unknown;
    readonly upperInclusive: boolean;
  }
    ? Expr<T, N, V>
    : never,
): T extends { readonly upper: infer L } ? Expr<L | null, N, V> : never;
export function upper(value: Text | { readonly [EXPR]: Node }): Expr<unknown, boolean, Volatility> {
  return make({ k: "fn", name: "upper", args: [lift(value as Text)] }) as Expr<
    unknown,
    boolean,
    Volatility
  >;
}

const RANGE_CTOR: Readonly<Record<string, string>> = {
  timestamptz: "tstzrange",
  date: "daterange",
  integer: "int4range",
  smallint: "int4range",
  bigint: "int8range",
  numeric: "numrange",
};

/**
 * `ctor(a, b, bounds)`. The constructor comes from the column type.
 *
 * Builtin constructors are immutable. `timestamp` without time zone is refused:
 * there is no `tsrange` column.
 *
 * @param a - Lower bound, or a column handle that carries `dataType`
 * @param b - Upper bound
 * @param bounds - Two-character bound flags. The default is `[)`
 * @returns A range expression
 */
export function range<const A extends Named, const B extends Named>(
  a: A,
  b: B,
  bounds = "[)",
): Expr<unknown, boolean, "immutable"> {
  if (!/^[[(][\])]$/.test(bounds)) {
    throw new OkmError("OKM1060", `range bounds ${bounds} must be two of [ ] ( ).`, {
      fix: { summary: "Pass [), (], [], or ()." },
    });
  }
  const left = ctorOf(a);
  const right = ctorOf(b);
  if (left === undefined || right === undefined || left !== right) {
    throw new OkmError(
      "OKM1060",
      "range() needs two columns of one subtype: timestamptz, date, integer, bigint, or numeric.",
      { fix: { summary: "Pass column handles from the table callback." } },
    );
  }
  return make({ k: "range", a: lift(a), b: lift(b), bounds, ctor: left }) as Expr<
    unknown,
    boolean,
    "immutable"
  >;
}

/**
 * `isempty(anyrange)`. Immutable.
 *
 * Named `isEmptyRange` because `isEmpty` in `okmodel/pg` is the where operator.
 *
 * @param value - Range column or expression
 * @returns A boolean expression
 */
export function isEmptyRange<const A extends Text>(
  value: A,
): Expr<boolean, NullOf<A>, Worst<VolOf<A>>>;
export function isEmptyRange<T, N extends boolean, V extends Volatility>(
  value: T extends { readonly empty: boolean } ? Expr<T, N, V> : never,
): Expr<boolean, N, V>;
export function isEmptyRange(
  value: Text | { readonly [EXPR]: Node },
): Expr<boolean, boolean, Volatility> {
  return make({ k: "fn", name: "isempty", args: [lift(value as Text)] }) as Expr<
    boolean,
    boolean,
    Volatility
  >;
}

/**
 * The removed range helper.
 *
 * `isEmpty` in `okmodel/pg` is the where operator. A range uses {@link isEmptyRange}.
 *
 * @returns Never. The call is OKM1120.
 */
export function isEmpty(): never {
  refuseValue(
    "isEmpty()",
    "a range",
    undefined,
    "Call isEmptyRange(column). isEmpty() in okmodel/pg is the where operator.",
  );
}

/**
 * `range_agg`. An aggregate, so it is not immutable and cannot sit in an exclusion.
 *
 * `col("during")` and a column handle are accepted. The column still has to be a
 * range in SQL.
 *
 * @param value - Range column handle or expression
 * @returns The aggregate expression
 */
export function rangeAgg(
  value: Expr<unknown, boolean, Volatility> | ColumnHandle,
): Expr<unknown, boolean, "volatile"> {
  return make({ k: "fn", name: "range_agg", args: [lift(value)] }) as Expr<
    unknown,
    boolean,
    "volatile"
  >;
}

function ctorOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("dataType" in value)) return undefined;
  const dataType = value.dataType;
  if (typeof dataType !== "string") return undefined;
  if (
    dataType === "timestamp" ||
    (dataType.startsWith("timestamp(") && dataType.includes("without"))
  ) {
    throw new OkmError("OKM1060", "range() does not build tsrange. Use timestamptz.", {
      fix: { summary: "Change the columns to timestamptz, or store the range yourself." },
    });
  }
  const scalar = dataType.replace(/\(\d+(?:,\s*\d+)?\)$/, "");
  return RANGE_CTOR[scalar] ?? RANGE_CTOR[dataType];
}

/**
 * `length(text)`: characters.
 *
 * @param value - Text to measure
 * @returns The character count
 */
export function length<const A extends Text>(value: A): Expr<number, NullOf<A>, Worst<VolOf<A>>> {
  return make({ k: "fn", name: "length", args: [lift(value)] });
}

/**
 * `to_tsvector(config, text)`.
 *
 * The configuration is a constant, so the call is immutable.
 *
 * @param config - Text search configuration, such as `english`, or a
 * `searchLanguage()` value
 * @param value - Text to parse: a string, an expression, or a column handle of
 * `generated()` and `indexes`
 * @returns A tsvector expression
 */
export function toTsvector(
  config: string | TextSearchLanguage,
  value: string | Expr<unknown, boolean, Volatility> | ColumnHandle | undefined,
): Expr<string, boolean, "immutable"> {
  const name = typeof config === "string" ? config : config.name;
  if (name.length === 0 || name.includes("'") || name.includes("\0")) {
    throw new OkmError("OKM1120", "toTsvector needs a text search configuration name.", {
      fix: { summary: "Pass a name such as english or simple." },
    });
  }
  return make({
    k: "fn",
    name: "to_tsvector",
    args: [{ k: "lit", v: name }, lift(value as string)],
  }) as Expr<string, boolean, "immutable">;
}

/**
 * `setweight(vector, weight)`.
 *
 * The weight is a constant `A`, `B`, `C`, or `D`, so the call is immutable.
 *
 * @param value - A tsvector expression or column handle
 * @param weight - Weight letter
 * @returns The weighted vector
 */
export function setweight(
  value: Expr<unknown, boolean, Volatility> | ColumnHandle,
  weight: "A" | "B" | "C" | "D",
): Expr<string, boolean, "immutable"> {
  return make({
    k: "fn",
    name: "setweight",
    args: [lift(value), { k: "lit", v: weight }],
  }) as Expr<string, boolean, "immutable">;
}

/**
 * Text joined with a missing part read as empty: `coalesce(a, '') || coalesce(b, '')`.
 *
 * This is immutable, unlike SQL `concat()`, so it can sit in a generated column.
 *
 * @param parts - Text operands, at least one
 * @returns A text expression that is never null
 */
export function concat<const P extends readonly [Text, ...Text[]]>(
  ...parts: P
): Expr<string, false, Worst<VolOf<P[number]>>> {
  return make({ k: "concat", args: parts.map(lift) });
}

/**
 * The first operand that is not null.
 *
 * The last one decides whether the result can be null.
 *
 * @param a - First operand
 * @param b - Fallback operand
 * @returns `a` when it is not null, otherwise `b`
 */
export function coalesce<const A extends Operand, const B extends Operand>(
  a: A,
  b: B,
): Expr<TypeOf<A> | TypeOf<B>, NullOf<B>, Worst<VolOf<A> | VolOf<B>>> {
  return make({ k: "fn", name: "coalesce", args: [lift(a), lift(b)] });
}

/**
 * Null when the operands are equal, otherwise `a`.
 *
 * The result can be null. When `a` is a column handle, the type is `b`'s.
 *
 * @param a - Value to keep
 * @param b - Value that clears `a` when they are equal
 * @returns `a`, or null when `a` equals `b`
 */
export function nullif<const A extends Operand, const B extends Operand>(
  a: A,
  b: B,
): Expr<A extends ColumnHandle ? TypeOf<B> : TypeOf<A>, true, Worst<VolOf<A> | VolOf<B>>> {
  return make({ k: "fn", name: "nullif", args: [lift(a), lift(b)] });
}

type IsTime<T> = [T] extends [never] ? false : [T] extends [TimeLike] ? true : false;
type CastExtra<A, To extends CastTo> =
  IsTime<TypeOf<A>> extends true ? "stable" : IsTime<CastTypes[To]> extends true ? "stable" : never;

/**
 * `e::type`.
 *
 * A cast to or from a date or time type is stable: it can depend on the
 * session. Any other cast keeps the operand's volatility.
 *
 * @param value - Operand
 * @param to - Target type
 * @returns A typed expression
 */
export function cast<const A extends Operand, const To extends CastTo>(
  value: A,
  to: To,
): Expr<CastTypes[To], NullOf<A>, Worst<VolOf<A> | CastExtra<A, To>>> {
  if (!CAST_TYPES.has(to)) {
    throw new OkmError("OKM1120", `cast does not know the type ${String(to)}.`, {
      fix: { summary: `Cast to one of ${[...CAST_TYPES].join(", ")}.` },
    });
  }
  return make({ k: "cast", e: lift(value), to });
}

/**
 * `jsonb ->> 'key'`: one key of a jsonb document as text. Null when the key is missing.
 *
 * @param value - A jsonb expression or column handle
 * @param key - Key name
 * @returns A nullable text expression
 */
export function jsonText<const A extends Expr | ColumnHandle>(
  value: A,
  key: string,
): Expr<string, true, Worst<VolOf<A>>> {
  return make({ k: "json", e: lift(value), key });
}

/** `never` is the type of a handle, or of an expression built from handles only. */
type ExtractVol<A> = [TypeOf<A>] extends [never]
  ? never
  : TypeOf<A> extends Timestamptz
    ? "stable"
    : never;

/**
 * `extract(field from e)`.
 *
 * Reading a part of a `timestamptz` depends on the session time zone, so it is
 * stable. On a `timestamp` or a `date` it is immutable. A column handle counts
 * as immutable, and Postgres refuses a generated column or an index on a part
 * of a `timestamptz`.
 *
 * @param field - Part to read
 * @param value - A timestamp or date expression, or a column handle
 * @returns A numeric expression
 */
export function extract<const A extends Expr<TimeLike, boolean, Volatility> | ColumnHandle>(
  field: ExtractField,
  value: A,
): Expr<number, NullOf<A>, Worst<VolOf<A> | ExtractVol<A>>> {
  if (!EXTRACT_FIELDS.has(field)) {
    throw new OkmError("OKM1120", `extract does not know the part ${String(field)}.`, {
      fix: { summary: `Read one of ${[...EXTRACT_FIELDS].join(", ")}.` },
    });
  }
  return make({ k: "extract", field, e: lift(value) });
}

/**
 * `e AT TIME ZONE 'zone'`: the wall-clock time in a fixed zone. Immutable.
 *
 * @param value - A `timestamptz` expression or column handle
 * @param zone - A zone name such as `UTC`, fixed in the expression
 * @returns A `timestamp` expression
 */
export function atTimeZone<const A extends Expr<Timestamptz, boolean, Volatility> | ColumnHandle>(
  value: A,
  zone: string,
): Expr<Timestamp, NullOf<A>, Worst<VolOf<A>>> {
  if (typeof zone !== "string" || zone.length === 0 || zone.includes("\0")) {
    throw new OkmError("OKM1120", "atTimeZone needs a zone name.", {
      fix: { summary: "Pass a fixed zone such as 'UTC'." },
    });
  }
  return make({ k: "tz", e: lift(value), zone });
}

/**
 * `case when <where> then <value> ... else <otherwise> end`.
 *
 * @param branches - Pairs of a where object and the value it selects
 * @param otherwise - Value when no branch matches
 * @returns A typed expression. It is null-able when any arm is
 */
export function caseWhen<
  const B extends readonly (readonly [Cond, Operand])[],
  const E extends Operand,
>(
  branches: B,
  otherwise: E,
): Expr<
  TypeOf<B[number][1]> | TypeOf<E>,
  Any<NullOf<B[number][1]> | NullOf<E>>,
  Worst<VolOf<B[number][1]> | VolOf<E>>
> {
  return make({
    k: "case",
    branches: branches.map(([when, then]) => [when, lift(then)] as const),
    otherwise: lift(otherwise),
  });
}

/**
 * `now()`: the start of the transaction. Stable, so an index or a generated column refuses it.
 *
 * @returns A `timestamptz` expression
 */
export function now(): Expr<Timestamptz, false, "stable"> {
  return make({ k: "fn", name: "now", args: [] });
}

/**
 * A custom setting such as `app.tenant`, read once per statement.
 *
 * It prints `(select nullif(current_setting('app.tenant', true), '')::type)`, so the planner
 * evaluates it once. A list type prints the cast outside the subselect and
 * reads a missing setting as an empty list. Set a list with {@link settingList}.
 *
 * @param name - Setting name
 * @param type - How to read it
 * @returns A stable expression. A scalar can be null, a list cannot
 */
export function setting<const Ty extends SettingType>(
  name: string,
  type: Ty,
): Expr<SettingTypes[Ty], Ty extends `${string}[]` ? false : true, "stable"> {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/i.test(name)) {
    throw new OkmError("OKM1120", `${name} is not a setting name.`, {
      fix: {
        summary: "Use letters, digits, and underscores, with dots between parts: app.tenant.",
      },
    });
  }
  if (!SETTING_TYPES.has(type)) {
    throw new OkmError("OKM1120", `setting does not know the type ${String(type)}.`, {
      fix: { summary: `Read one of ${[...SETTING_TYPES].join(", ")}.` },
    });
  }
  return make({ k: "setting", name, type });
}

/**
 * The value to store in a list setting.
 *
 * Every element is double-quoted, with a backslash and a double quote escaped,
 * so a comma, a brace, a space, an empty string, and the text `NULL` all
 * survive. `null` is the SQL NULL, unquoted. An empty list is `{}`.
 *
 * @param values - Elements
 * @returns Text for `set_config` or `SET`
 */
export function settingList(values: readonly (string | null)[]): string {
  return `{${values.map((value) => (value === null ? "NULL" : arrayElement(value, false))).join(",")}}`;
}

const CALL_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/;

/**
 * `current_user` as an InitPlan.
 *
 * The text is `(select current_user)`. A policy that calls it directly is
 * planned once per statement.
 *
 * @returns The expression
 */
export function currentUser(): Expr<string, false, "stable"> {
  return make({ k: "user" });
}

/**
 * A provider function, called with no arguments inside an InitPlan.
 *
 * `call("auth.uid", t.uuid(), { volatility: "stable" })` prints
 * `(select auth.uid())`. The name is schema-qualified identifiers. The type
 * and volatility are for the checker. The SQL does not repeat them.
 *
 * @param name - Schema-qualified function, such as `auth.uid`
 * @param type - Result type. The printer does not emit a cast, except that
 * {@link includes} casts a call whose builder is an array
 * @param options - Volatility. `stable` matches `auth.uid()`
 * @returns The expression
 */
export function call<T = unknown, const V extends Volatility = "volatile">(
  name: string,
  type: unknown,
  options?: { readonly volatility?: V },
): Expr<T, boolean, V> {
  if (typeof name !== "string" || !CALL_NAME.test(name)) {
    throw new OkmError("OKM1120", `call does not accept ${String(name)}.`, {
      fix: { summary: "Pass a schema-qualified function, such as auth.uid." },
    });
  }
  if (type === undefined) {
    refuseValue(
      "call()",
      "a result type",
      type,
      'Pass the result builder, such as call("auth.uid", t.uuid(), { volatility: "stable" }).',
    );
  }
  if (options !== undefined) {
    closedKeys("call()", options, ["volatility"]);
    const volatility = options.volatility;
    if (
      volatility !== undefined &&
      volatility !== "volatile" &&
      volatility !== "stable" &&
      volatility !== "immutable"
    ) {
      refuseValue(
        "call()",
        "the option `volatility`",
        volatility,
        'Pass "volatile", "stable", or "immutable".',
      );
    }
  }
  const array = arrayType(type);
  return make({ k: "call", name, ...(array === undefined ? {} : { array }) }) as Expr<
    T,
    boolean,
    V
  >;
}

/** The SQL type of an array column builder, or `undefined` for anything else. */
function arrayType(builder: unknown): string | undefined {
  const state = (builder as { readonly state?: { baseType?: unknown; dims?: unknown } } | null)
    ?.state;
  const base = state?.baseType;
  const dims = state?.dims;
  if (typeof base !== "string" || typeof dims !== "number" || dims < 1) return undefined;
  return base + "[]".repeat(dims);
}

/**
 * `value = any (list)`.
 *
 * The list keeps its own cast. A `text[]` setting, a signed handle, and a
 * {@link call} with an array result builder print the cast outside the
 * subselect, which is the form PostgreSQL accepts.
 *
 * @param list - The array, or the handle of an array column
 * @param value - The element
 * @returns The comparison
 */
export function includes<
  const L extends Expr<readonly (string | null)[], boolean, Volatility> | ColumnHandle,
  const V extends Expr<string, boolean, Volatility> | ColumnHandle | string,
>(list: L, value: V): Expr<boolean, Any<NullOf<L> | NullOf<V>>, Worst<VolOf<L> | VolOf<V>>> {
  let node = lift(list);
  if (node.k === "call") {
    if (node.array === undefined) {
      throw new OkmError("OKM1120", `includes() needs the array type of ${node.name}.`, {
        fix: {
          summary: `Give call() an array result builder, such as call("${node.name}", t.text().array()).`,
        },
      });
    }
    const mark = callMark(list);
    if (mark !== undefined) node = { ...node, mark };
  }
  return make({ k: "includes", list: node, value: lift(value) });
}
