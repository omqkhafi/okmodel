/**
 * Function and trigger catalog objects.
 *
 * The factories store the record. They do not plan SQL. DDL stays in the
 * dialect, and `fn()` / `trigger()` stay on `okmodel/fn`.
 */

import { catalogError } from "../error.js";
import { assertColumnIdentifier, assertIdentifier } from "./identifier.js";
import { assertNamespace, staticNamespace } from "./identity.js";
import { assertProvenance, normaliseEdges } from "./object.js";
import type {
  FunctionArgument,
  FunctionDefinition,
  FunctionLanguage,
  FunctionObject,
  FunctionParallel,
  FunctionSecurity,
  FunctionVolatility,
  Namespace,
  ObjectIdentity,
  ObjectRef,
  Owner,
  Provenance,
  TriggerCall,
  TriggerDefinition,
  TriggerEvent,
  TriggerLevel,
  TriggerObject,
  TriggerTiming,
} from "./types.js";

/** Input for {@link functionObject}. */
type FunctionInput = {
  readonly namespace?: Namespace;
  readonly name: string;
  readonly arguments?: readonly FunctionArgument[];
  readonly returns: string;
  readonly language: FunctionLanguage;
  readonly volatility?: FunctionVolatility;
  readonly security?: FunctionSecurity;
  readonly searchPath?: string;
  readonly parallel?: FunctionParallel;
  readonly ownedBy?: string;
  readonly body: string;
  readonly atomic?: boolean;
  readonly routine?: "procedure";
  readonly bodyKeys?: string;
  readonly fromRoles?: boolean;
  readonly commits?: boolean;
  readonly raises?: readonly { readonly name: string; readonly code: string }[];
  readonly owner?: Owner;
  readonly provenance: Provenance;
  readonly dependencies?: readonly ObjectIdentity[];
  /** Absent means the comment is not managed. */
  readonly comment?: string;
};

/** Input for {@link triggerObject}. */
type TriggerInput = {
  readonly parent: ObjectRef;
  readonly name: string;
  readonly timing: TriggerTiming;
  readonly events: readonly TriggerEvent[];
  readonly level: TriggerLevel;
  readonly calls: TriggerCall;
  readonly updateOf?: readonly string[];
  readonly when?: string;
  readonly referencing?: { readonly old?: string; readonly new?: string };
  readonly owner?: Owner;
  readonly provenance: Provenance;
  readonly dependencies?: readonly ObjectIdentity[];
  /** Absent means the comment is not managed. */
  readonly comment?: string;
};

const VOLATILITY = new Set<FunctionVolatility>(["volatile", "stable", "immutable"]);
const SECURITY = new Set<FunctionSecurity>(["invoker", "definer"]);
const PARALLEL = new Set<FunctionParallel>(["safe", "restricted"]);
const TIMING = new Set<TriggerTiming>(["before", "after", "instead"]);
const LEVEL = new Set<TriggerLevel>(["row", "statement"]);
const EVENT_ORDER: readonly TriggerEvent[] = ["insert", "update", "delete", "truncate"];
const TYPE_TEXT = /^[A-Za-z][A-Za-z0-9_ ]*(\(\d+(,\s*\d+)?\))?(\[\])*$/;

/**
 * Builds a function record.
 *
 * Argument types are the identity. Names live only in the definition.
 *
 * @param input - Signature, language, and body
 * @returns The catalog object
 */
export function functionObject(input: FunctionInput): FunctionObject {
  assertIdentifier(input.name, "function");
  const namespace = input.namespace ?? staticNamespace("public");
  assertNamespace(namespace);
  assertProvenance(input.provenance);
  if (input.language !== "sql" && input.language !== "plpgsql") {
    catalogError("OKM1020", `Function ${input.name} language must be sql or plpgsql.`);
  }
  const volatility = input.volatility ?? "volatile";
  if (!VOLATILITY.has(volatility)) {
    catalogError("OKM1020", `Function ${input.name} volatility ${volatility} is not supported.`);
  }
  const security = input.security ?? "invoker";
  if (!SECURITY.has(security)) {
    catalogError("OKM1020", `Function ${input.name} security ${security} is not supported.`);
  }
  const procedure = input.routine === "procedure";
  if (!procedure) assertTypeName(input.returns, `function ${input.name} return type`);
  if (input.parallel !== undefined && (procedure || !PARALLEL.has(input.parallel))) {
    catalogError(
      "OKM1020",
      procedure
        ? `Procedure ${input.name} has no parallel marking.`
        : `Function ${input.name} parallel ${input.parallel} is not supported.`,
    );
  }
  const args = (input.arguments ?? []).map((argument) => readArgument(input.name, argument));
  if (input.body.length === 0) {
    catalogError("OKM1020", `Function ${input.name} needs a body.`);
  }
  const atomic = input.atomic === true;
  if (atomic && input.language !== "sql") {
    catalogError("OKM1020", `Function ${input.name} BEGIN ATOMIC needs language sql.`);
  }
  if (input.searchPath !== undefined && input.searchPath.trim().length === 0) {
    catalogError("OKM1020", `Function ${input.name} search_path is empty.`);
  }
  const raises = input.raises === undefined ? undefined : normaliseRaises(input.name, input.raises);
  const definition: FunctionDefinition = {
    arguments: args,
    returns: procedure ? "" : input.returns,
    language: input.language,
    volatility,
    security,
    body: input.body,
    ...(input.bodyKeys !== undefined ? { bodyKeys: input.bodyKeys } : {}),
    ...(input.fromRoles === true ? { fromRoles: true as const } : {}),
    ...(input.searchPath !== undefined ? { searchPath: input.searchPath } : {}),
    ...(input.parallel !== undefined ? { parallel: input.parallel } : {}),
    ...(input.ownedBy !== undefined ? { ownedBy: input.ownedBy } : {}),
    ...(atomic ? { atomic: true } : {}),
    ...(procedure ? { routine: "procedure" } : {}),
    ...(input.commits === true ? { commits: true } : {}),
    ...(raises !== undefined ? { raises } : {}),
  };
  return {
    kind: "function",
    identity: {
      kind: "function",
      namespace,
      name: input.name,
      argTypes: args.filter((arg) => (arg.mode ?? "in") !== "out").map((arg) => arg.type),
    },
    owner: input.owner ?? "managed",
    definition,
    dependencies: normaliseEdges(input.dependencies ?? []),
    provenance: input.provenance,
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  };
}

/**
 * Builds a trigger record.
 *
 * Dependencies are the table, the function, each `UPDATE OF` column, and each
 * column named through `OLD` / `NEW` in `when`. Events are stored in a fixed
 * order.
 *
 * @param input - Timing, events, and the function it calls
 * @returns The catalog object
 */
export function triggerObject(input: TriggerInput): TriggerObject {
  assertIdentifier(input.name, "trigger");
  assertNamespace(input.parent.namespace);
  assertIdentifier(input.parent.name, "trigger table");
  assertProvenance(input.provenance);
  if (!TIMING.has(input.timing)) {
    catalogError("OKM1020", `Trigger ${input.name} timing ${input.timing} is not supported.`);
  }
  if (!LEVEL.has(input.level)) {
    catalogError("OKM1020", `Trigger ${input.name} level ${input.level} is not supported.`);
  }
  const events = EVENT_ORDER.filter((event) => input.events.includes(event));
  if (events.length === 0) {
    catalogError("OKM1020", `Trigger ${input.name} needs an event.`);
  }
  const updateOf = input.updateOf === undefined ? undefined : [...input.updateOf];
  if (updateOf !== undefined) {
    if (!events.includes("update")) {
      catalogError(
        "OKM1020",
        `Trigger ${input.name} lists UPDATE OF columns without an update event.`,
      );
    }
    if (input.level !== "row") {
      catalogError("OKM1020", `Trigger ${input.name} UPDATE OF columns need level row.`);
    }
    for (const column of updateOf) assertColumnIdentifier(column, "trigger column");
  }
  assertIdentifier(input.calls.name, "trigger function");
  assertNamespace(input.calls.namespace);
  for (const typeName of input.calls.argTypes) assertTypeName(typeName, `trigger ${input.name}`);
  const whenColumns = whenColumnNames(input.when);
  for (const column of whenColumns) assertColumnIdentifier(column, "trigger when column");
  const referencing = readReferencing(input.name, input.referencing);
  const edges: ObjectIdentity[] = [
    { kind: "table", namespace: input.parent.namespace, name: input.parent.name },
    {
      kind: "function",
      namespace: input.calls.namespace,
      name: input.calls.name,
      argTypes: input.calls.argTypes,
    },
    ...(updateOf ?? []).map((column): ObjectIdentity => ({
      kind: "column",
      parent: input.parent,
      name: column,
    })),
    ...whenColumns.map((column): ObjectIdentity => ({
      kind: "column",
      parent: input.parent,
      name: column,
    })),
    ...(input.dependencies ?? []),
  ];
  const definition: TriggerDefinition = {
    timing: input.timing,
    events,
    level: input.level,
    calls: {
      namespace: input.calls.namespace,
      name: input.calls.name,
      argTypes: [...input.calls.argTypes],
    },
    ...(updateOf !== undefined && updateOf.length > 0 ? { updateOf } : {}),
    ...(input.when !== undefined && input.when.length > 0 ? { when: input.when } : {}),
    ...(referencing !== undefined ? { referencing } : {}),
  };
  return {
    kind: "trigger",
    identity: { kind: "trigger", parent: input.parent, name: input.name },
    owner: input.owner ?? "managed",
    definition,
    dependencies: normaliseEdges(edges),
    provenance: input.provenance,
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  };
}

/**
 * Stores transition-table names when the trigger declares them.
 *
 * Both names are identifiers. An empty object is omitted.
 *
 * @param name - Trigger name, for the error
 * @param referencing - Author names, when the trigger has the clause
 * @returns The stored clause, or `undefined`
 */
function readReferencing(
  name: string,
  referencing: { readonly old?: string; readonly new?: string } | undefined,
): { readonly old?: string; readonly new?: string } | undefined {
  if (referencing === undefined) return undefined;
  const old = referencing.old;
  const next = referencing.new;
  if (old === undefined && next === undefined) return undefined;
  if (old !== undefined) assertIdentifier(old, `trigger ${name} old table`);
  if (next !== undefined) assertIdentifier(next, `trigger ${name} new table`);
  return {
    ...(old !== undefined ? { old } : {}),
    ...(next !== undefined ? { new: next } : {}),
  };
}

/**
 * Column names referenced as `OLD.col` / `NEW.col` in a trigger `WHEN`.
 *
 * `OLD` and `NEW` are transition relations on the trigger's table, not catalog
 * tables. The columns become ordinary column edges on that table (B-46).
 *
 * @param when - Predicate text, when the trigger has one
 * @returns Distinct SQL column names, in first-seen order
 */
export function whenColumnNames(when: string | undefined): readonly string[] {
  if (when === undefined || when.length === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const pattern = /\b(?:OLD|NEW|old|new)\.(?:"((?:[^"]|"")*)"|([A-Za-z_][A-Za-z0-9_]*))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(when)) !== null) {
    const quoted = match[1];
    const bare = match[2];
    const name = quoted !== undefined ? quoted.replaceAll('""', '"') : (bare ?? "");
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    found.push(name);
  }
  return found;
}

/**
 * Copies a function or procedure onto new edges and a body.
 *
 * Rename uses this so a procedure keeps its modes, commits, and raises.
 * The body is the stored text. The plan then replaces a routine whose text
 * the author updated, which is how a renamed column reaches the database.
 *
 * @param object - The routine already in the catalog
 * @param dependencies - Edges after the rename
 * @param body - Body text to store
 * @returns The same routine with those edges and that body
 */
export function retargetFunction(
  object: FunctionObject,
  dependencies: readonly ObjectIdentity[],
  body: string,
): FunctionObject {
  return functionObject({
    namespace: object.identity.namespace,
    name: object.identity.name,
    arguments: object.definition.arguments,
    returns: object.definition.routine === "procedure" ? "" : object.definition.returns,
    language: object.definition.language,
    volatility: object.definition.volatility,
    security: object.definition.security,
    body,
    ...(object.definition.bodyKeys !== undefined ? { bodyKeys: object.definition.bodyKeys } : {}),
    ...(object.definition.fromRoles === true ? { fromRoles: true } : {}),
    owner: object.owner,
    provenance: object.provenance,
    dependencies,
    ...(object.definition.searchPath !== undefined
      ? { searchPath: object.definition.searchPath }
      : {}),
    ...(object.definition.parallel !== undefined ? { parallel: object.definition.parallel } : {}),
    ...(object.definition.atomic === true ? { atomic: true } : {}),
    ...(object.definition.routine === "procedure" ? { routine: "procedure" } : {}),
    ...(object.definition.commits === true ? { commits: true } : {}),
    ...(object.definition.raises !== undefined ? { raises: object.definition.raises } : {}),
    ...(object.comment !== undefined ? { comment: object.comment } : {}),
  });
}

function readArgument(fn: string, argument: FunctionArgument): FunctionArgument {
  assertIdentifier(argument.name, `function ${fn} argument`);
  assertTypeName(argument.type, `function ${fn} argument ${argument.name}`);
  const mode = argument.mode;
  if (mode !== undefined && mode !== "in" && mode !== "out" && mode !== "inout") {
    catalogError("OKM1020", `Function ${fn} argument ${argument.name} mode is not supported.`);
  }
  return {
    name: argument.name,
    type: argument.type,
    ...(mode !== undefined && mode !== "in" ? { mode } : {}),
    ...(argument.default !== undefined ? { default: argument.default } : {}),
  };
}

function normaliseRaises(
  fn: string,
  raises: readonly { readonly name: string; readonly code: string }[],
): readonly { readonly name: string; readonly code: string }[] {
  const seen = new Set<string>();
  const next = raises.map((item) => {
    assertIdentifier(item.name, `function ${fn} raise`);
    if (!/^[0-9A-Z]{5}$/.test(item.code)) {
      catalogError("OKM1020", `Function ${fn} raise ${item.name} needs a five-character SQLSTATE.`);
    }
    if (seen.has(item.name)) {
      catalogError("OKM1020", `Function ${fn} declares raise ${item.name} twice.`);
    }
    seen.add(item.name);
    return { name: item.name, code: item.code };
  });
  next.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return next;
}

function assertTypeName(typeName: string, role: string): void {
  if (!TYPE_TEXT.test(typeName)) {
    catalogError("OKM1020", `${role} ${typeName} is not a type name.`);
  }
}
