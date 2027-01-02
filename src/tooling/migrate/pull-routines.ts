/**
 * Plans `fn()`, `trigger()`, `view()`, and `materializedView()` for `okm pull`.
 *
 * Views and `BEGIN ATOMIC` bodies take edges the catalog already read from
 * `pg_depend`. A plpgsql or SQL-string body gets table candidates from
 * {@link sqlIdentifiers}, and its calls are the `uses` `pull-calls.ts` recorded. A view query
 * is matched the same way, so a view over a view waits for the view it names
 * when `pg_depend` recorded no column edge.
 *
 * A function and a view are rendered one declaration at a time. `pull-layout.ts` picks the file
 * and the order, and says which of the other declarations each one can name there.
 */

import { identityKey, staticNamespace } from "../../contracts/catalog/identity.js";
import { routineSchema } from "../../dialects/pg/ddl.js";
import { viewColumnField } from "../../dialects/pg/view/compile.js";
import type {
  Catalog,
  CatalogObject,
  EventTriggerObject,
  FunctionObject,
  IndexObject,
  MaterializedViewObject,
  ObjectIdentity,
  TriggerObject,
  ViewObject,
} from "../../contracts/catalog/types.js";
import { builderFor, pulledTypes, type PulledTypes, rangeExpr } from "./pull-types.js";
import { sqlIdentifiers } from "./sql-lex.js";
import { sqlTemplate } from "./sql-template.js";

/** Why a pulled routine is marked the way it is. */
type RoutineStatus = "verified" | "candidate-only" | "unverified";

/** One function, trigger, or view after the scratch replay. */
export type RoutineVerdict = {
  /** {@link identityKey} of the catalog object. */
  readonly key: string;
  /** Catalog kind. */
  readonly kind: "function" | "trigger" | "view" | "materializedView";
  /** Report label. */
  readonly label: string;
  /** What the scratch run proved. */
  readonly status: RoutineStatus;
  /** Postgres error, or why the scratch schema did not run. Empty when proved or candidate-only. */
  readonly detail: string;
};

/** One object the schema file does not declare. Shape matches the pull skip. */
type RoutineSkip = {
  readonly key: string;
  readonly kind: string;
  readonly label: string;
  readonly reason: string;
  readonly sql: string;
};

/** A function the schema file will declare. */
type PlannedFunction = {
  readonly object: FunctionObject;
  /** Binding in the schema file. */
  readonly binding: string;
  /** Tables and columns the body depends on, by table binding. */
  readonly tables: readonly TableRef[];
  /** Identity keys of the functions and views the body calls and reads. */
  readonly calls: readonly string[];
};

/** A table, or one column of it, that a function depends on. */
type TableRef = { readonly binding: string; readonly column?: string };

/** A trigger the schema file will declare. */
type PlannedTrigger = {
  readonly object: TriggerObject;
  readonly binding: string;
  /** Table binding passed to `on`. */
  readonly on: string;
  /** Function binding passed to `calls`. */
  readonly calls: string;
};

/** An event trigger the schema file will declare as `trigger({ event })`. */
type PlannedEvent = {
  readonly object: EventTriggerObject;
  readonly binding: string;
  readonly calls: string;
};

/** A view or materialized view the schema file will declare. */
type PlannedView = {
  readonly object: ViewObject | MaterializedViewObject;
  readonly binding: string;
  /** Indexes `materializedView()` can store. Expression indexes are skipped. */
  readonly indexes: readonly IndexObject[];
  /** Table bindings the body lists. A view source is its binding when one exists. */
  readonly tables: readonly string[];
  /** Identity keys of the functions the query calls. */
  readonly calls: readonly string[];
};

/**
 * Routines to write, and the extra edges the scratch replay orders by.
 *
 * `orderEdges` are not written. `dependsOn` cannot name a view or a function.
 */
export type RoutinePlan = {
  readonly functions: readonly PlannedFunction[];
  readonly triggers: readonly PlannedTrigger[];
  readonly events: readonly PlannedEvent[];
  readonly views: readonly PlannedView[];
  readonly skipped: readonly RoutineSkip[];
  /** Identity key to edges added for the scratch order only. */
  readonly orderEdges: ReadonlyMap<string, readonly ObjectIdentity[]>;
  /** Range types in the catalog, so a view column or an argument keeps its range type. */
  readonly types: PulledTypes;
};

/**
 * One function or view as a declaration that a file can hold.
 */
export type RoutineDeclaration = {
  readonly key: string;
  readonly kind: "function" | "view";
  readonly binding: string;
  /** Bindings of the tables, functions, and views it names. */
  readonly refs: readonly string[];
  /**
   * The source, and the imports of `okmodel` it needs.
   *
   * @param named - Whether one of `refs` can be named where this is written, and how: `later` is
   * a table declared after it, which only the body callback can name
   */
  render(named: (binding: string) => "now" | "later" | "never"): RenderedDeclaration;
};

/** Source text, and the imports of `okmodel` it needs. */
export type RenderedDeclaration = {
  readonly text: string;
  readonly imports: readonly string[];
  /** A function or a view, whose file imports `t` and `sql` for it. */
  readonly routine?: true;
};

/** Names a pulled file already holds: its imports, and the parameters of its callbacks. */
const BINDING_SEED = [
  "schema",
  "extension",
  "fn",
  "trigger",
  "view",
  "materializedView",
  "b",
  "q",
  "one",
  "global",
  "via",
  "sequence",
  "Moves",
  "Deferrable",
  "partition",
  "watch",
  "searchLanguage",
  "Enabled",
  "voidType",
  "triggerType",
  "eventTriggerType",
];

/**
 * Chooses which routines to write and which names `dependsOn` can cite.
 *
 * @param source - Introspected catalog
 * @param tableExports - SQL table name to the binding `table()` writes
 * @param unpulled - Identity keys of the columns the pull does not write. A view that reads one is skipped
 * @returns The plan. Comments are applied later, from the scratch verdicts
 */
export function planRoutines(
  source: Catalog,
  tableExports: ReadonlyMap<string, string>,
  unpulled: ReadonlySet<string> = new Set(),
): RoutinePlan {
  const namespace = staticNamespace("public");
  const used = new Set<string>([...BINDING_SEED, ...tableExports.values()]);
  const tables = new Map<string, ObjectIdentity>();
  for (const name of tableExports.keys()) {
    tables.set(name, { kind: "table", namespace, name });
  }
  const functions = source.objects.filter(
    (object): object is FunctionObject => object.kind === "function",
  );
  const views = source.objects.filter(
    (object): object is ViewObject | MaterializedViewObject =>
      object.kind === "view" || object.kind === "materializedView",
  );
  const viewByName = new Map<string, ViewObject | MaterializedViewObject>();
  for (const object of views) viewByName.set(object.identity.name, object);

  const skipped: RoutineSkip[] = [];
  const plannedFunctions: PlannedFunction[] = [];
  const pulledFunctions = new Map<string, PlannedFunction>();
  const orderEdges = new Map<string, ObjectIdentity[]>();

  const sortedFunctions = [...functions].sort((left, right) =>
    compare(
      `${left.identity.name}\0${left.identity.argTypes.join(",")}`,
      `${right.identity.name}\0${right.identity.argTypes.join(",")}`,
    ),
  );
  for (const object of sortedFunctions) {
    const label = functionLabel(object);
    if (
      object.definition.security === "definer" &&
      (object.definition.searchPath === undefined || object.definition.searchPath.length === 0)
    ) {
      skipped.push(
        skip(
          object,
          label,
          "security definer without search_path is OKM1823",
          object.definition.body,
        ),
      );
      continue;
    }
    const binding = freshBinding(object.identity.name, used);
    const atomic = object.definition.atomic === true;
    const onTables: TableRef[] = [];
    const edges: ObjectIdentity[] = [];
    const calls: ObjectIdentity[] = (object.uses ?? []).map((edge) => edge.target);
    if (atomic) {
      for (const edge of object.dependencies) {
        const ref = tableRefOf(edge.target, tableExports);
        if (ref !== undefined) onTables.push(ref);
      }
    } else {
      const matched = matchNames(object.definition.body, tables, viewByName);
      for (const name of matched.tables) {
        const exportName = tableExports.get(name);
        const identity = tables.get(name);
        if (exportName === undefined || identity === undefined) continue;
        onTables.push({ binding: exportName });
        edges.push(identity);
      }
      calls.push(...matched.views);
    }
    edges.push(...calls);
    if (edges.length > 0) orderEdges.set(identityKey(object.identity), edges);
    const planned: PlannedFunction = {
      object,
      binding,
      tables: onTables,
      calls: [...new Set(calls.map((identity) => identityKey(identity)))],
    };
    plannedFunctions.push(planned);
    pulledFunctions.set(identityKey(object.identity), planned);
  }

  const plannedTriggers: PlannedTrigger[] = [];
  const triggers = source.objects.filter(
    (object): object is TriggerObject => object.kind === "trigger",
  );
  for (const object of [...triggers].sort((left, right) =>
    compare(
      `${left.identity.parent.name}.${left.identity.name}`,
      `${right.identity.parent.name}.${right.identity.name}`,
    ),
  )) {
    const label = `${object.identity.parent.name}.${object.identity.name}`;
    const tableBinding = tableExports.get(object.identity.parent.name);
    if (tableBinding === undefined) {
      skipped.push(skip(object, label, "the table was not pulled", ""));
      continue;
    }
    const callKey = identityKey({
      kind: "function",
      namespace: object.definition.calls.namespace,
      name: object.definition.calls.name,
      argTypes: object.definition.calls.argTypes,
    });
    const call = pulledFunctions.get(callKey);
    if (call === undefined) {
      skipped.push(skip(object, label, "the function was not pulled", ""));
      continue;
    }
    const binding = freshBinding(object.identity.name, used);
    plannedTriggers.push({ object, binding, on: tableBinding, calls: call.binding });
  }

  const plannedEvents: PlannedEvent[] = [];
  const events = source.objects.filter(
    (object): object is EventTriggerObject => object.kind === "eventTrigger",
  );
  for (const object of [...events].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const callKey = identityKey({
      kind: "function",
      namespace: object.definition.calls.namespace,
      name: object.definition.calls.name,
      argTypes: object.definition.calls.argTypes,
    });
    const call = pulledFunctions.get(callKey);
    if (call === undefined) {
      skipped.push(skip(object, object.identity.name, "the function was not pulled", ""));
      continue;
    }
    plannedEvents.push({
      object,
      binding: freshBinding(object.identity.name, used),
      calls: call.binding,
    });
  }

  const indexes = source.objects.filter((object): object is IndexObject => object.kind === "index");
  const plannedViews: PlannedView[] = [];
  /** The views each planned view reads, which its `tables` names by binding once all are bound. */
  const viewReads = new Map<string, readonly ObjectIdentity[]>();
  for (const object of [...views].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const label = object.identity.name;
    if (object.dependencies.some((edge) => unpulled.has(identityKey(edge.target)))) {
      skipped.push(
        skip(object, label, "reads a column that was not pulled", object.definition.query),
      );
      continue;
    }
    const owned = indexes.filter((index) => index.identity.parent.name === object.identity.name);
    const kept: IndexObject[] = [];
    if (object.kind === "materializedView") {
      for (const index of [...owned].sort((left, right) =>
        compare(left.identity.name, right.identity.name),
      )) {
        if (
          index.definition.columns.length === 0 ||
          index.definition.expression !== undefined ||
          index.definition.predicate !== undefined
        ) {
          skipped.push(
            skip(
              index,
              `${object.identity.name}.${index.identity.name}`,
              "materializedView() stores a column index, not an expression or a predicate",
              "",
            ),
          );
          continue;
        }
        kept.push(index);
      }
    }
    const matched = matchNames(object.definition.query, tables, viewByName);
    const calls = (object.uses ?? [])
      .map((edge) => edge.target)
      .filter((target) => target.kind === "function");
    const self = identityKey(object.identity);
    const edges: ObjectIdentity[] = [];
    for (const name of matched.tables) {
      const identity = tables.get(name);
      if (identity !== undefined) edges.push(identity);
    }
    for (const identity of matched.views) {
      if (identityKey(identity) !== self) edges.push(identity);
    }
    edges.push(...calls);
    if (edges.length > 0) orderEdges.set(self, edges);
    const tableBindings = matched.tables.flatMap((item) => {
      const binding = tableExports.get(item);
      return binding === undefined ? [] : [binding];
    });
    viewReads.set(
      self,
      matched.views.filter((identity) => identityKey(identity) !== self),
    );
    plannedViews.push({
      object,
      binding: freshBinding(object.identity.name, used),
      indexes: kept,
      tables: tableBindings,
      calls: calls.map((identity) => identityKey(identity)),
    });
  }

  return {
    functions: plannedFunctions,
    triggers: plannedTriggers,
    events: plannedEvents,
    views: viewsInDependencyOrder(plannedViews, viewReads),
    skipped,
    orderEdges,
    types: pulledTypes(source),
  };
}

/**
 * Lists a view's sources by binding, and puts each view after the views it reads.
 *
 * `view()` takes a view as a source in `tables`, and a constant is not usable before it is
 * declared, so a view that reads another is written after it. Names break the tie.
 *
 * @param planned - Views to write, in name order
 * @param reads - The views each one reads, by identity key
 * @returns The views with their view sources added, in declaration order
 */
function viewsInDependencyOrder(
  planned: readonly PlannedView[],
  reads: ReadonlyMap<string, readonly ObjectIdentity[]>,
): readonly PlannedView[] {
  const byKey = new Map(planned.map((item) => [identityKey(item.object.identity), item]));
  const ordered: PlannedView[] = [];
  const placed = new Set<string>();
  const visit = (item: PlannedView): void => {
    const key = identityKey(item.object.identity);
    if (placed.has(key)) return;
    placed.add(key);
    const sources = (reads.get(key) ?? []).flatMap((identity) => {
      const source = byKey.get(identityKey(identity));
      return source === undefined ? [] : [source];
    });
    for (const source of sources) visit(source);
    ordered.push({ ...item, tables: [...item.tables, ...sources.map((source) => source.binding)] });
  };
  for (const item of planned) visit(item);
  return ordered;
}

/**
 * The declarations of a plan's functions and views.
 *
 * A missing verdict is candidate-only for a function and unverified for a
 * view. That is what a scratch run that did not happen can say.
 *
 * @param plan - Routines to write
 * @param verdicts - Scratch results, keyed by {@link identityKey}
 * @param write - Renders a view query with the handles of the functions it calls
 * @param tenantKey - SQL name of the first tenant key, when pull writes `tenancy`
 * @param viewReasons - The reason each `global()` view recorded, by SQL name
 * @returns Functions in plan order, then views
 */
export function routineDeclarations(
  plan: RoutinePlan,
  verdicts: ReadonlyMap<string, RoutineVerdict>,
  write: (object: ViewObject | MaterializedViewObject, named: ReadonlySet<string>) => string,
  tenantKey?: string,
  viewReasons?: ReadonlyMap<string, string>,
): readonly RoutineDeclaration[] {
  const bindings = new Map<string, string>();
  for (const item of [...plan.functions, ...plan.views]) {
    bindings.set(identityKey(item.object.identity), item.binding);
  }
  const bound = (keys: readonly string[]): string[] =>
    keys.flatMap((key) => bindings.get(key) ?? []);
  const functions = plan.functions.map((item): RoutineDeclaration => {
    const calls = bound(item.calls);
    return {
      key: identityKey(item.object.identity),
      kind: "function",
      binding: item.binding,
      refs: [...new Set([...item.tables.map((ref) => ref.binding), ...calls])],
      render(named) {
        const comment = commentFor(verdicts.get(identityKey(item.object.identity)), "function");
        const text = `${comment}\n${functionSource(item, calls, plan.types, named)}`;
        const handle = text.includes("(b: ProcedureBodyHandle)")
          ? ['import type { ProcedureBodyHandle } from "okmodel/fn";']
          : [];
        return { text, imports: [...functionImports(item.object), ...handle], routine: true };
      },
    };
  });
  const views = plan.views.map((item): RoutineDeclaration => {
    const calls = bound(item.calls);
    const global = unscoped(item.object, tenantKey, viewReasons);
    const call = item.object.kind === "materializedView" ? "materializedView" : "view";
    return {
      key: identityKey(item.object.identity),
      kind: "view",
      binding: item.binding,
      refs: [...new Set([...item.tables, ...calls])],
      render(named) {
        const comment = commentFor(
          verdicts.get(identityKey(item.object.identity)),
          item.object.kind === "materializedView" ? "materializedView" : "view",
        );
        const query = write(item.object, new Set(calls.filter((name) => named(name) === "now")));
        return {
          text: `${comment}\n${viewSource(item, plan.types, query, global)}`,
          imports: [`import { ${call} } from "okmodel/view";`],
          routine: true,
        };
      },
    };
  });
  return [...functions, ...views];
}

/** The `okmodel/fn` names one function declaration uses. */
function functionImports(object: FunctionObject): readonly string[] {
  const { returns, arguments: args } = object.definition;
  const names = ["fn"];
  if (returns === "void" || args.some((argument) => argument.type === "void")) {
    names.push("voidType");
  }
  if (returns === "trigger") names.push("triggerType");
  if (returns === "event_trigger") names.push("eventTriggerType");
  return [`import { ${names.join(", ")} } from "okmodel/fn";`];
}

/**
 * The declarations of a plan's triggers, which come after every function.
 *
 * @param plan - Routines to write
 * @param verdicts - Scratch results, keyed by {@link identityKey}
 * @returns The sources, and the imports they need
 */
export function triggerDeclarations(
  plan: RoutinePlan,
  verdicts: ReadonlyMap<string, RoutineVerdict>,
): readonly RenderedDeclaration[] {
  const tables = plan.triggers.map((item) => ({
    text: `${commentFor(verdicts.get(identityKey(item.object.identity)), "trigger")}\n${triggerSource(item)}`,
    imports: ['import { trigger } from "okmodel/fn";'],
  }));
  const events = plan.events.map((item) => ({
    text: `${commentFor(verdicts.get(identityKey(item.object.identity)), "trigger")}\n${eventSource(item)}`,
    imports: [
      'import { trigger } from "okmodel/fn";',
      item.object.definition.enabled === "origin"
        ? 'import "okmodel/event";'
        : 'import { Enabled } from "okmodel/event";',
    ],
  }));
  return [...tables, ...events];
}

/**
 * Verdicts for a plan when the scratch schema was not created.
 *
 * Nothing is verified. A plpgsql function stays candidate-only. A SQL
 * function, a view, and a trigger are unverified.
 *
 * @param plan - Routines that would have been replayed
 * @param detail - Why the scratch schema was not created
 * @returns One verdict per planned routine
 */
export function verdictsWithoutScratch(
  plan: RoutinePlan,
  detail: string,
): readonly RoutineVerdict[] {
  const verdicts: RoutineVerdict[] = [];
  for (const item of plan.functions) {
    const plpgsql = item.object.definition.language === "plpgsql";
    verdicts.push({
      key: identityKey(item.object.identity),
      kind: "function",
      label: functionLabel(item.object),
      status: plpgsql ? "candidate-only" : "unverified",
      detail,
    });
  }
  for (const item of plan.triggers) {
    verdicts.push({
      key: identityKey(item.object.identity),
      kind: "trigger",
      label: `${item.object.identity.parent.name}.${item.object.identity.name}`,
      status: "unverified",
      detail,
    });
  }
  for (const item of plan.views) {
    verdicts.push({
      key: identityKey(item.object.identity),
      kind: item.object.kind,
      label: item.object.identity.name,
      status: "unverified",
      detail,
    });
  }
  return verdicts;
}

/**
 * Tables and views named in `body`.
 *
 * Unquoted names fold to lower case. A quoted name matches the stored spelling.
 *
 * @param body - Function body or view query
 * @param tables - Pulled tables
 * @param views - Pulled views and materialized views
 * @returns Matches, tables by SQL name and views as identities
 */
function matchNames(
  body: string,
  tables: ReadonlyMap<string, ObjectIdentity>,
  views: ReadonlyMap<string, ViewObject | MaterializedViewObject>,
): { readonly tables: readonly string[]; readonly views: readonly ObjectIdentity[] } {
  const tableHits = new Set<string>();
  const viewHits = new Map<string, ObjectIdentity>();
  for (const name of sqlIdentifiers(body)) {
    if (name.quoted) {
      if (tables.has(name.text)) tableHits.add(name.text);
      const view = views.get(name.text);
      if (view !== undefined) viewHits.set(identityKey(view.identity), view.identity);
      continue;
    }
    const folded = name.text.toLowerCase();
    for (const table of tables.keys()) {
      if (table.toLowerCase() === folded) tableHits.add(table);
    }
    for (const [viewName, view] of views) {
      if (viewName.toLowerCase() === folded)
        viewHits.set(identityKey(view.identity), view.identity);
    }
  }
  return { tables: [...tableHits].sort(compare), views: [...viewHits.values()] };
}

function tableRefOf(
  target: ObjectIdentity,
  tableExports: ReadonlyMap<string, string>,
): TableRef | undefined {
  if (target.kind === "table") {
    const binding = tableExports.get(target.name);
    return binding === undefined ? undefined : { binding };
  }
  if (target.kind === "column") {
    const binding = tableExports.get(target.parent.name);
    return binding === undefined ? undefined : { binding, column: target.name };
  }
  return undefined;
}

function functionSource(
  item: PlannedFunction,
  calls: readonly string[],
  types: PulledTypes,
  named: (binding: string) => "now" | "later" | "never",
): string {
  const now = [
    ...item.tables
      .filter((ref) => named(ref.binding) === "now")
      .map((ref) =>
        ref.column === undefined
          ? ref.binding
          : `{ table: ${ref.binding}, column: ${JSON.stringify(ref.column)} }`,
      ),
    ...calls.filter((binding) => named(binding) === "now"),
  ];
  // A table declared below this one, because it calls it: the callback runs once both exist.
  const later = [...new Set(item.tables.map((ref) => ref.binding))].filter(
    (binding) => named(binding) === "later",
  );
  const definition = item.object.definition;
  const procedure = definition.routine === "procedure";
  const fields = [
    procedure ? `kind: "procedure"` : "",
    definition.arguments.length > 0
      ? `arguments: [${definition.arguments
          .map((argument) => {
            const mode =
              argument.mode !== undefined && argument.mode !== "in"
                ? `, mode: ${JSON.stringify(argument.mode)}`
                : "";
            const printed =
              argument.default === undefined ? undefined : defaultValue(argument.default);
            const fallback = printed === undefined ? "" : `, default: ${printed}`;
            return `{ name: ${JSON.stringify(argument.name)}, type: ${routineTypeExpr(argument.type, types)}${mode}${fallback} }`;
          })
          .join(", ")}]`
      : "",
    procedure ? "" : `returns: ${routineTypeExpr(definition.returns, types)}`,
    `language: ${JSON.stringify(definition.language)}`,
    // A routine pulled from another selected schema keeps its install schema.
    routineSchema(item.object.identity.namespace, "public") === "public"
      ? ""
      : `namespace: ${JSON.stringify(routineSchema(item.object.identity.namespace, "public"))}`,
    !procedure && definition.volatility !== "volatile"
      ? `volatility: ${JSON.stringify(definition.volatility)}`
      : "",
    definition.parallel !== undefined ? `parallel: ${JSON.stringify(definition.parallel)}` : "",
    definition.security === "definer" ? `security: "definer"` : "",
    definition.searchPath !== undefined
      ? `searchPath: ${JSON.stringify(definition.searchPath)}`
      : "",
    later.length === 0
      ? `body: ${sqlTemplate(definition.body)}`
      : `body: (b: ProcedureBodyHandle) => {\n    ${later.map((binding) => `b.reads(${binding});`).join("\n    ")}\n    return b.${sqlTemplate(definition.body)};\n  }`,
    definition.commits === true ? "commits: true" : "",
    definition.raises !== undefined
      ? `raises: { ${definition.raises.map((item) => `${item.name}: ${JSON.stringify(item.code)}`).join(", ")} }`
      : "",
    now.length > 0 || (definition.language === "plpgsql" && !definition.atomic)
      ? `dependsOn: [${now.join(", ")}]`
      : "",
    commentField(item.object.comment),
  ].filter((field) => field.length > 0);
  return `const ${item.binding} = fn(${JSON.stringify(item.object.identity.name)}, {\n  ${fields.join(",\n  ")},\n});`;
}

function defaultValue(sql: string): string | undefined {
  if (/^-?\d+(\.\d+)?$/.test(sql)) return sql;
  if (sql === "true" || sql === "false" || sql === "null") return sql;
  if (sql.startsWith("'") && sql.endsWith("'")) {
    return JSON.stringify(sql.slice(1, -1).replaceAll("''", "'"));
  }
  return undefined;
}

function routineTypeExpr(dataType: string, types: PulledTypes): string {
  if (dataType === "void") return "voidType";
  if (dataType === "trigger") return "triggerType";
  if (dataType === "event_trigger") return "eventTriggerType";
  if (dataType === "integer" || dataType === "int4") return "t.integer()";
  if (dataType === "bigint" || dataType === "int8") return "t.bigint()";
  if (dataType === "text") return "t.text()";
  if (dataType === "boolean" || dataType === "bool") return "t.boolean()";
  if (dataType === "uuid") return "t.uuid()";
  return typeExpr(dataType, types);
}

function triggerSource(item: PlannedTrigger): string {
  const definition = item.object.definition;
  const fields = [
    `on: ${item.on}`,
    `timing: ${JSON.stringify(definition.timing)}`,
    `events: [${definition.events.map((event) => JSON.stringify(event)).join(", ")}]`,
    `level: ${JSON.stringify(definition.level)}`,
    definition.updateOf !== undefined
      ? `updateOf: [${definition.updateOf.map((column) => JSON.stringify(column)).join(", ")}]`
      : "",
    definition.when !== undefined ? `when: ${sqlTemplate(definition.when)}` : "",
    definition.referencing !== undefined
      ? `referencing: ${JSON.stringify(definition.referencing)}`
      : "",
    `calls: ${item.calls}`,
    commentField(item.object.comment),
  ].filter((field) => field.length > 0);
  return `const ${item.binding} = trigger(${JSON.stringify(item.object.identity.name)}, {\n  ${fields.join(",\n  ")},\n});`;
}

/** The `comment` option, or nothing when the object has no comment. */
function commentField(comment: string | undefined): string {
  return comment === undefined ? "" : `comment: ${JSON.stringify(comment)}`;
}

function eventSource(item: PlannedEvent): string {
  const definition = item.object.definition;
  const fields = [
    `kind: "event"`,
    `event: ${JSON.stringify(definition.event)}`,
    definition.tags !== undefined
      ? `tags: [${definition.tags.map((tag) => JSON.stringify(tag)).join(", ")}]`
      : "",
    definition.enabled !== "origin" ? `enabled: ${enabledSource(definition.enabled)}` : "",
    `calls: ${item.calls}`,
    commentField(item.object.comment),
  ].filter((field) => field.length > 0);
  return `const ${item.binding} = trigger(${JSON.stringify(item.object.identity.name)}, {\n  ${fields.join(",\n  ")},\n});`;
}

function enabledSource(enabled: "disabled" | "replica" | "always"): string {
  if (enabled === "disabled") return "Enabled.off";
  if (enabled === "replica") return "Enabled.replica";
  return "Enabled.always";
}

/**
 * The `security` and `barrier` fields that declare one view's two options.
 *
 * An invoker view has no barrier unless `barrier: true`. A definer view has the barrier unless
 * `barrier: false`, and a definer view without it is a view created with no options.
 */
function viewSecurityFields(object: ViewObject): readonly string[] {
  const barrier = object.definition.securityBarrier === true;
  if (object.definition.securityInvoker === true) return barrier ? ["barrier: true"] : [];
  return barrier
    ? [`security: { definer: "pulled from a security definer view" }`]
    : [`security: { definer: "created without security options" }`, "barrier: false"];
}

/** What a pulled view says when it cannot be filtered by the tenant. */
const UNSCOPED_VIEW = "pulled: the view does not expose the tenant key";

/**
 * The reason a pulled view gives `global()`, or `undefined` when it is written scoped.
 *
 * A recorded reason is the view's own. Without one, a view with no column for the first tenant
 * key, which is what `schema()` filters by, says pull could not scope it.
 */
function unscoped(
  object: PlannedView["object"],
  key: string | undefined,
  reasons: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (key === undefined) return undefined;
  const recorded = reasons?.get(object.identity.name);
  if (recorded !== undefined) return recorded;
  return object.definition.columns.some((column) => column.name === key)
    ? undefined
    : UNSCOPED_VIEW;
}

function viewSource(
  item: PlannedView,
  types: PulledTypes,
  written: string,
  global: string | undefined,
): string {
  const definition = item.object.definition;
  const security =
    item.object.kind === "view"
      ? [
          ...viewSecurityFields(item.object),
          item.object.definition.checkOption !== undefined
            ? `checkOption: ${JSON.stringify(item.object.definition.checkOption)}`
            : "",
        ]
      : [];
  const columns = definition.columns
    .map(
      (column) =>
        `{ name: ${JSON.stringify(column.name)}, type: ${typeExpr(column.dataType, types)}.nullable() }`,
    )
    .join(", ");
  const query = `q.sql({\n    columns: [${columns}],\n    query: ${written},\n  })`;
  const columnComments = definition.columns.filter((column) => column.comment !== undefined);
  const fields = [
    `tables: [${item.tables.join(", ")}]`,
    global === undefined ? "" : `tenancy: global(${JSON.stringify(global)})`,
    ...security,
    commentField(item.object.comment),
    columnComments.length === 0
      ? ""
      : `comments: { ${columnComments.map((column) => `${JSON.stringify(column.name)}: ${JSON.stringify(column.comment)}`).join(", ")} }`,
    indexFields(item),
  ];
  const options = fields.filter((field) => field.length > 0).join(",\n  ");
  const call = item.object.kind === "materializedView" ? "materializedView" : "view";
  return [
    "// PostgreSQL does not store view nullability. Every column is .nullable().",
    `const ${item.binding} = ${call}(${JSON.stringify(item.object.identity.name)}, {\n  ${options},\n}, (q) => ${query});`,
  ].join("\n");
}

function indexFields(item: PlannedView): string {
  if (item.object.kind !== "materializedView" || item.indexes.length === 0) return "";
  const indexes = item.indexes
    .map((index) => {
      const columns = index.definition.columns.map((column) => columnHandle(column)).join(", ");
      const unique = index.definition.unique ? ".unique()" : "";
      const named = `.name(${JSON.stringify(index.identity.name)})`;
      return `index(${columns})${unique}${named}`;
    })
    .join(", ");
  return `indexes: (columns) => [${indexes}]`;
}

function columnHandle(name: string): string {
  const field = viewColumnField(name);
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field)) return `columns.${field}`;
  return `columns[${JSON.stringify(field)}]`;
}

/**
 * A `t` builder for a `format_type` string.
 *
 * Unknown types stay `t.text()`. The column is still `.nullable()`, and the
 * name in the source is the database's.
 *
 * @param dataType - Catalog type text
 * @returns A `t` call, without `.nullable()`
 */
/**
 * The builder a view column or a routine type is written with.
 *
 * It is the table-column mapping, so a range, a multirange, a varchar, an interval,
 * and an array keep their type. A type with no builder is `t.custom` with its SQL
 * type, never `t.text()`: `okm check` compares the declared type with the database.
 *
 * @param dataType - Type text from the catalog
 * @param types - The types the catalog declares
 * @returns Builder source
 */
function typeExpr(dataType: string, types: PulledTypes): string {
  return (
    builderFor(dataType) ??
    rangeExpr(dataType, types) ??
    `t.custom({ sqlType: ${JSON.stringify(dataType)}, encode: (value) => String(value), decode: (wire) => wire })`
  );
}

function commentFor(verdict: RoutineVerdict | undefined, kind: RoutineVerdict["kind"]): string {
  const status = verdict?.status ?? (kind === "function" ? "candidate-only" : "unverified");
  if (status === "verified" && kind === "function") {
    return "// verified: scratch replay created this function with check_function_bodies on.";
  }
  if (status === "verified" && kind === "trigger") {
    return "// verified: scratch replay created this trigger.";
  }
  if (status === "verified") {
    return "// verified: scratch replay created this view.";
  }
  if (status === "candidate-only") {
    return "// candidate-only: a plpgsql body is not proved by creation. dependsOn is a lexical match.";
  }
  if (kind === "function") return "// unverified: scratch replay did not create this function.";
  if (kind === "trigger") return "// unverified: scratch replay did not create this trigger.";
  return "// unverified: scratch replay did not create this view.";
}

function functionLabel(object: FunctionObject): string {
  return `${object.identity.name}(${object.identity.argTypes.join(", ")})`;
}

function skip(object: CatalogObject, label: string, reason: string, sql: string): RoutineSkip {
  return { key: identityKey(object.identity), kind: object.kind, label, reason, sql };
}

function freshBinding(sql: string, used: Set<string>): string {
  const base = avoidImportBinding(bindingIdent(sql));
  let name = base;
  let salt = 2;
  while (used.has(name)) {
    name = `${base}_${String(salt)}`;
    salt += 1;
  }
  used.add(name);
  return name;
}

/**
 * Bindings that pulled files import from okmodel.
 *
 * A table, column, or routine with one of these names is written as
 * `${name}Name`. The import stays, so `export const t = table(...)` cannot
 * shadow `t` and throw before initialization.
 */
const PULL_IMPORTS = new Set([
  "columns",
  "extension",
  "fn",
  "index",
  "materializedView",
  "schema",
  "sql",
  "t",
  "table",
  "trigger",
  "view",
]);

export function avoidImportBinding(name: string): string {
  return PULL_IMPORTS.has(name) ? `${name}Name` : name;
}

function bindingIdent(sql: string): string {
  let out = "";
  for (const char of sql) {
    const ok =
      (char >= "A" && char <= "Z") ||
      (char >= "a" && char <= "z") ||
      (char >= "0" && char <= "9") ||
      char === "_";
    out += ok ? char : "_";
  }
  if (out.length === 0) out = "routine";
  const first = out[0] ?? "";
  if (first >= "0" && first <= "9") out = `r_${out}`;
  if (BINDING_RESERVED.has(out)) out = `${out}Name`;
  return out;
}

const BINDING_RESERVED = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
