/**
 * Read planning: logical shape, one Postgres statement, decode.
 *
 * A cache hit walks the call once to bind parameters. SQL is built on a miss.
 * Identifiers come from the catalog model. Values are parameters.
 */

import { OkmError, throwNamed, type QueryCode } from "../contracts/error.js";
import { closedKeys, refuseOption, refuseValue } from "../contracts/option.js";
import { runSafety, safetyInstalled, type SafetyHatch } from "./safety-hook.js";
import { assertColumnIdentifier, assertIdentifier } from "../contracts/catalog/identifier.js";
import {
  isLibraryKey,
  isOperator,
  operatorName,
  operatorValue,
  type OperatorName,
} from "../dialects/pg/operators.js";
import { compositeMark, rangeMark } from "../dialects/pg/column-mark.js";
import { isExpr } from "../dialects/pg/expr/brand.js";
import { decodeCount } from "../dialects/pg/misuse.js";
import { arrayElement } from "../dialects/pg/quote.js";
import {
  type ColumnModel,
  type QuerySchema,
  type RelationModel,
  type TableModel,
} from "../dialects/pg/model.js";

/**
 * Opt-in default limits from `connect({ limits })`. Every key is optional and
 * independent: `include` and `groupBy` never fall back to `find`.
 */
export type Limits = {
  /** Rows of a `find` that has no `limit` and no `.all(reason)`. */
  readonly find?: number;
  /** Related rows of a to-many `include` that has no `limit` and no `.all(reason)`. */
  readonly include?: number;
  /** Page size of a `page()` that has no `limit`. */
  readonly page?: number;
  /** Groups of an `aggregate` with `groupBy` that has no `limit` and no `.all(reason)`. */
  readonly groupBy?: number;
  /** Ceiling for an explicit limit. Above it is OKM1101, unless the call uses `.all(reason)`. */
  readonly max?: number;
};

/** A read the caller asked for. */
export type ReadOp =
  | "find"
  | "one"
  | "count"
  | "exists"
  | "aggregate"
  | "descendants"
  | "ancestors";

/**
 * Tenant scope for one call.
 *
 * The value is a parameter. The cache key records `tenant` or `unscoped`, not the value.
 */
export type CallScope =
  | {
      readonly value: string;
      readonly values?: Readonly<Record<string, string>>;
    }
  | { readonly unscoped: string };

/** Writes one more `where` condition after the tenant and active-set predicates. */
export type Keyset = (sink: Sink, alias: string) => void;

/** Writes the whole statement of a read the planner does not know. */
export type ReadBuild = (
  schema: QuerySchema,
  table: Indexed,
  sink: Sink,
  outputs: Built | undefined,
  call: ReadCall,
  hooks?: IncludeHooks,
) => void;

/** One read call. `all` is the `.all(reason)` escape for an unbounded read. */
export type ReadCall = {
  readonly op: ReadOp;
  readonly table: string;
  readonly where?: unknown;
  readonly select?: unknown;
  readonly orderBy?: unknown;
  readonly limit?: unknown;
  /** Rows to skip. An integer from 0 up. It is a parameter, marked `off:`. */
  readonly offset?: unknown;
  readonly include?: unknown;
  /** Name to callback. The computed chunk replaces it with what it parsed. */
  readonly computed?: unknown;
  /** Call-site warning ignore. It never enters the plan or its key. */
  readonly ignore?: unknown;
  /** `find` and `count`. Rewritten to `matches` and `relevance` before SQL. */
  readonly search?: unknown;
  readonly all?: string;
  /** The `after` cursor of a `page`. The condition joins the others with `and`. */
  readonly after?: Keyset;
  /**
   * Primary-key cursor for one `page()`.
   *
   * Set only when `after` names a row and the order includes a hidden or
   * sensitive column, including a hidden or sensitive column of a relation.
   * The lookup stays in this statement. Absent on every other read, so a
   * value cursor does not carry it.
   */
  readonly keyCursor?: {
    /** Writes `with c as (...) (` before `select`. */
    open(sink: Sink): void;
    /** Writes the `union all` arm that marks a missing cursor row. */
    close(sink: Sink, columns: number): void;
  };
  /**
   * Joins and `order by` for an `orderBy` that names a relation.
   *
   * Absent on a column order. `select` projects a sort value into a page cursor.
   * The relation chunk sets this.
   */
  readonly rel?: {
    select?(sink: Sink, outputs: Built | undefined, column: number): number;
    join(sink: Sink): void;
    order(sink: Sink): void;
  };
  /** Set by `aggregate`. It writes the statement and the safety predicates stay in `emitWhere`. */
  readonly build?: ReadBuild;
  /** Writes the end of the statement, after `limit`. A row lock sets it. */
  readonly tail?: (sink: Sink) => void;
  /** The caller's `signal`, `timeout`, and `route`. They never enter the plan or its key. */
  readonly signal?: AbortSignal;
  readonly timeout?: number;
  /** `"primary"` or `"replica"`. Absent means the router classifies the statement. */
  readonly route?: "primary" | "replica";
  /**
   * Endpoint a `.stream()` already chose.
   *
   * The first batch leaves `name` empty and the router fills it. Later batches
   * pass the same object so they stay on that endpoint.
   */
  readonly pin?: { name?: string };
  /** Set by `for()` or `unscoped()`. Absent on a schema with no tenancy. */
  readonly scope?: CallScope;
  /** Inspect lines from the tenancy object. Absent when the schema has no tenancy. */
  readonly tenancyRules?: readonly AppliedRule[];
  /** `withArchived` or `onlyArchived`. Absent means the active set. */
  readonly archive?: ArchiveView;
  /** Inspect lines for the archive set and for presets. Absent when neither applies. */
  readonly ruleLines?: readonly AppliedRule[];
  /** `connect({ limits })`. Set on a read that can take a default or meet `max`. Never in the plan key. */
  readonly limits?: Limits;
  /** The key and the value of the root default that filled in `limit`. Absent when the caller wrote it. */
  readonly dl?: readonly [key: string, value: number];
  /** Rows in a `page()`. The call's `limit` is one more, to learn whether a next page exists. */
  readonly size?: number;
  /** Set when a key in `where`, `select`, `orderBy`, or `groupBy` contains `.`. */
  readonly dot?: true;
  /** Aggregate `groupBy`. Absent on every other read. The path module scans it. */
  readonly groupBy?: unknown;
};

/** What the lazy path module installs. Planning calls it only after a dotted key. */
type PathApi = {
  prepare(schema: QuerySchema, call: ReadCall): void;
  end(): void;
  where(
    schema: QuerySchema,
    table: Indexed,
    key: string,
    value: unknown,
    sink: Sink,
    alias: string,
    depth: number,
  ): void;
  column(table: Indexed, key: string): ColumnModel;
  project(column: ColumnModel): string;
  order(table: Indexed, key: string, value: unknown, sink: Sink, alias: string): void;
  joins(schema: QuerySchema, sink: Sink): void;
  group(
    table: Indexed,
    key: string,
  ): {
    readonly expr: string;
    readonly project: string;
    readonly column: ColumnModel;
  };
};

let pathApi: PathApi | undefined;

/**
 * Installs the dotted-path compiler.
 *
 * Called when `paths` loads. A second install replaces the first.
 *
 * @param api - Resolver for composite fields and to-one relations
 */
export function installPaths(api: PathApi): void {
  pathApi = api;
}

function paths(): PathApi {
  const api = pathApi;
  if (api === undefined) {
    fail("OKM1120", "A dotted path needs the path module.", "Use a dotted path on a read.");
  }
  return api;
}

/**
 * Writes to-one joins for a dotted read.
 *
 * @param schema - Connected schema
 * @param sink - Statement under construction
 */
export function emitPathJoins(schema: QuerySchema, sink: Sink): void {
  paths().joins(schema, sink);
}

/**
 * Group and select SQL for one dotted aggregate key.
 *
 * @param table - The aggregate's table
 * @param key - The dotted key
 * @returns The raw group expression, the projected select expression, and the codec
 */
export function pathGroup(
  table: Indexed,
  key: string,
): {
  readonly expr: string;
  readonly project: string;
  readonly column: ColumnModel;
} {
  return paths().group(table, key);
}

/** What a finished read gives the warning slot: its plan and the decoded value. */
export type ReadDone = { readonly plan: Plan; readonly value: unknown };

/** How an archivable read or write chooses rows. Absent means the active set. */
export type ArchiveView = "with" | "only";

/** Scope `emitWhere` reads. Writes set it around the statement they build. */
let activeScope: CallScope | undefined;

/** Archive visibility `emitWhere` reads. Absent means the active set. */
let activeView: ArchiveView | undefined;

/**
 * Runs `fn` with a tenant scope and an archive visibility visible to {@link emitWhere}.
 *
 * Restores both, including when `fn` throws. Sync callers finish the statement
 * before the first await.
 *
 * @param scope - Tenant value or an unscoped reason
 * @param view - `with` or `only`. `undefined` is the active set
 * @param fn - Statement builder
 * @returns Whatever `fn` returns
 */
export function withRowFilters<T>(
  scope: CallScope | undefined,
  view: ArchiveView | undefined,
  fn: () => T,
): T {
  const previousScope = activeScope;
  const previousView = activeView;
  activeScope = scope;
  activeView = view;
  try {
    return fn();
  } finally {
    activeScope = previousScope;
    activeView = previousView;
  }
}

type ArchiveInspect = (
  model: TableModel | undefined,
  view: ArchiveView | undefined,
) => readonly AppliedRule[] | undefined;

let archiveInspect: ArchiveInspect | undefined;

/**
 * Installs the phrase recorder `archivable()` owns.
 *
 * A featureless schema never calls this, so the phrases stay out of startup.
 *
 * @param fn - Builds the lines for one table
 */
export function installArchiveInspect(fn: ArchiveInspect): void {
  archiveInspect = fn;
}

/**
 * Inspect lines for one archivable table.
 *
 * Absent when the trait was not installed, or the table is not archivable.
 *
 * @param model - Table model
 * @param view - `with` or `only`. `undefined` is the active set
 * @returns The lines, or `undefined`
 */
export function archiveRules(
  model: TableModel | undefined,
  view: ArchiveView | undefined,
): readonly AppliedRule[] | undefined {
  return archiveInspect?.(model, view);
}

/** Where a decoded value sits. */
type ScalarOut = {
  readonly key: string;
  readonly at: number;
  readonly decode: ((wire: string) => unknown) | undefined;
};

/** One target inside a morph include's JSON value. */
type MorphOut = {
  readonly type: string;
  readonly fields: readonly ScalarOut[];
};

/** A nested include. `at` is a root column for `one` and the JSON column for `many`. */
export type IncludeOut = {
  readonly name: string;
  readonly kind: "one" | "many";
  /** The default `limits.include` that bounded this include. Absent when the caller wrote the limit. */
  readonly dl?: number;
  readonly at: number;
  readonly fields: readonly ScalarOut[];
  readonly nested: readonly IncludeOut[];
  /**
   * Set when the include is a morph.
   *
   * The column at `at` is one JSON array, `[type, ...fields]`, or null.
   */
  readonly morph?: {
    readonly typeKey: string;
    readonly targets: readonly MorphOut[];
  };
};

/** Columns and includes in statement order. */
export type Outputs = {
  readonly fields: readonly ScalarOut[];
  readonly includes: readonly IncludeOut[];
};

/** Mutable outputs while a plan is compiled. */
/** Lateral include compiler. Loaded on the first include, not on a plain read. */
export type IncludeHooks = {
  read(
    schema: QuerySchema,
    table: Indexed,
    include: unknown,
    all: string | undefined,
    limits: Limits | undefined,
  ): readonly ParsedInclude[];
  select(
    include: ParsedInclude,
    alias: string,
    sink: Sink,
    outputs: Built | undefined,
    column: number,
  ): number;
  join(
    schema: QuerySchema,
    include: ParsedInclude,
    sink: Sink,
    parentAlias: string,
    alias: string,
    depth: number,
  ): void;
  /**
   * Reports whether an include's `where` or `orderBy` needs the operator compiler.
   *
   * The root check does not walk includes. This does, and only after the
   * include planner has loaded.
   */
  needsOperator(schema: QuerySchema, call: ReadCall): boolean;
};

export type Built = {
  fields: ScalarOut[];
  includes: IncludeOut[];
};

/** A cached physical plan. Parameters are not stored. */
export type Plan = {
  readonly fingerprint: string;
  readonly text: string;
  readonly mode: ReadOp;
  readonly outputs: Outputs;
};

/** Bound parameters plus the cache key for one call. */
type Bound = {
  readonly key: string;
  readonly params: readonly (string | null)[];
};

/** A rule recorded for inspection. Provenance names who added it. */
export type AppliedRule = {
  readonly rule: string;
  readonly contribution: string;
  readonly provenance: string;
  /** `file.ts:line` where the rule or the table was defined. */
  readonly source?: string;
};

export type Indexed = {
  readonly model: TableModel;
  readonly columns: ReadonlyMap<string, ColumnModel>;
  readonly relations: ReadonlyMap<string, RelationModel>;
  readonly names: readonly string[];
};

export type Sink = {
  text(value: string): void;
  param(encoded: string): void;
  mark(token: string): void;
};

// `let` so the minifier keeps one copy of each name. Four lists share them.
let ignoreKey = "ignore";
let includeKey = "include";
let computedKey = "computed";
let orderKey = "orderBy";
let searchKey = "search";
let selectKey = "select";
let routeKey = "route";
let signalKey = "signal";
let timeoutKey = "timeout";
let whereKey = "where";
const FIND_OPTIONS = [
  computedKey,
  ignoreKey,
  includeKey,
  "limit",
  "offset",
  orderKey,
  searchKey,
  selectKey,
  routeKey,
  signalKey,
  timeoutKey,
  whereKey,
] as const;
const ONE_OPTIONS = [
  computedKey,
  ignoreKey,
  includeKey,
  orderKey,
  routeKey,
  selectKey,
  signalKey,
  timeoutKey,
  whereKey,
] as const;
const COUNT_OPTIONS = [
  computedKey,
  ignoreKey,
  routeKey,
  searchKey,
  signalKey,
  timeoutKey,
  whereKey,
] as const;
const FILTER_OPTIONS = [computedKey, ignoreKey, routeKey, signalKey, timeoutKey, whereKey] as const;

/**
 * Caller fields `readCall` copies onto the logical read.
 *
 * The names are the shared bindings above, so the startup bundle keeps one copy.
 */
export const copiedReadKeys = [
  whereKey,
  selectKey,
  orderKey,
  "limit",
  "offset",
  includeKey,
  ignoreKey,
  computedKey,
] as const;

/**
 * Option names `find`, `one`, `count`, and `exists` accept.
 *
 * @param op - The read
 * @returns Names in a stable order
 */
export function readOptionNames(op: ReadOp): readonly string[] {
  if (op === "find") return FIND_OPTIONS;
  if (op === "one") return ONE_OPTIONS;
  if (op === "count") return COUNT_OPTIONS;
  return FILTER_OPTIONS;
}

const BASE_RULES: readonly AppliedRule[] = [
  { rule: "parameterised", contribution: "planner", provenance: "planner" },
  { rule: "allowlisted", contribution: "catalog", provenance: "catalog" },
  { rule: "identifier", contribution: "catalog", provenance: "catalog" },
];

const indexesOf = new WeakMap<object, ReadonlyMap<string, Indexed>>();

/**
 * 0.2 operator SQL. Absent until that module has been imported.
 *
 * `order` is set when the operator is an `orderBy` value. `relevance` writes
 * its direction there; the same operator in `where` is refused by that module.
 */
type OperatorEmit = (
  table: Indexed,
  column: ColumnModel,
  ref: string,
  name: OperatorName,
  value: unknown,
  sink: Sink,
  order?: true,
) => void;

let operatorEmit: OperatorEmit | undefined;

/**
 * Installs the 0.2 operator compiler.
 *
 * Called when `operator-sql` loads. A second install replaces the first.
 *
 * @param emit - Compiler for containment, keys, paths, and matches
 */
export function installOperatorSql(emit: OperatorEmit): void {
  operatorEmit = emit;
}

/**
 * Writes an object `select` and returns how many columns it projected.
 *
 * Installed when `operator-sql` loads, with the operator compiler.
 */
type SelectEmit = (
  table: Indexed,
  call: ReadCall,
  sink: Sink,
  outputs: Built | undefined,
) => number;

let selectEmit: SelectEmit | undefined;

/**
 * Installs the object-select compiler.
 *
 * Called when `operator-sql` loads. A second install replaces the first.
 *
 * @param emit - Compiler for `true`, distance, similarity, and headline
 */
export function installSelectValues(emit: SelectEmit): void {
  selectEmit = emit;
}

/**
 * Bit 1: load the operator compiler. Bit 2: the order names a relation.
 * Bit 4: a key contains `.` and the path module has to resolve it.
 *
 * Bit 1 stays clear once that compiler is installed. Bits 2 and 4 do not.
 *
 * @param schema - Connected schema
 * @param call - The read
 * @returns Bits 1, 2, and 4, combined, or 0
 */
export function readMarks(schema: QuerySchema, call: ReadCall): number {
  const table = indexes(schema).get(call.table);
  if (table === undefined) return 0;
  const where = whereMarks(table, call.where);
  let bits = orderScan(call.orderBy) | (where & 4);
  if (sawList(call.select) || sawList(call.groupBy)) bits |= 4;
  if (isRecord(call.select)) bits |= 1;
  if (operatorEmit !== undefined) return bits & 6;
  return bits | (where & 1);
}

/**
 * True when a select or groupBy list names a dotted key.
 *
 * @param value - The list, or anything else
 * @returns `true` when a string entry contains `.`
 */
function sawList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (typeof item === "string" && item.includes(".")) return true;
  }
  return false;
}

/**
 * Scans `orderBy` once.
 *
 * Bit 1 is a tagged operator (`relevance`, `nearest`, and the rest). Bit 2 is a nested object that is not
 * `{ dir, nulls }`, which is the shape of an order on a relation. The
 * relation chunk loads only for bit 2.
 *
 * @param orderBy - The caller's order
 * @returns Bit 1, bit 2, both, or 0
 */
export function orderScan(orderBy: unknown): number {
  if (!isRecord(orderBy)) return 0;
  let bits = 0;
  for (const key of Object.keys(orderBy)) {
    if (key.includes(".")) bits |= 4;
    const value = orderBy[key];
    if (isOperator(value)) bits |= 1;
    else if (isRecord(value) && value.dir == null && value.direction == null) bits |= 2;
  }
  return bits;
}

/**
 * Reports whether `orderBy` names a relation on `table`.
 *
 * A column written as `{ dir }` is not one. Callers that already have the
 * table use this and skip the relation chunk.
 *
 * @param table - The read's table
 * @param orderBy - The caller's order
 * @returns `true` when a key is a relation and its value is not a column direction
 */
export function orderNamesRelation(table: Indexed, orderBy: unknown): boolean {
  if (!isRecord(orderBy)) return false;
  for (const key of Object.keys(orderBy)) {
    if (!table.relations.has(key)) continue;
    const value = orderBy[key];
    if (!isRecord(value)) continue;
    if (value.dir !== undefined || value.direction !== undefined) continue;
    return true;
  }
  return false;
}

/**
 * Writes `<table> <alias> where <link to parent>` for a to-many relation.
 *
 * A `manyThrough` relation reads the join table and joins the related table.
 * The caller adds the related table's own predicates after it.
 */
export function emitRelationFrom(
  schema: QuerySchema,
  relation: RelationModel,
  child: Indexed,
  sink: Sink,
  parent: string,
  alias: string,
  depth: number,
): void {
  if (relation.through !== undefined) {
    const planner = { join: emitJoin, where: emitWhere, indexes, quote };
    relation.through.emit(planner, schema, relation, child, sink, parent, alias, depth);
    return;
  }
  sink.text(child.model.ref);
  sink.text(" ");
  sink.text(alias);
  sink.text(" where ");
  emitJoin(sink, parent, alias, relation);
}

const SYNC_OPERATORS = ",lt,lte,gt,gte,between,inList,notIn,";
const TEXT_OPERATORS = ",startsWith,endsWith,contains,like,ilike,";

/**
 * Reports whether a filter needs the operator compiler.
 *
 * Equality and text patterns do not. The include planner calls this for a
 * related table.
 *
 * @param table - The table the filter reads
 * @param value - A `where` value
 * @param key - The field, when `value` is that field's operand
 * @returns `true` when the operator compiler has to load
 */
const RANGE_PLAIN = new Set([
  "contains",
  "containedBy",
  "overlaps",
  "adjacent",
  "before",
  "after",
  "isEmpty",
]);

function plainRangeOperator(
  value: unknown,
): { readonly name: OperatorName; readonly value: unknown } | undefined {
  if (!isRecord(value) || isOperator(value) || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const name = keys[0];
  if (name === undefined || !RANGE_PLAIN.has(name)) return undefined;
  return { name: name as OperatorName, value: value[name] };
}

function rangeColumn(column: ColumnModel | undefined): boolean {
  if (column === undefined) return false;
  return rangeMark(column.encode) !== undefined || column.dataType.endsWith("range");
}

export function needsOperatorSql(table: Indexed, value: unknown, key?: string): boolean {
  return (whereMarks(table, value, key) & 1) !== 0;
}

/**
 * One walk of a filter: bit 1 needs the operator compiler, bit 4 is a dotted key.
 *
 * `or`, `and`, and `not` are walked. `has`, `none`, and `every` set bit 1 and
 * are not walked, the same as the operator check before the walks were folded.
 * The walk stops once both bits are set. A one-key range operator on a range
 * column sets bit 1.
 *
 * @param table - The table the filter reads
 * @param value - A `where` value
 * @param key - The field, when `value` is that field's operand
 * @returns Bit 1, bit 4, both, or 0
 */
function whereMarks(table: Indexed, value: unknown, key?: string): number {
  const plain = plainRangeOperator(value);
  if (plain !== undefined && key !== undefined && rangeColumn(table.columns.get(key))) {
    return key.includes(".") ? 5 : 1;
  }
  if (isOperator(value)) {
    const name = operatorName(value);
    if (name === "or" || name === "and") {
      const branches = operatorValue(value);
      if (!Array.isArray(branches)) return 0;
      let bits = 0;
      for (let index = 0; index < branches.length; index += 1) {
        bits |= whereMarks(table, branches[index]);
        if (bits === 5) return bits;
      }
      return bits;
    }
    if (name === "not" || name === "eq") return whereMarks(table, operatorValue(value), key);
    if (TEXT_OPERATORS.includes(`,${name},`)) {
      if (key !== undefined && key.includes(".")) return 1;
      const column = key === undefined ? undefined : table.columns.get(key);
      return column !== undefined && !isTextColumn(column.dataType) ? 1 : 0;
    }
    return SYNC_OPERATORS.includes(`,${name},`) ? 0 : 1;
  }
  if (Array.isArray(value)) {
    let bits = 0;
    for (let index = 0; index < value.length; index += 1) {
      bits |= whereMarks(table, value[index], key);
      if (bits === 5) return bits;
    }
    return bits;
  }
  if (!isRecord(value)) return 0;
  let bits = 0;
  for (const field of Object.keys(value)) {
    if (field.includes(".")) bits |= 4;
    bits |= whereMarks(table, value[field], field);
    if (bits === 5) return bits;
  }
  return bits;
}

export function isTextColumn(dataType: string): boolean {
  return (
    dataType === "text" ||
    dataType === "citext" ||
    dataType.startsWith("varchar(") ||
    dataType.startsWith("char(") ||
    dataType.startsWith("character")
  );
}

function emitLazy(
  table: Indexed,
  column: ColumnModel,
  ref: string,
  name: OperatorName,
  value: unknown,
  sink: Sink,
  order?: true,
): void {
  const emit = operatorEmit;
  if (emit === undefined) {
    fail("OKM1121", `Operator ${name} on ${column.field} is not loaded.`);
  }
  emit(table, column, ref, name, value, keyed(sink), order);
}

/**
 * Wraps a sink so every fragment and parameter slot an operator writes is part of the cache key.
 *
 * The operator compiler chooses its SQL from the operand: a comparison, a cast, a flag, a
 * metric. A mark per decision is a rule each operator has to remember. The text it writes
 * is the decision, so two calls share a statement only when their statements are equal.
 * Operators compiled in `plan.ts` write marks by hand. These are the rarer ones.
 *
 * @param sink - The sink of the call
 * @returns A sink that marks what it writes
 */
function keyed(sink: Sink): Sink {
  return {
    text(value) {
      sink.text(value);
      sink.mark(`~${value}`);
    },
    param(encoded) {
      sink.param(encoded);
      sink.mark("$");
    },
    mark(token) {
      sink.mark(token);
    },
  };
}

/**
 * Runs registered safety rules before planning.
 *
 * Nothing runs until `okmodel/safety` has registered a rule. The startup
 * graph pays for the check, not for the registry.
 *
 * @param schema - Connected schema
 * @param call - The read
 */
function verifyRead(schema: QuerySchema, call: ReadCall): void {
  if (!safetyInstalled()) return;
  const source = schema.model[call.table]?.source;
  const hatches: SafetyHatch[] = [];
  if (call.all !== undefined) hatches.push({ name: "all", reason: call.all });
  if (call.scope !== undefined && "unscoped" in call.scope) {
    hatches.push({ name: "unscoped", reason: call.scope.unscoped });
  }
  runSafety(appliedRules(call, source), hatches.length === 0 ? undefined : hatches);
}

/**
 * Binds a call: shape key and parameters, no SQL.
 *
 * @param schema - Connected schema
 * @param call - The read
 * @returns The cache key and the wire parameters
 */
export function bindCall(schema: QuerySchema, call: ReadCall, hooks?: IncludeHooks): Bound {
  verifyRead(schema, call);
  const params: (string | null)[] = [];
  const marks: string[] = [];
  const sink: Sink = {
    text() {},
    param(encoded) {
      params.push(encoded);
    },
    mark(token) {
      marks.push(token);
    },
  };
  emit(schema, call, sink, undefined, hooks);
  return { key: marks.join(""), params };
}

/**
 * Compiles a call to one statement.
 *
 * @param schema - Connected schema
 * @param call - The read
 * @param key - Shape key from {@link bindCall}
 * @returns The plan
 */
export function compileCall(
  schema: QuerySchema,
  call: ReadCall,
  key: string,
  hooks?: IncludeHooks,
): Plan {
  const parts: string[] = [];
  let n = 0;
  const sink: Sink = {
    text(value) {
      parts.push(value);
    },
    param() {
      n += 1;
      parts.push(`$${String(n)}`);
    },
    mark() {},
  };
  const fields: ScalarOut[] = [];
  const includes: IncludeOut[] = [];
  emit(schema, call, sink, { fields, includes }, hooks);
  return {
    fingerprint: statementFingerprint(key),
    text: parts.join(""),
    mode: call.op,
    outputs: { fields, includes },
  };
}

/**
 * Decodes driver rows into plain objects.
 *
 * @param plan - Compiled plan
 * @param rows - Wire rows
 * @param table - Table name, for `not_unique`
 * @returns Rows, one row or null, a count, or a boolean
 */
export function decodeResult(
  plan: Plan,
  rows: readonly (readonly (string | null)[])[],
  table: string,
  rowOf: (outputs: Outputs, row: readonly (string | null)[]) => Record<string, unknown> = decodeRow,
): unknown {
  if (plan.mode === "count") {
    const cell = rows[0]?.[0];
    return decodeCount(cell);
  }
  if (plan.mode === "exists") {
    const cell = rows[0]?.[0];
    return cell === "t" || cell === "true" || cell === "1";
  }
  const decoded: Record<string, unknown>[] = [];
  for (const row of rows) decoded.push(rowOf(plan.outputs, row));
  if (plan.mode === "one") {
    if (decoded.length > 1) {
      throw new OkmError(
        "not_unique",
        `one() on ${table} matched more than one row. Pass orderBy to take the first, or narrow where.`,
        { kind: "not_unique", table },
      );
    }
    return decoded[0] ?? null;
  }
  return decoded;
}

/**
 * Logical intent for inspection. Operators become plain tags.
 *
 * @param call - The read
 * @returns A JSON-safe description, without a fingerprint
 */
export function logicalIntent(call: ReadCall): {
  readonly op: ReadOp;
  readonly table: string;
  readonly where: unknown;
  readonly select: unknown;
  readonly orderBy: unknown;
  readonly limit: unknown;
  readonly include: unknown;
  readonly all: string | undefined;
} {
  return {
    op: call.op,
    table: call.table,
    where: plain(call.where),
    select: call.select,
    orderBy: plain(call.orderBy),
    limit: call.limit,
    include: plain(call.include),
    all: call.all,
  };
}

/**
 * Rules for inspection, including the caller filter when one was passed.
 *
 * Catalog rules carry `source` when the table recorded one.
 *
 * @param call - The read
 * @param source - `file.ts:line` of the table, when `table()` recorded it
 * @returns Provenance-tagged rules
 */
export function appliedRules(
  call: ReadCall,
  source?: string,
  planned?: readonly IncludeOut[],
): readonly AppliedRule[] {
  const rules: AppliedRule[] = [];
  for (const rule of BASE_RULES) {
    if (source !== undefined && rule.contribution === "catalog") {
      rules.push({ ...rule, source });
    } else {
      rules.push(rule);
    }
  }
  if (call.where !== undefined) {
    rules.push({
      rule: "filter",
      contribution: "caller",
      provenance: "caller",
    });
  }
  if (call.op === "find" || hasMany(call.include)) {
    const dl = call.dl;
    rules.push({
      rule: "bounded",
      contribution: call.all ?? (dl === undefined ? "limit" : `limits.${dl[0]}`),
      provenance: dl === undefined ? "caller" : "connect",
    });
  }
  if (planned?.some(defaulted)) {
    rules.push({
      rule: "bounded",
      contribution: "limits.include",
      provenance: "connect",
    });
  }
  if (call.tenancyRules !== undefined) {
    for (const rule of call.tenancyRules) rules.push(rule);
  }
  if (call.ruleLines !== undefined) {
    for (const rule of call.ruleLines) rules.push(rule);
  }
  return rules;
}

function emit(
  schema: QuerySchema,
  call: ReadCall,
  sink: Sink,
  outputs: Built | undefined,
  hooks?: IncludeHooks,
): void {
  const previousScope = activeScope;
  const previousView = activeView;
  activeScope = call.scope;
  activeView = call.archive;
  if (call.dot === true) paths().prepare(schema, call);
  try {
    emitRead(schema, call, sink, outputs, hooks);
  } finally {
    if (call.dot === true) paths().end();
    activeScope = previousScope;
    activeView = previousView;
  }
}

function emitRead(
  schema: QuerySchema,
  call: ReadCall,
  sink: Sink,
  outputs: Built | undefined,
  hooks?: IncludeHooks,
): void {
  const table = indexes(schema).get(call.table);
  if (table === undefined) absentTable(schema, call.table);
  if (call.op === "one" || call.op === "exists") {
    refuseUndefinedRead(call.op, call.table, call.where);
  }
  if (call.build !== undefined) {
    call.build(schema, table, sink, outputs, call, hooks);
    return;
  }
  rejectOptions(call);
  const valueSelect = isRecord(call.select);
  if (valueSelect && (call.op === "count" || call.op === "exists")) {
    fail("OKM1120", "select must be a list of field names.", listFix("select"));
  }
  if (!valueSelect && (call.op === "count" || call.op === "exists")) {
    selectedColumns(table, call.select);
  }
  sink.mark(`${call.op}|${call.table}|`);
  if (call.op === "count") {
    sink.text("select count(*)::text from ");
    sink.text(table.model.ref);
    sink.text(" t");
    if (call.dot === true) paths().joins(schema, sink);
    emitWhere(schema, table, call.where, sink, "t", 0);
    return;
  }
  if (call.op === "exists") {
    sink.text("select exists(select 1 from ");
    sink.text(table.model.ref);
    sink.text(" t");
    if (call.dot === true) paths().joins(schema, sink);
    emitWhere(schema, table, call.where, sink, "t", 0);
    sink.text(")::text");
    return;
  }
  const cursor = call.keyCursor;
  if (cursor !== undefined) cursor.open(sink);
  sink.text("select ");
  let column = 0;
  let projected = 0;
  if (valueSelect) {
    const emit = selectEmit;
    if (emit === undefined) fail("OKM1121", "select values are not loaded.");
    column = emit(table, call, keyed(sink), outputs);
    projected = column;
  } else {
    const selected = selectedColumns(table, call.select);
    projected = selected.length;
    for (let index = 0; index < selected.length; index += 1) {
      const item = selected[index];
      if (item === undefined) continue;
      if (index > 0) sink.text(", ");
      sink.text(
        item.field.includes(".")
          ? paths().project(item)
          : projectExpr(`t.${quote(item.sql)}`, item.dataType, item.encode),
      );
      sink.mark(`s:${item.field}`);
      outputs?.fields.push({
        key: item.field,
        at: column,
        decode: item.decode,
      });
      column += 1;
    }
  }
  if (call.include !== undefined && hooks === undefined) noIncludePlanner();
  const includes =
    hooks === undefined || call.include === undefined
      ? []
      : hooks.read(schema, table, call.include, call.all, call.limits);
  const bare = projected === 0 && includes.length === 0;
  if (bare) sink.text("1");
  for (let index = 0; index < includes.length; index += 1) {
    const include = includes[index];
    if (include === undefined) continue;
    if (hooks === undefined) continue;
    column = hooks.select(include, `i${String(index)}`, sink, outputs, column);
  }
  const rel = call.rel;
  if (rel?.select !== undefined) column = rel.select(sink, outputs, column);
  if (cursor !== undefined) {
    if (column > 0 || bare) sink.text(", ");
    sink.text("'1'");
  }
  sink.text(" from ");
  sink.text(table.model.ref);
  sink.text(" t");
  if (cursor !== undefined) sink.text(" join c on true");
  for (let index = 0; index < includes.length; index += 1) {
    const include = includes[index];
    if (include === undefined) continue;
    hooks?.join(schema, include, sink, "t", `i${String(index)}`, 0);
  }
  rel?.join(sink);
  if (call.dot === true) paths().joins(schema, sink);
  emitWhere(schema, table, call.where, sink, "t", 0, false, call.after);
  if (rel !== undefined) rel.order(sink);
  else emitOrder(table, call.orderBy, sink, "t");
  emitLimit(call, sink);
  call.tail?.(sink);
  if (cursor !== undefined) cursor.close(sink, column + (bare ? 1 : 0) + 1);
}

export function emitJoin(sink: Sink, parent: string, child: string, relation: RelationModel): void {
  for (let index = 0; index < relation.local.length; index += 1) {
    const local = relation.local[index];
    const remote = relation.remote[index];
    if (local === undefined || remote === undefined) continue;
    if (index > 0) sink.text(" and ");
    sink.text(child);
    sink.text(".");
    sink.text(quote(remote));
    sink.text(" = ");
    sink.text(parent);
    sink.text(".");
    sink.text(quote(local));
  }
}

function holdArchive(table: Indexed, sink: Sink, alias: string, appended: boolean): boolean {
  const archive = table.model.archive;
  if (archive === undefined || activeView === "with") return false;
  sink.text(appended ? " and " : " where ");
  sink.text(alias);
  sink.text(".");
  sink.text(quote(archive.at));
  sink.text(activeView === "only" ? " is not null" : " is null");
  sink.mark(activeView === "only" ? "archived|" : "active|");
  return true;
}

/**
 * Writes the tenant predicate and the archive predicate for one alias.
 *
 * The same pair `page()` uses for the page and for a primary-key cursor row.
 *
 * @param schema - Connected schema
 * @param table - The table being read
 * @param sink - Statement under construction
 * @param alias - Table alias
 * @param appended - True when a `where` is already open
 * @returns True when a predicate was written, or when one was already open
 */
export function emitVisibility(
  schema: QuerySchema,
  table: Indexed,
  sink: Sink,
  alias: string,
  appended: boolean,
): boolean {
  const held =
    schema.tenancy?.predicate({
      table: table.model.name,
      refs: schema.model,
      fieldSql: (field) => table.columns.get(field)?.sql,
      alias,
      appended,
      scope: activeScope,
      sink,
    }) === true;
  const archived = holdArchive(table, sink, alias, appended || held);
  return appended || held || archived;
}

export function emitWhere(
  schema: QuerySchema,
  table: Indexed,
  where: unknown,
  sink: Sink,
  alias: string,
  depth: number,
  appended = false,
  extra?: Keyset,
  bare = false,
): void {
  let started = bare ? appended : emitVisibility(schema, table, sink, alias, appended);
  if (extra !== undefined) {
    sink.text(started ? " and (" : " where (");
    extra(sink, alias);
    sink.text(")");
    started = true;
  }
  // `and` is how presets stack on the caller's filter. Only the presets module makes one.
  for (const part of isOperator(where) && operatorName(where) === "and"
    ? (operatorValue(where) as readonly unknown[])
    : [where]) {
    if (part === undefined) continue;
    if (isExpr(part)) {
      fail(
        "OKM1120",
        "an expression is not a where object",
        "Pass a where object, or and([a, b]).",
      );
    }
    const joined = isOperator(part);
    if (!joined && !isRecord(part)) fail("OKM1121", WHERE_FIELDS);
    if (!joined && Object.keys(part).length === 0) continue;
    sink.text(started ? " and " : " where ");
    started = true;
    if (joined && operatorName(part) === "or")
      emitOr(schema, table, operatorValue(part), sink, alias, depth);
    else emitAnd(schema, table, part, sink, alias, depth);
  }
}

const WHERE_FIELDS = "where must be an object of fields. Wrap an object value with eq.";

/**
 * Refuses an `undefined` key on `one` and `exists`, the same walk a write uses.
 *
 * `find` and `count` still drop the key. A write cannot, and neither can a
 * read that returns one row or a boolean: the missing key would match every row.
 *
 * @param op - `one` or `exists`
 * @param table - Table name, for the message
 * @param where - Caller filter
 */
function refuseUndefinedRead(op: string, table: string, where: unknown): void {
  const key = undefinedFilterKey(where);
  if (key === undefined) return;
  fail(
    "OKM1129",
    `${op}() on ${table} has where.${key} set to undefined.`,
    "Pass a value for the key, or leave the key out of where.",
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
export function undefinedFilterKey(where: unknown): string | undefined {
  if (isOperator(where)) {
    const name = operatorName(where);
    const value = operatorValue(where);
    if (name === "and" || name === "or") {
      if (!Array.isArray(value)) return undefined;
      for (const branch of value) {
        const found = undefinedFilterKey(branch);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (name === "not") return undefinedFilterKey(value);
    return undefined;
  }
  if (!isRecord(where)) return undefined;
  for (const key of Object.keys(where)) {
    const value = where[key];
    if (value === undefined) return key;
    if (isOperator(value)) {
      const inner = undefinedOperand(value);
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
function undefinedOperand(operator: Parameters<typeof operatorName>[0]): string | true | undefined {
  const name = operatorName(operator);
  const value = operatorValue(operator);
  if (value === undefined) return true;
  if (name === "has" || name === "none" || name === "every") return undefinedFilterKey(value);
  if (isOperator(value)) return undefinedOperand(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === undefined) return true;
      if (isOperator(item) && undefinedOperand(item) !== undefined) return true;
    }
  }
  return undefined;
}

function emitAnd(
  schema: QuerySchema,
  table: Indexed,
  where: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  if (!isRecord(where)) {
    fail("OKM1121", WHERE_FIELDS);
  }
  const keys = Object.keys(where);
  let wrote = false;
  for (const key of keys) {
    const value = where[key];
    if (value === undefined) continue;
    if (wrote) sink.text(" and ");
    wrote = true;
    emitPredicate(schema, table, key, value, sink, alias, depth);
  }
  if (!wrote) sink.text("true");
}

function emitPredicate(
  schema: QuerySchema,
  table: Indexed,
  key: string,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  if (key.includes(".")) {
    paths().where(schema, table, key, value, sink, alias, depth);
    return;
  }
  const relation = table.relations.get(key);
  const column = table.columns.get(key);
  // A name that is a column and a relation is the relation only for `has`, `none`, or `every`,
  // which is how `filters().parse` reads it: a column named in `allow` stays the column.
  if (relation !== undefined && (column === undefined || relationOperator(value) !== undefined)) {
    emitRelationFilter(schema, relation, value, sink, alias, depth);
    return;
  }
  if (!isLibraryKey(value)) schema.tenancy?.guard(table.model.name, key, "where");
  if (column === undefined) unknownField(table, key);
  refuseHidden(column);
  sink.mark(`w:${key}`);
  emitOperand(schema, table, column, value, sink, alias, depth);
}

/** The `has`, `none`, or `every` that names a relation in a `where`, or `undefined` for any other value. */
function relationOperator(value: unknown): "has" | "none" | "every" | undefined {
  if (!isOperator(value)) return undefined;
  const name = operatorName(value);
  return name === "has" || name === "none" || name === "every" ? name : undefined;
}

export function emitOperand(
  schema: QuerySchema,
  table: Indexed,
  column: ColumnModel,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
  wrapped = false,
  ref = `${alias}.${quote(column.sql)}`,
): void {
  if (isOperator(value)) {
    emitOperator(
      schema,
      table,
      column,
      ref,
      operatorName(value),
      operatorValue(value),
      sink,
      alias,
      depth,
    );
    return;
  }
  const plain = plainRangeOperator(value);
  if (plain !== undefined && rangeColumn(column)) {
    emitOperator(schema, table, column, ref, plain.name, plain.value, sink, alias, depth);
    return;
  }
  const mark = compositeMark(column.encode);
  if (value === null) {
    sink.mark(":null");
    sink.text(ref);
    sink.text(mark !== undefined ? " is not distinct from null" : " is null");
    return;
  }
  if (mark !== undefined) {
    if (typeof value === "object") takeObject(column, value, !wrapped);
    sink.mark(":eq");
    sink.text(ref);
    sink.text(" = ");
    sink.text(mark.prefix);
    sink.param(column.encode(value));
    sink.text(mark.suffix);
    return;
  }
  if (typeof value === "object") takeObject(column, value, !wrapped);
  sink.mark(":eq");
  sink.text(ref);
  sink.text(" = ");
  sink.param(column.encode(value));
}

function emitOperator(
  schema: QuerySchema,
  table: Indexed,
  column: ColumnModel | undefined,
  ref: string,
  name: OperatorName,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  sink.mark(`:${name}`);
  if (name === "or") {
    emitOr(schema, table, value, sink, alias, depth);
    return;
  }
  if (column === undefined) {
    fail("OKM1121", "That operator needs a field.");
  }
  if (name === "not") {
    emitNot(schema, table, column, ref, value, sink, alias, depth);
    return;
  }
  if (name === "eq") {
    emitOperand(schema, table, column, value, sink, alias, depth, true, ref);
    return;
  }
  if (name === "lt" || name === "lte" || name === "gt" || name === "gte") {
    sink.text(ref);
    sink.text(name === "lt" ? " < " : name === "lte" ? " <= " : name === "gt" ? " > " : " >= ");
    sink.param(column.encode(requireValue(column, value)));
    return;
  }
  if (name === "between") {
    if (!Array.isArray(value) || value.length !== 2) {
      fail("OKM1121", `between on ${column.field} needs two values.`);
    }
    sink.text(ref);
    sink.text(" between ");
    sink.param(column.encode(requireValue(column, value[0])));
    sink.text(" and ");
    sink.param(column.encode(requireValue(column, value[1])));
    return;
  }
  if (name === "inList" || name === "notIn") {
    emitIn(column, ref, name, value, sink, ref === `${alias}.${quote(column.sql)}`);
    return;
  }
  if (TEXT_OPERATORS.includes(`,${name},`) && isTextColumn(column.dataType)) {
    if (typeof value !== "string") {
      fail("OKM1121", `${name} on ${column.field} needs a string.`);
    }
    sink.text(ref);
    if (name === "like" || name === "ilike") {
      sink.text(name === "like" ? " like " : " ilike ");
      sink.param(value);
      return;
    }
    sink.text(" like ");
    if (name !== "startsWith" && name !== "endsWith" && name !== "contains") {
      fail("OKM1121", `${name} on ${column.field} needs a string.`);
    }
    sink.param(literalPattern(value, name));
    sink.text(" escape E'\\\\'");
    return;
  }
  emitLazy(table, column, ref, name, value, sink);
}

function emitNot(
  schema: QuerySchema,
  table: Indexed,
  column: ColumnModel,
  ref: string,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  if (value === null) {
    sink.mark(":null");
    sink.text(ref);
    sink.text(
      compositeMark(column.encode) !== undefined ? " is distinct from null" : " is not null",
    );
    return;
  }
  if (isOperator(value) && operatorName(value) === "inList") {
    const listed = operatorValue(value);
    if (Array.isArray(listed) && listed.length === 0) {
      sink.text("true");
      return;
    }
  }
  sink.text("not (");
  emitOperand(schema, table, column, value, sink, alias, depth, true, ref);
  sink.text(")");
}

/**
 * Writes `inList` and `notIn`.
 *
 * A list of a plain column is one array parameter, `= any($n::type[])` or
 * `<> all(...)`, so the statement text and the cache key do not depend on the
 * length. Any other list is one parameter per value. The empty list is
 * `false` or `true`, in both forms.
 *
 * @param column - Field being filtered
 * @param ref - SQL reference
 * @param name - `inList` or `notIn`
 * @param value - The list
 * @param sink - Statement builder
 * @param plain - `ref` is the column itself, not an aggregate or other expression
 */
function emitIn(
  column: ColumnModel,
  ref: string,
  name: "inList" | "notIn",
  value: unknown,
  sink: Sink,
  plain: boolean,
): void {
  if (!Array.isArray(value)) {
    fail("OKM1121", `${name} on ${column.field} needs a list.`);
  }
  if (value.length === 0) {
    sink.mark(":0");
    sink.text(name === "inList" ? "false" : "true");
    return;
  }
  const type = plain ? listType(column) : undefined;
  if (type !== undefined) {
    sink.mark(":any");
    sink.text(ref);
    sink.text(name === "inList" ? " = any(" : " <> all(");
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      items.push(arrayElement(column.encode(requireValue(column, value[index])), false));
    }
    sink.param(`{${items.join(",")}}`);
    sink.text(`::${type}[])`);
    return;
  }
  sink.mark(`:${String(value.length)}`);
  sink.text(ref);
  sink.text(name === "inList" ? " in (" : " not in (");
  for (let index = 0; index < value.length; index += 1) {
    if (index > 0) sink.text(", ");
    sink.param(column.encode(requireValue(column, value[index])));
  }
  sink.text(")");
}

/** Built-in scalar types whose array a list can be sent as. */
const LIST_TYPES =
  ",smallint,integer,bigint,numeric,real,double precision,boolean,text,varchar,uuid,date,timestamp,timestamptz,time,timetz,interval,jsonb,bytea,inet,cidr,macaddr,citext,";

/**
 * The element type of a list parameter, or `undefined` when the column keeps one parameter per value.
 *
 * Only a built-in scalar type, and `citext`, takes an array. A length stays off the cast, which is
 * unconstrained for `numeric`, `varchar`, `timestamp`, and `time`. `char(n)` casts to `bpchar`,
 * because a bare `char` is one character. An enum, a domain, an array, a range, and a composite
 * keep one parameter per value. A domain would check the list against its constraint, which a
 * comparison to a single value does not, and a user type needs its name in the search path.
 *
 * @param column - Field being filtered
 * @returns The SQL type name without a modifier
 */
function listType(column: ColumnModel): string | undefined {
  const open = column.dataType.indexOf("(");
  const base = open < 0 ? column.dataType : column.dataType.slice(0, open);
  if (base === "char") return open < 0 ? undefined : "bpchar";
  return LIST_TYPES.includes(`,${base},`) ? base : undefined;
}

function emitOr(
  schema: QuerySchema,
  table: Indexed,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  if (!Array.isArray(value)) orFail(false);
  if (value.length === 0) {
    sink.text("false");
    sink.mark(":0");
    return;
  }
  sink.mark(`:${String(value.length)}`);
  sink.text("(");
  for (let index = 0; index < value.length; index += 1) {
    const branch = value[index];
    if (index > 0) sink.text(" or ");
    sink.text("(");
    if (!isRecord(branch)) {
      fail("OKM1121", "or() branches must be where objects.");
    }
    let wrote = false;
    for (const key of Object.keys(branch)) {
      const item = branch[key];
      if (item === undefined) continue;
      if (wrote) sink.text(" and ");
      wrote = true;
      emitPredicate(schema, table, key, item, sink, alias, depth);
    }
    if (!wrote) orFail(true);
    sink.text(")");
  }
  sink.text(")");
}

function emitRelationFilter(
  schema: QuerySchema,
  relation: RelationModel,
  value: unknown,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  const name = relationOperator(value);
  if (name === undefined || !isOperator(value)) {
    fail("OKM1121", `Relation ${relation.name} needs has, none, or every.`);
  }
  const child = indexes(schema).get(relation.table);
  if (child === undefined) {
    absentRelationTable(relation.name, relation.table);
  }
  const childAlias = `r${String(depth)}_${relation.name}`;
  sink.mark(`rel:${relation.name}:${name}`);
  if (name === "none" || name === "every") sink.text("not ");
  sink.text("exists (select 1 from ");
  emitRelationFrom(schema, relation, child, sink, alias, childAlias, depth);
  const inner = operatorValue(value);
  if (name === "every") {
    emitWhere(schema, child, undefined, sink, childAlias, depth + 1, true);
    sink.text(" and not (");
    emitAnd(schema, child, inner ?? {}, sink, childAlias, depth + 1);
    sink.text(")");
    sink.text(")");
    return;
  }
  emitWhere(schema, child, inner, sink, childAlias, depth + 1, true);
  sink.text(")");
}

export function emitOrder(table: Indexed, orderBy: unknown, sink: Sink, alias: string): void {
  if (orderBy === undefined) return;
  if (!isRecord(orderBy)) orderByShape();
  const keys = Object.keys(orderBy);
  if (keys.length === 0) return;
  sink.text(" order by ");
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === undefined) continue;
    if (key.includes(".")) {
      if (index > 0) sink.text(", ");
      paths().order(table, key, orderBy[key], sink, alias);
      continue;
    }
    const column = table.columns.get(key);
    if (column === undefined) unknownField(table, key);
    refuseHidden(column);
    const value = orderBy[key];
    if (index > 0) sink.text(", ");
    if (isOperator(value)) {
      emitLazy(
        table,
        column,
        `${alias}.${quote(column.sql)}`,
        operatorName(value),
        operatorValue(value),
        sink,
        true,
      );
      continue;
    }
    const parsed = parseOrder(key, value);
    sink.text(alias);
    sink.text(".");
    sink.text(quote(column.sql));
    sink.text(parsed.dir === "asc" ? " asc" : " desc");
    sink.text(parsed.nulls === "first" ? " nulls first" : " nulls last");
    sink.mark(`o:${key}:${parsed.dir}:${parsed.nulls}`);
  }
}

export function emitPrimaryOrder(table: Indexed, sink: Sink, alias: string): void {
  sink.text(" order by ");
  for (let index = 0; index < table.model.primary.length; index += 1) {
    const field = table.model.primary[index];
    if (field === undefined) continue;
    const column = table.columns.get(field);
    if (column === undefined) continue;
    if (index > 0) sink.text(", ");
    sink.text(alias);
    sink.text(".");
    sink.text(quote(column.sql));
    sink.text(" asc");
  }
}

/**
 * Refuses a hidden field in `where` or `orderBy`.
 *
 * `"filter"` is `hidden({ filterable: true })` and is allowed here.
 * Aggregate loads this on its first call and applies it before the groupBy rule.
 *
 * @param column - The field the caller named
 */
export function refuseHidden(column: ColumnModel): void {
  if (column.hidden !== true) return;
  fail(
    "OKM1120",
    `Field ${column.field} is hidden.`,
    `Leave ${column.field} out, or call .hidden({ filterable: true }).`,
  );
}

export function emitLimit(call: ReadCall, sink: Sink): void {
  if (call.op === "one") {
    const ordered =
      call.orderBy !== undefined && isRecord(call.orderBy) && Object.keys(call.orderBy).length > 0;
    sink.text(ordered ? " limit 1" : " limit 2");
    sink.mark(ordered ? "one:1" : "one:2");
    return;
  }
  if (call.op !== "find") return;
  if (call.all !== undefined) {
    if (call.all.length === 0) fail("OKM1101", "find() .all needs a reason.");
    sink.mark(`all:${call.all}`);
    if (call.limit !== undefined) emitBound(sink, " limit ", "l:", readLimit(call.limit, "find()"));
  } else {
    if (call.limit === undefined) fail("OKM1101", "find() needs a limit.");
    emitBound(sink, " limit ", "l:", readLimit(call.limit, "find()"));
  }
  if (call.offset !== undefined) {
    emitBound(sink, " offset ", "off:", readLimit(call.offset, "find()", "offset"));
  }
}

/** Writes `limit` or `offset` as one parameter and one plan mark. */
function emitBound(sink: Sink, word: string, mark: string, value: number): void {
  sink.text(word);
  sink.param(String(value));
  sink.mark(mark + String(value));
}

/** One target branch of a morph include. */
type ParsedMorphTarget = {
  readonly type: string;
  readonly table: string;
  readonly sql: string;
  readonly keySql: string;
  readonly columns: readonly ColumnModel[];
};

export type ParsedInclude = {
  readonly name: string;
  readonly relation: RelationModel;
  readonly where: unknown;
  readonly orderBy: unknown;
  readonly limit: number | undefined;
  /** Set when `limits.include` filled in `limit`. */
  readonly dl?: number;
  readonly columns: readonly ColumnModel[];
  readonly presence: ColumnModel | undefined;
  /** Index in the projected list that is null when the related row is missing. */
  readonly anchor: number;
  readonly nested: readonly ParsedInclude[];
  /**
   * Set when the include is a morph.
   *
   * Absent on every other include, so a normal include does not carry it.
   */
  readonly morphTo?: {
    readonly typeKey: string;
    readonly typeSql: string;
    readonly idSql: string;
    readonly targets: readonly ParsedMorphTarget[];
  };
};

export function selectedColumns(
  table: Indexed,
  select: unknown,
  label: "select" | "returning" = "select",
): readonly ColumnModel[] {
  if (select === undefined) {
    const columns: ColumnModel[] = [];
    for (const column of table.model.columns) {
      if (!column.hidden) columns.push(column);
    }
    return columns;
  }
  if (!Array.isArray(select)) {
    fail("OKM1120", listMessage(label), listFix(label));
  }
  const columns: ColumnModel[] = [];
  for (const name of select) {
    if (typeof name !== "string") {
      fail("OKM1120", listMessage(label), listFix(label));
    }
    if (name.includes(".")) {
      columns.push(paths().column(table, name));
      continue;
    }
    const column = table.columns.get(name);
    if (column === undefined) unknownField(table, name);
    columns.push(column);
  }
  return columns;
}

/** The sentence for a `select` or `returning` value that is not a field list. */
function listMessage(label: "select" | "returning"): string {
  return label === "returning"
    ? "returning must be true, false, or a list of field names."
    : "select must be a list of field names.";
}

/** The fix for a `select` or `returning` value that is not a field list. */
function listFix(label: "select" | "returning"): string {
  return label === "returning"
    ? "Pass true, false, or a list of field names."
    : 'Pass select as a list of field names, such as ["id"].';
}

export function parseOrder(
  field: string,
  value: unknown,
): { readonly dir: "asc" | "desc"; readonly nulls: "first" | "last" } {
  if (value === "asc") return { dir: "asc", nulls: "last" };
  if (value === "desc") return { dir: "desc", nulls: "first" };
  if (isRecord(value)) {
    closedKeys(`orderBy ${field}`, value, ["dir", "nulls"], undefined, { direction: "dir" });
    const dir = value.dir;
    if (dir !== "asc" && dir !== "desc") return refuseDir(field);
    const nulls = value.nulls;
    if (nulls === undefined) return { dir, nulls: dir === "asc" ? "last" : "first" };
    if (nulls !== "first" && nulls !== "last") {
      fail(
        "OKM1120",
        `orderBy ${field} nulls must be first or last.`,
        'Pass nulls: "first" or "last".',
      );
    }
    return { dir, nulls };
  }
  return refuseDir(field);
}

function refuseDir(field: string): never {
  return fail(
    "OKM1120",
    `orderBy ${field} must be asc or desc.`,
    `Pass "asc" or "desc" for ${field}.`,
  );
}

function rejectOptions(call: ReadCall): void {
  const accepted = readOptionNames(call.op);
  const present: Record<string, unknown> = {};
  if (call.where !== undefined) present.where = call.where;
  if (call.select !== undefined) present.select = call.select;
  if (call.orderBy !== undefined) present.orderBy = call.orderBy;
  if (call.limit !== undefined) present.limit = call.limit;
  if (call.include !== undefined) present.include = call.include;
  rejectKeys(present, accepted, call.op);
}

/**
 * Refuses a key that `accepted` does not list (OKM1120).
 *
 * A read passes `search`. `one` and `exists` then say to use `find` or
 * `count`, before the option list.
 *
 * @param value - Caller options
 * @param accepted - Names this call allows
 * @param where - The call, without parentheses: `find`, `page`, `tx`
 * @param search - When set, a rejected `search` key says where `search` goes
 */
export function rejectKeys(
  value: Readonly<Record<string, unknown>>,
  accepted: readonly string[],
  where: string,
  search?: true,
): void {
  for (const key of Object.keys(value)) {
    if (accepted.includes(key)) continue;
    refuseOption(
      `${where}()`,
      key,
      accepted,
      key === "search" && search === true ? "Pass search to find() or count()." : undefined,
    );
  }
}

/**
 * Reads a `limit` or an `offset`.
 *
 * @param value - What the caller passed
 * @param where - The call, such as `find()`, named in the refusal
 * @param name - The option
 * @returns A whole number from 0 up
 * @throws OKM1120 for anything else
 */
export function readLimit(value: unknown, where: string, name = "limit"): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return refuseValue(
      where,
      `the option \`${name}\``,
      value,
      `Pass ${name}: ${name === "limit" ? "50" : "20"}, a whole number from 0 up.`,
    );
  }
  return value;
}

/**
 * The builder a date or timestamp column is declared with.
 *
 * @param dataType - Catalog type, such as `timestamptz` or `timestamp(3)`
 * @returns `t.date`, `t.timestamp`, or `t.timestamptz`
 */
function dateBuilder(dataType: string): string {
  const type = dataType.trim().toLowerCase();
  if (type.startsWith("date")) return "t.date";
  if (type.startsWith("timestamptz") || type.startsWith("timestamp with")) return "t.timestamptz";
  return "t.timestamp";
}

function requireValue(column: ColumnModel, value: unknown): unknown {
  if (value === undefined || value === null) {
    fail("OKM1121", `Field ${column.field} needs a value.`);
  }
  if (typeof value === "object") takeObject(column, value);
  return value;
}

/**
 * Lets an object through only when the column's codec takes it (OKM1121).
 *
 * A column whose codec takes only scalars has no `accepts`, so every object is
 * refused for it. A bare object in a `where` is refused for every column; the
 * operators and `eq` are the explicit forms (D125).
 *
 * @param column - Target column
 * @param value - The object
 * @param bare - Whether the object sits in a `where` without `eq`
 */
export function takeObject(column: ColumnModel, value: object, bare = false): void {
  if (bare || !column.accepts?.includes({}.toString.call(value).slice(8, -1))) {
    if (!bare && value instanceof Date && /^(?:date|timestamp)/.test(column.dataType)) {
      fail(
        "OKM1121",
        `Field ${column.field} takes ISO-8601 text, not a Date.`,
        `Pass date.toISOString(), or declare the column ${dateBuilder(column.dataType)}({ mode: "date" }).`,
      );
    }
    fail("OKM1121", `Field ${column.field} rejects that object.`);
  }
}

export function projectExpr(
  sql: string,
  dataType: string,
  encode?: (value: unknown) => string,
): string {
  if (encode !== undefined) {
    const read = compositeMark(encode)?.read ?? rangeMark(encode)?.read;
    if (read !== undefined) return read(sql);
  }
  if (dataType === "timestamptz" || dataType === "timestamp") return jsonExpr(sql, dataType);
  return sql;
}

export function jsonExpr(sql: string, dataType: string): string {
  // to_char of infinity is NULL. coalesce falls back to the text Postgres sends.
  if (dataType === "timestamptz") {
    return `coalesce(to_char(${sql} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), ${sql}::text)`;
  }
  if (dataType === "timestamp") {
    return `coalesce(to_char(${sql}, 'YYYY-MM-DD"T"HH24:MI:SS.US'), ${sql}::text)`;
  }
  return `${sql}::text`;
}

function literalPattern(value: string, mode: "startsWith" | "contains" | "endsWith"): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "\\" || char === "%" || char === "_") out += "\\";
    out += char;
  }
  if (mode === "startsWith") return `${out}%`;
  if (mode === "endsWith") return `%${out}`;
  return `%${out}%`;
}

export function decodeRow(
  outputs: Outputs,
  row: readonly (string | null)[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of outputs.fields) {
    result[field.key] = cell(row[field.at], field.decode);
  }
  return result;
}

export function cell(
  value: string | null | undefined,
  decode: ((wire: string) => unknown) | undefined,
): unknown {
  if (value === null || value === undefined) return null;
  return decode === undefined ? value : decode(value);
}

export function indexes(schema: QuerySchema): ReadonlyMap<string, Indexed> {
  const cached = indexesOf.get(schema);
  if (cached !== undefined) return cached;
  const built = new Map<string, Indexed>();
  for (const model of Object.values(schema.model)) {
    assertIdentifier(model.sql, `table ${model.name}`);
    const columns = new Map<string, ColumnModel>();
    const names: string[] = [];
    for (const column of model.columns) {
      assertColumnIdentifier(column.sql, `column ${model.name}.${column.field}`);
      columns.set(column.field, column);
      names.push(column.field);
    }
    names.sort();
    const relations = new Map<string, RelationModel>();
    for (const relation of model.relations) {
      relations.set(relation.name, relation);
    }
    built.set(model.name, { model, columns, relations, names });
  }
  indexesOf.set(schema, built);
  return built;
}

/**
 * The fingerprint of a statement: FNV-1a over its UTF-16 code units, 64 bits wide, as hex.
 *
 * The 64-bit state is two 32-bit halves. A `BigInt` per character cost about 25 microseconds on
 * the text of an upsert, and an `onQuery` observer fingerprints every write.
 *
 * @param key - Statement text or plan key
 * @returns `Q_` and 16 hex digits
 */
export function statementFingerprint(key: string): string {
  // The prime is 0x100000001b3: high word 0x100, low word 0x1b3.
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (let index = 0; index < key.length; index += 1) {
    low = (low ^ key.charCodeAt(index)) >>> 0;
    const product = low * 0x1b3;
    high = (Math.imul(high, 0x1b3) + (low << 8) + Math.floor(product / 0x1_0000_0000)) >>> 0;
    low = product >>> 0;
  }
  return `Q_${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`;
}

export function unknownField(table: Indexed, field: string): never {
  throwNamed(
    "OKM1120",
    field,
    table.names,
    `Field ${field} is not on ${table.model.name}. Accepted names: ${list(table.names)}.`,
  );
}

/** Throws OKM1120 for an `include` that reached a statement with no include planner. */
export function noIncludePlanner(): never {
  return fail("OKM1120", "An include needs the include planner.", "Use include on a read.");
}

/** Throws OKM1120 for an `orderBy` that is not an object of fields. */
export function orderByShape(): never {
  return fail("OKM1120", "orderBy must be an object of fields.", 'Pass orderBy: { name: "asc" }.');
}

/**
 * Throws OKM1120 for a relation whose table the schema does not list.
 *
 * @param name - The relation
 * @param table - The table it names
 */
export function absentRelationTable(name: string, table: string): never {
  return fail(
    "OKM1120",
    `Relation ${name} names ${table}, which is not in the schema.`,
    `Add ${table} to schema({ tables }).`,
  );
}

/**
 * Throws OKM1120 for a table the schema does not list.
 *
 * @param schema - The connected schema
 * @param table - The name the call used
 */
export function absentTable(schema: QuerySchema, table: string): never {
  const names = list([...indexes(schema).keys()]);
  return fail(
    "OKM1120",
    `Table ${table} is not in the schema. Accepted names: ${names}.`,
    `Add ${table} to schema({ tables }).`,
  );
}

export function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function list(names: readonly string[]): string {
  return names.length === 0 ? "(none)" : names.join(", ");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isOperator(value);
}

/**
 * Throws OKM1121 for an `or()` that is not an array, or for an empty branch.
 *
 * The write and archive predicate walk uses the same throw. It lives here
 * because the read planner throws it too, and that planner stays in this module.
 *
 * @param empty - `true` when a branch has no predicate
 * @returns Never
 */
export function orFail(empty: boolean): never {
  throw new OkmError("OKM1121", empty ? "or() branch is empty." : "Pass an array: or([a, b]).", {
    fix: {
      summary: empty
        ? "Give every or() branch a predicate. An empty branch matches every row."
        : "Pass an array: or([a, b]).",
    },
  });
}

const FAIL_FIX: Partial<Record<QueryCode, string>> = {
  OKM1121: "Use eq for an object value, or has, none, or every for a relation.",
  OKM1101: "Pass a limit.",
  OKM1124: "Use an operator the message lists for that column type.",
};

/**
 * Records the fix text for a code thrown from a chunk that loads on first use.
 *
 * A read does not carry the write, conflict, or include sentences. The module
 * that throws the code registers the same sentence before it can throw.
 *
 * @param code - Spec code
 * @param summary - Fix sentence `fail` attaches
 */
export function registerFailFix(code: QueryCode, summary: string): void {
  FAIL_FIX[code] = summary;
}

/** The fix for a `wait` that is not a `Wait` member. `find` and `advisoryLock` share it. */
export const WAIT_FIX = 'Pass Wait.nowait or Wait.skip from "okmodel/pg/lock".';

/**
 * Throws an {@link OkmError} for a query the planner rejects.
 *
 * OKM1120 takes its own fix: the type refuses the call without one.
 *
 * @param code - Spec code
 * @param message - What failed
 * @param fix - Fix sentence for this call. Omitted, the sentence registered for `code` is used
 */
export function fail(code: "OKM1120", message: string, fix: string): never;
export function fail(code: Exclude<QueryCode, "OKM1120">, message: string, fix?: string): never;
export function fail(code: QueryCode, message: string, fix?: string): never {
  const summary = fix ?? FAIL_FIX[code];
  throw new OkmError(code, message, summary === undefined ? undefined : { fix: { summary } });
}

function plain(value: unknown): unknown {
  if (isOperator(value)) {
    return { op: operatorName(value), value: plain(operatorValue(value)) };
  }
  if (Array.isArray(value)) return value.map((item) => plain(item));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = plain((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

function defaulted(include: IncludeOut): boolean {
  return include.dl !== undefined || include.nested.some(defaulted);
}

function hasMany(include: unknown): boolean {
  if (!isRecord(include)) return false;
  return Object.keys(include).length > 0;
}
