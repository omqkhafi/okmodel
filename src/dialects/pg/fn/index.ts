/**
 * `okmodel/fn`.
 *
 * `fn()` and `trigger()` return objects that produce their own catalog
 * records. `schema()` only asks each declared object for those records.
 */

import { isAnyTable, viewIdentity } from "../links.js";
import { beginGrantBatch, rememberGrants } from "../role/grant-slot.js";
import { rememberRoutine } from "./registry.js";
import { assertIdentifier } from "../../../contracts/catalog/identifier.js";
import { OkmError } from "../../../contracts/error.js";
import { refuseOld } from "../../../contracts/option.js";
import { staticNamespace } from "../../../contracts/catalog/identity.js";
import {
  functionObject,
  triggerObject,
  whenColumnNames,
} from "../../../contracts/catalog/routine.js";
import type {
  CatalogObject,
  FunctionLanguage,
  FunctionParallel,
  FunctionSecurity,
  FunctionVolatility,
  ObjectIdentity,
  ObjectRef,
  Provenance,
  TriggerEvent,
  TriggerLevel,
  TriggerTiming,
} from "../../../contracts/catalog/types.js";
import { quoteIdent } from "../quote.js";
import {
  identName,
  isFragmentParts,
  sqlExpression,
  type FragmentIdent,
  type FragmentPart,
} from "../ops/fragment.js";
import { isOperator, operatorName, operatorValue, type Eq } from "../operators.js";
import type { Window } from "../ops/window.js";
import type { AnyTable, SqlText } from "../table.js";
import { formatType, sqlOf, type ColumnState } from "../column.js";
import type { Names } from "../casing.js";
import { readEventCompiler, type EventTriggerOptions } from "../event/slot.js";
import { closedKeys, refuseValue } from "../../../contracts/option.js";
import { filled, isSqlText, sqlBody } from "../sql-text.js";
import { compileBody, isStatements, statements, type CompiledBody } from "./body.js";
import { callMark, markCall, noteSources, pinNamespace, type CallArg } from "./call-mark.js";
import { isExpr } from "../expr/brand.js";
import type { Expr } from "../expr/index.js";
import { printIndexText } from "../index-print.js";

export { statements };

/**
 * A column builder, or `voidType` / `triggerType`.
 *
 * `fn()` reads `state.baseType`. A string type name is refused.
 */
export type RoutineType = {
  readonly state: {
    readonly baseType: string;
    readonly dims: number;
    readonly decode?: (wire: string) => unknown;
  };
};

/** `returns: voidType` for a function that returns nothing. */
export const voidType: RoutineType = {
  state: { baseType: "void", dims: 0, decode: (wire) => wire },
};

/** `returns: triggerType` for a trigger function. */
export const triggerType: RoutineType = {
  state: { baseType: "trigger", dims: 0, decode: (wire) => wire },
};

/** `returns: eventTriggerType` for an event-trigger function. */
export const eventTriggerType: RoutineType = {
  state: { baseType: "event_trigger", dims: 0, decode: (wire) => wire },
};

/** `IN`, `OUT`, or `INOUT`. Absent means `IN`. */
export type ArgumentMode = "in" | "out" | "inout";

/** One argument of {@link fn}. */
export type FunctionArgumentInput<TType extends RoutineType = RoutineType> = {
  readonly name: string;
  readonly type: TType;
  readonly mode?: ArgumentMode;
  /** Application value. Encoded with the column builder. */
  readonly default?: unknown;
};

type Decoded<T> = T extends { readonly state: { readonly decode: (wire: string) => infer V } }
  ? V
  : unknown;

/**
 * A typed call.
 *
 * It is a `sql` fragment, so `where` accepts it as {@link Eq}. `.as(name)` is
 * the `select` form. `orderBy` does not: adding the call to that union is one
 * composite type over the ceiling.
 *
 * @typeParam V - Value the return codec produces
 */
export type FnCall<V = unknown> = Eq<never> & {
  /**
   * Names the select result.
   *
   * @typeParam A - Result key
   * @param name - Result key. Not a column name
   * @returns A select entry
   */
  as<const A extends string>(name: A): Window<A, [V] extends [string | number] ? V : string>;
};

/** One argument value. `ident` names a field. Null is SQL null. An `Expr` is a session handle. */
type CallValue<T> = Decoded<T> | FragmentIdent | Expr | null;

/** Argument list of a call, in declaration order. */
type CallArgs<A extends readonly FunctionArgumentInput[]> = {
  [I in keyof A]: A[I] extends FunctionArgumentInput ? CallValue<A[I]["type"]> : never;
};

/** `fn.slugify(col)`. The value is {@link FnCall}. */
type FnCaller<A extends readonly FunctionArgumentInput[], R extends RoutineType> = (
  ...args: CallArgs<A>
) => FnCall<Decoded<R>>;

/** A `view()` or `materializedView()` value, as `dependsOn` takes it. */
type AnyView = { readonly name: string; readonly "~kind": "view" | "materialized" };

/**
 * A table, one column of a table, a view, or a function the body calls.
 *
 * A table or a view is an object dependency. `{ table, column }` is a column dependency.
 * `column` is the SQL name. The function is created after what it depends on. An `fn()` handle is
 * a call: it orders the plan, is not part of the catalog hash, and leaves the body as written.
 */
export type DependsOn =
  | AnyTable
  | AnyView
  | Routine
  | { readonly table: AnyTable; readonly column: string };

/** `sql` text, or a callback `schema()` runs once. A bare string is OKM1120. */
export type RoutineBody =
  | SqlText
  | ((handle: ProcedureBodyHandle) => SqlText)
  | ((args: Readonly<Record<string, unknown>>, query: ProcedureQuery) => readonly unknown[]);

/**
 * Handle for `(b) => b.sql\`...\``.
 *
 * Interpolating a table records it as `dependsOn`. The callback is not
 * called when `fn()` runs.
 */
export type ProcedureBodyHandle = {
  /** Interpolates tables, columns, and arguments, and records tables. */
  sql(strings: TemplateStringsArray, ...values: readonly unknown[]): SqlText;
  /** One declared argument, qualified when the SQL is printed. */
  arg(name: string): unknown;
  /** Records a table the SQL text does not interpolate. */
  reads(table: object): void;
};

/**
 * `q.accounts.find(...)` inside a typed procedure body.
 *
 * The last statement's columns are assigned to `OUT` parameters, in order.
 */
export type ProcedureQuery = Record<
  string,
  {
    find(options?: object): unknown;
    aggregate(options?: object): unknown;
    insert(options: object): unknown;
    update(options: object): unknown;
    delete(options?: object): unknown;
  }
> & {
  sql(input: string | SqlText): unknown;
};

/** Options for a function. `returns` is a column builder. */
export type FunctionOptions = {
  readonly kind?: "function";
  readonly arguments?: readonly FunctionArgumentInput[];
  readonly returns: RoutineType;
  readonly language: FunctionLanguage;
  readonly volatility?: FunctionVolatility;
  /** A procedure option. A function cannot set it. */
  readonly commits?: never;
  /** `PARALLEL SAFE` or `RESTRICTED`. Absent means the server's default, unsafe. */
  readonly parallel?: FunctionParallel;
  readonly security?: FunctionSecurity;
  /** Required when `security` is `"definer"` (OKM1823). */
  readonly searchPath?: string;
  readonly body: RoutineBody;
  /**
   * Tables and columns the body uses.
   *
   * Required for plpgsql (OKM1824) unless the body callback records them.
   * Omitted for `LANGUAGE sql` that begins with `BEGIN ATOMIC`.
   */
  readonly dependsOn?: readonly DependsOn[];
  /** Postgres schema. The default is `public`. */
  readonly namespace?: string;
  /** `EXECUTE` for declared roles. Keys are `roles` keys. */
  readonly grants?: Readonly<Record<string, unknown>>;
  /** Comment on the function. Absent means unmanaged. */
  readonly comment?: string;
  /** A procedure option. A function cannot set it. */
  readonly raises?: never;
};

/** Options for `kind: "procedure"`. `returns` and `volatility` are refused. */
export type ProcedureOptions = {
  readonly kind: "procedure";
  readonly arguments?: readonly FunctionArgumentInput[];
  /** Procedures have no return type. */
  readonly returns?: never;
  readonly language?: FunctionLanguage;
  /** Procedures have no volatility. */
  readonly volatility?: never;
  /** Procedures have no parallel marking. */
  readonly parallel?: never;
  /**
   * The body commits.
   *
   * Refused with `security: "definer"`, `searchPath`, a `BEGIN ATOMIC` body,
   * and a body that does not contain `COMMIT` or `ROLLBACK` (OKM1551).
   */
  readonly commits?: true;
  readonly security?: FunctionSecurity;
  /** Required when `security` is `"definer"` (OKM1823). */
  readonly searchPath?: string;
  readonly body: RoutineBody;
  readonly dependsOn?: readonly DependsOn[];
  /** Postgres schema. The default is `public`. */
  readonly namespace?: string;
  readonly grants?: Readonly<Record<string, unknown>>;
  readonly comment?: string;
  /** `RAISE` names. The value is a five-character SQLSTATE. */
  readonly raises?: Readonly<Record<string, string>>;
};

/** One server notice `run` can hand to `onNotice`. */
export type ProcedureNotice = {
  readonly severity: string;
  readonly code?: string;
  readonly message: string;
};

/** Deadline, cancellation, and notices for {@link ProcedureRoutine.run}. */
export type ProcedureRunOptions = {
  readonly timeout?: import("../../../contracts/option.js").Duration;
  readonly signal?: AbortSignal;
  readonly onNotice?: (notice: ProcedureNotice) => void;
};

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never;

type InProperty<T> = T extends { readonly mode: "out" }
  ? never
  : T extends { readonly name: infer N extends string; readonly type: infer Type }
    ? T extends { readonly default: unknown }
      ? { readonly [K in N]?: CallValue<Type> }
      : { readonly [K in N]: CallValue<Type> }
    : never;

type OutProperty<T> = T extends {
  readonly mode: "out" | "inout";
  readonly name: infer N extends string;
  readonly type: infer Type;
}
  ? { readonly [K in N]: Decoded<Type> | null }
  : never;

/** Arguments `run` accepts. `OUT` is omitted. A default makes the key optional. */
export type ProcedureArgs<A extends readonly FunctionArgumentInput[]> = UnionToIntersection<
  InProperty<A[number]>
>;

/** `OUT` and `INOUT` values, or `void` when the procedure has neither. */
export type ProcedureResult<A extends readonly FunctionArgumentInput[]> = [
  OutProperty<A[number]>,
] extends [never]
  ? void
  : UnionToIntersection<OutProperty<A[number]>>;

/**
 * A procedure `schema({ functions })` stores.
 *
 * `run` sends `CALL` in named notation. Every `OUT` is `NULL::type`.
 */
export type ProcedureRoutine<A extends readonly FunctionArgumentInput[] = readonly []> = Routine & {
  /**
   * Calls the procedure.
   *
   * `commits: true` is refused inside a transaction before any SQL is sent (2D000).
   * `bigint` and `numeric` results arrive as strings. `timestamptz` may arrive
   * as a `Date` before the codec runs; the codec then returns its declared mode.
   *
   * @param db - A connected client
   * @param args - `IN` and `INOUT` values, by argument name
   * @param options - Timeout, abort signal, and notices
   * @returns `OUT` and `INOUT` values, or `undefined` when there are none
   */
  run(
    db: object,
    args?: ProcedureArgs<A>,
    options?: ProcedureRunOptions,
  ): Promise<ProcedureResult<A>>;
};

/**
 * One declared function.
 *
 * `contribute` builds the catalog record. Overloads differ by argument types.
 */
export type Routine = {
  readonly name: string;
  readonly schema: string;
  readonly argTypes: readonly string[];
  /**
   * Catalog record for this declaration.
   *
   * @param peers - The `schema({ functions })` list
   * @param built - Objects the schema has already staged
   * @returns The function record
   */
  contribute(peers: unknown, built: unknown): readonly CatalogObject[];
};

/** Options for a trigger on a table. */
export type TableTriggerOptions = {
  readonly on: AnyTable;
  readonly timing: TriggerTiming;
  readonly events: readonly TriggerEvent[];
  readonly level: TriggerLevel;
  /** `UPDATE OF` columns. SQL names. Each one is a column dependency. */
  readonly updateOf?: readonly string[];
  readonly when?: SqlText;
  /**
   * Transition tables. Statement level, `after`, one event, and no `updateOf`.
   *
   * `insert` names `new`. `delete` names `old`. `update` names either.
   */
  readonly referencing?: { readonly old?: string; readonly new?: string };
  readonly calls: Routine;
  /** Comment on the trigger. Absent means unmanaged. */
  readonly comment?: string;
  readonly event?: never;
};

/** Options for {@link trigger}. `kind: "event"` selects an event trigger. */
export type TriggerOptions =
  | TableTriggerOptions
  | (EventTriggerOptions & { readonly kind: "event" });

/**
 * One declared trigger.
 *
 * Identity is `(table, name)`.
 */
export type TriggerDeclaration = {
  readonly name: string;
  /**
   * Catalog record for this declaration.
   *
   * @param peers - The `schema({ triggers })` list
   * @param built - Objects the schema has already staged
   * @returns The trigger record
   */
  contribute(peers: unknown, built: unknown): readonly CatalogObject[];
};

/**
 * Declares a function, or a procedure when `kind` is `"procedure"`.
 *
 * plpgsql without `dependsOn` is OKM1824. `security: "definer"` without
 * `searchPath` is OKM1823. A procedure's identity is its name plus its `IN`
 * and `INOUT` types.
 *
 * @param name - Routine name
 * @param options - Signature, language, body, and dependencies
 * @returns The definition object `schema({ functions })` stores
 */
export function fn<const A extends readonly FunctionArgumentInput[], const R extends RoutineType>(
  name: string,
  options: FunctionOptions & { readonly arguments?: A; readonly returns: R },
): Routine & FnCaller<A, R>;
export function fn<const A extends readonly FunctionArgumentInput[]>(
  name: string,
  options: ProcedureOptions & { readonly arguments?: A },
): ProcedureRoutine<A>;
export function fn(
  name: string,
  options: (FunctionOptions | ProcedureOptions) & {
    readonly arguments?: readonly FunctionArgumentInput[];
  },
): Routine | ProcedureRoutine {
  const stated = options.kind ?? "function";
  if (stated !== "function" && stated !== "procedure") {
    refuseValue("fn()", "the option `kind`", stated, 'Pass "function" or "procedure".');
  }
  const procedure = stated === "procedure";
  const kind = procedure ? "procedure" : "function";
  closedKeys(
    "fn()",
    options,
    procedure
      ? [
          "kind",
          "arguments",
          "returns",
          "language",
          "volatility",
          "parallel",
          "commits",
          "security",
          "searchPath",
          "body",
          "dependsOn",
          "namespace",
          "grants",
          "comment",
          "raises",
        ]
      : [
          "kind",
          "arguments",
          "returns",
          "language",
          "volatility",
          "parallel",
          "security",
          "searchPath",
          "body",
          "dependsOn",
          "namespace",
          "grants",
          "comment",
        ],
    undefined,
    { schema: "namespace" },
  );
  if (procedure && options.returns !== undefined) {
    throw new OkmError("OKM1020", `Procedure ${name} has no return type.`, {
      fix: { summary: "Remove returns. A procedure uses OUT arguments." },
    });
  }
  if (procedure && options.volatility !== undefined) {
    throw new OkmError("OKM1020", `Procedure ${name} has no volatility.`, {
      fix: { summary: "Remove volatility. A procedure is not a function." },
    });
  }
  if (procedure && options.parallel !== undefined) {
    throw new OkmError("OKM1020", `Procedure ${name} has no parallel marking.`, {
      fix: { summary: "Remove parallel. A procedure never runs in a parallel worker." },
    });
  }
  if (
    options.parallel !== undefined &&
    options.parallel !== "safe" &&
    options.parallel !== "restricted"
  ) {
    refuseValue("fn()", "the option `parallel`", options.parallel, 'Pass "safe" or "restricted".');
  }
  if (
    typeof options.body === "function" &&
    !isStatements(options.body) &&
    options.body.length >= 2
  ) {
    refuseValue(
      "fn()",
      "a statement body",
      options.body,
      "Wrap the callback: statements((args, query) => [...]).",
    );
  }
  const language =
    options.language ?? (options.commits === true ? "plpgsql" : procedure ? "sql" : undefined);
  if (language !== "sql" && language !== "plpgsql") {
    throw new OkmError(
      "OKM1020",
      `${kind === "procedure" ? "Procedure" : "Function"} ${name} needs a language.`,
      {
        fix: { summary: 'Set language to "sql" or "plpgsql".' },
      },
    );
  }
  assertDefiner(name, options.security, options.searchPath);
  const bound = (options.arguments ?? []).map((argument) => readArgument(name, argument));
  const returnsSql = procedure ? "" : readType(name, "return type", requiredReturns(options)).sql;
  refuseOld("fn()", options, { schema: "namespace" });
  const schemaName = options.namespace ?? "public";
  const raises = readRaises(options.raises);
  const early =
    typeof options.body === "string" || isSqlText(options.body)
      ? compileBody(
          name,
          kind,
          options.body,
          [],
          identityNames,
          bound.map((item) => item.name),
        )
      : undefined;
  if (
    !procedure &&
    language === "plpgsql" &&
    options.dependsOn === undefined &&
    early?.atomic !== true &&
    typeof options.body !== "function" &&
    returnsSql !== "event_trigger"
  ) {
    missingDepends(name);
  }
  if (procedure) assertCommits(name, options, early);
  const spec: ProcedureSpec = {
    label: name,
    schema: quoteIdent(schemaName),
    name: quoteIdent(name),
    commits: options.commits === true,
    raises: raiseCodes(raises),
    arguments: bound.map((item) => ({
      name: item.name,
      quoted: quoteIdent(item.name),
      sqlType: item.sql,
      mode: item.mode,
      hasDefault: item.defaultSql !== undefined,
      encode: item.encode,
      decode: item.decode,
    })),
  };
  rememberRoutine({ schema: schemaName, name, routine: kind, spec });
  const contribute = (
    peers: unknown,
    built: unknown,
    names?: Names,
    sources?: readonly object[],
  ): readonly CatalogObject[] => {
    assertPeers(peers, "functions");
    if (typeof built === "object" && built !== null) beginGrantBatch(built);
    rememberGrants(procedure ? "procedure" : "function", schemaName, name, options.grants);
    const tables = sources ?? [];
    const compiled =
      early ??
      compileBody(
        name,
        kind,
        options.body,
        tables,
        names ?? identityNames,
        bound.map((item) => item.name),
      );
    if (
      !procedure &&
      language === "plpgsql" &&
      options.dependsOn === undefined &&
      compiled.dependsOn.length === 0 &&
      !compiled.atomic &&
      returnsSql !== "event_trigger"
    ) {
      missingDepends(name);
    }
    if (procedure) assertCommits(name, options, compiled);
    const named: DependsOn[] = [
      ...(options.dependsOn ?? []),
      ...compiled.dependsOn.filter((item): item is AnyTable => isAnyTable(item)),
    ];
    // A call is a use and not a dependency: two functions may call each other.
    const calls = named.filter(isRoutineTarget);
    const depends = named.filter(
      (item): item is Exclude<DependsOn, Routine> => !isRoutineTarget(item),
    );
    const namespace = staticNamespace(schemaName);
    const provenance: Provenance = { origin: "file", name };
    const made = functionObject({
      namespace,
      name,
      ...(bound.length > 0
        ? {
            arguments: bound.map((item) => ({
              name: item.name,
              type: item.sql,
              ...(item.mode !== "in" ? { mode: item.mode } : {}),
              ...(item.defaultSql !== undefined ? { default: item.defaultSql } : {}),
            })),
          }
        : {}),
      returns: returnsSql,
      language,
      ...(procedure || options.volatility === undefined ? {} : { volatility: options.volatility }),
      ...(procedure || options.parallel === undefined ? {} : { parallel: options.parallel }),
      ...(options.security !== undefined ? { security: options.security } : {}),
      ...(options.searchPath !== undefined ? { searchPath: options.searchPath } : {}),
      body: compiled.sql,
      ...(compiled.atomic ? { atomic: true } : {}),
      ...(procedure ? { routine: "procedure" as const } : {}),
      ...(options.commits === true ? { commits: true as const } : {}),
      ...(raises !== undefined ? { raises } : {}),
      provenance,
      dependencies: dependencyEdges(depends, built),
      ...(options.comment !== undefined ? { comment: options.comment } : {}),
    });
    return [
      noteSources(made, [
        ...compiled.uses,
        ...(options.arguments ?? []).map((argument) => argument.default),
        ...calls,
      ]),
    ];
  };
  if (procedure) {
    const handle: ProcedureRoutine = {
      name,
      schema: schemaName,
      argTypes: bound.filter((item) => item.mode !== "out").map((item) => item.sql),
      contribute,
      run: (db: object, args?: object, runOptions?: ProcedureRunOptions) =>
        callProcedure(name, db, spec, args, runOptions) as Promise<never>,
    };
    if (options.namespace !== undefined) pinNamespace(handle);
    return handle;
  }
  const call = (...args: readonly unknown[]): FnCall =>
    invoke(schemaName, name, bound, returnsSql, args);
  define(call, "name", name);
  define(call, "schema", schemaName);
  define(
    call,
    "argTypes",
    bound.map((item) => item.sql),
  );
  if (options.namespace !== undefined) pinNamespace(call);
  define(call, "contribute", contribute);
  return call as Routine & FnCaller<readonly FunctionArgumentInput[], RoutineType>;
}

const identityNames: Names = {
  casing: undefined,
  name: (key) => key,
  table: (item) => item.name,
  column: (_item, field) => field,
};

/** One argument `run` sends. Built in the dialect so the runtime does not quote. */
export type ProcedureSpec = {
  readonly label: string;
  readonly schema: string;
  readonly name: string;
  readonly commits: boolean;
  readonly raises: Readonly<Record<string, string>>;
  readonly arguments: readonly {
    readonly name: string;
    readonly quoted: string;
    readonly sqlType: string;
    readonly mode: ArgumentMode;
    readonly hasDefault: boolean;
    readonly encode: (value: unknown) => string;
    readonly decode: (wire: string) => unknown;
  }[];
};

type BoundArgument = {
  readonly name: string;
  readonly sql: string;
  readonly mode: ArgumentMode;
  readonly defaultSql: string | undefined;
  readonly encode: (value: unknown) => string;
  readonly decode: (wire: string) => unknown;
};

function requiredReturns(options: FunctionOptions | ProcedureOptions): RoutineType {
  if (options.kind === "procedure" || options.returns === undefined) {
    throw new OkmError("OKM1020", "A function needs returns.", {
      fix: { summary: "Pass a column builder, such as t.text(), voidType, or triggerType." },
    });
  }
  return options.returns;
}

function readArgument(fnName: string, argument: FunctionArgumentInput): BoundArgument {
  closedKeys(`Function ${fnName} argument ${argument.name}`, argument, [
    "name",
    "type",
    "mode",
    "default",
  ]);
  const read = readType(fnName, `argument ${argument.name}`, argument.type);
  const mode = argument.mode ?? "in";
  if (mode !== "in" && mode !== "out" && mode !== "inout") {
    throw new OkmError(
      "OKM1020",
      `Function ${fnName} argument ${argument.name} mode is not supported.`,
      {
        fix: { summary: 'Use "in", "out", or "inout".' },
      },
    );
  }
  return {
    name: argument.name,
    sql: read.sql,
    mode,
    defaultSql:
      argument.default === undefined ? undefined : sqlOf(read.state, argument.default as never),
    encode:
      (read.state as { encode?: (value: unknown) => string }).encode ?? ((value) => String(value)),
    decode: read.state.decode ?? ((wire) => wire),
  };
}

function readType(
  fnName: string,
  role: string,
  type: RoutineType,
): { readonly sql: string; readonly state: ColumnState<unknown> } {
  if ((type as unknown) === "event_trigger") {
    throw new OkmError(
      "OKM1020",
      `Function ${fnName} ${role} does not take the string "event_trigger".`,
      { fix: { summary: "Pass returns: eventTriggerType." } },
    );
  }
  if (typeof type === "string") {
    throw new OkmError(
      "OKM1020",
      `Function ${fnName} ${role} needs a column builder, such as t.text(), not a string.`,
      {
        fix: { summary: "Pass t.text(), t.integer(), voidType, triggerType, or eventTriggerType." },
      },
    );
  }
  const state = type?.state;
  if (state === undefined || typeof state.baseType !== "string" || typeof state.dims !== "number") {
    throw new OkmError("OKM1020", `Function ${fnName} ${role} needs a column builder.`, {
      fix: { summary: "Pass t.text(), t.integer(), voidType, or triggerType." },
    });
  }
  return { sql: formatType(state.baseType, state.dims), state: state as ColumnState<unknown> };
}

function readRaises(
  raises: Readonly<Record<string, string>> | undefined,
): readonly { readonly name: string; readonly code: string }[] | undefined {
  if (raises === undefined) return undefined;
  return Object.entries(raises).map(([raiseName, code]) => ({ name: raiseName, code }));
}

function raiseCodes(
  raises: readonly { readonly name: string; readonly code: string }[] | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of raises ?? []) out[item.code] = item.name;
  return out;
}

function assertDefiner(
  fnName: string,
  security: FunctionSecurity | undefined,
  searchPath: string | undefined,
): void {
  if (security === "definer" && (searchPath === undefined || searchPath.trim().length === 0)) {
    throw new OkmError(
      "OKM1823",
      `Function ${fnName} is security definer and has no search_path.`,
      {
        fix: { summary: "Set search_path on the function to the schemas it is allowed to see." },
      },
    );
  }
  if (searchPath !== undefined && searchPath.trim().length > 0) {
    for (const part of searchPath.split(",")) {
      assertIdentifier(part.trim(), `function ${fnName} search_path`);
    }
  }
}

function assertCommits(
  fnName: string,
  options: FunctionOptions | ProcedureOptions,
  body: CompiledBody | undefined,
): void {
  const flag = options.commits === true;
  if (flag && options.security === "definer") {
    refuseCommits(fnName, "sets commits with security definer");
  }
  if (flag && options.searchPath !== undefined) {
    refuseCommits(fnName, "sets commits with search_path");
  }
  if (body === undefined) return;
  if (flag && body.atomic) refuseCommits(fnName, "sets commits with a BEGIN ATOMIC body");
  if (flag && !body.commits) {
    refuseCommits(fnName, "sets commits, and its body has no COMMIT or ROLLBACK");
  }
  if (!flag && body.commits) refuseCommits(fnName, "commits in its body without commits: true");
}

function refuseCommits(fnName: string, reason: string): never {
  throw new OkmError("OKM1551", `Procedure ${fnName} ${reason}.`, {
    fix: { summary: "A committing procedure is plpgsql, invoker, and has no SET clause." },
  });
}

function missingDepends(fnName: string): never {
  throw new OkmError(
    "OKM1824",
    `Function ${fnName} is plpgsql and has no dependsOn. Postgres does not record dependencies inside the body.`,
    {
      fix: {
        summary:
          "List dependsOn. LANGUAGE sql with BEGIN ATOMIC is inferred and does not need the list.",
      },
    },
  );
}

async function callProcedure(
  fnName: string,
  db: object,
  spec: ProcedureSpec,
  args: object | undefined,
  options: ProcedureRunOptions | undefined,
): Promise<unknown> {
  const slot = (db as Record<symbol, unknown>)[Symbol.for("okm.procedure")];
  if (typeof slot !== "function") {
    throw new OkmError("OKM1120", `Procedure ${fnName} needs a connected client.`, {
      fix: { summary: "Call run on the client from connect()." },
    });
  }
  return (
    slot as (
      spec: ProcedureSpec,
      args: object,
      options: ProcedureRunOptions | undefined,
    ) => Promise<unknown>
  )(spec, args ?? {}, options);
}

/**
 * Sets one own property on a call.
 *
 * `Object.assign` cannot write `name`: a function's `name` is read-only.
 *
 * @param target - The call
 * @param key - Property name
 * @param value - Property value
 */
function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const NUMERIC_RETURNS = new Set<string>([
  "smallint",
  "integer",
  "bigint",
  "int2",
  "int4",
  "int8",
  "real",
  "double precision",
  "float4",
  "float8",
  "numeric",
]);

/**
 * Builds the call fragment `schema.name(args)`.
 *
 * A string, number, or boolean is a parameter. `ident` and a column handle
 * name a field. Null is SQL null. Another call is nested.
 *
 * @param schemaName - Function schema
 * @param name - Function name
 * @param declared - Declared arguments
 * @param returns - Declared return type
 * @param args - Values the caller passed
 * @returns The tagged call
 */
function invoke(
  schemaName: string,
  name: string,
  declared: readonly BoundArgument[],
  returns: string,
  args: readonly unknown[],
): FnCall {
  if (args.length !== declared.length) {
    throw new OkmError(
      "OKM1120",
      `Function ${name} expects ${String(declared.length)} arguments.`,
      { fix: { summary: "Pass one value for each declared argument, in order." } },
    );
  }
  const parts: FragmentPart[] = [{ k: "t", s: `${quoteIdent(schemaName)}.${quoteIdent(name)}(` }];
  for (let index = 0; index < args.length; index += 1) {
    if (index > 0) parts.push({ k: "t", s: ", " });
    appendArg(parts, args[index], name);
  }
  parts.push({ k: "t", s: ")" });
  const textual = !(NUMERIC_RETURNS.has(returns) || returns.startsWith("numeric("));
  return markCall(sqlExpression(parts, textual), {
    schema: schemaName,
    name,
    argTypes: declared.map((item) => item.sql),
    args: args.map(markArg),
  }) as unknown as FnCall;
}

/**
 * Classifies one argument for the record a call carries.
 *
 * `appendArg` has already accepted it, so an unknown value is a fragment.
 *
 * @param value - An argument the caller passed
 * @returns What the policy printer prints
 */
function markArg(value: unknown): CallArg {
  if (value === null) return { k: "null" };
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return { k: "lit", v: value };
  }
  const nested = callMark(value);
  if (nested !== undefined) return { k: "call", mark: nested };
  if (isExpr(value)) return { k: "expr", e: value };
  const field = identName(value);
  if (field !== undefined) return { k: "col", n: field };
  if (isHandle(value)) return { k: "col", n: value.name };
  return { k: "sql" };
}

/**
 * Appends one argument.
 *
 * @param parts - Call parts
 * @param value - The argument
 * @param name - Function name, for the error
 */
function appendArg(parts: FragmentPart[], value: unknown, name: string): void {
  if (value === null) {
    parts.push({ k: "n" });
    return;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    parts.push({ k: "p", v: String(value) });
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OkmError("OKM1120", `Function ${name} needs a finite number.`, {
        fix: { summary: "Pass a finite number, or leave it out." },
      });
    }
    parts.push({ k: "p", v: String(value) });
    return;
  }
  const field = identName(value);
  if (field !== undefined) {
    parts.push({ k: "i", n: field });
    return;
  }
  if (isExpr(value)) {
    // A session setting handle prints on its own. A column expression has no table here.
    parts.push({ k: "t", s: printIndexText(value, refuseColumn(name), refuseColumn(name)) });
    return;
  }
  if (isOperator(value) && operatorName(value) === "sql") {
    const stored = operatorValue(value);
    if (isFragmentParts(stored)) {
      parts.push({ k: "f", parts: stored });
      return;
    }
  }
  if (isHandle(value)) {
    assertIdentifier(value.name, `function ${name}`);
    parts.push({ k: "i", n: value.name });
    return;
  }
  throw new OkmError("OKM1121", `Function ${name} received a value it cannot bind.`, {
    fix: { summary: "Pass a string, number, boolean, null, or ident(field)." },
  });
}

/** The column name a query call cannot resolve: an expression argument has no table in a query. */
function refuseColumn(name: string): (field: string) => string {
  return () => {
    throw new OkmError(
      "OKM1121",
      `Function ${name} received an expression that reads a column. Only a policy can print that.`,
      { fix: { summary: "Pass ident(field) for a column, or an expression without one." } },
    );
  };
}

/**
 * A `{ name }` handle that is not an operator.
 *
 * @param value - One argument
 * @returns Whether it names a field
 */
function isHandle(value: unknown): value is { readonly name: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    !isOperator(value)
  );
}

/**
 * Declares a trigger.
 *
 * @param name - Trigger name, unique on its table
 * @param options - Table, timing, events, and the function it calls
 * @returns The definition object `schema({ triggers })` stores
 */
export function trigger(name: string, options: TriggerOptions): TriggerDeclaration {
  const record = options as Record<string, unknown>;
  if (record.kind === "event") {
    for (const key of [
      "on",
      "table",
      "timing",
      "events",
      "level",
      "updateOf",
      "when",
      "referencing",
    ]) {
      if (key in record) {
        refuseValue(
          "trigger()",
          `the option \`${key}\``,
          record[key],
          "An event trigger takes no table key. Remove it.",
        );
      }
    }
    closedKeys("trigger()", options, ["kind", "event", "tags", "calls", "enabled", "comment"]);
  } else {
    for (const key of ["event", "tags", "enabled", "table"]) {
      if (key in record) {
        refuseValue(
          "trigger()",
          `the option \`${key}\``,
          record[key],
          'Pass kind: "event" for an event trigger, and remove the table keys.',
        );
      }
    }
    if ("kind" in record) {
      refuseValue(
        "trigger()",
        "the option `kind`",
        record.kind,
        'Pass kind: "event", or omit kind.',
      );
    }
    closedKeys("trigger()", options, [
      "on",
      "timing",
      "events",
      "level",
      "updateOf",
      "when",
      "referencing",
      "calls",
      "comment",
    ]);
    const when = (options as TableTriggerOptions).when;
    if (when !== undefined) bodyText(name, when);
  }
  if (isEventKind(options)) {
    const compiler = readEventCompiler();
    if (compiler === undefined) {
      throw new OkmError(
        "OKM1931",
        `Event trigger ${name} needs okmodel/event. Import it before schema().`,
        { fix: { summary: 'Add import "okmodel/event" in the file that calls schema().' } },
      );
    }
    return compiler.declaration(name, {
      event: options.event,
      calls: options.calls,
      ...(options.tags !== undefined ? { tags: options.tags } : {}),
      ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
      ...(options.comment !== undefined ? { comment: options.comment } : {}),
    });
  }
  return {
    name,
    contribute(peers, built) {
      assertPeers(peers, "triggers");
      const parent = tableRef(options.on, built);
      const namespace = staticNamespace(options.calls.schema);
      const calls = {
        namespace,
        name: options.calls.name,
        argTypes: options.calls.argTypes,
      };
      if (!hasIdentity(built, { kind: "function", ...calls })) {
        throw new OkmError(
          "OKM1020",
          `Trigger ${name} calls ${options.calls.name}, which is not in the catalog.`,
          { fix: { summary: "List the function in schema({ functions }) before the trigger." } },
        );
      }
      for (const column of options.updateOf ?? []) {
        if (!hasIdentity(built, { kind: "column", parent, name: column })) {
          throw new OkmError(
            "OKM1020",
            `Trigger ${name} names column ${column}, which ${parent.name} does not have.`,
            { fix: { summary: "Name a column of the table the trigger is on." } },
          );
        }
      }
      if (options.referencing !== undefined) {
        assertReferencing(name, options);
      }
      const when = options.when === undefined ? undefined : bodyText(name, options.when);
      for (const column of whenColumnNames(when)) {
        if (!hasIdentity(built, { kind: "column", parent, name: column })) {
          throw new OkmError(
            "OKM1020",
            `Trigger ${name} when names column ${column}, which ${parent.name} does not have.`,
            { fix: { summary: "Name a column of the table the trigger is on." } },
          );
        }
        if (options.timing === "before" && generatedWhen(built, parent.name, column)) {
          throw new OkmError(
            "OKM1920",
            `Trigger ${name} when references generated column ${column}. PostgreSQL refuses a generated column in a BEFORE row trigger.`,
            {
              fix: {
                summary: "Read the column in an AFTER row trigger, or repeat its expression.",
              },
            },
          );
        }
      }
      return [
        triggerObject({
          parent,
          name,
          timing: options.timing,
          events: options.events,
          level: options.level,
          calls,
          ...(options.updateOf !== undefined ? { updateOf: options.updateOf } : {}),
          ...(when !== undefined ? { when } : {}),
          ...(options.referencing !== undefined ? { referencing: options.referencing } : {}),
          provenance: { origin: "file", name },
          ...(options.comment !== undefined ? { comment: options.comment } : {}),
        }),
      ];
    },
  };
}

function isEventKind(
  options: TriggerOptions,
): options is EventTriggerOptions & { readonly kind: "event" } {
  return (options as { readonly kind?: unknown }).kind === "event";
}

function assertReferencing(name: string, options: TableTriggerOptions): void {
  const referencing = options.referencing;
  if (referencing === undefined) return;
  closedKeys(`Trigger ${name} referencing`, referencing, ["old", "new"]);
  if (options.timing !== "after" || options.level !== "statement" || options.events.length !== 1) {
    throw new OkmError(
      "OKM1931",
      `Trigger ${name} transition tables need timing after, statement level, and one event.`,
      { fix: { summary: "Use after, for each statement, and a single event." } },
    );
  }
  if (options.updateOf !== undefined) {
    throw new OkmError("OKM1931", `Trigger ${name} transition tables cannot use updateOf.`, {
      fix: { summary: "Remove updateOf. A transition table sees the whole statement." },
    });
  }
  const event = options.events[0];
  const old = referencing.old !== undefined;
  const next = referencing.new !== undefined;
  if (!old && !next) {
    throw new OkmError("OKM1931", `Trigger ${name} referencing needs old or new.`, {
      fix: { summary: "Name the transition table." },
    });
  }
  if (event === "truncate" || (event === "insert" && old) || (event === "delete" && next)) {
    throw new OkmError("OKM1931", `Trigger ${name} ${event} cannot use that transition table.`, {
      fix: {
        summary:
          "insert names new, delete names old, and update names either. truncate names neither.",
      },
    });
  }
}

function bodyText(name: string, body: unknown): string {
  return filled(sqlBody("trigger()", body, "Pass when: sql`...`."), `Trigger ${name} when`);
}

function assertPeers(peers: unknown, option: "functions" | "triggers"): void {
  if (!Array.isArray(peers)) {
    throw new OkmError("OKM1020", `schema({ ${option} }) must be a list.`, {
      fix: { summary: `Pass an array to schema({ ${option} }).` },
    });
  }
}

function isRoutineTarget(item: DependsOn): item is Routine {
  // A view also contributes records. Only a routine has argument types.
  return "argTypes" in item;
}

function dependencyEdges(
  dependsOn: readonly Exclude<DependsOn, Routine>[],
  built: unknown,
): readonly ObjectIdentity[] {
  return dependsOn.map((item) => {
    if ("column" in item && "table" in item) {
      const parent = tableRef(item.table, built);
      const edge: ObjectIdentity = { kind: "column", parent, name: item.column };
      if (!hasIdentity(built, edge)) {
        throw new OkmError(
          "OKM1020",
          `dependsOn names column ${item.column}, which ${parent.name} does not have.`,
          { fix: { summary: "Name a column of a table in this schema." } },
        );
      }
      return edge;
    }
    // The views are not staged yet. `schema()` refuses one it does not declare.
    const view = viewIdentity(item);
    if (view !== undefined) return view;
    const parent = tableRef(item as AnyTable, built);
    return { kind: "table", namespace: parent.namespace, name: parent.name };
  });
}

function tableRef(table: AnyTable, built: unknown): ObjectRef {
  if (!Array.isArray(built)) {
    throw new OkmError("OKM1020", `Table ${table.name} is not in the catalog.`, {
      fix: { summary: "List the table in schema({ tables })." },
    });
  }
  for (const object of built) {
    if (!isRecord(object) || object.kind !== "table") continue;
    const identity = object.identity;
    const provenance = object.provenance;
    if (!isRecord(identity) || !isRecord(provenance)) continue;
    if (
      provenance.origin === "file" &&
      provenance.name === table.name &&
      typeof identity.name === "string"
    ) {
      const namespace = identity.namespace;
      if (
        isRecord(namespace) &&
        namespace.form === "static" &&
        typeof namespace.name === "string"
      ) {
        return { namespace: staticNamespace(namespace.name), name: identity.name };
      }
    }
  }
  throw new OkmError("OKM1020", `Table ${table.name} is not in the catalog.`, {
    fix: { summary: "List the table in schema({ tables })." },
  });
}

function generatedWhen(built: unknown, table: string, column: string): boolean {
  if (!Array.isArray(built)) return false;
  for (const object of built) {
    if (!isRecord(object) || object.kind !== "column" || !isRecord(object.identity)) continue;
    const parent = object.identity.parent;
    if (object.identity.name !== column || !isRecord(parent) || parent.name !== table) continue;
    const definition = object.definition;
    return isRecord(definition) && definition.generated !== undefined;
  }
  return false;
}

function hasIdentity(built: unknown, identity: ObjectIdentity): boolean {
  if (!Array.isArray(built)) return false;
  for (const object of built) {
    if (!isRecord(object) || !isRecord(object.identity)) continue;
    if (same(object.identity, identity)) return true;
  }
  return false;
}

function same(left: Record<string, unknown>, right: ObjectIdentity): boolean {
  if (left.kind !== right.kind) return false;
  if (right.kind === "function") {
    return (
      left.name === right.name && JSON.stringify(left.argTypes) === JSON.stringify(right.argTypes)
    );
  }
  if (right.kind === "column") {
    const parent = left.parent;
    return left.name === right.name && isRecord(parent) && parent.name === right.parent.name;
  }
  if (right.kind === "table") return left.name === right.name;
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
