/**
 * Verifies declared views on a scratch schema.
 *
 * Domain and enum types from the catalog are created there, then the tables,
 * then the functions a view may call, then each view. A table or function of
 * another schema is created in a stand-in schema of its own, and the text that
 * names it is aimed there, so a view reads the declared tables and never the
 * live ones. The reprint names the declared schemas again. `pg_get_viewdef`
 * replaces the author query and `pg_depend` supplies column edges (D117).
 * A `BEGIN ATOMIC` body is replaced with the `pg_get_functiondef` block, so a
 * plan from the live catalog does not treat Postgres's reprint as a change
 * (D273). A name that appears once is that row. Overloads compare identity
 * arguments after typmods and aliases are folded, so two overloads do not
 * share a body. The scratch schemas are dropped before this returns. Plans
 * never use them.
 */

import { withSearchStandIns } from "../search-stand-in.js";
import { catalog } from "../../../contracts/catalog/build.js";
import { OkmError } from "../../../contracts/error.js";
import {
  materializedViewObject,
  normaliseViewQuery,
  viewObject,
} from "../../../contracts/catalog/view.js";
import type {
  Catalog,
  ColumnObject,
  FunctionObject,
  MaterializedViewObject,
  Namespace,
  TableObject,
  ViewObject,
} from "../../../contracts/catalog/types.js";
import { creationOrder } from "../../../contracts/catalog/document.js";
import { usedFirst } from "../../../contracts/catalog/order.js";
import { canonicalTypeName } from "../../type-name.js";
import { columnType, createObjectSql } from "../ddl.js";
import { quoteIdent, quoteLiteral } from "../quote.js";
import { renameQualifiers } from "../qualifier.js";
import { typeHome } from "../type-home.js";
import { atomicBody, storedTypeName, type CatalogQuery } from "../introspect.js";
import type { TypeHome } from "../../ddl.js";
import { cellText, VIEW_DEPENDENCIES, viewDependencyEdges } from "./depend.js";
import { staticNamespace } from "../../../contracts/catalog/identity.js";

const SCRATCH = "okm_view_seal";

/** The comment okm puts on its own scratch schema. A schema without it is not okm's to drop. */
const SCRATCH_MARKER = "okm: scratch schema for sealing views. okm removes it.";

const VIEW_SHAPE = `
  select c.relname as name, c.relkind as kind, pg_get_viewdef(c.oid, true) as query,
    (
      select coalesce(string_agg(
        a.attname || '|' || format_type(a.atttypid, a.atttypmod),
        E'\\n' order by a.attnum
      ), '')
      from pg_attribute a
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    ) as columns
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and c.relkind in ('v', 'm')
`;

/**
 * Whether {@link sealViews} creates schemas for `source`, which needs CREATE on the database.
 *
 * @param source - Catalog to seal
 */
export function createsScratchSchema(source: Catalog): boolean {
  return source.objects.some(
    (object) =>
      object.kind === "view" ||
      object.kind === "materializedView" ||
      (object.kind === "function" && object.definition.atomic === true),
  );
}

/**
 * Reads dependencies and reprints for every view in `source`.
 *
 * The returned catalog matches what introspection prints for those views
 * when the same query is applied. A column list whose names or count
 * disagree with the database is OKM1020. So is a type in a view of `typed`.
 * Any other view takes the type the server reports: okm wrote its types from
 * the tables, and Postgres widens some, such as `sum` of an `integer`. A `BEGIN ATOMIC` function body is the
 * server reprint, including an argument qualifier such as `by_id.n`.
 *
 * @param runner - Database connection. Statements share its session
 * @param source - Catalog whose views and atomic bodies are still author SQL
 * @param home - Namespace of the catalog schema, which unqualified names mean
 * @param typed - Views whose column types their author wrote, by name. Empty for a stored
 * snapshot, which is history
 * @returns A catalog whose views and atomic bodies carry the reprint
 */
export async function sealViews(
  runner: CatalogQuery,
  source: Catalog,
  home = "public",
  typed: ReadonlySet<string> = new Set(),
): Promise<Catalog> {
  return withSearchStandIns(source, (catalog) => reprintViews(runner, catalog, home, typed));
}

async function reprintViews(
  runner: CatalogQuery,
  source: Catalog,
  home: string,
  typed: ReadonlySet<string>,
): Promise<Catalog> {
  if (!createsScratchSchema(source)) return source;
  const views = source.objects.filter(
    (object) => object.kind === "view" || object.kind === "materializedView",
  );
  const scratch = standInSchemas(source, home);
  await removeStaleScratch(runner, [...scratch.schemas.values()]);
  for (const schema of scratch.schemas.values()) {
    await runner.query(`create schema ${quoteIdent(schema)}`);
    await runner.query(
      `comment on schema ${quoteIdent(schema)} is ${quoteLiteral(SCRATCH_MARKER)}`,
    );
  }
  const previous = await runner.query(
    `select current_setting('search_path') as path, current_setting('check_function_bodies') as bodies`,
  );
  const saved = cellText(previous[0]?.path);
  const checked = cellText(previous[0]?.bodies);
  const path = await scratchSearchPath(runner, source);
  let installed: readonly string[] = [];
  try {
    await runner.query(`select set_config('search_path', $1, false)`, [path]);
    // A view needs a function's signature. A body stored as a string may name what is created
    // after it. PostgreSQL parses a `begin atomic` body whatever this says.
    await runner.query(`select set_config('check_function_bodies', 'off', false)`);
    installed = await createExtensions(runner, source);
    await createTypes(runner, source, scratch);
    for (const object of source.objects) {
      if (object.kind !== "table") continue;
      await runner.query(stubTable(object, source, scratch));
    }
    await createRoutinesAndViews(runner, source, scratch);
    const declared = await declaredSpelling(runner, scratch);
    const reprinted = await reprintAtomicBodies(runner, source, scratch, declared);
    if (views.length === 0) return reprinted;
    const shapes = await runner.query(VIEW_SHAPE, [SCRATCH]);
    const deps = await runner.query(VIEW_DEPENDENCIES, [SCRATCH]);
    const edges = viewDependencyEdges(
      deps,
      (schema) => staticNamespace(scratch.declared.get(schema) ?? schema),
      source.objects,
    );
    const byName = new Map(shapes.map((row) => [cellText(row.name), row]));
    const next = reprinted.objects.map((object) => {
      if (object.kind !== "view" && object.kind !== "materializedView") return object;
      const row = byName.get(object.identity.name);
      if (row === undefined) {
        throw new OkmError(
          "OKM1020",
          `View ${object.identity.name} was not created in the scratch schema.`,
          {
            fix: { summary: "The query has to run against the tables in this schema." },
          },
        );
      }
      const columns = readColumns(
        object,
        cellText(row.columns),
        typeHome([source], SCRATCH),
        typed.has(object.identity.name),
      );
      const query = normaliseViewQuery(declared(cellText(row.query)));
      const dependencies = edges.get(object.identity.name) ?? [];
      const uses = object.uses === undefined ? {} : { uses: object.uses };
      if (object.kind === "view") {
        return {
          ...uses,
          ...viewObject({
            namespace: object.identity.namespace,
            name: object.identity.name,
            columns,
            query,
            owner: object.owner,
            provenance: object.provenance,
            dependencies,
            ...(object.definition.securityInvoker === true
              ? { securityInvoker: true as const }
              : {}),
            ...(object.definition.securityBarrier === true
              ? { securityBarrier: true as const }
              : {}),
            ...(object.definition.checkOption !== undefined
              ? { checkOption: object.definition.checkOption }
              : {}),
            ...(object.comment !== undefined ? { comment: object.comment } : {}),
          }),
        };
      }
      return {
        ...uses,
        ...materializedViewObject({
          namespace: object.identity.namespace,
          name: object.identity.name,
          columns,
          query,
          owner: object.owner,
          provenance: object.provenance,
          dependencies,
          ...(object.definition.refresh !== undefined
            ? { refresh: object.definition.refresh }
            : {}),
          ...(object.definition.populate === "later" ? { populate: "later" as const } : {}),
          ...(object.definition.using !== undefined ? { using: object.definition.using } : {}),
          ...(object.definition.storage !== undefined
            ? { storage: object.definition.storage }
            : {}),
          ...(object.definition.tablespace !== undefined
            ? { tablespace: object.definition.tablespace }
            : {}),
          ...(object.comment !== undefined ? { comment: object.comment } : {}),
        }),
      };
    });
    return catalog(next);
  } finally {
    await runner
      .query(`select set_config('search_path', $1, false)`, [saved])
      .catch(() => undefined);
    await runner
      .query(`select set_config('check_function_bodies', $1, false)`, [checked])
      .catch(() => undefined);
    try {
      await dropScratch(runner);
    } finally {
      await dropInstalledExtensions(runner, installed);
    }
  }
}

async function scratchSearchPath(runner: CatalogQuery, source: Catalog): Promise<string> {
  const names = new Set<string>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    const bare = object.definition.dataType
      .split(".")
      .pop()
      ?.replace(/\(.*$/, "")
      .replace(/\[\]$/, "")
      .trim()
      .toLowerCase();
    if (bare !== undefined && bare.length > 0) names.add(bare);
  }
  const extra: string[] = [];
  if (names.size > 0) {
    const rows = await runner.query(
      `select distinct n.nspname as schema
       from pg_type t
       join pg_namespace n on n.oid = t.typnamespace
       where t.typname = any(string_to_array($1, E'\\x1f'))
         and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')`,
      [[...names].join("\u001f")],
    );
    for (const row of rows) {
      const schema = cellText(row.schema);
      if (schema.length > 0 && schema !== "public" && schema !== SCRATCH) extra.push(schema);
    }
  }
  extra.sort();
  return [SCRATCH, ...extra, "public"].map((name) => quoteIdent(name)).join(", ");
}

/** The stand-in schema of each declared schema, and the way back. */
type StandIns = {
  readonly schemas: ReadonlyMap<string, string>;
  readonly declared: ReadonlyMap<string, string>;
  /** Aims each declared `schema.name` in a statement at its stand-in. */
  readonly aim: (sql: string) => string;
  /** The stand-in schema an object of the catalog is created in. */
  readonly of: (namespace: Namespace) => string;
};

/**
 * One scratch schema for each schema the catalog declares a table, view, or function in.
 *
 * `home` is {@link SCRATCH} itself, the one on the search path, so its names stay unqualified
 * and every other schema prints as qualified, the way the live database prints it.
 *
 * @param source - Catalog to seal
 * @param home - Namespace of the catalog schema
 */
function standInSchemas(source: Catalog, home: string): StandIns {
  const members = new Set<string>();
  const others = new Set<string>();
  for (const object of source.objects) {
    if (
      object.kind !== "table" &&
      object.kind !== "view" &&
      object.kind !== "materializedView" &&
      object.kind !== "function"
    ) {
      continue;
    }
    const { namespace, name } = object.identity;
    if (namespace.form !== "static") continue;
    members.add(`${namespace.name}\u0000${name}`);
    if (namespace.name !== home) others.add(namespace.name);
  }
  // Numbered, so a long schema name is never cut short into another one's stand-in.
  const schemas = new Map([
    [home, SCRATCH],
    ...[...others]
      .sort()
      .map((name, at): [string, string] => [name, `${SCRATCH}_${String(at + 1)}`]),
  ]);
  return {
    schemas,
    declared: new Map([...schemas].map(([name, standIn]) => [standIn, name])),
    aim: (sql) =>
      renameQualifiers(sql, (schema, name) => {
        const standIn = members.has(`${schema}\u0000${name}`) ? schemas.get(schema) : undefined;
        return standIn === undefined ? undefined : quoteIdent(standIn);
      }),
    of: (namespace) =>
      (namespace.form === "static" ? schemas.get(namespace.name) : undefined) ?? SCRATCH,
  };
}

/** Turns stand-in schemas in a reprint back into declared ones, spelled as this server prints. */
async function declaredSpelling(
  runner: CatalogQuery,
  scratch: StandIns,
): Promise<(sql: string) => string> {
  const spelled = new Map<string, string>();
  for (const [standIn, name] of scratch.declared) {
    const rows = await runner.query(`select quote_ident($1) as name`, [name]);
    spelled.set(standIn, cellText(rows[0]?.name));
  }
  return (sql) => renameQualifiers(sql, (schema) => spelled.get(schema));
}

/** A composite's field may be another type, which has to exist first. */
async function createTypes(
  runner: CatalogQuery,
  source: Catalog,
  scratch: StandIns,
): Promise<void> {
  for (const object of creationOrder(source)) {
    if (object.kind !== "type") continue;
    const statement = createObjectSql(object, SCRATCH, SCRATCH, typeHome([source], SCRATCH));
    if (statement !== undefined) await runner.query(scratch.aim(statement));
  }
}

/** Functions, then views, except that a function which reads a view comes after it. */
async function createRoutinesAndViews(
  runner: CatalogQuery,
  source: Catalog,
  scratch: StandIns,
): Promise<void> {
  const ordered = creationOrder(source);
  const phases = [
    ...ordered.filter((object) => object.kind === "function"),
    ...ordered.filter((object) => object.kind === "view" || object.kind === "materializedView"),
  ];
  for (const object of usedFirst(phases)) {
    if (object.kind === "function") await createRoutine(runner, source, object, scratch);
    else if (object.kind === "view" || object.kind === "materializedView") {
      await createView(runner, object, scratch);
    }
  }
}

async function createRoutine(
  runner: CatalogQuery,
  source: Catalog,
  object: FunctionObject,
  scratch: StandIns,
): Promise<void> {
  const schema = scratch.of(object.identity.namespace);
  // A body in a dollar quote is a string to the statement, so it is aimed on its own.
  const body = scratch.aim(object.definition.body);
  const aimed = { ...object, definition: { ...object.definition, body } };
  const statement = createObjectSql(aimed, schema, schema, typeHome([source], SCRATCH));
  if (statement !== undefined) await runner.query(scratch.aim(statement));
}

/**
 * Creates catalog extensions that are missing, before stub tables need them.
 *
 * Extensions are database-wide. Only names this seal created are returned so
 * {@link dropInstalledExtensions} can remove them after the scratch schema
 * drops — otherwise a later `CREATE EXTENSION` in the real plan fails.
 *
 * @param runner - Database connection
 * @param source - Catalog that may declare extensions such as `citext`
 * @returns Extension names created for this seal
 */
async function createExtensions(runner: CatalogQuery, source: Catalog): Promise<readonly string[]> {
  const installed: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "extension") continue;
    const name = object.identity.name;
    const present = await runner.query(`select 1 as ok from pg_extension where extname = $1`, [
      name,
    ]);
    if (present.length > 0) continue;
    const statement = createObjectSql(object, SCRATCH);
    if (statement === undefined) continue;
    await runner.query(statement);
    installed.push(name);
  }
  return installed;
}

/**
 * Drops extensions this seal created.
 *
 * @param runner - Database connection
 * @param names - Names {@link createExtensions} returned
 */
async function dropInstalledExtensions(
  runner: CatalogQuery,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    await runner.query(`drop extension if exists ${quoteIdent(name)}`).catch(() => undefined);
  }
}

const FUNCTION_DEFS = `
  select n.nspname as schema, p.proname as name,
    pg_get_function_identity_arguments(p.oid) as args,
    pg_get_functiondef(p.oid) as definition
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = any(string_to_array($1, E'\\x1f')) and p.prokind in ('f', 'p')
`;

/** One function Postgres created in the scratch schema. */
type PrintedFunction = {
  /** Stand-in schema and name. */
  readonly key: string;
  readonly args: readonly string[];
  readonly body: string;
};

/**
 * Replaces each atomic body with the block Postgres prints.
 *
 * A name that appears on one scratch row is that row. Argument text is
 * compared only when two or more rows share the name. A plpgsql body is left
 * as written. Postgres qualifies an argument as `function.argument` when the
 * body names a table. That qualifier is part of the reprint, not a different
 * function.
 *
 * @param runner - Database connection
 * @param source - Catalog whose functions were just created in the scratch schema
 * @param scratch - Stand-in schemas the functions were created in
 * @param declared - Turns stand-in schemas in a body back into declared ones
 * @returns `source` when no atomic body changed
 */
async function reprintAtomicBodies(
  runner: CatalogQuery,
  source: Catalog,
  scratch: StandIns,
  declared: (sql: string) => string,
): Promise<Catalog> {
  const created = source.objects.filter(
    (object): object is FunctionObject => object.kind === "function",
  );
  if (!created.some((object) => object.definition.atomic === true)) return source;
  const rows = await runner.query(FUNCTION_DEFS, [[...scratch.schemas.values()].join("\u001f")]);
  const printed: PrintedFunction[] = rows.map((row) => ({
    key: `${cellText(row.schema)}.${cellText(row.name)}`,
    args: splitIdentityArguments(cellText(row.args)),
    body: declared(atomicBody(cellText(row.definition))),
  }));
  const byName = new Map<string, number[]>();
  for (let index = 0; index < printed.length; index += 1) {
    const key = printed[index]?.key ?? "";
    const list = byName.get(key);
    if (list === undefined) byName.set(key, [index]);
    else list.push(index);
  }
  const used = new Set<number>();
  let changed = false;
  const objects = source.objects.map((object) => {
    if (object.kind !== "function" || object.definition.atomic !== true) return object;
    const key = `${scratch.of(object.identity.namespace)}.${object.identity.name}`;
    const named = byName.get(key) ?? [];
    const index = chooseReprint(object, printed, named, used);
    used.add(index);
    const body = printed[index]?.body;
    if (body === undefined || body === object.definition.body) return object;
    changed = true;
    return { ...object, definition: { ...object.definition, body } };
  });
  return changed ? catalog(objects) : source;
}

/**
 * Picks the scratch row for one atomic function.
 *
 * One row for the name is taken as it is. Overloads have to match normalised
 * identity arguments. A miss names the catalog arguments and every scratch
 * list for that name.
 *
 * @param object - Catalog function
 * @param printed - Functions created in the scratch schema
 * @param named - Indexes of rows with this function's name
 * @param used - Rows already given to another overload
 * @returns Index into `printed`
 */
function chooseReprint(
  object: FunctionObject,
  printed: readonly PrintedFunction[],
  named: readonly number[],
  used: ReadonlySet<number>,
): number {
  const only = named[0];
  if (named.length === 1 && only !== undefined && !used.has(only)) return only;
  const matches = named.filter((index) => {
    const row = printed[index];
    return row !== undefined && !used.has(index) && identityMatches(object, row.args);
  });
  const index = matches[0];
  if (named.length > 1 && matches.length === 1 && index !== undefined) return index;
  throw reprintMiss(
    object,
    named.map((index) => printed[index]).filter((row) => row !== undefined),
  );
}

/**
 * OKM1020 when an overload cannot be paired with one scratch row.
 *
 * @param object - Catalog function
 * @param rows - Scratch rows that share its name
 * @returns The error, with both argument lists
 */
function reprintMiss(object: FunctionObject, rows: readonly PrintedFunction[]): OkmError {
  const catalog = object.identity.argTypes.join(", ");
  const scratch =
    rows.length === 0
      ? "(none)"
      : rows
          .map((row) => (row.args.length === 0 ? "(no arguments)" : row.args.join(", ")))
          .join("; ");
  return new OkmError(
    "OKM1020",
    `Function ${object.identity.name}(${catalog}) was not created in the scratch schema. Catalog arguments: ${catalog}. Scratch arguments: ${scratch}.`,
    { fix: { summary: "The function body has to run against the tables in this schema." } },
  );
}

/**
 * Whether one scratch argument list is this overload.
 *
 * Compared only when the name is shared. Typmods, array suffixes, and
 * abbreviations are folded first. `pg_get_function_identity_arguments`
 * prints `name type`.
 *
 * @param object - Catalog function
 * @param args - Identity arguments, one entry per input
 * @returns `true` when every argument type matches
 */
function identityMatches(object: FunctionObject, args: readonly string[]): boolean {
  if (args.length !== object.identity.argTypes.length) return false;
  return args.every((printed, index) =>
    printedHasType(object.identity.argTypes[index] ?? "", printed),
  );
}

/**
 * Splits `pg_get_function_identity_arguments` on commas outside parentheses.
 *
 * @param args - Identity argument list, or empty
 * @returns One `name type` entry per input argument
 */
function splitIdentityArguments(args: string): string[] {
  const trimmed = args.trim();
  if (trimmed.length === 0) return [];
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of trimmed) {
    if (char === "(") depth += 1;
    else if (char === ")" && depth > 0) depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts;
}

/**
 * Whether one identity argument is this catalog type.
 *
 * The printed form may lead with the argument name (`n integer`) and may
 * schema-qualify the type (`okm_view_seal.task_status`).
 *
 * @param author - Type stored on the function identity
 * @param printed - One identity argument from Postgres
 * @returns `true` when the types are the same
 */
function printedHasType(author: string, printed: string): boolean {
  const want = canonicalArgType(author);
  const got = printed.trim().replaceAll(/\s+/g, " ").toLowerCase();
  if (canonicalArgType(got) === want) return true;
  const space = got.indexOf(" ");
  if (space < 0) return false;
  const name = got.slice(0, space);
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) return false;
  return canonicalArgType(got.slice(space + 1)) === want;
}

/**
 * Folds a type name for comparison.
 *
 * @param type - Author type or a printed identity argument
 * @returns Lowercase type with one space between words and no schema
 */
function canonicalArgType(type: string): string {
  let compact = type.trim().replaceAll(/\s+/g, " ").toLowerCase();
  const dot = compact.lastIndexOf(".");
  if (dot >= 0) compact = compact.slice(dot + 1);
  compact = stripTypmods(compact).replaceAll(/\s+/g, " ").trim();
  let arrays = 0;
  while (compact.endsWith("[]")) {
    arrays += 1;
    compact = compact.slice(0, -2).trim();
  }
  return canonicalTypeName(arrays === 0 ? compact : `${compact}${"[]".repeat(arrays)}`);
}

/**
 * Drops precision and scale. Identity arguments do not carry them.
 *
 * @param type - Type text, already lowercased
 * @returns The same text with every parenthetical removed
 */
function stripTypmods(type: string): string {
  let out = "";
  let depth = 0;
  for (const char of type) {
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")" && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth === 0) out += char;
  }
  return out;
}

// Each view follows what it reads. A failed statement aborts a transaction, so there is no retry
// to fall back on.
async function createView(
  runner: CatalogQuery,
  object: ViewObject | MaterializedViewObject,
  scratch: StandIns,
): Promise<void> {
  const query = scratch.aim(object.definition.query);
  const sql =
    object.kind === "materializedView"
      ? `create materialized view ${quoteIdent(object.identity.name)} as ${query} with no data`
      : `create view ${quoteIdent(object.identity.name)} as ${query}`;
  try {
    await runner.query(sql);
  } catch (error) {
    throw new OkmError(
      "OKM1020",
      `View ${object.identity.name} could not be created. ${error instanceof Error ? error.message : String(error)}`,
      { fix: { summary: "The query has to run against the tables in this schema." } },
    );
  }
}

function stubTable(object: TableObject, source: Catalog, scratch: StandIns): string {
  const schema = scratch.of(object.identity.namespace);
  const columns = source.objects.filter(
    (item): item is ColumnObject =>
      item.kind === "column" &&
      item.identity.parent.name === object.identity.name &&
      scratch.of(item.identity.parent.namespace) === schema,
  );
  const lines = columns.map(
    (column) =>
      `${quoteIdent(column.identity.name)} ${columnType(column, typeHome([source], SCRATCH))}`,
  );
  const name = `${quoteIdent(schema)}.${quoteIdent(object.identity.name)}`;
  return `create table ${name} (${lines.join(", ")})`;
}

function readColumns(
  object: ViewObject | MaterializedViewObject,
  printed: string,
  types: TypeHome,
  typed: boolean,
): ViewObject["definition"]["columns"] {
  const live = printed.length === 0 ? [] : printed.split("\n");
  const declared = object.definition.columns;
  if (live.length !== declared.length) {
    throw mismatch(object.identity.name, declared.map((column) => column.name).join(", "), printed);
  }
  return declared.map((column, index) => {
    const line = live[index] ?? "";
    const splitAt = line.indexOf("|");
    const name = splitAt < 0 ? line : line.slice(0, splitAt);
    const type = splitAt < 0 ? "" : storedTypeName(line.slice(splitAt + 1), [types]);
    const same = canonicalTypeName(type) === canonicalTypeName(column.dataType);
    if (name !== column.name || (typed && !same)) {
      throw mismatch(object.identity.name, `${column.name}:${column.dataType}`, live[index] ?? "");
    }
    return same ? column : { ...column, dataType: type };
  });
}

function mismatch(view: string, declared: string, live: string): OkmError {
  return new OkmError(
    "OKM1020",
    `View ${view} declares ${declared} and the database has ${live}.`,
    { fix: { summary: "Declare the columns the query returns, in that order, with those types." } },
  );
}

/**
 * Removes the scratch schemas an earlier run left behind.
 *
 * Only a schema that carries {@link SCRATCH_MARKER} is okm's. Any other schema
 * with a name this run needs belongs to the project and stops the run.
 *
 * @param runner - Database connection
 * @param needed - Schemas this run is about to create
 * @throws OkmError when one of them exists and okm did not create it
 */
async function removeStaleScratch(runner: CatalogQuery, needed: readonly string[]): Promise<void> {
  const found = await scratchSchemas(runner);
  for (const schema of found) {
    if (schema.marked || !needed.includes(schema.name)) continue;
    throw new OkmError(
      "invalid",
      `Schema ${schema.name} exists and okm did not create it. okm uses that name to check views.`,
      { fix: { summary: `Rename or drop schema ${schema.name}, then run the command again.` } },
    );
  }
  await dropScratch(runner);
}

/** Schemas with a scratch name, and whether each carries {@link SCRATCH_MARKER}. */
async function scratchSchemas(
  runner: CatalogQuery,
): Promise<readonly { readonly name: string; readonly marked: boolean }[]> {
  const rows = await runner.query(
    `select n.nspname as name, obj_description(n.oid, 'pg_namespace') as comment
     from pg_namespace n where n.nspname = $1 or starts_with(n.nspname, $1 || '_')`,
    [SCRATCH],
  );
  return rows.map((row) => ({
    name: cellText(row.name),
    marked: cellText(row.comment) === SCRATCH_MARKER,
  }));
}

/**
 * Drops the scratch schemas okm marked.
 *
 * The views, routines, and tables go first so Postgres prints no cascade
 * notice. A routine that belongs to a type, such as a range constructor, goes
 * with the type. A failure in that tidy-up never keeps a schema: the last
 * statements drop each with `cascade`.
 *
 * @param runner - Database connection
 */
async function dropScratch(runner: CatalogQuery): Promise<void> {
  const present = (await scratchSchemas(runner)).filter((schema) => schema.marked);
  if (present.length === 0) return;
  const schemas = present.map((schema) => schema.name);
  const rows = await runner.query(
    `
    select n.nspname as schema, c.relname as name, c.relkind as kind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any(string_to_array($1, E'\\x1f')) and c.relkind in ('v', 'm', 'r')
  `,
    [schemas.join("\u001f")],
  );
  const routines = await runner.query(
    `
    select n.nspname as schema, p.proname as name,
      pg_get_function_identity_arguments(p.oid) as args, p.prokind as kind
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = any(string_to_array($1, E'\\x1f'))
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype in ('i', 'a', 'e')
      )
  `,
    [schemas.join("\u001f")],
  );
  const named = (row: Readonly<Record<string, unknown>>): string =>
    `${quoteIdent(cellText(row.schema))}.${quoteIdent(cellText(row.name))}`;
  const views = rows.filter((row) => cellText(row.kind) === "v" || cellText(row.kind) === "m");
  // The schemas are okm's own, so `cascade` only takes the views that read the one dropped.
  for (const row of views) {
    const kind = cellText(row.kind) === "m" ? "materialized view" : "view";
    await runner.query(`drop ${kind} if exists ${named(row)} cascade`);
  }
  for (const row of routines) {
    const word = cellText(row.kind) === "p" ? "procedure" : "function";
    await runner
      .query(`drop ${word} if exists ${named(row)}(${cellText(row.args)})`)
      .catch(() => undefined);
  }
  for (const row of rows) {
    if (cellText(row.kind) !== "r") continue;
    await runner.query(`drop table if exists ${named(row)}`).catch(() => undefined);
  }
  for (const schema of schemas) {
    await runner.query(`drop schema if exists ${quoteIdent(schema)} cascade`);
  }
}
