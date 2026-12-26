/**
 * Postgres DDL for a catalog.
 *
 * Planning and scratch comparison both render through here, so a statement
 * has one spelling.
 */

import { isWatchFunctionName } from "./watch-path.js";
import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import { isGeneratedPolicy, SESSION_PROVENANCE } from "../../contracts/catalog/policy.js";
import { fitIdentifier, printedIdentifier } from "../../contracts/catalog/identifier.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { creationOrder } from "../../contracts/catalog/document.js";
import {
  identitySequence,
  ownedByView,
  uniqueBeforeForeignKey,
} from "../../contracts/catalog/plan-order.js";
import { createSearchLanguageSql } from "./search-ddl.js";
import { refusePartitionedStorage, storageWithClause, unloggedPrefix } from "./storage.js";

export { identitySequence, ownedByView, uniqueBeforeForeignKey };
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  EventTriggerObject,
  FunctionObject,
  SearchLanguageObject,
  IndexElement,
  IndexObject,
  MaterializedViewObject,
  PolicyObject,
  SequenceObject,
  TableObject,
  TablePartition,
  TriggerObject,
  TypeObject,
  ViewObject,
} from "../../contracts/catalog/types.js";
import { quoteIdent, quoteLiteral } from "./quote.js";
import type { TypeHome } from "../ddl.js";
import { castsInHome, typeHome, typeInHome } from "./type-home.js";

/** A type home that names no type: a column is then read from its own edges. */
function unnamed(schema: string): TypeHome {
  return { schema, names: new Set() };
}

const ARRAY_TAIL = /(?:\[\])+$/;

/**
 * Spells a column or domain type the statement can run.
 *
 * A name the catalog owns as a type object (an enum or a domain) goes through
 * {@link printedIdentifier}, so a mixed-case name, a space, a quote, or SQL text
 * in it stays one quoted name. With `schema` the name is always
 * schema-qualified, so no `search_path` decides which type it is. Any other
 * spelling is the stored builder type and is returned as written.
 *
 * @param dataType - Stored type, with a `[]` tail for an array
 * @param owns - Whether a name is a type the catalog owns
 * @param schema - Schema the type is in, or `undefined` for a bare name
 * @returns The type as SQL
 */
export function typeRef(
  dataType: string,
  owns: (name: string) => boolean,
  schema?: string,
): string {
  const tail = ARRAY_TAIL.exec(dataType)?.[0] ?? "";
  const scalar = dataType.slice(0, dataType.length - tail.length);
  if (!owns(scalar)) return dataType;
  if (schema === undefined) return `${printedIdentifier(scalar)}${tail}`;
  return `${qualify(schema, scalar)}${tail}`;
}

/**
 * The type of one column as SQL.
 *
 * @param column - Column whose edges name the managed type it uses
 * @param types - Where the types are. The table may be in another schema
 * @returns The type, with its schema when it is managed
 */
export function columnType(column: ColumnObject, types: TypeHome): string {
  const managed = column.dependencies.some((edge) => edge.target.kind === "type");
  return typeRef(
    column.definition.dataType,
    // A multirange column's edge names its range, so the name comes from the type home.
    (name) =>
      managed &&
      (types.names.has(name) ||
        column.dependencies.some(
          (edge) => edge.target.kind === "type" && edge.target.name === name,
        )),
    types.schema,
  );
}

/**
 * Renders a catalog as create statements in dependency order.
 *
 * Columns and primary keys are folded into `CREATE TABLE`. An identity
 * sequence is created by the column, not as its own statement.
 *
 * @param source - Catalog to apply
 * @param schema - Concrete schema name
 * @returns SQL statements
 */
export function renderCatalog(source: Catalog, schema: string): readonly string[] {
  const folded = foldedKeys(source);
  const types = typeHome([source], schema);
  const statements: string[] = [];
  const ordered = creationOrder(source);
  const created = uniqueBeforeForeignKey(ordered);
  const early = searchLanguageStatements(ordered, schema, types);
  statements.push(...early);
  for (const object of ordered) {
    if (object.kind !== "type" || object.owner === "ignored") continue;
    const sql = createObjectSql(object, schema, schema, types);
    if (sql !== undefined) statements.push(sql);
  }
  for (const object of created) {
    if (
      (early.length > 0 && (object.kind === "extension" || object.kind === "searchLanguage")) ||
      object.kind === "type" ||
      object.kind === "function" ||
      object.kind === "trigger" ||
      object.kind === "eventTrigger" ||
      object.kind === "view" ||
      object.kind === "materializedView" ||
      object.kind === "policy" ||
      ownedByView(object)
    ) {
      continue;
    }
    if (object.owner === "ignored") continue;
    const key = identityKey(object.identity);
    if (object.kind === "table") {
      statements.push(createTableSql(object, source, schema, types));
      continue;
    }
    if (folded.has(key)) continue;
    const sql = createObjectSql(object, schema, schema, types);
    if (sql !== undefined) statements.push(sql);
  }
  // A policy may call a function or read a view, so the policies come after both.
  for (const kind of ["function", "trigger", "eventTrigger", "view", "materializedView"] as const) {
    for (const object of ordered) {
      if (object.kind !== kind || object.owner === "ignored") continue;
      const sql = createObjectSql(object, schema, schema, types);
      if (sql !== undefined) statements.push(sql);
    }
  }
  for (const object of created) {
    if (object.kind !== "policy" || object.owner === "ignored") continue;
    for (const step of policyCreatePlan(object, schema)) statements.push(step.sql);
  }
  const covered = new Set(
    ordered.filter(createsRowSecurity).map((object) => object.identity.parent.name),
  );
  for (const table of rlsTables(ordered)) {
    if (covered.has(table)) continue;
    const planned = rlsTogglePlan(table, schema, OFF, rlsStateOf(ordered, table));
    for (const step of planned) statements.push(step.sql);
  }
  for (const object of ordered) {
    if (!ownedByView(object) || object.owner === "ignored") continue;
    const sql = createObjectSql(object, schema, schema, types);
    if (sql !== undefined) statements.push(sql);
  }
  return statements.map((sql) => castsInHome(sql, types));
}

/**
 * Text search configurations, which come before the types and the tables that read them, after
 * the extensions whose dictionaries they may map to. Empty for a catalog without one.
 */
function searchLanguageStatements(
  ordered: readonly CatalogObject[],
  schema: string,
  types: TypeHome,
): readonly string[] {
  const languages = ordered.filter(
    (object) => object.kind === "searchLanguage" && object.owner !== "ignored",
  ) as SearchLanguageObject[];
  if (languages.length === 0) return [];
  const extensions = ordered.flatMap((object) => {
    if (object.kind !== "extension" || object.owner === "ignored") return [];
    const sql = createObjectSql(object, schema, schema, types);
    return sql === undefined ? [] : [sql];
  });
  return [...extensions, ...languages.flatMap((one) => createSearchLanguageSql(one, schema))];
}

/**
 * SQL that drops one object.
 *
 * A column or constraint drop is an `ALTER TABLE`. Dropping a table does not
 * use `CASCADE`.
 *
 * @param object - Object to drop
 * @param schema - Concrete schema name
 * @returns The statement, or `undefined` when the object is not dropped alone
 */
export function dropObjectSql(
  object: CatalogObject,
  schema: string,
  types: TypeHome = unnamed(schema),
): string | undefined {
  if (object.owner === "ignored") return undefined;
  switch (object.kind) {
    case "table":
      return `drop table ${qualify(schema, object.identity.name)}`;
    case "column":
      return `alter table ${qualify(schema, object.identity.parent.name)} drop column ${quoteIdent(object.identity.name)}`;
    case "index":
      return `drop index ${qualify(schema, object.identity.name)}`;
    case "constraint":
      return `alter table ${qualify(schema, object.identity.parent.name)} drop constraint ${quoteIdent(object.identity.name)}`;
    case "sequence":
      return `drop sequence ${qualify(schema, object.identity.name)}`;
    case "type":
      return `drop type ${qualify(schema, object.identity.name)}`;
    case "searchLanguage":
      return `drop text search configuration ${qualify(schema, object.identity.name)}`;
    case "extension":
      return `drop extension ${quoteIdent(object.identity.name)}`;
    case "function":
      return `drop ${object.definition.routine === "procedure" ? "procedure" : "function"} ${qualify(schema, object.identity.name)}(${signature(object.identity.argTypes, types)})`;
    case "trigger":
      return `drop trigger ${quoteIdent(object.identity.name)} on ${qualify(schema, object.identity.parent.name)}`;
    case "eventTrigger":
      return `drop event trigger ${quoteIdent(object.identity.name)}`;
    case "view":
      return `drop view ${qualify(schema, object.identity.name)}`;
    case "materializedView":
      return `drop materialized view ${qualify(schema, object.identity.name)}`;
    default:
      return undefined;
  }
}

/**
 * SQL that creates one object that is not folded into a new table.
 *
 * @param object - Object to create
 * @param schema - Concrete schema name. For a trigger, the schema of its table
 * @param functionSchema - Schema of the function a trigger calls. A caller that renders
 *   everything into one schema leaves it out
 * @returns The statement
 */
export function createObjectSql(
  object: CatalogObject,
  schema: string,
  functionSchema = schema,
  types: TypeHome = unnamed(schema),
): string | undefined {
  switch (object.kind) {
    case "column":
      return `alter table ${qualify(schema, object.identity.parent.name)} add column ${columnSql(object, types)}`;
    case "index":
      return createIndexSql(object, schema);
    case "constraint":
      return `alter table ${qualify(schema, object.identity.parent.name)} add constraint ${quoteIdent(object.identity.name)} ${constraintBody(object, schema)}`;
    case "sequence":
      return createSequenceSql(object, schema);
    case "type":
      return createTypeSql(object, schema, types);
    case "extension":
      return createExtensionSql(object);
    case "function":
      return functionSql(object, schema, false, types);
    case "trigger":
      return triggerSql(object, schema, functionSchema, types);
    case "eventTrigger":
      return eventTriggerSql(object);
    case "view":
      return viewSql(object, schema, false);
    case "materializedView":
      return materializedViewSql(object, schema);
    case "table":
      return undefined;
    default:
      return undefined;
  }
}

/**
 * `CREATE` or `CREATE OR REPLACE` for one function.
 *
 * A compatible signature change uses replace. The body is the stored source,
 * or the `BEGIN ATOMIC` block when the function is atomic.
 *
 * @param object - Function to render
 * @param schema - Concrete schema name
 * @param replace - `CREATE OR REPLACE` when true
 * @returns The statement
 */
export function functionSql(
  object: FunctionObject,
  schema: string,
  replace: boolean,
  types: TypeHome = unnamed(schema),
): string {
  const definition = object.definition;
  const procedure = definition.routine === "procedure";
  const args = definition.arguments
    .map((argument) => {
      const mode = argument.mode === undefined || argument.mode === "in" ? "" : ` ${argument.mode}`;
      const fallback = argument.default === undefined ? "" : ` default ${argument.default}`;
      return `${quoteIdent(argument.name)}${mode} ${typeInHome(argument.type, types)}${fallback}`;
    })
    .join(", ");
  const word = procedure ? "procedure" : "function";
  const head = `${replace ? "create or replace" : "create"} ${word} ${qualify(schema, object.identity.name)}(${args})`;
  const security = ` security ${definition.security}`;
  const path =
    definition.searchPath === undefined ? "" : ` set search_path to ${definition.searchPath}`;
  const parallel = definition.parallel === undefined ? "" : ` parallel ${definition.parallel}`;
  const tail = procedure
    ? `language ${definition.language}${security}${path}`
    : `returns ${typeInHome(definition.returns, types)} language ${definition.language} ${definition.volatility}${parallel}${security}${path}`;
  if (definition.atomic) return `${head} ${tail} ${definition.body}`;
  // A watch function names its tables in its own schema, whichever schema the plan creates it in.
  const body = isWatchFunctionName(object.identity.name)
    ? definition.body.replaceAll('"public".', `${quoteIdent(schema)}.`)
    : definition.body;
  return `${head} ${tail} as ${dollarQuote(body)}`;
}

/**
 * The argument types of a routine, as a statement that names the routine writes them.
 *
 * @param argTypes - Types from the routine's identity
 * @param types - Where the managed types are
 */
export function signature(argTypes: readonly string[], types: TypeHome): string {
  return argTypes.map((type) => typeInHome(type, types)).join(", ");
}

/**
 * `REVOKE EXECUTE ... FROM PUBLIC` for a security definer routine.
 *
 * Procedures and functions both get it. Absent when the routine is invoker.
 *
 * @param object - Routine being created or replaced
 * @param schema - Concrete schema name
 * @returns The revoke, or `undefined` for an invoker
 */
export function definerRevokeSql(
  object: FunctionObject,
  schema: string,
  types: TypeHome = unnamed(schema),
): string | undefined {
  if (object.definition.security !== "definer") return undefined;
  // The verifier of a signed session context is called by the application role, through getters it
  // runs as itself. It answers only a context whose signature it checked, so PUBLIC may run it. What it
  // protects is the key table, which nobody but its owner can read.
  if (object.provenance.name === SESSION_PROVENANCE) return undefined;
  const word = object.definition.routine === "procedure" ? "procedure" : "function";
  return `revoke execute on ${word} ${qualify(schema, object.identity.name)}(${signature(object.identity.argTypes, types)}) from public`;
}

/**
 * `CREATE` or `CREATE OR REPLACE` for one view.
 *
 * Appending columns is replace. The query is the stored text.
 *
 * @param object - View to render
 * @param schema - Concrete schema name
 * @param replace - `CREATE OR REPLACE` when true
 * @returns The statement
 */
export function viewSql(object: ViewObject, schema: string, replace: boolean): string {
  const verb = replace ? "create or replace view" : "create view";
  const options: string[] = [];
  if (object.definition.securityInvoker === true) options.push("security_invoker = true");
  if (object.definition.securityBarrier === true) options.push("security_barrier = true");
  const withOptions = options.length > 0 ? ` with (${options.join(", ")})` : "";
  const check = object.definition.checkOption;
  const tail =
    check === "local"
      ? " with local check option"
      : check === "cascaded"
        ? " with cascaded check option"
        : "";
  return `${verb} ${qualify(schema, object.identity.name)}${withOptions} as ${object.definition.query}${tail}`;
}

/** One policy statement and the planner kind that classifies it. */
export type PolicyPlanStep = {
  readonly sql: string;
  readonly kind:
    | "enable-rls"
    | "create-policy"
    | "alter-policy"
    | "policy-public"
    | "drop-policy"
    | "disable-rls";
};

/** Whether row security is enabled and forced on a table. */
export type RlsState = {
  readonly enable: boolean;
  readonly force: boolean;
};

/**
 * `ENABLE`, `FORCE`, and `CREATE POLICY` for one policy.
 *
 * The `all` command policy also enables and forces row-level security.
 * The `select` policy is the unscoped read. Names are the stored identity.
 *
 * @param object - Policy to create
 * @param schema - Concrete schema name
 * @returns Statements in apply order
 */
export function policyCreatePlan(object: PolicyObject, schema: string): readonly PolicyPlanStep[] {
  if (!isGeneratedPolicy(object)) {
    return [
      {
        sql: policySql(object, schema, "create"),
        kind:
          roleClause(object.definition.roles) === " to public" ? "policy-public" : "create-policy",
      },
    ];
  }
  const table = qualify(schema, object.identity.parent.name);
  const name = quoteIdent(object.identity.name);
  const command = object.definition.command === "all" ? "all" : "select";
  // `using` and `with check` need their own parentheses. A bare subquery, as the server prints a
  // `(select …)` policy, has only the one pair that makes it an expression.
  const bare = object.definition.expression;
  const written = bare.startsWith("( SELECT") ? `(${bare})` : bare;
  const check = object.definition.command === "all" ? ` with check ${written}` : "";
  const create: PolicyPlanStep = {
    sql: `create policy ${name} on ${table} as permissive for ${command} using ${written}${check}`,
    kind: "create-policy",
  };
  if (object.definition.command !== "all") return [create];
  return [
    {
      sql: `alter table ${table} enable row level security`,
      kind: "enable-rls",
    },
    {
      sql: `alter table ${table} force row level security`,
      kind: "enable-rls",
    },
    create,
  ];
}

/**
 * `ALTER POLICY` for `TO`, `USING`, and `WITH CHECK`.
 *
 * `AS` and `FOR` are not altered here. Those drop and create the policy.
 *
 * @param object - Policy after the change
 * @param schema - Concrete schema name
 * @param toOnly - Name `TO` alone. `ALTER POLICY` keeps the clauses it does not name
 * @returns The alter statement
 */
export function policyAlterPlan(
  object: PolicyObject,
  schema: string,
  toOnly?: true,
): readonly PolicyPlanStep[] {
  const roles = roleClause(object.definition.roles);
  return [
    {
      sql: toOnly
        ? `alter policy ${quoteIdent(object.identity.name)} on ${qualify(schema, object.identity.parent.name)}${roles}`
        : policySql(object, schema, "alter"),
      kind: roles === " to public" ? "policy-public" : "alter-policy",
    },
  ];
}

const OFF: RlsState = { enable: false, force: false };

/**
 * Whether creating this policy also enables and forces row security.
 *
 * A generated tenancy policy for `all` does, in its own SQL. The toggle plan
 * skips the table it sits on.
 *
 * @param object - Any catalog object
 * @returns True for a generated `all` policy that forces row security
 */
export function createsRowSecurity(object: CatalogObject): object is PolicyObject {
  return (
    object.kind === "policy" &&
    isGeneratedPolicy(object) &&
    object.definition.command === "all" &&
    object.definition.force === true
  );
}

/**
 * The tables whose row-security state a catalog declares.
 *
 * That is every table with a policy and every table with a stored `rowSecurity`.
 * An external or ignored object is not the catalog's to toggle.
 *
 * @param objects - Catalog objects
 * @returns SQL table names, in catalog order
 */
export function rlsTables(objects: readonly CatalogObject[]): ReadonlySet<string> {
  const tables = new Set<string>();
  for (const object of objects) {
    if (handsOff(object)) continue;
    if (object.kind === "policy") tables.add(object.identity.parent.name);
    if (object.kind === "table" && object.definition.rowSecurity !== undefined) {
      tables.add(object.identity.name);
    }
  }
  return tables;
}

/**
 * The row-security state a catalog declares for one table.
 *
 * Policies decide it: enabled unless every policy is disabled, forced when
 * any policy is. A table with no policy uses its stored `rowSecurity`.
 *
 * @param objects - Catalog objects
 * @param table - SQL table name
 * @returns Enable and force
 */
export function rlsStateOf(objects: readonly CatalogObject[], table: string): RlsState {
  let enable = false;
  let force = false;
  let policies = 0;
  for (const object of objects) {
    if (object.kind !== "policy" || handsOff(object) || object.identity.parent.name !== table) {
      continue;
    }
    policies += 1;
    if (object.definition.disabled !== true) enable = true;
    if (object.definition.force) force = true;
  }
  if (policies > 0) return { enable, force };
  for (const object of objects) {
    if (
      object.kind === "table" &&
      object.identity.name === table &&
      object.definition.rowSecurity
    ) {
      return object.definition.rowSecurity;
    }
  }
  return OFF;
}

function handsOff(object: CatalogObject): boolean {
  return object.owner === "external" || object.owner === "ignored";
}

/**
 * Enable, force, disable, and no-force statements for one table.
 *
 * Tightening is enable then force. Lowering is no-force then disable.
 * A legacy `all` policy that already emits those statements is not passed here.
 *
 * @param table - SQL table name
 * @param schema - Concrete schema name
 * @param before - State in the previous catalog
 * @param after - State in the next catalog
 * @returns Statements in apply order
 */
export function rlsTogglePlan(
  table: string,
  schema: string,
  before: RlsState,
  after: RlsState,
): readonly PolicyPlanStep[] {
  const name = qualify(schema, table);
  const steps: PolicyPlanStep[] = [];
  if (!before.enable && after.enable) {
    steps.push({
      sql: `alter table ${name} enable row level security`,
      kind: "enable-rls",
    });
  }
  if (!before.force && after.force) {
    steps.push({
      sql: `alter table ${name} force row level security`,
      kind: "enable-rls",
    });
  }
  if (before.force && !after.force) {
    steps.push({
      sql: `alter table ${name} no force row level security`,
      kind: "disable-rls",
    });
  }
  if (before.enable && !after.enable) {
    steps.push({
      sql: `alter table ${name} disable row level security`,
      kind: "disable-rls",
    });
  }
  return steps;
}

function policySql(object: PolicyObject, schema: string, verb: "create" | "alter"): string {
  const definition = object.definition;
  const name = quoteIdent(object.identity.name);
  const table = qualify(schema, object.identity.parent.name);
  const head =
    verb === "create"
      ? `create policy ${name} on ${table} as ${definition.restrictive === true ? "restrictive" : "permissive"} for ${definition.command}`
      : `alter policy ${name} on ${table}`;
  const using = definition.checkOnly === true ? "" : ` using (${definition.expression})`;
  // `ALTER POLICY` keeps a clause it does not name. A catalog leaves out a `WITH CHECK` that
  // equals `USING`, so an alter writes it again, or the old check would stay.
  const repeatsUsing =
    definition.checkOnly === true ||
    (verb === "alter" && (definition.command === "all" || definition.command === "update"));
  const check =
    definition.check !== undefined
      ? ` with check (${definition.check})`
      : repeatsUsing
        ? ` with check (${definition.expression})`
        : "";
  return `${head}${roleClause(definition.roles)}${using}${check}`;
}

function roleClause(roles: readonly string[] | undefined): string {
  if (roles === undefined || roles.length === 0) return " to public";
  return ` to ${roles.map(roleSql).join(", ")}`;
}

function roleSql(name: string): string {
  return name.toLowerCase() === "public" ? "public" : quoteIdent(name);
}

/**
 * `DROP POLICY`, and for the `all` command policy `NO FORCE` and `DISABLE`.
 *
 * @param object - Policy to drop
 * @param schema - Concrete schema name
 * @returns Statements in apply order
 */
export function policyDropPlan(object: PolicyObject, schema: string): readonly PolicyPlanStep[] {
  const table = qualify(schema, object.identity.parent.name);
  const drop: PolicyPlanStep = {
    sql: `drop policy ${quoteIdent(object.identity.name)} on ${table}`,
    kind: "drop-policy",
  };
  if (!isGeneratedPolicy(object) || object.definition.command !== "all") return [drop];
  return [
    drop,
    {
      sql: `alter table ${table} no force row level security`,
      kind: "disable-rls",
    },
    {
      sql: `alter table ${table} disable row level security`,
      kind: "disable-rls",
    },
  ];
}

/**
 * `CREATE MATERIALIZED VIEW ... WITH NO DATA`.
 *
 * Populate is a separate planned step. This statement does not read the table.
 *
 * @param object - Materialized view to render
 * @param schema - Concrete schema name
 * @returns The statement
 */
export function materializedViewSql(object: MaterializedViewObject, schema: string): string {
  const definition = object.definition;
  const using =
    definition.using !== undefined && definition.using !== "heap"
      ? ` using ${definition.using}`
      : "";
  const storage =
    definition.storage !== undefined && definition.storage.length > 0
      ? ` with (${definition.storage.map(([key, value]) => `${key} = ${value}`).join(", ")})`
      : "";
  const tablespace =
    definition.tablespace !== undefined ? ` tablespace ${quoteIdent(definition.tablespace)}` : "";
  return `create materialized view ${qualify(schema, object.identity.name)}${using}${storage}${tablespace} as ${definition.query} with no data`;
}

/**
 * `REFRESH MATERIALIZED VIEW`.
 *
 * A view created `WITH NO DATA` is empty, and Postgres rejects `CONCURRENTLY`
 * until it has been populated once. The plan's populate step passes
 * `populated: false`. A later refresh uses `CONCURRENTLY` when the declaration
 * asked for it.
 *
 * @param object - Materialized view to refresh
 * @param schema - Concrete schema name
 * @param populated - `true` when the view already holds rows
 * @returns The statement
 */
export function refreshMaterializedViewSql(
  object: MaterializedViewObject,
  schema: string,
  populated = false,
): string {
  const concurrently =
    populated && object.definition.refresh === "concurrently" ? " concurrently" : "";
  return `refresh materialized view${concurrently} ${qualify(schema, object.identity.name)}`;
}

function triggerSql(
  object: TriggerObject,
  schema: string,
  functionSchema: string,
  types: TypeHome,
): string {
  const definition = object.definition;
  const timing = definition.timing === "instead" ? "instead of" : definition.timing;
  const events = definition.events
    .map((event) => {
      if (event !== "update" || definition.updateOf === undefined) return event;
      return `update of ${definition.updateOf.map((column) => quoteIdent(column)).join(", ")}`;
    })
    .join(" or ");
  const when = definition.when === undefined ? "" : ` when (${definition.when})`;
  const referencing = transitionSql(definition.referencing);
  const args = signature(definition.calls.argTypes, types);
  const fn = `${qualify(functionSchema, definition.calls.name)}(${args})`;
  return `create trigger ${quoteIdent(object.identity.name)} ${timing} ${events} on ${qualify(schema, object.identity.parent.name)}${referencing} for each ${definition.level}${when} execute function ${fn}`;
}

function transitionSql(
  referencing: { readonly old?: string; readonly new?: string } | undefined,
): string {
  if (referencing === undefined) return "";
  const parts: string[] = [];
  if (referencing.old !== undefined) parts.push(`old table as ${quoteIdent(referencing.old)}`);
  if (referencing.new !== undefined) parts.push(`new table as ${quoteIdent(referencing.new)}`);
  return parts.length === 0 ? "" : ` referencing ${parts.join(" ")}`;
}

function eventTriggerSql(object: EventTriggerObject): string {
  const definition = object.definition;
  const fnSchema =
    definition.calls.namespace.form === "static" ? definition.calls.namespace.name : "public";
  const tags =
    definition.tags === undefined || definition.tags.length === 0
      ? ""
      : ` when tag in (${definition.tags.map((tag) => quoteLiteral(tag)).join(", ")})`;
  return `create event trigger ${quoteIdent(object.identity.name)} on ${definition.event}${tags} execute function ${qualify(fnSchema, definition.calls.name)}()`;
}

/**
 * `ALTER EVENT TRIGGER` for the enabled mode.
 *
 * `origin` is `ENABLE` with no suffix.
 *
 * @param name - Event trigger name
 * @param enabled - Stored mode
 * @returns The statement
 */
export function alterEventTriggerSql(
  name: string,
  enabled: "origin" | "disabled" | "replica" | "always",
): string {
  const mode =
    enabled === "disabled"
      ? "disable"
      : enabled === "replica"
        ? "enable replica"
        : enabled === "always"
          ? "enable always"
          : "enable";
  return `alter event trigger ${quoteIdent(name)} ${mode}`;
}

/**
 * `ALTER EVENT TRIGGER ... RENAME TO`.
 *
 * @param from - Current name
 * @param to - New name
 * @returns The statement
 */
export function renameEventTriggerSql(from: string, to: string): string {
  return `alter event trigger ${quoteIdent(from)} rename to ${quoteIdent(to)}`;
}

/**
 * `ALTER ... OWNER TO` for a function or an event trigger.
 *
 * @param sql - The object the statement names, already qualified
 * @param owner - Role name
 * @returns The statement
 */
export function ownerSql(
  kind: "function" | "event trigger" | "table",
  sql: string,
  owner: string,
): string {
  return `alter ${kind} ${sql} owner to ${quoteIdent(owner)}`;
}

function dollarQuote(body: string): string {
  let tag = "okm";
  while (body.includes(`$${tag}$`)) tag = `${tag}_`;
  return `$${tag}$${body}$${tag}$`;
}

/**
 * Whether the plan must validate a NOT NULL constraint the column already has.
 *
 * PostgreSQL 18 can hold `NOT NULL … NOT VALID`. When the schema says NOT NULL,
 * the constraint is validated in place. When it says nullable, `DROP NOT NULL`
 * removes the constraint, so no separate statement is needed.
 *
 * @param before - Column already applied
 * @param after - Column the plan must reach
 * @returns `true` when `VALIDATE CONSTRAINT` is the change
 */
export function validatesNotNull(before: ColumnObject, after: ColumnObject): boolean {
  return (
    before.definition.unvalidatedNotNull !== undefined &&
    !before.definition.nullable &&
    !after.definition.nullable &&
    after.definition.unvalidatedNotNull === undefined
  );
}

const WITHOUT_ZONE = /^timestamp(?:\(\d+\))?(?: without time zone)?$/;
const WITH_ZONE = /^(?:timestamptz(?:\(\d+\))?|timestamp(?:\(\d+\))? with time zone)$/;

/**
 * The header line for a change between `timestamp` and `timestamptz`, or `undefined`.
 *
 * A bare cast reads the session `TimeZone`, so two sessions would store different
 * instants. The statement pins UTC with `AT TIME ZONE 'UTC'` and the header says so.
 *
 * @param before - Stored data type
 * @param after - New data type
 * @returns A SQL comment line, or `undefined` for any other change
 */
function zoneConversion(before: string, after: string): string | undefined {
  if (WITHOUT_ZONE.test(before) && WITH_ZONE.test(after)) {
    return "-- Time zone UTC: the stored values are read as UTC, not in the session TimeZone.";
  }
  if (WITH_ZONE.test(before) && WITHOUT_ZONE.test(after)) {
    return "-- Time zone UTC: the stored instants are written as UTC wall time, not in the session TimeZone.";
  }
  return undefined;
}

/** What a type change needs beyond `SET DATA TYPE ... USING column::type`. */
export type ColumnRecast = {
  /** PostgreSQL has no cast between the two types, so the value goes through `text`. */
  readonly throughText: boolean;
  /** The old default cannot become the new type, so it is dropped before the change. */
  readonly resetDefault: boolean;
};

const NO_RECAST: ColumnRecast = { throughText: false, resetDefault: false };

/**
 * In-place column changes: type, nullability, validation, and default.
 *
 * @param before - Column already applied
 * @param after - Column the plan must reach
 * @param schema - Schema of the table
 * @param types - Where the managed types are
 * @returns Statements, empty when the definitions match
 */
export function alterColumnSql(
  before: ColumnObject,
  after: ColumnObject,
  schema: string,
  types: TypeHome = unnamed(schema),
  recast: ColumnRecast = NO_RECAST,
): readonly string[] {
  const statements: string[] = [];
  const table = qualify(schema, after.identity.parent.name);
  const name = quoteIdent(after.identity.name);
  const typeChanged = before.definition.dataType !== after.definition.dataType;
  const collationChanged = before.definition.collation !== after.definition.collation;
  if (typeChanged || collationChanged) {
    const type = columnType(after, types);
    const zone = typeChanged
      ? zoneConversion(before.definition.dataType, after.definition.dataType)
      : undefined;
    const tail = ARRAY_TAIL.exec(before.definition.dataType)?.[0] ?? "";
    const value = recast.throughText ? `${name}::text${tail}` : name;
    const using = typeChanged
      ? ` using ${zone === undefined ? `${value}::${type}` : `${name} at time zone 'UTC'`}`
      : "";
    const note = zone === undefined ? "" : `${zone}\n`;
    const change = `${note}alter table ${table} alter column ${name} set data type ${type}${collateSql(after.definition.collation)}${using}`;
    const next = after.definition.defaultExpression;
    if (!recast.resetDefault) statements.push(change);
    else if (next === undefined) {
      statements.push(`alter table ${table} alter column ${name} drop default`, change);
    } else {
      // One ALTER TABLE drops the old default, changes the type, and sets the new one,
      // whatever order its actions are written in.
      statements.push(
        `${change}, alter column ${name} drop default, alter column ${name} set default ${next}`,
      );
    }
  }
  if (before.definition.nullable !== after.definition.nullable) {
    statements.push(
      `alter table ${table} alter column ${name} ${after.definition.nullable ? "drop not null" : "set not null"}`,
    );
  }
  if (validatesNotNull(before, after)) {
    const constraint = quoteIdent(before.definition.unvalidatedNotNull ?? "");
    statements.push(`alter table ${table} validate constraint ${constraint}`);
  }
  const beforeGenerated = before.definition.generated;
  const afterGenerated = after.definition.generated;
  if (
    beforeGenerated !== undefined &&
    afterGenerated !== undefined &&
    beforeGenerated.expression !== afterGenerated.expression
  ) {
    statements.push(
      `alter table ${table} alter column ${name} set expression as (${afterGenerated.expression})`,
    );
  }
  if (
    !recast.resetDefault &&
    before.definition.defaultExpression !== after.definition.defaultExpression
  ) {
    statements.push(
      after.definition.defaultExpression === undefined
        ? `alter table ${table} alter column ${name} drop default`
        : `alter table ${table} alter column ${name} set default ${after.definition.defaultExpression}`,
    );
  }
  return statements;
}

function foldedKeys(source: Catalog): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const object of source.objects) {
    if (object.kind === "column") keys.add(identityKey(object.identity));
    if (object.kind === "constraint" && object.definition.constraintKind === "primaryKey") {
      keys.add(identityKey(object.identity));
    }
    if (object.kind === "sequence" && identitySequence(object, source)) {
      keys.add(identityKey(object.identity));
    }
  }
  return keys;
}

/**
 * `CREATE TABLE` for one table, including its columns and primary key.
 *
 * @param tableObject - Table to create
 * @param source - Catalog that holds the columns
 * @param schema - Concrete schema name
 * @returns The statement
 */
export function createTableSql(
  tableObject: TableObject,
  source: Catalog,
  schema: string,
  types: TypeHome = unnamed(schema),
): string {
  const parent = tableObject.identity.name;
  const columns = source.objects.filter(
    (object): object is ColumnObject =>
      object.kind === "column" && object.identity.parent.name === parent,
  );
  // Generated columns follow the plain columns. The list otherwise stays in
  // identity-key order, so a table with no generated column keeps its SQL.
  const listed = generatedLast(columns);
  const primary = source.objects.find(
    (object): object is ConstraintObject =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "primaryKey" &&
      object.identity.parent.name === parent,
  );
  const lines = listed.map((column) => columnSql(column, types));
  if (primary !== undefined) {
    const cols = keyList(
      primary.definition.columns,
      primary.definition.withoutOverlaps,
      "without overlaps",
    );
    lines.push(`constraint ${quoteIdent(primary.identity.name)} primary key (${cols})`);
  }
  const partition = tableObject.definition.partition;
  const storage = tableObject.definition.storage;
  if (partition !== undefined && storage !== undefined) {
    refusePartitionedStorage(
      `Table ${parent}`,
      storage.unlogged === true ? "unlogged" : "parameters",
    );
  }
  const tail = partition === undefined ? "" : partitionByClause(partition);
  return `create ${unloggedPrefix(storage)}table ${qualify(schema, parent)} (\n  ${lines.join(",\n  ")}\n)${tail}${storageWithClause(storage)}`;
}

/**
 * ` partition by method (key)`: the columns, or the one expression in its own parentheses.
 *
 * @param partition - Parent or sub-partition declaration
 * @returns The clause with a leading space
 */
export function partitionByClause(partition: TablePartition): string {
  const key =
    partition.expression === undefined
      ? partition.columns.map((name) => quoteIdent(name)).join(", ")
      : `(${partition.expression})`;
  return ` partition by ${partition.method} (${key})`;
}

/**
 * Puts generated columns after the plain columns of the same list.
 *
 * Each group keeps the order it already had. A table with no generated
 * column returns that list unchanged.
 *
 * @param columns - Columns of one table, in identity-key order
 * @returns The list written into `create table`
 */
function generatedLast(columns: readonly ColumnObject[]): readonly ColumnObject[] {
  if (!columns.some((column) => column.definition.generated !== undefined)) return columns;
  const plain: ColumnObject[] = [];
  const after: ColumnObject[] = [];
  for (const column of columns) {
    if (column.definition.generated === undefined) plain.push(column);
    else after.push(column);
  }
  return plain.concat(after);
}

function collateSql(collation: string | undefined): string {
  if (collation === undefined) return "";
  return ` collate ${quoteIdent(collation)}`;
}

function keyList(
  columns: readonly string[],
  marked: true | undefined,
  keyword: "without overlaps" | "period",
): string {
  if (marked !== true || columns.length === 0)
    return columns.map((name) => quoteIdent(name)).join(", ");
  const head = columns.slice(0, -1).map((name) => quoteIdent(name));
  const last = columns[columns.length - 1] ?? "";
  const tail =
    keyword === "period" ? `period ${quoteIdent(last)}` : `${quoteIdent(last)} without overlaps`;
  return [...head, tail].join(", ");
}

function createTypeSql(object: TypeObject, schema: string, types: TypeHome): string {
  // A type may be built on another managed type, which is in the same home.
  const inner = (name: string): string => typeInHome(name, types);
  if (isRange(object.definition)) {
    const definition = object.definition;
    const subtype = types.names.has(definition.subtype)
      ? inner(definition.subtype)
      : sqlTypeName(definition.subtype);
    const parts = [`subtype = ${subtype}`];
    if (definition.subtypeDiff !== undefined) {
      parts.push(`subtype_diff = ${sqlTypeName(definition.subtypeDiff)}`);
    }
    if (definition.collation !== undefined)
      parts.push(`collation = ${quoteIdent(definition.collation)}`);
    // Left bare, the multirange is created in the role's creation schema, not beside its range.
    parts.push(`multirange_type_name = ${qualify(schema, definition.multirange)}`);
    return `create type ${qualify(schema, object.identity.name)} as range (${parts.join(", ")})`;
  }
  if (isComposite(object.definition)) {
    const body = object.definition.fields
      .map((field) => `${quoteIdent(field.name)} ${inner(field.dataType)}`)
      .join(", ");
    return `create type ${qualify(schema, object.identity.name)} as (${body})`;
  }
  if (isDomain(object.definition)) {
    const name = object.identity.name;
    const constraint = quoteIdent(fitIdentifier(`${name}_check`));
    // The edge of a multirange base names its range, and a catalog read back from a database has no
    // edge on a domain, so the type home is read too.
    const base = typeRef(
      object.definition.base,
      (owned) =>
        owned !== name &&
        (types.names.has(owned) ||
          object.dependencies.some(
            (edge) => edge.target.kind === "type" && edge.target.name === owned,
          )),
      types.schema,
    );
    return `create domain ${qualify(schema, name)} as ${base} constraint ${constraint} check (${object.definition.check})`;
  }
  const labels = object.definition.labels.map((label) => quoteLiteral(label)).join(", ");
  return `create type ${qualify(schema, object.identity.name)} as enum (${labels})`;
}

function columnSql(column: ColumnObject, types: TypeHome): string {
  const definition = column.definition;
  let sql = `${quoteIdent(column.identity.name)} ${columnType(column, types)}${collateSql(definition.collation)}`;
  if (definition.identity !== undefined) {
    sql += identityClause(definition.identity);
  } else if (definition.generated !== undefined) {
    const kind = definition.generated.stored ? "stored" : "virtual";
    sql += ` generated always as (${definition.generated.expression}) ${kind}`;
  }
  if (!definition.nullable) sql += " not null";
  if (definition.defaultExpression !== undefined) sql += ` default ${definition.defaultExpression}`;
  return sql;
}

/** CREATE INDEX text for one catalog index. The planner owns CONCURRENTLY. */
export function createIndexSql(object: IndexObject, schema: string): string {
  const definition = object.definition;
  const unique = definition.unique ? "unique " : "";
  const where = definition.predicate === undefined ? "" : ` where ${definition.predicate}`;
  const name = quoteIdent(object.identity.name);
  const on = qualify(schema, object.identity.parent.name);
  return `create ${unique}index ${name} on ${on}${indexBody(definition)}${where}`;
}

/** What follows the table in CREATE INDEX, up to the predicate. It starts with a space. */
export function indexBody(definition: IndexObject["definition"]): string {
  const expression = definition.expression;
  const raw =
    expression !== undefined &&
    expression.startsWith("using ") &&
    definition.method === undefined &&
    definition.elements === undefined;
  const method =
    definition.method !== undefined && definition.method !== "btree"
      ? ` using ${definition.method}`
      : "";
  const keys = raw ? ` ${expression}` : `${method} (${indexKeys(definition)})`;
  const include =
    definition.include !== undefined && definition.include.length > 0
      ? ` include (${definition.include.map((column) => quoteIdent(column)).join(", ")})`
      : "";
  const nulls = definition.nullsNotDistinct === true ? " nulls not distinct" : "";
  return `${keys}${include}${nulls}${indexStorageSql(definition.storage)}`;
}

function indexKeys(definition: IndexObject["definition"]): string {
  const expression =
    definition.expression !== undefined && !definition.expression.startsWith("using ")
      ? `(${definition.expression})`
      : undefined;
  if (definition.elements !== undefined && definition.elements.length > 0) {
    const keys = definition.elements.map(indexElementSql).join(", ");
    return expression === undefined ? keys : `${keys}, ${expression}`;
  }
  const columns = definition.columns.map((column) => quoteIdent(column));
  if (expression !== undefined) {
    return columns.length > 0 ? `${columns.join(", ")}, ${expression}` : expression;
  }
  return columns.join(", ");
}

function indexElementSql(element: IndexElement): string {
  const base =
    element.expression !== undefined ? `(${element.expression})` : quoteIdent(element.column ?? "");
  const opclass = element.opclass !== undefined ? ` ${element.opclass}` : "";
  const order = element.order === "desc" ? " desc" : "";
  const nulls =
    element.nulls === "first" ? " nulls first" : element.nulls === "last" ? " nulls last" : "";
  return `${base}${opclass}${order}${nulls}`;
}

function indexStorageSql(storage: IndexObject["definition"]["storage"]): string {
  if (storage === undefined) return "";
  const parts = Object.keys(storage)
    .sort()
    .map((key) => `${key}=${storage[key]}`);
  return parts.length === 0 ? "" : ` with (${parts.join(", ")})`;
}

function createExtensionSql(object: CatalogObject & { readonly kind: "extension" }): string {
  const version = object.definition.version;
  const pinned =
    version !== undefined && /^\d+(?:\.\d+)*$/.test(version)
      ? ` version ${quoteLiteral(version)}`
      : "";
  return `create extension if not exists ${quoteIdent(object.identity.name)} schema ${quoteIdent(object.definition.schema)}${pinned}`;
}

function identityClause(identity: {
  readonly always: boolean;
  readonly start?: string;
  readonly increment?: string;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
}): string {
  const generated = identity.always ? "always" : "by default";
  const parts = [
    identity.start === undefined ? "" : `start with ${identity.start}`,
    identity.increment === undefined ? "" : `increment by ${identity.increment}`,
    identity.min === undefined ? "" : `minvalue ${identity.min}`,
    identity.max === undefined ? "" : `maxvalue ${identity.max}`,
    identity.cache === undefined ? "" : `cache ${identity.cache}`,
    identity.cycle === true ? "cycle" : "",
  ].filter((part) => part.length > 0);
  const options = parts.length === 0 ? "" : ` (${parts.join(" ")})`;
  return ` generated ${generated} as identity${options}`;
}

function createSequenceSql(object: SequenceObject, schema: string): string {
  const definition = object.definition;
  const cycle = definition.cycle ? " cycle" : "";
  const min = definition.min === undefined ? "" : ` minvalue ${definition.min}`;
  const max = definition.max === undefined ? "" : ` maxvalue ${definition.max}`;
  const cache = definition.cache === undefined ? "" : ` cache ${definition.cache}`;
  return `create sequence ${qualify(schema, object.identity.name)} as ${definition.dataType} start ${definition.start} increment ${definition.increment}${min}${max}${cache}${cycle}`;
}

/**
 * Schema a foreign key points at.
 *
 * A key inside one namespace uses `schema`, so a scratch replay can retarget
 * it. A key whose target namespace differs keeps that namespace.
 */
function referenceSchema(object: ConstraintObject, schema: string): string {
  const references = object.definition.references;
  if (references === undefined) return schema;
  const target = references.parent.namespace;
  const parent = object.identity.parent.namespace;
  if (target.form === "static" && parent.form === "static" && target.name !== parent.name) {
    return target.name;
  }
  return schema;
}

/** Built-in types whose catalog spelling is several words, such as `double precision`. */
const MULTIWORD_TYPE =
  /^(?:double precision|timestamp(?: with(?:out)? time zone)?|time(?: with(?:out)? time zone)?|character varying|bit varying)(?:\(\d+\))?$/;

function sqlTypeName(name: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(name) || MULTIWORD_TYPE.test(name)) return name;
  return quoteIdent(name);
}

function constraintBody(object: ConstraintObject, schema: string): string {
  const definition = object.definition;
  const columns = definition.columns.map((name) => quoteIdent(name)).join(", ");
  switch (definition.constraintKind) {
    case "primaryKey":
      return `primary key (${keyList(definition.columns, definition.withoutOverlaps, "without overlaps")})`;
    case "exclusion":
      return exclusionBody(definition);
    case "unique": {
      const nulls = definition.nullsNotDistinct ? " nulls not distinct" : "";
      return `unique${nulls} (${columns})${deferClause(definition)}`;
    }
    case "check": {
      const enforced = definition.enforced === false ? " not enforced" : "";
      return `check (${definition.expression ?? "true"})${enforced}${deferClause(definition)}`;
    }
    case "foreignKey": {
      const references = definition.references;
      const local = keyList(definition.columns, definition.period, "period");
      const remote =
        references === undefined ? "" : keyList(references.columns, definition.period, "period");
      const target =
        references === undefined
          ? ""
          : ` references ${qualify(referenceSchema(object, schema), references.parent.name)} (${remote})`;
      const listed = references?.onDeleteColumns;
      const list =
        listed !== undefined && listed.length > 0
          ? ` (${listed.map((name) => quoteIdent(name)).join(", ")})`
          : "";
      const onDelete =
        references?.onDelete === undefined ? "" : ` on delete ${references.onDelete}${list}`;
      const onUpdate =
        references?.onUpdate === undefined ? "" : ` on update ${references.onUpdate}`;
      const match = references?.match === "full" ? " match full" : "";
      return `foreign key (${local})${target}${match}${onDelete}${onUpdate}${deferClause(definition)}`;
    }
    default:
      return definition.constraintKind;
  }
}

function exclusionBody(definition: ConstraintObject["definition"]): string {
  const elements = definition.exclusion ?? [];
  const keys = elements
    .map((element) => {
      const target = element.expression ?? quoteIdent(element.column ?? "");
      const operator =
        element.operator === "eq" ? "=" : element.operator === "overlaps" ? "&&" : "-|-";
      return `${target} with ${operator}`;
    })
    .join(", ");
  const where =
    definition.expression === undefined || definition.expression.length === 0
      ? ""
      : ` where (${definition.expression})`;
  return `exclude using gist (${keys})${where}${deferClause(definition)}`;
}

function deferClause(definition: ConstraintObject["definition"]): string {
  if (!definition.deferrable) return "";
  return ` deferrable initially ${definition.initially}`;
}

/**
 * Quotes a schema-qualified name.
 *
 * @param schema - Concrete schema name
 * @param name - Object name
 * @returns `"schema"."name"`
 */
export function qualify(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

/**
 * The schema a routine lives in.
 *
 * `fn({ schema })` stores that schema as the routine's static namespace.
 * `public` is the default `schema()` compiles, so a routine in it follows
 * the plan's schema, which `defineConfig({ namespace })` and a tenant
 * template change.
 *
 * @param namespace - Namespace on the routine, or on a grant that names it
 * @param fallback - The plan's schema
 */
export function routineSchema(
  namespace: { readonly form: string; readonly name?: string },
  fallback: string,
): string {
  return namespace.form === "static" && namespace.name !== undefined && namespace.name !== "public"
    ? namespace.name
    : fallback;
}
