/**
 * Reads a Postgres schema into a catalog.
 *
 * Copied partition primary keys and inherited indexes are not objects: a
 * relation that is a child in `pg_inherits` is skipped, and so is an index
 * that is itself inherited (M0-06). A table check is `pg_get_expr` plus
 * enforcement flags. Other expressions use `pg_get_expr` (D128).
 */

import { SEARCH_TOKENS, searchLanguageObject } from "../../contracts/catalog/search-language.js";
import { catalog } from "../../contracts/catalog/build.js";
import { createSchemaIfMissing } from "./create-schema.js";
import { foldSeries, isSeriesFunction } from "./seq/engine.js";
import { OkmError, catalogError } from "../../contracts/error.js";
import { compositeType, isComposite } from "../../contracts/catalog/composite.js";
import { rangeType } from "../../contracts/catalog/range.js";
import { domainType, enumType } from "../../contracts/catalog/enum-type.js";
import { identityKey, staticNamespace } from "../../contracts/catalog/identity.js";
import { isReservedIdentifier, recoveredNameKey } from "../../contracts/catalog/identifier.js";
import { extensionObject } from "../../contracts/catalog/extension.js";
import { column, constraint, index, sequence, table } from "../../contracts/catalog/object.js";
import { readTableStorage } from "./storage.js";
import { policyObject } from "../../contracts/catalog/policy.js";
import {
  defaultPrivilegeObject,
  grantObject,
  roleObject,
} from "../../contracts/catalog/privilege.js";
import { eventTriggerObject } from "../../contracts/catalog/event-trigger.js";
import { functionObject, triggerObject } from "../../contracts/catalog/routine.js";
import { routineControl } from "./fn/control.js";
import {
  materializedViewIndex,
  materializedViewObject,
  normaliseViewQuery,
  viewObject,
} from "../../contracts/catalog/view.js";
import { VIEW_DEPENDENCIES, viewDependencyEdges } from "./view/depend.js";
import { indexBody, qualify, typeRef } from "./ddl.js";
import { forStandIns } from "./type-home.js";
import { indexBodySql } from "./index-body.js";
import {
  livePartitionKey,
  type LiveIndex,
  type LivePartition,
  type LivePartitions,
} from "../ddl.js";
import { visibleExtensionType } from "../extension-type.js";
import { qualifyDefaults } from "./sequence-home.js";
import { quoteLiteral, quoteIdent } from "./quote.js";
import { parseBound, relationConstraint } from "./partition-compile.js";
import type { PartitionChild, TablePartition } from "../../contracts/catalog/types.js";
import { withUnvalidatedNotNull } from "../../contracts/catalog/not-null.js";
import { unvalidatedNotNullSql } from "./not-null.js";
import { closingParen, literalEnd, splitTop, unwrapGroup } from "../sql-scan.js";
import { routineGrantName } from "./role/grant-name.js";
import { columnPrivilege } from "./role/sql.js";
import type {
  Namespace,
  Catalog,
  CatalogObject,
  ColumnObject,
  IndexDefinition,
  IndexElement,
  IndexStorage,
  FunctionVolatility,
  ObjectIdentity,
  ObjectRef,
  Provenance,
  SearchMapping,
  ReferentialAction,
  TriggerEvent,
  TriggerTiming,
} from "../../contracts/catalog/types.js";
import { referentialAction } from "../../contracts/catalog/types.js";

/** Which cluster roles the catalog owns. */
export type IntrospectOptions = {
  /**
   * Role names this catalog creates and alters.
   *
   * When omitted, roles, grants, and default privileges are not read.
   */
  readonly managedRoles?: readonly string[];
  /**
   * Schema `USAGE` grants the compared catalog declares: each schema to its roles.
   *
   * `USAGE` that `PUBLIC` holds satisfies one, so it is read back for that role. It never
   * reads back for another role, so it never makes a revoke. A `USAGE` or `CREATE` a
   * managed role holds itself is read either way, and the schema owner's stays out.
   */
  readonly declaredUsage?: ReadonlyMap<string, readonly string[]>;
  /**
   * Extension names to read even when they are installed in another schema.
   *
   * Each is read as an extension row, with the schema it is really installed
   * in. `okm migrate verify` passes the extensions it replays without moving.
   * A column type or an index operator class also pulls in its extension
   * when that extension lives outside the schema being read.
   */
  readonly hostedExtensions?: readonly string[];
  /**
   * Constraints and indexes whose own names `table()` would reject as reserved words.
   *
   * Set by `okm pull`. Those are left out of the catalog and recorded here. A column
   * may have a reserved name, because every statement quotes it.
   */
  readonly reserved?: IntrospectSkip[];
  /**
   * Functions in a language the catalog cannot hold yet.
   *
   * Only `sql` and `plpgsql` are read. Another language is left out of the
   * catalog and recorded here, never read as `plpgsql`.
   */
  readonly notPulled?: IntrospectSkip[];
  /**
   * Identity keys to leave out before a name is checked.
   *
   * `okm check` and `okm push` pass the keys in `.okm/pull.json`. A recorded
   * name that `table()` would reject is left out. The comparison is the name.
   * Any other recorded column is still built, so push can refuse its drop.
   */
  readonly omit?: ReadonlySet<string>;
  /**
   * Also read the index of a partitioned table that is still invalid, as if it were whole.
   *
   * `okm check` and `okm push` pass it with {@link readLivePartitions}: the plan then goes on with
   * the build, or drops the index when the schema no longer has it.
   */
  readonly unfinishedIndexes?: boolean;
  /**
   * Schemas besides the one read whose functions and procedures are read too.
   *
   * `fn({ schema })` installs a routine in its own schema. A comparison with
   * the declared catalog has to see it there, with its grants. The key is the
   * schema the catalog names. The value is the schema to read, which differs
   * when a replay moved the routine into a scratch schema.
   */
  readonly routineSchemas?: ReadonlyMap<string, string>;
  /**
   * Schemas a trigger's function may live in besides the one read, from the schema to read to
   * the namespace stored on the call.
   *
   * A trigger calls a function in any namespace of the catalog, so the function is read with
   * the trigger. The schemas in `routineSchemas` count too.
   */
  readonly calledSchemas?: ReadonlyMap<string, string>;
  /**
   * The types of the catalog schema, for a read of another schema. A table
   * there may use them, and they are not rows of that read.
   */
  readonly catalogTypes?: CatalogTypes;
  /**
   * Leave the database's event triggers out.
   *
   * A replay skips them, and the ones the database holds call functions in the real schemas,
   * which a read of the scratch ones does not have.
   */
  readonly omitEventTriggers?: boolean;
  /**
   * Leave a series as its counter, functions, trigger, and index.
   *
   * A series of a table in another schema has parts in two, so a reader of several schemas
   * folds once, over all of them.
   */
  readonly keepSeries?: boolean;
  /**
   * Refuse a reserved index name that was not omitted.
   *
   * `okm check` and `okm push` set this. The name is OKM1122, the same
   * error a reserved column raises from `column()`, instead of a drop.
   * Pull does not set it: those names are recorded and left out.
   */
  readonly refuseReserved?: boolean;
};

/** One object pull left out because `table()` rejects its reserved name. */
export type IntrospectSkip = {
  readonly kind: "column" | "constraint" | "index" | "function";
  /** {@link identityKey} of the object that was not stored. */
  readonly key: string;
  /** `table.column` or `table.constraint`. */
  readonly label: string;
  readonly reason: string;
};

/** Why pull leaves out a column, constraint, or index `table()` would reject. */
export const RESERVED_WORD_REASON = "table() rejects a reserved word";

const RESERVED_REASON = RESERVED_WORD_REASON;

function listed(
  options: IntrospectOptions | undefined,
  kind: Exclude<IntrospectSkip["kind"], "function">,
  parent: ObjectRef,
  name: string,
  words: readonly string[],
): boolean {
  const keys = options?.omit;
  if (keys === undefined || keys.size === 0) return false;
  if (!words.some((word) => isReservedIdentifier(word))) return false;
  return keys.has(identityKey({ kind, parent, name }));
}

function refuseReservedIndex(options: IntrospectOptions | undefined, name: string): void {
  if (options?.refuseReserved !== true || !isReservedIdentifier(name)) return;
  catalogError("OKM1122", `index ${name} is a reserved word.`);
}

function leaveReserved(
  skipped: IntrospectSkip[] | undefined,
  kind: Exclude<IntrospectSkip["kind"], "function">,
  parent: ObjectRef,
  name: string,
  words: readonly string[],
): boolean {
  if (skipped === undefined) return false;
  if (!words.some((word) => isReservedIdentifier(word))) return false;
  skipped.push({
    kind,
    key: identityKey({ kind, parent, name }),
    label: `${parent.name}.${name}`,
    reason: RESERVED_REASON,
  });
  return true;
}

/** The managed types of one schema: its names, where Postgres has it, and where the catalog stores it. */
export type CatalogTypes = {
  /** The types that are catalog objects. */
  readonly objects: ReadonlySet<string>;
  /** Those, and the multiranges Postgres creates with a range. */
  readonly names: ReadonlySet<string>;
  readonly schema: string;
  readonly namespace: Namespace;
};

/** `format_type` output: an optional schema, a name, and array brackets. */
const PRINTED_TYPE = /^(?:("(?:[^"]|"")*"|[^".[\]]+)\.)?("(?:[^"]|"")*"|[^".[\]]+)((?:\[\])*)$/;

/**
 * A managed type as the catalog stores it.
 *
 * `format_type` quotes a name that needs it and adds the schema when the
 * search path misses it. The catalog holds the bare name, so a read does not
 * depend on the session. Any other type is returned as printed.
 */
export function storedTypeName(
  printed: string,
  types: readonly Pick<CatalogTypes, "names" | "schema">[],
): string {
  const [, schema, name = "", tail = ""] = PRINTED_TYPE.exec(printed) ?? [];
  const bare = unquotedPathName(name);
  const known = types.some(
    (item) =>
      item.names.has(bare) && (schema === undefined || unquotedPathName(schema) === item.schema),
  );
  return known ? `${bare}${tail}` : printed;
}

/** A connection that can run one query. Parameters are `$1`, `$2`, … */
export type CatalogQuery = {
  /**
   * Runs one query.
   *
   * @param text - SQL
   * @param params - Bound parameters
   * @returns Rows as objects keyed by the select aliases
   */
  query(text: string, params?: readonly string[]): Promise<readonly Record<string, unknown>[]>;
  /**
   * Runs `body` and rolls the statements back.
   *
   * A check reprint uses this to install a missing extension type for the
   * scratch table, then remove it. The body's result is kept.
   */
  isolate?<T>(body: (query: CatalogQuery) => Promise<T>): Promise<T>;
};

const PROVENANCE_NAME = "database";

/**
 * A function's argument types, for `pg_proc p`, in the text {@link splitTypes} reads.
 *
 * Types only. Argument names are left out, and `pg_proc` holds no length or precision.
 */
export const FUNCTION_ARG_TYPES = `(
      select coalesce(string_agg(format_type(t.oid, null), '|' order by t.ord), '')
      from unnest(p.proargtypes) with ordinality as t(oid, ord)
    )`;

/**
 * The foreign keys that stand on a relation by themselves, adopted by no parent's key.
 *
 * The catalog leaves out what a partition holds, so `okm push` reads this beside it: a push that
 * stopped can have committed foreign keys on partitions.
 *
 * @param runner - Catalog query
 * @param schemas - Schemas to read
 * @returns {@link relationConstraint} keys
 */
export async function readHeldForeignKeys(
  runner: CatalogQuery,
  schemas: readonly string[],
): Promise<ReadonlySet<string>> {
  const rows = await runner.query(
    `select n.nspname as schema, c.relname as relation, k.conname as name
     from pg_constraint k
     join pg_class c on c.oid = k.conrelid
     join pg_namespace n on n.oid = c.relnamespace
     where k.contype = 'f' and k.conparentid = 0
       and n.nspname in (${schemas.map((_, index) => `$${String(index + 1)}`).join(", ")})`,
    schemas,
  );
  return new Set(
    rows.map((row) =>
      relationConstraint(String(row["schema"]), String(row["relation"]), String(row["name"])),
    ),
  );
}

/**
 * Every partitioned table with its partitions, and the indexes each of them has.
 *
 * The catalog has the parent's valid indexes only. A plan for this one database reads the rest here,
 * so an index an interrupted build left goes on from what is there.
 *
 * @param runner - Database connection
 * @param schemas - Concrete schema names
 */
export async function readLivePartitions(
  runner: CatalogQuery,
  schemas: readonly string[],
): Promise<LivePartitions> {
  const rows = await runner.query(
    `select n.nspname as schema, root.relname as root, c.relname as name,
       (c.relkind = 'p')::text as partitioned, coalesce(up.relname, '') as parent,
       coalesce((
         select json_agg(json_build_object('name', i.relname, 'valid', x.indisvalid,
           'body', case when x.indisunique then 'unique' else '' end || ${indexBodySql("x.indexrelid")},
           'parent', above.relname) order by i.relname)
         from pg_index x
         join pg_class i on i.oid = x.indexrelid
         left join pg_inherits h on h.inhrelid = x.indexrelid
         left join pg_class above on above.oid = h.inhparent
         where x.indrelid = c.oid
       ), '[]'::json)::text as indexes
     from pg_class root
     join pg_namespace n on n.oid = root.relnamespace
     cross join lateral pg_partition_tree(root.oid) t
     join pg_class c on c.oid = t.relid
     left join pg_class up on up.oid = t.parentrelid
     where root.relkind = 'p' and not root.relispartition
       and n.nspname in (${schemas.map((_, index) => `$${String(index + 1)}`).join(", ")})
     order by t.level desc, c.relname`,
    schemas,
  );
  const found = new Map<string, LivePartition>();
  // The deepest level comes first, so a relation finds its partitions already read.
  const below = new Map<string, LivePartition[]>();
  for (const row of rows) {
    const [schema, root, name] = [text(row, "schema"), text(row, "root"), text(row, "name")];
    const read = JSON.parse(text(row, "indexes")) as readonly (Omit<LiveIndex, "parent"> & {
      readonly parent: string | null;
    })[];
    const relation: LivePartition = {
      name,
      partitioned: text(row, "partitioned") === "true",
      parts: below.get(livePartitionKey(schema, name)) ?? [],
      indexes: read.map(({ parent, ...item }) => (parent === null ? item : { ...item, parent })),
    };
    if (name === root) {
      found.set(livePartitionKey(schema, name), relation);
      continue;
    }
    const key = livePartitionKey(schema, text(row, "parent"));
    below.set(key, [...(below.get(key) ?? []), relation]);
  }
  return found;
}

/** One row per token and dictionary. A configuration an extension owns is left out. */
const SEARCH_LANGUAGES = `
  select c.cfgname as name,
    coalesce(obj_description(c.oid, 'pg_ts_config'), '') as comment,
    coalesce(t.alias, '') as token,
    coalesce(case when dn.nspname = 'pg_catalog' then d.dictname::text
      else dn.nspname || '.' || d.dictname end, '') as dictionary
  from pg_ts_config c
  join pg_namespace n on n.oid = c.cfgnamespace
  left join pg_ts_config_map m on m.mapcfg = c.oid
  left join lateral ts_token_type(c.cfgparser) t on t.tokid = m.maptokentype
  left join pg_ts_dict d on d.oid = m.mapdict
  left join pg_namespace dn on dn.oid = d.dictnamespace
  where n.nspname = $1 and not exists (
    select 1 from pg_depend p
    where p.classid = 'pg_ts_config'::regclass and p.objid = c.oid and p.deptype = 'e')
  order by c.cfgname, m.maptokentype, m.mapseqno
`;

function searchLanguageObjects(
  rows: readonly Record<string, unknown>[],
  namespace: Namespace,
  provenance: Provenance,
): readonly CatalogObject[] {
  const found = new Map<string, { comment: string; mapping: Record<string, string[]> }>();
  for (const row of rows) {
    const name = text(row, "name");
    let entry = found.get(name);
    if (entry === undefined) {
      entry = {
        comment: text(row, "comment"),
        mapping: Object.fromEntries(SEARCH_TOKENS.map((token) => [token, []])),
      };
      found.set(name, entry);
    }
    entry.mapping[text(row, "token")]?.push(text(row, "dictionary"));
  }
  return [...found].map(([name, { comment, mapping }]) =>
    searchLanguageObject({
      namespace,
      name,
      mapping: mapping as unknown as SearchMapping,
      provenance,
      ...(comment.length > 0 ? { comment } : {}),
    }),
  );
}

/**
 * Introspects one concrete schema.
 *
 * Identities use `logical`, not the concrete schema name, so two scratch
 * schemas compare. The default logical namespace is `public`.
 *
 * @param runner - Database connection
 * @param concrete - Schema to read
 * @param logical - Namespace stored on the catalog identities
 * @returns A checked catalog
 */
export async function introspectSchema(
  runner: CatalogQuery,
  concrete: string,
  logical = "public",
  options?: IntrospectOptions,
): Promise<Catalog> {
  const namespace = staticNamespace(logical);
  const provenance: Provenance = { origin: "file", name: PROVENANCE_NAME };
  const params = [concrete];
  const [
    tables,
    columns,
    constraints,
    indexes,
    sequences,
    enums,
    domains,
    composites,
    extensions,
    functions,
    triggers,
    functionDeps,
    views,
    viewDeps,
    policies,
    comments,
    ranges,
    databaseEventTriggers,
    searchLanguages,
  ] = await Promise.all([
    runner.query(TABLES, params),
    runner.query(COLUMNS, params),
    runner.query(CONSTRAINTS, params),
    runner.query(options?.unfinishedIndexes === true ? INDEXES_AND_UNFINISHED : INDEXES, params),
    runner.query(SEQUENCES, params),
    runner.query(ENUMS, params),
    runner.query(DOMAINS, params),
    runner.query(COMPOSITES, params),
    runner.query(EXTENSIONS, [concrete, JSON.stringify(options?.hostedExtensions ?? [])]),
    runner.query(FUNCTIONS, params),
    runner.query(TRIGGERS, params),
    runner.query(FUNCTION_DEPS, params),
    runner.query(VIEWS, params),
    runner.query(VIEW_DEPENDENCIES, params),
    runner.query(POLICIES, params),
    runner.query(COMMENTS, params),
    runner.query(RANGES, params),
    runner.query(EVENT_TRIGGERS, params),
    runner.query(SEARCH_LANGUAGES, params),
  ]);
  const own: CatalogTypes = {
    objects: new Set(),
    names: new Set([
      ...enums.map((row) => text(row, "name")),
      ...domains.map((row) => text(row, "name")),
      ...composites.map((row) => text(row, "type_name")),
      ...ranges.flatMap((row) => [text(row, "name"), text(row, "multirange")]),
    ]),
    schema: concrete,
    namespace,
  };
  const typeHomes = [own, ...(options?.catalogTypes === undefined ? [] : [options.catalogTypes])];
  const objects: CatalogObject[] = [];
  const parents = new Map<string, ObjectRef>();
  const liveChildren = await partitionChildren(runner, concrete);
  // A table with policies carries its row-security flags on them. One without carries them itself.
  const withPolicies = new Set(policies.map((row) => text(row, "table_name")));
  for (const row of tables) {
    const name = text(row, "name");
    const parent: ObjectRef = { namespace, name };
    parents.set(name, parent);
    const method = partitionMethod(text(row, "partstrat"));
    // A key that is one expression has no column list: the text is the key. A key that mixes
    // columns and an expression reads as both, and matches no declaration.
    const partColumns = list(text(row, "partcols"));
    const partExpression = text(row, "partexprs");
    const enable = text(row, "enabled") === "true";
    const force = text(row, "force") === "true";
    const storage = readTableStorage(text(row, "persistence"), row.reloptions);
    objects.push(
      table({
        namespace,
        name,
        provenance,
        ...(storage === undefined ? {} : { storage }),
        ...((enable || force) && !withPolicies.has(name) ? { rowSecurity: { enable, force } } : {}),
        ...(method === undefined || (partColumns.length === 0 && partExpression.length === 0)
          ? {}
          : {
              partition: {
                method,
                columns: partColumns,
                ...(partExpression.length > 0 ? { expression: partExpression } : {}),
                ...(liveChildren.has(name) ? { children: liveChildren.get(name) ?? [] } : {}),
              },
            }),
      }),
    );
  }
  const sequenceIdentity = new Map<string, ObjectIdentity>();
  for (const row of sequences) {
    const name = text(row, "name");
    const dataType = sequenceType(text(row, "type"));
    const ownedTable = text(row, "owned_table");
    const dependencies: ObjectIdentity[] = [];
    if (ownedTable.length > 0) {
      dependencies.push({ kind: "table", namespace, name: ownedTable });
    }
    const min = numberText(row, "min");
    const max = numberText(row, "max");
    const cache = numberText(row, "cache");
    const ownedColumn = text(row, "owned_column");
    const read = sequence({
      namespace,
      name,
      dataType,
      start: numberText(row, "start"),
      increment: numberText(row, "increment"),
      cycle: flag(row, "cycle"),
      provenance,
      ...(dependencies.length > 0 ? { dependencies } : {}),
      ...(min.length > 0 ? { min } : {}),
      ...(max.length > 0 ? { max } : {}),
      ...(cache.length > 0 ? { cache } : {}),
    });
    const ownedBy =
      ownedColumn.length > 0 ? { table: ownedTable, column: ownedColumn } : ("none" as const);
    sequenceIdentity.set(name, read.identity);
    objects.push({ ...read, definition: { ...read.definition, ownedBy } });
  }
  const enumLabels = new Map<string, string[]>();
  for (const row of enums) {
    const name = text(row, "name");
    const labels = enumLabels.get(name) ?? [];
    labels.push(text(row, "label"));
    enumLabels.set(name, labels);
  }
  for (const [name, labels] of enumLabels) {
    objects.push(enumType({ namespace, name, labels, provenance }));
  }
  const domainNames = new Set<string>();
  const domainChecks = new Map<string, { base: string; checks: string[] }>();
  for (const row of domains) {
    const name = text(row, "name");
    const found = domainChecks.get(name) ?? {
      base: storedTypeName(text(row, "base"), typeHomes),
      checks: [],
    };
    const expression = checkExpression(text(row, "definition"));
    if (expression.length > 0) found.checks.push(expression);
    domainChecks.set(name, found);
  }
  for (const [name, domain] of domainChecks) {
    const check = domain.checks.join(" and ");
    if (check.length === 0) continue;
    domainNames.add(name);
    objects.push(domainType({ namespace, name, base: domain.base, check, provenance }));
  }
  const compositeFields = new Map<
    string,
    { name: string; dataType: string; nullable: boolean }[]
  >();
  for (const row of composites) {
    const name = text(row, "type_name");
    const fields = compositeFields.get(name) ?? [];
    fields.push({
      name: text(row, "name"),
      dataType: storedTypeName(text(row, "type"), typeHomes),
      nullable: true,
    });
    compositeFields.set(name, fields);
  }
  const compositeNames = new Set<string>();
  for (const [name, fields] of compositeFields) {
    compositeNames.add(name);
    objects.push(compositeType({ namespace, name, fields, provenance }));
  }
  const rangeNames = new Set<string>();
  for (const row of ranges) {
    const name = text(row, "name");
    rangeNames.add(name);
    const diff = text(row, "subtype_diff");
    const collation = text(row, "collation");
    objects.push(
      rangeType({
        namespace,
        name,
        subtype: storedTypeName(text(row, "subtype"), typeHomes),
        multirange: text(row, "multirange"),
        provenance,
        ...(diff.length > 0 ? { subtypeDiff: diff } : {}),
        ...(collation.length > 0 ? { collation } : {}),
      }),
    );
  }
  objects.push(...searchLanguageObjects(searchLanguages, namespace, provenance));
  const extensionHomes = new Map<string, string>();
  for (const row of extensions) extensionHomes.set(text(row, "name"), text(row, "schema"));
  for (const row of columns) {
    const parentName = text(row, "parent");
    const parent = parents.get(parentName) ?? { namespace, name: parentName };
    const identity = text(row, "identity");
    const generatedFlag = text(row, "generated");
    const generated = generatedFlag === "s" || generatedFlag === "v";
    // A default or generated CASE is printed across lines, like a check. A newline is not stored text.
    const expression = flattenSqlWhitespace(text(row, "expression"));
    const collation = text(row, "collation");
    const sequenceName = text(row, "sequence");
    const extensionName = text(row, "extension");
    const home = extensionName.length > 0 ? extensionHomes.get(extensionName) : undefined;
    const dataType =
      home === undefined
        ? storedTypeName(text(row, "type"), typeHomes)
        : visibleExtensionType(text(row, "type"), home);
    const extra: ObjectIdentity[] = [];
    if (extensionName.length > 0) extra.push({ kind: "extension", name: extensionName });
    const owned = sequenceIdentity.get(sequenceName);
    if (owned !== undefined) extra.push(owned);
    const scalarType = dataType.replace(/(?:\[\])+$/, "");
    if (
      enumLabels.has(scalarType) ||
      domainNames.has(scalarType) ||
      compositeNames.has(scalarType) ||
      rangeNames.has(scalarType)
    ) {
      extra.push({ kind: "type", namespace, name: scalarType });
    }
    const columnName = text(row, "name");
    if (listed(options, "column", parent, columnName, [columnName])) continue;
    const notNull = flag(row, "not_null");
    const unvalidated = notNull ? text(row, "not_null_unvalidated") : "";
    const built: ColumnObject = column({
      parent,
      name: columnName,
      dataType,
      nullable: !notNull,
      provenance,
      ...(extra.length > 0 ? { dependencies: extra } : {}),
      ...(identity === "a" || identity === "d"
        ? {
            identity: identityFromSequence(identity === "a", sequenceName, objects),
          }
        : {}),
      ...(generated ? { generated: { stored: generatedFlag !== "v", expression } } : {}),
      ...(!generated && identity !== "a" && identity !== "d" && expression.length > 0
        ? { defaultExpression: expression }
        : {}),
      ...(collation.length > 0 ? { collation } : {}),
    });
    objects.push(unvalidated.length > 0 ? withUnvalidatedNotNull(built, unvalidated) : built);
  }
  for (const row of constraints) {
    const parentName = text(row, "parent");
    const parent = parents.get(parentName) ?? { namespace, name: parentName };
    const kind = constraintKind(text(row, "contype"));
    const columns = list(text(row, "columns"));
    const name = text(row, "name");
    if (kind === "check" && flag(row, "no_inherit")) {
      catalogError(
        "OKM1020",
        `Check ${parentName}.${name} is NO INHERIT. okmodel cannot represent that clause.`,
      );
    }
    const expression = kind === "check" ? readCheckExpression(row) : "";
    const refTable = text(row, "ref_table");
    const refColumns = list(text(row, "ref_columns"));
    const definition = text(row, "definition");
    const onDelete = actionAfter(definition, "delete");
    const onUpdate = actionAfter(definition, "update");
    const onDeleteColumns = deleteColumnList(definition);
    const matchFull = /\bmatch full\b/i.test(definition);
    if (listed(options, "constraint", parent, name, [name, ...columns, ...refColumns])) continue;
    if (leaveReserved(options?.reserved, "constraint", parent, name, [name])) continue;
    const exclusion = kind === "exclusion" ? readExclusion(definition) : undefined;
    const withoutOverlaps = kind === "primaryKey" && /without overlaps/i.test(definition);
    const period = kind === "foreignKey" && /\bperiod\b/i.test(definition);
    const made = constraint({
      parent,
      constraintKind: kind,
      name,
      // `unique: { name }` stores `name` as the constraint and as nameKey.
      // Reading the SQL name back keeps a pull from planning a rename.
      nameKey:
        kind === "unique"
          ? name
          : kind === "exclusion"
            ? exclusionNameKey(parentName, name)
            : constraintNameKey(kind, parentName, name, columns),
      columns: kind === "exclusion" ? (exclusion?.columns ?? columns) : columns,
      ...(exclusion !== undefined ? { exclusion: exclusion.elements } : {}),
      ...(exclusion?.where !== undefined ? { expression: exclusion.where } : {}),
      ...(withoutOverlaps ? { withoutOverlaps: true as const } : {}),
      ...(period ? { period: true as const } : {}),
      provenance,
      deferrable: flag(row, "deferrable"),
      initially: flag(row, "deferred") ? "deferred" : "immediate",
      nullsNotDistinct: /nulls not distinct/i.test(definition),
      ...(expression.length > 0 ? { expression } : {}),
      ...(refTable.length > 0
        ? {
            references: {
              parent: {
                namespace: referencedNamespace(text(row, "ref_schema"), concrete, namespace),
                name: refTable,
              },
              columns: refColumns,
              ...(onDelete !== undefined ? { onDelete } : {}),
              ...(onUpdate !== undefined ? { onUpdate } : {}),
              ...(matchFull ? { match: "full" as const } : {}),
              ...(onDeleteColumns !== undefined ? { onDeleteColumns } : {}),
            },
          }
        : {}),
    });
    if (kind === "check" && !flag(row, "enforced")) {
      (made.definition as { enforced?: false }).enforced = false;
    }
    objects.push(made);
  }
  const matviewNames = new Set(
    views.filter((row) => text(row, "kind") === "m").map((row) => text(row, "name")),
  );
  for (const row of indexes) {
    const parentName = text(row, "parent");
    const parent = parents.get(parentName) ?? { namespace, name: parentName };
    const indexName = text(row, "name");
    if (matviewNames.has(parentName)) {
      const columns = list(text(row, "columns"));
      if (listed(options, "index", parent, indexName, [indexName, ...columns])) continue;
      if (leaveReserved(options?.reserved, "index", parent, indexName, [indexName])) continue;
      refuseReservedIndex(options, indexName);
      const predicate = text(row, "predicate");
      objects.push(
        materializedViewIndex({
          parent,
          name: indexName,
          unique: flag(row, "is_unique"),
          provenance,
          ...(predicate.length > 0 ? { predicate } : {}),
          ...indexForm(row),
        }),
      );
      continue;
    }
    const columns = list(text(row, "columns"));
    if (listed(options, "index", parent, indexName, [indexName, ...columns])) continue;
    if (leaveReserved(options?.reserved, "index", parent, indexName, [indexName])) continue;
    refuseReservedIndex(options, indexName);
    const predicate = text(row, "predicate");
    objects.push(
      index({
        parent,
        name: indexName,
        nameKey: columns.length > 0 ? columns.join("_") : "expr",
        unique: flag(row, "is_unique"),
        provenance,
        ...(predicate.length > 0 ? { predicate } : {}),
        ...indexForm(row),
      }),
    );
  }
  for (const row of extensions) {
    const name = text(row, "name");
    const version = text(row, "version");
    objects.push(
      extensionObject({
        name,
        schema: text(row, "schema"),
        relocatable: flag(row, "relocatable"),
        ...(version.length > 0 ? { version } : {}),
        provenance: { origin: "extension", name },
      }),
    );
  }
  const storedType = (printed: string): string => storedTypeName(printed, typeHomes);
  const storedTypes = (value: string): string[] => splitTypes(value).map(storedType);
  const readRoutines = (
    rows: readonly Record<string, unknown>[],
    deps: readonly Record<string, unknown>[],
    home: ReturnType<typeof staticNamespace>,
  ): void => {
    const atomicEdges = new Map<string, ObjectIdentity[]>();
    for (const row of deps) {
      // A table of another schema is not a row of this read, so it has no edge to hold.
      if (text(row, "schema") !== concrete) continue;
      const key = `${text(row, "name")}(${text(row, "arg_types")})`;
      const edges = atomicEdges.get(key) ?? [];
      const tableName = text(row, "table");
      const columnName = text(row, "column");
      if (columnName.length > 0) {
        edges.push({
          kind: "column",
          parent: { namespace, name: tableName },
          name: columnName,
        });
      } else if (tableName.length > 0) {
        edges.push({ kind: "table", namespace, name: tableName });
      }
      atomicEdges.set(key, edges);
    }
    for (const row of rows) {
      const name = text(row, "name");
      const language = text(row, "language");
      const identityTypes = storedTypes(text(row, "identity_types"));
      const procedure = text(row, "kind") === "p";
      if (language !== "sql" && language !== "plpgsql") {
        options?.notPulled?.push({
          kind: "function",
          key: identityKey({
            kind: "function",
            namespace: home,
            name,
            argTypes: identityTypes,
          }),
          label: name,
          reason: `not pulled yet: language ${language}`,
        });
        continue;
      }
      const modes = parseModes(text(row, "arg_modes"));
      if (modes.some((mode) => mode === "variadic")) {
        options?.notPulled?.push({
          kind: "function",
          key: identityKey({
            kind: "function",
            namespace: home,
            name,
            argTypes: identityTypes,
          }),
          label: name,
          reason: "not pulled yet: variadic",
        });
        continue;
      }
      const source = text(row, "body");
      const atomic = language === "sql" && source.length === 0;
      const body = atomic ? atomicBody(text(row, "definition")) : source;
      const searchPath = searchPathOf(text(row, "config"));
      const key = `${name}(${text(row, "identity_types")})`;
      const control = procedure ? routineControl(body) : undefined;
      objects.push(
        functionObject({
          namespace: home,
          name,
          arguments: argumentList(
            row.arg_names,
            storedTypes(text(row, "arg_types")),
            modes,
            text(row, "arg_defaults"),
          ),
          returns: procedure ? "" : storedType(text(row, "returns")),
          language,
          ...(procedure ? {} : { volatility: volatilityOf(text(row, "volatility")) }),
          security: flag(row, "security") ? "definer" : "invoker",
          ...(procedure ? {} : parallelOf(text(row, "parallel"))),
          body,
          ...(searchPath !== undefined ? { searchPath } : {}),
          ...(atomic ? { atomic: true } : {}),
          ...(procedure ? { routine: "procedure" as const } : {}),
          ...(control?.commits === true ? { commits: true as const } : {}),
          provenance,
          ...(atomic ? { dependencies: atomicEdges.get(key) ?? [] } : {}),
        }),
      );
    }
  };
  readRoutines(functions, functionDeps, namespace);
  // The comments of each other schema a function is read from, with where the catalog stores it.
  const routineComments: RoutineComments[] = [];
  // The namespace each schema is stored as, for a function that lives outside the one read.
  const calledHomes = new Map(options?.calledSchemas);
  for (const [named, read] of options?.routineSchemas ?? []) calledHomes.set(read, named);
  // A function okm made in a namespace the schema no longer names, which its trigger still
  // calls. It keeps its schema's name, so a plan can move the trigger off it.
  for (const row of triggers) {
    const schema = text(row, "function_schema");
    if (text(row, "own_function") === "true" && !calledHomes.has(schema)) {
      calledHomes.set(schema, schema);
    }
  }
  calledHomes.delete(concrete);
  const calledNamespace = (schema: string) => {
    const named = calledHomes.get(schema);
    return named === undefined
      ? referencedNamespace(schema, concrete, namespace)
      : staticNamespace(named);
  };
  for (const [named, read] of options?.routineSchemas ?? []) {
    if (read === concrete) continue;
    const [rows, deps, described] = await Promise.all([
      runner.query(FUNCTIONS, [read]),
      runner.query(FUNCTION_DEPS, [read]),
      runner.query(COMMENTS, [read]),
    ]);
    readRoutines(rows, deps, staticNamespace(named));
    routineComments.push({ namespace: staticNamespace(named), rows: described });
  }
  const eventTriggers = options?.omitEventTriggers === true ? [] : databaseEventTriggers;
  // A trigger's function outside what was read above. It is plpgsql, so it has no atomic edges.
  const known = new Set(objects.map((object) => identityKey(object.identity)));
  const elsewhere = new Map<string, Set<string>>();
  for (const row of [...triggers, ...eventTriggers]) {
    const schema = text(row, "function_schema");
    const home = calledHomes.get(schema);
    if (home === undefined) continue;
    const name = text(row, "function");
    // A trigger function has no arguments.
    const call = {
      kind: "function",
      namespace: staticNamespace(home),
      name,
      argTypes: [],
    } as const;
    if (known.has(identityKey(call))) continue;
    elsewhere.set(schema, (elsewhere.get(schema) ?? new Set()).add(name));
  }
  for (const [schema, names] of elsewhere) {
    const [rows, described] = await Promise.all([
      runner.query(FUNCTIONS, [schema]),
      runner.query(COMMENTS, [schema]),
    ]);
    const home = staticNamespace(calledHomes.get(schema) as string);
    readRoutines(
      rows.filter((row) => names.has(text(row, "name"))),
      [],
      home,
    );
    routineComments.push({ namespace: home, rows: described });
  }
  for (const row of triggers) {
    const bits = Number(text(row, "tgtype"));
    const updateOf = list(text(row, "update_of"));
    const when = unwrapTriggerWhen(text(row, "predicate"));
    const argTypes = storedTypes(text(row, "arg_types"));
    const oldTable = text(row, "old_table");
    const newTable = text(row, "new_table");
    objects.push(
      triggerObject({
        parent: { namespace, name: text(row, "parent") },
        name: text(row, "name"),
        timing: triggerTiming(bits),
        events: triggerEvents(bits),
        level: (bits & 1) === 1 ? "row" : "statement",
        calls: {
          namespace: calledNamespace(text(row, "function_schema")),
          name: text(row, "function"),
          argTypes,
        },
        ...(updateOf.length > 0 ? { updateOf } : {}),
        ...(when.length > 0 ? { when } : {}),
        ...(oldTable.length > 0 || newTable.length > 0
          ? {
              referencing: {
                ...(oldTable.length > 0 ? { old: oldTable } : {}),
                ...(newTable.length > 0 ? { new: newTable } : {}),
              },
            }
          : {}),
        provenance,
      }),
    );
  }
  for (const row of eventTriggers) {
    const tags = text(row, "tags").length === 0 ? [] : text(row, "tags").split("|");
    const comment = text(row, "comment");
    const enabled = eventEnabled(text(row, "enabled"));
    objects.push(
      eventTriggerObject({
        name: text(row, "name"),
        event: eventName(text(row, "event")),
        enabled,
        calls: {
          namespace: calledNamespace(text(row, "function_schema")),
          name: text(row, "function"),
          argTypes: [],
        },
        ...(tags.length > 0 ? { tags } : {}),
        provenance,
        ...(comment.length > 0 ? { comment } : {}),
      }),
    );
  }
  for (const row of views) {
    const kind = text(row, "kind") === "m" ? "materializedView" : "view";
    const columns = printedColumns(text(row, "columns")).map((column) => ({
      ...column,
      dataType: storedTypeName(column.dataType, typeHomes),
    }));
    const query = normaliseViewQuery(text(row, "query"));
    const name = text(row, "name");
    const invoker = kind === "view" && securityInvokerOption(text(row, "options"));
    const parsed = viewOptionsOf(text(row, "options"));
    if (kind === "materializedView") {
      const method = text(row, "access_method");
      const space = text(row, "tablespace");
      objects.push(
        materializedViewObject({
          namespace,
          name,
          columns,
          query,
          provenance,
          ...(method.length > 0 && method !== "heap" ? { using: method } : {}),
          ...(parsed.storage.length > 0 ? { storage: parsed.storage } : {}),
          ...(space.length > 0 ? { tablespace: space } : {}),
        }),
      );
    } else {
      objects.push(
        viewObject({
          namespace,
          name,
          columns,
          query,
          provenance,
          ...(invoker ? { securityInvoker: true as const } : {}),
          ...(parsed.barrier ? { securityBarrier: true as const } : {}),
          ...(parsed.checkOption !== undefined ? { checkOption: parsed.checkOption } : {}),
        }),
      );
    }
  }
  for (const row of policies) {
    const parentName = text(row, "table_name");
    const parent = parents.get(parentName);
    if (parent === undefined) continue;
    const command = policyCommand(text(row, "command"));
    if (command === undefined) continue;
    // A subquery is pretty-printed across lines, like CASE in a check.
    const using = flattenSqlWhitespace(text(row, "using_expr"));
    const check = flattenSqlWhitespace(text(row, "check_expr"));
    const roles = text(row, "roles");
    const comment = text(row, "comment");
    const legacy =
      (command === "all" || command === "select") &&
      text(row, "permissive") !== "false" &&
      roles.length === 0 &&
      (check.length === 0 || check === using);
    objects.push(
      policyObject({
        parent,
        name: text(row, "name"),
        command,
        expression: command === "insert" && using.length === 0 ? check : using,
        force: text(row, "force") === "true",
        ...(text(row, "enabled") === "true" ? {} : { disabled: true as const }),
        ...(legacy
          ? {}
          : {
              ...(text(row, "permissive") === "false" ? { restrictive: true as const } : {}),
              ...(roles.length === 0 ? {} : { roles: roles.split(",") }),
              ...(check.length > 0 && check !== using && command !== "insert" ? { check } : {}),
              ...(command === "insert" ? { checkOnly: true as const } : {}),
            }),
        ...(comment.length > 0 ? { comment } : {}),
        provenance,
        dependencies: [{ kind: "table", namespace, name: parentName }],
      }),
    );
  }
  const viewEdges = viewDependencyEdges(
    viewDeps,
    (schema) => (schema === concrete ? namespace : staticNamespace(schema)),
    objects,
  );
  for (let index = 0; index < objects.length; index += 1) {
    const object = objects[index];
    if (object === undefined) continue;
    if (object.kind !== "view" && object.kind !== "materializedView") continue;
    const dependencies = viewEdges.get(object.identity.name);
    if (dependencies === undefined || dependencies.length === 0) continue;
    objects[index] =
      object.kind === "view"
        ? viewObject({
            namespace,
            name: object.identity.name,
            columns: object.definition.columns,
            query: object.definition.query,
            provenance,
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
          })
        : materializedViewObject({
            namespace,
            name: object.identity.name,
            columns: object.definition.columns,
            query: object.definition.query,
            provenance,
            dependencies,
            ...(object.definition.refresh !== undefined
              ? { refresh: object.definition.refresh }
              : {}),
            ...(object.definition.populate !== undefined
              ? { populate: object.definition.populate }
              : {}),
            ...(object.definition.using !== undefined ? { using: object.definition.using } : {}),
            ...(object.definition.storage !== undefined
              ? { storage: object.definition.storage }
              : {}),
            ...(object.definition.tablespace !== undefined
              ? { tablespace: object.definition.tablespace }
              : {}),
          });
  }
  if (options?.managedRoles !== undefined) {
    objects.push(
      ...(await readPrivileges(
        runner,
        concrete,
        logical,
        namespace,
        provenance,
        objects,
        options.managedRoles,
        options.declaredUsage,
        storedTypes,
        options.routineSchemas,
      )),
    );
  }
  await includeOutsideReferences(runner, logical, provenance, objects);
  alignCompositeNulls(objects);
  applyComments(objects, { namespace, rows: comments }, routineComments, storedTypes);
  const read = catalog(objects);
  return options?.keepSeries === true ? read : foldSeries(read);
}

/**
 * Introspects the catalog schema and the schemas that tables declare with `namespace`.
 *
 * Each extra schema is read the way the catalog schema is. Only what belongs to a table stays:
 * the tables, their columns, constraints, indexes, policies, triggers, owned sequences, and the
 * grants on them and on the schema. A routine, a view, and a type there are read through their
 * own declarations, and a role is read once. A table the catalog schema read only as a foreign-key
 * target is replaced by the table that was read in full.
 *
 * @param runner - Database connection
 * @param concrete - Catalog schema to read
 * @param logical - Namespace stored on the catalog identities
 * @param options - The options {@link introspectSchema} takes
 * @param tables - Extra schemas to read, from the namespace stored on the identities to the schema
 * @returns A checked catalog, the same as {@link introspectSchema} when `tables` is empty
 */
export async function introspectNamespaces(
  runner: CatalogQuery,
  concrete: string,
  logical: string,
  options: IntrospectOptions | undefined,
  tables: ReadonlyMap<string, string>,
): Promise<Catalog> {
  if (tables.size === 0) return introspectSchema(runner, concrete, logical, options);
  // A trigger in one namespace may call a function in any other, so every read resolves all of
  // them. The catalog schema is last: it is stored as `logical`.
  const calledSchemas = new Map([...tables].map(([name, schema]) => [schema, name]));
  for (const [name, schema] of options?.routineSchemas ?? []) calledSchemas.set(schema, name);
  calledSchemas.set(concrete, logical);
  const base = await introspectSchema(runner, concrete, logical, {
    ...options,
    calledSchemas,
    keepSeries: true,
  });
  const names = new Set(tables.keys());
  const kept = base.objects.filter(
    (object) =>
      !(
        (object.kind === "table" || object.kind === "column") &&
        names.has(tableNamespaceName(object) ?? "")
      ),
  );
  const seen = new Set(kept.map((object) => identityKey(object.identity)));
  const { routineSchemas: _routines, ...rest } = options ?? {};
  const objects: CatalogObject[] = [...kept];
  const aliases = new Map<string, string>();
  if (concrete !== logical) aliases.set(concrete, logical);
  const typeObjects = base.objects.filter((object) => object.kind === "type");
  const catalogTypes: CatalogTypes = {
    objects: new Set(typeObjects.map((object) => object.identity.name)),
    names: new Set(
      typeObjects.flatMap((object) => {
        const multirange = "multirange" in object.definition ? object.definition.multirange : [];
        return [object.identity.name, ...[multirange].flat()];
      }),
    ),
    schema: concrete,
    namespace: staticNamespace(logical),
  };
  for (const [name, schema] of tables) {
    if (schema !== name) aliases.set(schema, name);
    const part = await introspectSchema(runner, schema, name, {
      ...rest,
      calledSchemas,
      catalogTypes,
      keepSeries: true,
    });
    for (const object of part.objects) {
      // A series folds below, so its functions come from every schema they are in.
      if (!belongsToTable(object, name) && !isSeriesFunction(object, name)) continue;
      const key = identityKey(object.identity);
      if (seen.has(key)) continue;
      seen.add(key);
      objects.push(usingCatalogType(object, catalogTypes));
    }
  }
  // PostgreSQL prints a sequence's schema only when the search path misses it. Say it the way
  // placement declares it, so the read does not depend on the session.
  const defaulted = qualifyDefaults(objects, logical);
  // A replay reads each namespace from a scratch schema. A reference that names the scratch
  // schema is the namespace the catalog stores.
  const named =
    aliases.size === 0 ? defaulted : defaulted.map((object) => renamedRefs(object, aliases));
  return foldSeries(catalog(named));
}

/**
 * The edge from a column in another schema to the catalog-schema type it uses.
 *
 * That type is not a row of the column's own read, so the edge is added here,
 * where the two reads are one catalog.
 */
function usingCatalogType(object: CatalogObject, types: CatalogTypes): CatalogObject {
  if (object.kind !== "column") return object;
  const name = object.definition.dataType.replace(/(?:\[\])+$/, "");
  if (!types.objects.has(name)) return object;
  const edge = { target: { kind: "type" as const, namespace: types.namespace, name } };
  return { ...object, dependencies: [...object.dependencies, edge] };
}

function renamedRef(ref: ObjectRef, aliases: ReadonlyMap<string, string>): ObjectRef {
  if (ref.namespace.form !== "static") return ref;
  const logical = aliases.get(ref.namespace.name);
  return logical === undefined ? ref : { ...ref, namespace: staticNamespace(logical) };
}

/** `object` with its foreign-key target and dependency edges moved from scratch schemas to their namespaces. */
function renamedRefs(object: CatalogObject, aliases: ReadonlyMap<string, string>): CatalogObject {
  let changed = false;
  const dependencies = object.dependencies.map((edge) => {
    const target = edge.target;
    let next: ObjectIdentity = target;
    if (target.kind === "table" || target.kind === "sequence" || target.kind === "type") {
      const moved = renamedRef(target, aliases);
      if (moved !== (target as ObjectRef)) next = { ...target, namespace: moved.namespace };
    } else if (
      target.kind === "column" ||
      target.kind === "index" ||
      target.kind === "constraint" ||
      target.kind === "trigger" ||
      target.kind === "policy"
    ) {
      const parent = renamedRef(target.parent, aliases);
      if (parent !== target.parent) next = { ...target, parent };
    }
    if (next === target) return edge;
    changed = true;
    return { target: next };
  });
  const references = object.kind === "constraint" ? object.definition.references : undefined;
  const parent = references === undefined ? undefined : renamedRef(references.parent, aliases);
  if (
    object.kind === "constraint" &&
    references !== undefined &&
    parent !== undefined &&
    parent !== references.parent
  ) {
    return {
      ...object,
      definition: { ...object.definition, references: { ...references, parent } },
      dependencies: changed ? dependencies : object.dependencies,
    } as CatalogObject;
  }
  return changed ? ({ ...object, dependencies } as CatalogObject) : object;
}

/** The namespace of a table or of a column's table, when it is static. */
function tableNamespaceName(object: CatalogObject): string | undefined {
  const namespace =
    object.kind === "table"
      ? object.identity.namespace
      : object.kind === "column"
        ? object.identity.parent.namespace
        : undefined;
  return namespace?.form === "static" ? namespace.name : undefined;
}

/** Whether `object` is a table of `schema`, or hangs on one, or is a grant on one or on the schema. */
function belongsToTable(object: CatalogObject, schema: string): boolean {
  const identity = object.identity;
  switch (identity.kind) {
    case "table":
    case "sequence":
      return identity.namespace.form === "static" && identity.namespace.name === schema;
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return (
        identity.parent.namespace.form === "static" && identity.parent.namespace.name === schema
      );
    case "grant":
      return (
        identity.object.namespace.form === "static" &&
        identity.object.namespace.name === schema &&
        (identity.object.kind === "table" ||
          identity.object.kind === "sequence" ||
          identity.object.kind === "namespace")
      );
    default:
      return false;
  }
}

function alignCompositeNulls(objects: CatalogObject[]): void {
  const types = new Map<
    string,
    { name: string; dataType: string; nullable: boolean; comment?: string }[]
  >();
  for (const object of objects) {
    if (object.kind !== "type" || !("fields" in object.definition)) continue;
    types.set(
      object.identity.name,
      object.definition.fields.map((field) => ({ ...field })),
    );
  }
  if (types.size === 0) return;
  const columns = new Map<string, string>();
  for (const object of objects) {
    if (object.kind !== "column") continue;
    columns.set(
      `${object.identity.parent.name}.${object.identity.name}`,
      object.definition.dataType,
    );
  }
  for (const object of objects) {
    if (object.kind !== "constraint" || object.definition.constraintKind !== "check") continue;
    const expression = object.definition.expression;
    if (expression === undefined) continue;
    const column = object.definition.columns[0];
    if (column === undefined) continue;
    const dataType = columns.get(`${object.identity.parent.name}.${column}`);
    if (dataType === undefined) continue;
    const scalar = dataType.replace(/(?:\[\])+$/, "");
    markRequired(types, scalar, `(${column.replaceAll('"', "")})`, expression.toLowerCase());
  }
  for (let index = 0; index < objects.length; index += 1) {
    const object = objects[index];
    if (object === undefined || object.kind !== "type" || !("fields" in object.definition))
      continue;
    const fields = types.get(object.identity.name);
    if (fields === undefined) continue;
    objects[index] = compositeType({
      namespace: object.identity.namespace,
      name: object.identity.name,
      fields,
      owner: object.owner,
      provenance: object.provenance,
      dependencies: object.dependencies.map((edge) => edge.target),
      ...(object.comment !== undefined ? { comment: object.comment } : {}),
    });
  }
}

/**
 * Marks the fields a check requires, following nested composites.
 *
 * PostgreSQL prints the first level as `(col).field` and a nested one as `(col).field.inner`. A
 * nested composite is required when one of its own fields is, unless the check also lets the whole
 * value be null.
 *
 * @param types - Composite fields by type name, updated in place
 * @param typeName - Composite type of the value `access` reads
 * @param access - How the check spells the value, such as `(home)` or `(home).geo`
 * @param expression - Lowercased check text
 * @returns Whether a field of this type, at any depth, is required
 */
function markRequired(
  types: ReadonlyMap<string, { name: string; dataType: string; nullable: boolean }[]>,
  typeName: string,
  access: string,
  expression: string,
): boolean {
  const fields = types.get(typeName);
  if (fields === undefined) return false;
  let required = false;
  for (const field of fields) {
    const path = `${access}.${field.name}`.toLowerCase();
    if (expression.includes(`${path} is not null`)) {
      field.nullable = false;
      required = true;
    }
    const nested = field.dataType.replace(/(?:\[\])+$/, "");
    if (field.dataType === nested && types.has(nested)) {
      const inner = markRequired(types, nested, path, expression);
      if (inner && !expression.includes(`${path} is not distinct from null`))
        field.nullable = false;
      required ||= inner;
    }
  }
  return required;
}

/**
 * Adds a foreign-key target that lives in another schema.
 *
 * Introspection reads one schema. A target in that schema is already in
 * `objects` under `logical`. `catalog()` still requires a target that lives
 * elsewhere, and its columns. The stored catalog marks those objects external,
 * so a plan does not emit DDL for them.
 */
async function includeOutsideReferences(
  runner: CatalogQuery,
  logical: string,
  provenance: Provenance,
  objects: CatalogObject[],
): Promise<void> {
  const wanted = new Map<string, { readonly schema: string; readonly name: string }>();
  for (const object of objects) {
    if (object.kind !== "constraint" || object.definition.references === undefined) continue;
    const parent = object.definition.references.parent;
    if (parent.namespace.form !== "static" || parent.namespace.name === logical) continue;
    wanted.set(`${parent.namespace.name}.${parent.name}`, {
      schema: parent.namespace.name,
      name: parent.name,
    });
  }
  for (const target of wanted.values()) {
    const namespace = staticNamespace(target.schema);
    const parent = { namespace, name: target.name };
    objects.push(table({ namespace, name: target.name, provenance }));
    const rows = await runner.query(OUTSIDE_COLUMNS, [target.schema, target.name]);
    for (const row of rows) {
      const notNull = flag(row, "not_null");
      const unvalidated = notNull ? text(row, "not_null_unvalidated") : "";
      const outside = column({
        parent,
        name: text(row, "name"),
        dataType: text(row, "type"),
        nullable: !notNull,
        provenance,
      });
      objects.push(unvalidated.length > 0 ? withUnvalidatedNotNull(outside, unvalidated) : outside);
    }
  }
}

const EMITTED = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "MAINTAIN",
  "EXECUTE",
  "USAGE",
  "CREATE",
]);

const ROLES = `select rolname, rolcanlogin, rolinherit from pg_roles where rolname !~ '^pg_'`;

const RELATION_GRANTS = `select c.relname as name,
  case c.relkind when 'v' then 'view' when 'm' then 'materializedView' when 'S' then 'sequence' else 'table' end as kind,
  r.rolname as role, a.privilege_type as privilege
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join lateral aclexplode(c.relacl) as a
  join pg_roles r on r.oid = a.grantee
  where n.nspname = $1
    and c.relkind in ('r', 'p', 'v', 'm', 'S')
    and c.relacl is not null
    and a.grantee <> 0
    and a.grantee <> c.relowner
    and not exists (select 1 from pg_inherits i where i.inhrelid = c.oid)
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
    )`;

const FUNCTION_GRANTS = `select p.proname as name,
  ${FUNCTION_ARG_TYPES} as args,
  r.rolname as role, a.privilege_type as privilege
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join lateral aclexplode(p.proacl) as a
  join pg_roles r on r.oid = a.grantee
  where n.nspname = $1
    and p.proacl is not null
    and a.grantee <> 0
    and a.grantee <> p.proowner
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    )`;

const COLUMN_GRANTS = `select c.relname as name,
  case c.relkind when 'v' then 'view' when 'm' then 'materializedView' else 'table' end as kind,
  a.attname as column_name,
  r.rolname as role, x.privilege_type as privilege
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  cross join lateral aclexplode(a.attacl) as x
  join pg_roles r on r.oid = x.grantee
  where n.nspname = $1
    and c.relkind in ('r', 'p', 'v', 'm')
    and a.attacl is not null
    and x.grantee <> 0
    and x.grantee <> c.relowner`;

const PUBLIC_USAGE = `select 1 as ok
  from pg_namespace n
  cross join lateral aclexplode(n.nspacl) as a
  where n.nspname = $1 and a.grantee = 0 and a.privilege_type = 'USAGE'
  limit 1`;

/**
 * `USAGE` and `CREATE` on the schema for a role that is not the owner.
 *
 * Public and the owner stay out. The owner keeps those privileges implicitly.
 */
const SCHEMA_GRANTS = `select r.rolname as role, a.privilege_type as privilege
  from pg_namespace n
  cross join lateral aclexplode(n.nspacl) as a
  join pg_roles r on r.oid = a.grantee
  where n.nspname = $1
    and n.nspacl is not null
    and a.grantee <> 0
    and a.grantee <> n.nspowner
    and a.privilege_type in ('USAGE', 'CREATE')`;

/** `USAGE` on an enum, a domain, a composite, or a range. */
const TYPE_GRANTS = `select t.typname as name, r.rolname as role, a.privilege_type as privilege
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  cross join lateral aclexplode(t.typacl) as a
  join pg_roles r on r.oid = a.grantee
  where n.nspname = $1
    and t.typtype in ('e', 'd', 'c', 'r')
    and t.typacl is not null
    and a.grantee <> 0
    and a.grantee <> t.typowner`;

const DEFAULT_PRIVILEGES = `select owner_role.rolname as for_role, grantee.rolname as grantee,
  case d.defaclobjtype when 'S' then 'sequence' when 'f' then 'function' else 'table' end as object_kind,
  a.privilege_type as privilege
  from pg_default_acl d
  join pg_namespace n on n.oid = d.defaclnamespace
  join pg_roles owner_role on owner_role.oid = d.defaclrole
  cross join lateral aclexplode(d.defaclacl) as a
  join pg_roles grantee on grantee.oid = a.grantee
  where n.nspname = $1
    and d.defaclobjtype in ('r', 'S', 'f')
    and a.grantee <> 0`;

async function readPrivileges(
  runner: CatalogQuery,
  concrete: string,
  logical: string,
  namespace: ReturnType<typeof staticNamespace>,
  provenance: Provenance,
  built: readonly CatalogObject[],
  managedRoles: readonly string[],
  declaredUsage: ReadonlyMap<string, readonly string[]> | undefined,
  storedTypes: (printed: string) => readonly string[],
  routineSchemas: ReadonlyMap<string, string> = new Map(),
): Promise<CatalogObject[]> {
  const managed = new Set(managedRoles);
  const [roles, relations, functions, defaults, columns, publicUsage, types, schemas] =
    await Promise.all([
      runner.query(ROLES, []),
      runner.query(RELATION_GRANTS, [concrete]),
      runner.query(FUNCTION_GRANTS, [concrete]),
      runner.query(DEFAULT_PRIVILEGES, [concrete]),
      runner.query(COLUMN_GRANTS, [concrete]),
      runner.query(PUBLIC_USAGE, [concrete]),
      runner.query(TYPE_GRANTS, [concrete]),
      runner.query(SCHEMA_GRANTS, [concrete]),
    ]);
  const objects: CatalogObject[] = [];
  for (const row of roles) {
    const name = text(row, "rolname");
    objects.push(
      roleObject({
        name,
        login: flag(row, "rolcanlogin"),
        inherit: flag(row, "rolinherit"),
        owner: managed.has(name) ? "managed" : "external",
        provenance,
      }),
    );
  }
  for (const row of relations) {
    const kind = grantKind(text(row, "kind"));
    const name = text(row, "name");
    const privilege = text(row, "privilege").toUpperCase();
    const target = built.find((object) => privilegeTarget(object) === `${kind}:${name}`);
    if (!EMITTED.has(privilege) || target === undefined) continue;
    objects.push(
      grantObject({
        role: text(row, "role"),
        object: { kind, namespace, name },
        privilege,
        provenance,
        dependencies: [{ kind: "role", name: text(row, "role") }, target.identity],
      }),
    );
  }
  const routineGrants: readonly {
    readonly rows: readonly Record<string, unknown>[];
    readonly home: ReturnType<typeof staticNamespace>;
    readonly schemaName: string;
  }[] = [
    { rows: functions, home: namespace, schemaName: logical },
    ...(await Promise.all(
      [...routineSchemas]
        .filter(([, read]) => read !== concrete)
        .map(async ([named, read]) => ({
          rows: await runner.query(FUNCTION_GRANTS, [read]),
          home: staticNamespace(named),
          schemaName: named,
        })),
    )),
  ];
  // A role that runs a routine in another schema needs USAGE on that schema, so it is read back.
  for (const [named, read] of routineSchemas) {
    if (read === concrete) continue;
    const [own, held] = await Promise.all([
      runner.query(SCHEMA_GRANTS, [read]),
      runner.query(PUBLIC_USAGE, [read]),
    ]);
    objects.push(
      ...schemaGrants(
        own.filter((row) => text(row, "privilege").toUpperCase() === "USAGE"),
        held.length > 0 ? declaredUsage?.get(named) : undefined,
      ).map((grant) => namespaceGrant(grant, staticNamespace(named), named, provenance)),
    );
  }
  for (const { rows, home, schemaName } of routineGrants) {
    for (const row of rows) {
      const privilege = text(row, "privilege").toUpperCase();
      const name = routineGrantName({
        name: text(row, "name"),
        argTypes: storedTypes(text(row, "args")),
      });
      const target = built.find(
        (object) =>
          object.kind === "function" &&
          privilegeTarget(object) === `function:${name}` &&
          object.identity.namespace.form === "static" &&
          object.identity.namespace.name === schemaName,
      );
      if (!EMITTED.has(privilege) || target === undefined || target.kind !== "function") continue;
      const kind = target.definition.routine === "procedure" ? "procedure" : "function";
      objects.push(
        grantObject({
          role: text(row, "role"),
          object: { kind, namespace: home, name },
          privilege,
          provenance,
          dependencies: [{ kind: "role", name: text(row, "role") }, target.identity],
        }),
      );
    }
  }
  for (const row of defaults) {
    const privilege = text(row, "privilege").toUpperCase();
    if (!EMITTED.has(privilege)) continue;
    const forRole = text(row, "for_role");
    const grantee = text(row, "grantee");
    objects.push(
      defaultPrivilegeObject({
        forRole,
        namespace,
        objectKind: text(row, "object_kind"),
        grantee,
        privilege,
        provenance,
        dependencies: [
          { kind: "role", name: forRole },
          { kind: "role", name: grantee },
        ],
      }),
    );
  }
  const grouped = new Map<
    string,
    {
      role: string;
      kind: "table" | "view" | "materializedView";
      name: string;
      privilege: string;
      columns: string[];
    }
  >();
  for (const row of columns) {
    const privilege = text(row, "privilege").toUpperCase();
    if (
      privilege !== "SELECT" &&
      privilege !== "INSERT" &&
      privilege !== "UPDATE" &&
      privilege !== "REFERENCES"
    ) {
      continue;
    }
    const kind = grantKind(text(row, "kind"));
    if (kind !== "table" && kind !== "view" && kind !== "materializedView") continue;
    const name = text(row, "name");
    const role = text(row, "role");
    const key = `${role}\0${kind}\0${name}\0${privilege}`;
    const current = grouped.get(key) ?? {
      role,
      kind,
      name,
      privilege,
      columns: [],
    };
    current.columns.push(text(row, "column_name"));
    grouped.set(key, current);
  }
  for (const group of grouped.values()) {
    const target = built.find(
      (object) => privilegeTarget(object) === `${group.kind}:${group.name}`,
    );
    if (target === undefined) continue;
    objects.push(
      grantObject({
        role: group.role,
        object: { kind: group.kind, namespace, name: group.name },
        privilege: columnPrivilege(group.privilege, group.columns),
        provenance,
        dependencies: [{ kind: "role", name: group.role }, target.identity],
      }),
    );
  }
  for (const row of types) {
    const privilege = text(row, "privilege").toUpperCase();
    const role = text(row, "role");
    const name = text(row, "name");
    const target = built.find((object) => privilegeTarget(object) === `type:${name}`);
    if (!EMITTED.has(privilege) || !managed.has(role) || target === undefined) continue;
    objects.push(
      grantObject({
        role,
        object: { kind: "type", namespace, name },
        privilege,
        provenance,
        dependencies: [{ kind: "role", name: role }, target.identity],
      }),
    );
  }
  objects.push(
    ...schemaGrants(schemas, publicUsage.length > 0 ? declaredUsage?.get(logical) : undefined).map(
      (grant) => namespaceGrant(grant, namespace, logical, provenance),
    ),
  );
  return objects;

  /** The schema privileges a managed role holds: its own, and `PUBLIC`'s where declared. */
  function schemaGrants(
    own: readonly Record<string, unknown>[],
    throughPublic: readonly string[] = [],
  ): readonly SchemaGrant[] {
    const held = new Map<string, SchemaGrant>();
    for (const row of own) {
      const privilege = text(row, "privilege").toUpperCase();
      const role = text(row, "role");
      if (!EMITTED.has(privilege) || !managed.has(role)) continue;
      held.set(`${role}\0${privilege}`, { role, privilege });
    }
    for (const role of throughPublic) {
      if (!managed.has(role) && role !== "public") continue;
      held.set(`${role}\0USAGE`, { role, privilege: "USAGE" });
    }
    return [...held.values()];
  }
}

type SchemaGrant = { readonly role: string; readonly privilege: string };

function namespaceGrant(
  { role, privilege }: SchemaGrant,
  namespace: ReturnType<typeof staticNamespace>,
  name: string,
  provenance: Provenance,
): CatalogObject {
  return grantObject({
    role,
    object: { kind: "namespace", namespace, name },
    privilege,
    provenance,
    dependencies: [{ kind: "role", name: role }],
  });
}

function privilegeTarget(object: CatalogObject): string {
  if (
    object.kind === "table" ||
    object.kind === "view" ||
    object.kind === "materializedView" ||
    object.kind === "sequence"
  ) {
    return `${object.kind}:${object.identity.name}`;
  }
  if (object.kind === "function") {
    return `function:${routineGrantName(object.identity)}`;
  }
  if (object.kind === "type") return `type:${object.identity.name}`;
  return "";
}

function grantKind(kind: string): "table" | "view" | "materializedView" | "sequence" {
  if (kind === "view" || kind === "materializedView" || kind === "sequence") return kind;
  return "table";
}

function printedColumns(value: string): { name: string; dataType: string }[] {
  if (value.length === 0) return [];
  return value.split("\n").map((line) => {
    const splitAt = line.indexOf("|");
    return {
      name: splitAt < 0 ? line : line.slice(0, splitAt),
      dataType: splitAt < 0 ? "text" : line.slice(splitAt + 1),
    };
  });
}

function argumentList(
  names: unknown,
  types: readonly string[],
  modes: readonly string[],
  defaults: string,
): { name: string; type: string; mode?: "out" | "inout"; default?: string }[] {
  const stored = Array.isArray(names)
    ? names.map((item) => String(item))
    : typeof names === "string" && names.startsWith("{")
      ? names
          .slice(1, -1)
          .split(",")
          .filter((item) => item.length > 0)
      : [];
  const expressions = splitList(defaults);
  let remaining = expressions.length;
  const withDefault = types.map((_, index) => {
    const mode = modes[index] ?? "in";
    return mode !== "out" && mode !== "variadic";
  });
  const inputCount = withDefault.filter(Boolean).length;
  const firstDefault = inputCount - remaining;
  let seenInputs = 0;
  return types.map((type, index) => {
    const mode = modes[index] ?? "in";
    const input = withDefault[index] === true;
    let fallback: string | undefined;
    if (input) {
      if (seenInputs >= firstDefault && remaining > 0) {
        fallback = expressions[expressions.length - remaining];
        remaining -= 1;
      }
      seenInputs += 1;
    }
    return {
      name: stored[index] || `arg${String(index + 1)}`,
      type,
      ...(mode === "out" || mode === "inout" ? { mode } : {}),
      ...(fallback !== undefined ? { default: fallback } : {}),
    };
  });
}

function parseModes(value: string): string[] {
  if (value.length === 0) return [];
  const inner = value.startsWith("{") ? value.slice(1, -1) : value;
  if (inner.length === 0) return [];
  return inner.split(",").map((item) => {
    if (item === "o") return "out";
    if (item === "b") return "inout";
    if (item === "v") return "variadic";
    return "in";
  });
}

function splitList(text: string): string[] {
  if (text.length === 0) return [];
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "'" && text[index + 1] === "'") {
        index += 1;
        continue;
      }
      if (char === "'") quote = false;
      continue;
    }
    if (char === "'") {
      quote = true;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")" && depth > 0) depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((item) => item.length > 0);
}

/** The types in {@link FUNCTION_ARG_TYPES}, as the server prints them. */
export function splitTypes(value: string): string[] {
  return value.length === 0 ? [] : value.split("|");
}

function volatilityOf(value: string): FunctionVolatility {
  if (value === "s") return "stable";
  if (value === "i") return "immutable";
  return "volatile";
}

/** `proparallel`. `u`, the server's default, is not stored. */
function parallelOf(value: string): { readonly parallel?: "safe" | "restricted" } {
  if (value === "s") return { parallel: "safe" };
  if (value === "r") return { parallel: "restricted" };
  return {};
}

function searchPathOf(config: string): string | undefined {
  // A value with a comma is a quoted array element: {"search_path=a, b"}.
  const match = /"search_path=((?:[^"\\]|\\.)*)"|search_path=([^,}]*)/.exec(config);
  const found = (match?.[1] ?? match?.[2])?.replace(/\\?"/g, "");
  return found === undefined || found.length === 0 ? undefined : found;
}

/**
 * The `BEGIN ATOMIC` block inside `pg_get_functiondef`.
 *
 * A definition that does not contain that block is returned whole. The slice
 * stops at the last `END`, which is the block closer. A `CASE` closer earlier
 * in the reprint stays inside the block.
 *
 * @param definition - `pg_get_functiondef` text
 * @returns The body introspection stores
 */
export function atomicBody(definition: string): string {
  const start = definition.indexOf("BEGIN ATOMIC");
  if (start < 0) return definition.trim();
  const end = definition.lastIndexOf("END");
  return definition.slice(start, end < start ? undefined : end + 3).trim();
}

function triggerTiming(bits: number): TriggerTiming {
  if ((bits & 64) !== 0) return "instead";
  if ((bits & 2) !== 0) return "before";
  return "after";
}

function eventName(
  value: string,
): "ddl_command_start" | "ddl_command_end" | "sql_drop" | "table_rewrite" {
  if (
    value === "ddl_command_start" ||
    value === "ddl_command_end" ||
    value === "sql_drop" ||
    value === "table_rewrite"
  ) {
    return value;
  }
  throw new OkmError("OKM1931", `Event trigger event ${value} is not supported.`, {
    fix: {
      summary: "Drop that event trigger, or keep it out of this schema.",
    },
  });
}

function eventEnabled(value: string): "origin" | "disabled" | "replica" | "always" {
  if (value === "D") return "disabled";
  if (value === "R") return "replica";
  if (value === "A") return "always";
  return "origin";
}

function triggerEvents(bits: number): TriggerEvent[] {
  const events: TriggerEvent[] = [];
  if ((bits & 4) !== 0) events.push("insert");
  if ((bits & 16) !== 0) events.push("update");
  if ((bits & 8) !== 0) events.push("delete");
  if ((bits & 32) !== 0) events.push("truncate");
  return events;
}

/** The fields of an index definition that Postgres holds. */
type IndexForm = {
  readonly columns: readonly string[];
  readonly expression?: string;
  readonly method?: string;
  readonly include?: readonly string[];
  readonly elements?: readonly IndexElement[];
  readonly storage?: IndexStorage;
  readonly nullsNotDistinct?: true;
};

/**
 * One index in the form the builder stores.
 *
 * Introspection and the scratch reprint both read through here, so a declared
 * index and the live one compare equal.
 *
 * decision:schema-and-ddl-one-spelling
 */
function indexForm(row: Readonly<Record<string, unknown>>): IndexForm {
  const columns = list(text(row, "columns"));
  const include = list(text(row, "included"));
  const storage = parseReloptions(row.reloptions);
  return {
    columns,
    ...(text(row, "expression").length === 0
      ? columnKeys(row, columns)
      : expressionKeys(row, columns)),
    ...(include.length > 0 ? { include } : {}),
    ...(storage !== undefined ? { storage } : {}),
    ...(flag(row, "nulls_not_distinct") ? { nullsNotDistinct: true as const } : {}),
  };
}

type IndexKeys = Pick<IndexForm, "expression" | "method" | "elements">;

/** Keys that are all columns: `method` and `elements`, or an extension's `using` tail. */
function columnKeys(row: Readonly<Record<string, unknown>>, columns: readonly string[]): IndexKeys {
  const method = text(row, "am");
  const named = method.length === 0 || method === "btree" ? {} : { method };
  // `pgvector()` declares these two as a tail that names the operator class. A default class
  // is left out of `pg_get_indexdef`, so it is read from `pg_opclass`, unqualified.
  if (method !== "hnsw" && method !== "ivfflat") {
    const elements = orderedElements(row, columns);
    return { ...named, ...(elements !== undefined ? { elements } : {}) };
  }
  const opclasses = list(text(row, "opc"));
  const body = columns.map((name, index) => {
    const opclass = opclasses[index];
    return opclass === undefined ? quoteIdent(name) : `${quoteIdent(name)} ${opclass}`;
  });
  return { expression: `using ${method} (${body.join(", ")})` };
}

/**
 * Keys with an expression in them.
 *
 * The builder declares columns, then one expression with the default operator
 * class and order. Any other list stays a `using` tail, as Postgres prints it.
 */
function expressionKeys(
  row: Readonly<Record<string, unknown>>,
  columns: readonly string[],
): IndexKeys {
  const method = text(row, "am");
  const definition = text(row, "definition");
  const open = definition.indexOf("(", definition.indexOf(` USING ${method} (`));
  const keys = splitTop(definition.slice(open + 1, closingParen(definition, open)));
  // Each key without its operator class, collation, and order.
  const bare = JSON.parse(text(row, "keys")) as readonly string[];
  const declarable =
    keys.length === columns.length + 1 &&
    flag(row, "ends_in_expression") &&
    keys.at(-1) === bare.at(-1) &&
    !keys.slice(0, -1).some((key) => key.includes(" COLLATE "));
  if (!declarable) return { expression: `using ${method} (${keys.join(", ")})` };
  const elements = orderedElements(row, columns);
  return {
    expression: text(row, "expression"),
    ...(method !== "btree" ? { method } : {}),
    ...(elements !== undefined ? { elements } : {}),
  };
}

function orderedElements(
  row: Readonly<Record<string, unknown>>,
  columns: readonly string[],
): readonly IndexElement[] | undefined {
  return indexElements(columns, list(text(row, "indoption")), list(text(row, "opc_custom")));
}

function indexElements(
  columns: readonly string[],
  options: readonly string[],
  opclasses: readonly string[],
): readonly IndexElement[] | undefined {
  const ordered = options.some((value) => value !== "0" && value.length > 0);
  const custom = opclasses.some((name) => name.length > 0);
  if (!ordered && !custom) return undefined;
  return columns.map((name, index) => {
    const bits = Number(options[index] ?? "0");
    const desc = (bits & 1) !== 0;
    const nullsFirst = (bits & 2) !== 0;
    const opclass = opclasses[index];
    return {
      column: name,
      ...(desc ? { order: "desc" as const } : {}),
      ...(desc && !nullsFirst ? { nulls: "last" as const } : {}),
      ...(!desc && nullsFirst ? { nulls: "first" as const } : {}),
      ...(opclass !== undefined && opclass.length > 0 ? { opclass } : {}),
    };
  });
}

function parseReloptions(value: unknown): IndexStorage | undefined {
  const items = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? value
          .replace(/^\{|\}$/g, "")
          .split(",")
          .filter((item) => item.length > 0)
      : [];
  if (items.length === 0) return undefined;
  const storage: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    storage[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return Object.keys(storage).length === 0 ? undefined : storage;
}

/** Column shape used when {@link reprintCheck} builds a scratch table. */
export type ReprintCheckColumn = {
  readonly name: string;
  readonly dataType: string;
};

/**
 * A catalog type a scratch column may name.
 *
 * The scratch objects stand in for it when the schema does not have it yet:
 * an enum with `labels`, or a domain over `base` with no check.
 */
export type ReprintType = {
  readonly name: string;
  readonly labels?: readonly string[];
  readonly base?: string;
  readonly fields?: readonly {
    readonly name: string;
    readonly dataType: string;
  }[];
  readonly subtype?: string;
  readonly subtypeDiff?: string;
  readonly multirange?: string;
  /** Where a managed type is. Scratch text that names it with this schema means the stand-in. */
  readonly schema?: string;
};

/**
 * Applies one expression as a check and reads Postgres's reprint.
 *
 * Two authoring spellings of the same predicate compare equal after this.
 * A different predicate does not. Column types matter: `IN (...)` on
 * `varchar(n)` reprints differently from the same list on `text`.
 *
 * The first reprint is not always what a later statement stores. A varchar
 * `IN` list becomes `ARRAY[...]::text[]`, and applying that text prints a
 * per-element cast instead. This repeats until the text stops changing, so
 * the result can be written into DDL and read back as the same string.
 * `pg_get_expr` drops the outer parentheses `pg_get_constraintdef` keeps, so
 * the result puts them back. Introspection does the same.
 *
 * The table is a temporary table with a random name, and so is each stand-in
 * for a type in `types` that a column names. Nothing is created in the
 * target schema, so the role needs no `CREATE` on it. Temporary objects are
 * dropped before this returns.
 *
 * @param runner - Database connection
 * @param expression - Check expression without the `CHECK` keyword
 * @param columns - Scratch columns. Defaults to `id integer` and `title text`
 * @param types - Enums and domains the columns may name, with the labels or base to rebuild
 * @param extensions - Extension type name to the schema that owns it. An enum or domain keeps its stand-in
 * @returns The reprinted expression, without the `CHECK` keyword
 */
export async function reprintCheck(
  runner: CatalogQuery,
  expression: string,
  columns: readonly ReprintCheckColumn[] = [
    { name: "id", dataType: "integer" },
    { name: "title", dataType: "text" },
  ],
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  return reprintUntilStable(expression, (current) =>
    reprintCheckOnce(runner, current, columns, types, extensions),
  );
}

async function reprintCheckOnce(
  runner: CatalogQuery,
  expression: string,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintCheckOnce(query, expression, columns, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  const check = async (table: string, sql: string): Promise<string> => {
    await runner.query(`alter table pg_temp.${table} add constraint okm_expr_check check (${sql})`);
    const rows = await runner.query(
      `select pg_get_expr(conbin, conrelid) as definition
         from pg_constraint
         where conrelid = $1::regclass and conname = 'okm_expr_check'`,
      [`pg_temp.${table}`],
    );
    return storedCheckExpression(text(rows[0] ?? {}, "definition"));
  };
  return await onScratchTable(runner, "okm_expr", columns, types, extensions, expression, check);
}

/**
 * Runs `use` against a temporary table with the given columns.
 *
 * The stand-ins for the types the columns and the expression name are created first and dropped
 * with the table. A read-only session is OKM1896.
 *
 * @param runner - Database connection
 * @param prefix - Name prefix for the table
 * @param columns - Scratch columns. Empty means `id integer`
 * @param types - Enums and domains the columns may name
 * @param extensions - Extension type name to its schema
 * @param expression - The text that goes into the scratch object
 * @param use - Receives the table name, without a schema, and the text as the stand-ins read it
 * @param columnSql - The column definition. Defaults to name and stand-in type
 * @param named - Quoted name for the table, in place of a random one
 * @returns Whatever `use` returns
 */
async function onScratchTable<T>(
  runner: CatalogQuery,
  prefix: string,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
  expression: string,
  use: (table: string, expression: string) => Promise<T>,
  columnSql: (column: ReprintCheckColumn, standIn: string, expression: string) => string = (
    column,
    standIn,
  ) => `${quoteIdent(column.name)} ${standIn}`,
  named?: string,
): Promise<T> {
  const table = named ?? scratchName(prefix);
  const standIns = await createStandIns(
    runner,
    columns.map((column) => column.dataType),
    expression,
    types,
    extensions,
  );
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    const defs =
      columns.length > 0
        ? columns
            .map((column) =>
              columnSql(column, standInType(column.dataType, types, extensions), standIns.text),
            )
            .join(", ")
        : "id integer";
    await runner.query(`create temp table ${table} (${defs})`);
    return await use(table, standIns.text);
  } catch (error) {
    throw readOnlyReprint(error) ?? error;
  } finally {
    try {
      await runDrops(runner, [`drop table if exists pg_temp.${table}`, ...standIns.drops]);
    } finally {
      await restoreSearchPath();
    }
  }
}

/**
 * Reprints a policy `USING` or `WITH CHECK` expression the way this server stores it.
 *
 * `"title" = 'kept'` is stored as `(title = 'kept'::text)`. The expression is
 * created as a policy on a temporary table with the table's columns, read
 * back with `pg_get_expr`, and repeated until the text stops changing, the
 * same way {@link reprintCheck} does it. Role lists and the command do not
 * change the text, so a policy is created for all roles. An expression that
 * names another table or a function the scratch does not have (`42P01`,
 * `42883`, `42704`) is returned as written, and the plan still reports it.
 *
 * @param runner - Database connection
 * @param expression - `USING` or `WITH CHECK` text, without the keyword
 * @param kind - Which clause the text belongs to
 * @param table - Name of the policy's table. The scratch table takes it, so a subquery that
 * names the outer table (`docs.team`) reads back the way the live policy does
 * @param columns - Columns of the policy's table
 * @param types - Enums, composites, ranges, and domains the columns may name
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression
 */
export async function reprintPolicy(
  runner: CatalogQuery,
  expression: string,
  kind: "using" | "check",
  table: string,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  const reprint = (query: CatalogQuery, standIns: readonly ReprintType[]): Promise<string> =>
    reprintUntilStable(expression, (current) =>
      reprintPolicyOnce(query, current, kind, table, columns, standIns, extensions),
    );
  try {
    try {
      // `okm migrate verify` reprints inside its own transaction, and a refusal would abort it.
      return await isolated(runner, (query) => reprint(query, types));
    } catch (error) {
      // A subquery compares a column with another table's column of the same enum or domain,
      // and a stand-in is a different type. The installed types compare.
      if (errorCode(error) !== "42883" || types.length === 0) throw error;
      return await isolated(runner, (query) => reprint(query, []));
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === "42P01" || code === "42883" || code === "42704") return expression;
    throw error;
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : "";
}

async function reprintPolicyOnce(
  runner: CatalogQuery,
  expression: string,
  kind: "using" | "check",
  name: string,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintPolicyOnce(query, expression, kind, name, columns, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  return await onScratchTable(
    runner,
    "okm_policy",
    columns,
    types,
    extensions,
    expression,
    async (table, sql) => {
      const clause =
        kind === "using" ? `for select using (${sql})` : `for insert with check (${sql})`;
      await runner.query(`create policy okm_policy on pg_temp.${table} ${clause}`);
      const rows = await runner.query(
        `select coalesce(pg_get_expr(${kind === "using" ? "p.polqual" : "p.polwithcheck"}, p.polrelid), '') as definition
         from pg_policy p
         where p.polrelid = $1::regclass and p.polname = 'okm_policy'`,
        [`pg_temp.${table}`],
      );
      return flattenSqlWhitespace(text(rows[0] ?? {}, "definition"));
    },
    undefined,
    quoteIdent(name),
  );
}

/**
 * Reprints a column default the way this server stores it.
 *
 * `-5` on an integer is stored as `'-5'::integer`, `'{1}'` on `integer[]` as
 * `'{1}'::integer[]`, and `1 + 1` as `(1 + 1)`. The default is applied to a
 * temporary table with that column, read back from `pg_attrdef`, and
 * repeated until the text stops changing, the same way {@link reprintCheck}
 * does it. A default that names an object the scratch table does not have (a
 * sequence, a function in the catalog) is returned as written.
 *
 * @param runner - Database connection
 * @param expression - Default expression without the `DEFAULT` keyword
 * @param dataType - Type of the column
 * @param types - Enums, composites, ranges, and domains the column may name
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression
 */
export async function reprintDefault(
  runner: CatalogQuery,
  expression: string,
  dataType: string,
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  return reprintStoredDefault(runner, expression, types, (query, current, standIns) =>
    reprintDefaultOnce(query, current, dataType, standIns, extensions),
  );
}

/**
 * Reprints a function or procedure argument default the way this server stores it.
 *
 * `'a'` on a `text` argument is stored as `'a'::text`. The default is applied to a temporary
 * function with one argument of that type and read back from `pg_proc`. It is kept as written
 * in the same cases {@link reprintDefault} keeps one.
 *
 * @param runner - Database connection
 * @param expression - Default expression without the `DEFAULT` keyword
 * @param dataType - Type of the argument
 * @param types - Enums, composites, ranges, and domains the argument may name
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression
 */
export async function reprintArgumentDefault(
  runner: CatalogQuery,
  expression: string,
  dataType: string,
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  return reprintStoredDefault(runner, expression, types, (query, current, standIns) =>
    reprintArgumentDefaultOnce(query, current, dataType, standIns, extensions),
  );
}

/**
 * The passes and refusals a column default and an argument default share.
 *
 * A default that calls an installed function returning a managed type cannot go on a stand-in
 * (`42804`), so it is tried again with the installed types. A label the installed enum does not
 * have yet keeps the text as written.
 */
async function reprintStoredDefault(
  runner: CatalogQuery,
  expression: string,
  types: readonly ReprintType[],
  once: (query: CatalogQuery, current: string, standIns: readonly ReprintType[]) => Promise<string>,
): Promise<string> {
  // `okm migrate verify` reprints inside its own transaction, and a refusal would abort it.
  const reprint = (standIns: readonly ReprintType[]): Promise<string> =>
    isolated(runner, (query) =>
      reprintUntilStable(expression, (current) => once(query, current, standIns)),
    );
  try {
    try {
      return await reprint(types);
    } catch (error) {
      if (errorCode(error) !== "42804" || types.length === 0) throw error;
      try {
        return await reprint([]);
      } catch (installed) {
        if (errorCode(installed) === "22P02") return expression;
        throw installed;
      }
    }
  } catch (error) {
    const code = errorCode(error);
    if (
      code === "42P01" ||
      code === "42883" ||
      code === "42704" ||
      code === "42703" ||
      code === "3F000"
    ) {
      return expression;
    }
    throw error;
  }
}

/** Runs `run` so a statement the server refuses leaves an open transaction usable. */
function isolated<T>(runner: CatalogQuery, run: (query: CatalogQuery) => Promise<T>): Promise<T> {
  return runner.isolate === undefined ? run(runner) : runner.isolate(run);
}

async function reprintArgumentDefaultOnce(
  runner: CatalogQuery,
  expression: string,
  dataType: string,
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintArgumentDefaultOnce(query, expression, dataType, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  const fn = scratchName("okm_arg");
  const standIns = await createStandIns(runner, [dataType], expression, types, extensions);
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    await runner.query(
      `create function pg_temp.${fn}(value ${standInType(dataType, types, extensions)} default ${standIns.text}) returns void language plpgsql as 'begin end'`,
    );
    const rows = await runner.query(
      `select pg_get_expr(proargdefaults, 0) as definition from pg_proc where oid = $1::regproc`,
      [`pg_temp.${fn}`],
    );
    return text(rows[0] ?? {}, "definition");
  } catch (error) {
    throw readOnlyReprint(error) ?? error;
  } finally {
    try {
      await runDrops(runner, [`drop function if exists pg_temp.${fn}`, ...standIns.drops]);
    } finally {
      await restoreSearchPath();
    }
  }
}

async function reprintDefaultOnce(
  runner: CatalogQuery,
  expression: string,
  dataType: string,
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintDefaultOnce(query, expression, dataType, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  return await onScratchTable(
    runner,
    "okm_default",
    [{ name: "value", dataType }],
    types,
    extensions,
    expression,
    async (table) => {
      const rows = await runner.query(
        `select pg_get_expr(d.adbin, d.adrelid) as definition
         from pg_attrdef d
         where d.adrelid = $1::regclass`,
        [`pg_temp.${table}`],
      );
      // `default NULL` stores no default, as an older snapshot may still say. It stays as written.
      return rows[0] === undefined ? expression : text(rows[0], "definition");
    },
    (column, standIn, sql) => `${quoteIdent(column.name)} ${standIn} default ${sql}`,
  );
}

/**
 * Maps a temporary-object failure on a read-only session to OKM1896.
 *
 * A check, picklist, domain check, generated column, or btree index
 * expression is reprinted on a temporary table. A replica or a session with
 * `default_transaction_read_only` cannot create one, and neither can a role
 * without `TEMP`. Any other failure is left alone.
 *
 * @param error - Failure from the scratch statement
 * @returns OKM1896, or `undefined` when this is not that refusal
 */
export function readOnlyReprint(error: unknown): OkmError | undefined {
  const message = error instanceof Error ? error.message : "";
  if (
    !/read-only transaction/i.test(message) &&
    !/permission denied to create temporary/i.test(message)
  ) {
    return undefined;
  }
  return new OkmError(
    "OKM1896",
    "A check or picklist is reprinted on a temporary table, and this connection cannot create one.",
    {
      cause: error,
      fix: {
        summary:
          "Point the command at a writable primary. The role needs TEMP on the database. It does not need CREATE on the schema.",
      },
    },
  );
}

/**
 * What a scratch btree index reads back as.
 *
 * `expression` is `pg_get_expr(indexprs)`. `columns` are the key columns
 * (`indkey` above 0), which is empty for a pure expression. `predicate` is
 * `pg_get_expr(indpred)`, or empty when the index has none.
 */
export type ReprintedIndex = {
  readonly expression: string;
  readonly columns: readonly string[];
  readonly predicate: string;
};

/**
 * Creates a scratch btree index and reads the text Postgres stores.
 *
 * `lower( email )` reprints as `lower(email)`. A pure expression has no key
 * column, so `columns` comes back empty even when the declaration named the
 * column the expression uses. A plain column prints no expression, so
 * `expression` comes back empty. Both texts are repeated until they stop
 * changing, because `st in ('a')` on a `varchar` is printed in another way
 * when its own text is read back.
 *
 * The table is temporary, with a random name, and so is each stand-in for a
 * type in `types`. Nothing is created in the target schema. The expression is
 * created as `((expression))`.
 *
 * @param runner - Database connection
 * @param expression - Index expression
 * @param columns - Columns of the parent table, so the expression resolves
 * @param types - Enums and domains the columns may name
 * @param options - Uniqueness and the partial predicate, when the index has one
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression, key columns, and predicate
 */
export async function reprintIndex(
  runner: CatalogQuery,
  expression: string,
  columns: readonly ReprintCheckColumn[] = [],
  types: readonly ReprintType[] = [],
  options?: { readonly unique?: boolean; readonly predicate?: string },
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<ReprintedIndex> {
  let printed: ReprintedIndex = {
    expression,
    columns: [],
    predicate: options?.predicate ?? "",
  };
  let key = expression;
  for (let pass = 0; pass < REPRINT_PASSES; pass += 1) {
    if (key.length === 0) return printed;
    const next = await reprintIndexOnce(
      runner,
      key,
      columns,
      types,
      {
        unique: options?.unique === true,
        ...(printed.predicate.length > 0 ? { predicate: printed.predicate } : {}),
      },
      extensions,
    );
    if (
      pass > 0 &&
      next.expression === printed.expression &&
      next.predicate === printed.predicate &&
      sameNames(next.columns, printed.columns)
    ) {
      return next;
    }
    printed = next;
    // A plain column prints no expression. It is stable as given, and the predicate may not be.
    if (next.expression.length > 0) key = next.expression;
    else if (next.predicate.length === 0) return next;
  }
  return printed;
}

async function reprintIndexOnce(
  runner: CatalogQuery,
  expression: string,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  options: { readonly unique: boolean; readonly predicate?: string },
  extensions: ExtensionTypes,
): Promise<ReprintedIndex> {
  const where = options.predicate === undefined ? "" : ` where ${options.predicate}`;
  const row = await onScratchIndex(
    runner,
    { unique: options.unique, body: ` ((${expression}))${where}` },
    columns,
    types,
    extensions,
    `select pg_get_expr(i.indexprs, i.indrelid) as expression,
        coalesce(pg_get_expr(i.indpred, i.indrelid), '') as predicate,
        (
          select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
          from unnest(i.indkey) with ordinality as cols(attnum, ord)
          join pg_attribute a on a.attrelid = i.indrelid and a.attnum = cols.attnum
          where cols.attnum > 0
        ) as columns`,
  );
  return {
    expression: text(row, "expression"),
    columns: list(text(row, "columns")),
    predicate: text(row, "predicate"),
  };
}

/**
 * A declared index as introspection will read it once it is applied.
 *
 * The index is created on a scratch table with its own access method, keys,
 * and predicate, then read through {@link indexForm}.
 *
 * @param runner - Database connection
 * @param definition - Author or reprinted definition with an expression
 * @param columns - Columns of the parent table, so the expression resolves
 * @param types - Enums and domains the columns may name
 * @param extensions - Extension type name to the schema that owns it
 * @returns The definition in the server's spelling
 */
export async function reprintDeclaredIndex(
  runner: CatalogQuery,
  definition: IndexDefinition,
  columns: readonly ReprintCheckColumn[] = [],
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<IndexDefinition> {
  let current = definition;
  let printed = "";
  for (let pass = 0; pass < REPRINT_PASSES; pass += 1) {
    const where = current.predicate === undefined ? "" : ` where ${current.predicate}`;
    const row = await onScratchIndex(
      runner,
      { unique: current.unique, body: `${indexBody(current)}${where}` },
      columns,
      types,
      extensions,
      `select coalesce(pg_get_expr(i.indpred, i.indrelid), '') as predicate, ${INDEX_FIELDS}`,
    );
    const { expression: _e, method: _m, elements: _k, ...kept } = current;
    const predicate = text(row, "predicate");
    current = {
      ...kept,
      ...(predicate.length > 0 ? { predicate } : {}),
      ...indexForm(row),
    };
    const next = JSON.stringify(current);
    if (next === printed) break;
    printed = next;
  }
  return current;
}

/**
 * Creates one index on a temporary table and reads it from `pg_index`.
 *
 * `select` is read under the caller's own `search_path`, the one introspection
 * reads with, so a name is qualified the same way in both.
 */
async function onScratchIndex(
  runner: CatalogQuery,
  made: { readonly unique: boolean; readonly body: string },
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
  select: string,
): Promise<Record<string, unknown>> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    onScratchIndex(query, made, columns, types, next, select),
  );
  if (redirected !== undefined) return redirected.value;
  const table = scratchName("okm_idx");
  const index = scratchName("okm_idx");
  const standIns = await createStandIns(
    runner,
    columns.map((column) => column.dataType),
    made.body,
    types,
    extensions,
  );
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    const defs =
      columns.length > 0
        ? columns
            .map(
              (column) =>
                `${quoteIdent(column.name)} ${standInType(column.dataType, types, extensions)}`,
            )
            .join(", ")
        : "id integer";
    await runner.query(`create temp table ${table} (${defs})`);
    const unique = made.unique ? "unique " : "";
    await runner.query(
      `create ${unique}index ${quoteIdent(index)} on pg_temp.${table}${standIns.text}`,
    );
    await restoreSearchPath();
    const rows = await runner.query(
      `${select}
         from pg_index i
         join pg_class idx on idx.oid = i.indexrelid
         join pg_am am on am.oid = idx.relam
         where i.indrelid = $1::regclass and idx.relname = $2`,
      [`pg_temp.${table}`, index],
    );
    return rows[0] ?? {};
  } catch (error) {
    throw readOnlyReprint(error) ?? error;
  } finally {
    try {
      await runDrops(runner, [`drop table if exists pg_temp.${table}`, ...standIns.drops]);
    } finally {
      await restoreSearchPath();
    }
  }
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Trigger shape {@link reprintTriggerWhen} needs to build a valid scratch trigger. */
export type ReprintTrigger = {
  readonly timing: "before" | "after" | "instead";
  readonly events: readonly ("insert" | "update" | "delete" | "truncate")[];
  readonly level: "row" | "statement";
};

/**
 * Creates a scratch trigger with one `WHEN` and reads the text Postgres prints.
 *
 * The result goes through the same extraction as introspection, so keyword
 * case, `OLD` / `NEW` case, and redundant parentheses in the author's text
 * compare equal to what a live trigger reads back. The trigger sits on a
 * temporary table with a random name, calls a temporary function, and both
 * are dropped before this returns. Nothing is created in the target schema.
 *
 * @param runner - Database connection
 * @param expression - `WHEN` expression without the keyword or outer parentheses
 * @param trigger - Timing, events, and level of the trigger that carries it
 * @param columns - Columns of the table the trigger is on
 * @param types - Enums and domains the columns may name, with the labels or base to rebuild
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression, or `undefined` when this server refuses the scratch trigger
 */
export async function reprintTriggerWhen(
  runner: CatalogQuery,
  expression: string,
  trigger: ReprintTrigger,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string | undefined> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintTriggerWhen(query, expression, trigger, columns, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  const table = scratchName("okm_when");
  const fn = scratchName("okm_when_fn");
  const standIns = await createStandIns(
    runner,
    columns.map((column) => column.dataType),
    expression,
    types,
    extensions,
  );
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    const defs =
      columns.length > 0
        ? columns
            .map(
              (column) =>
                `${quoteIdent(column.name)} ${standInType(column.dataType, types, extensions)}`,
            )
            .join(", ")
        : "id integer";
    await runner.query(`create temp table ${table} (${defs})`);
    await runner.query(
      `create function pg_temp.${fn}() returns trigger language plpgsql as 'begin return null; end'`,
    );
    await runner.query(
      `create trigger okm_when_trigger ${trigger.timing === "instead" ? "instead of" : trigger.timing} ${trigger.events.join(" or ")} on pg_temp.${table} for each ${trigger.level} when (${standIns.text}) execute function pg_temp.${fn}()`,
    );
    const rows = await runner.query(
      `select pg_get_triggerdef(oid) as definition
       from pg_trigger
       where tgrelid = $1::regclass and tgname = 'okm_when_trigger'`,
      [`pg_temp.${table}`],
    );
    const match = /WHEN \(([\s\S]*)\) EXECUTE/.exec(text(rows[0] ?? {}, "definition"));
    return match?.[1] === undefined ? undefined : unwrapTriggerWhen(match[1]);
  } catch (error) {
    const mapped = readOnlyReprint(error);
    if (mapped !== undefined) throw mapped;
    return undefined;
  } finally {
    try {
      await runDrops(runner, [
        `drop table if exists pg_temp.${table}`,
        `drop function if exists pg_temp.${fn}()`,
        ...standIns.drops,
      ]);
    } finally {
      await restoreSearchPath();
    }
  }
}

/**
 * Creates a temporary domain and reads the check Postgres stores.
 *
 * Domain checks use `VALUE`, which is not valid on a table check. Two
 * authoring spellings of the same domain predicate compare equal after this.
 * The reprint repeats until Postgres prints the same text, matching
 * {@link reprintCheck}. The domain and any stand-in for an enum or domain
 * `base` names are temporary objects with random names. Nothing is created
 * in the target schema.
 *
 * @param runner - Database connection
 * @param base - Domain base type, as Postgres `format_type` spells it
 * @param expression - Check expression without the `CHECK` keyword
 * @param types - Enums and domains `base` may name, with the labels or base to rebuild
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression, without the `CHECK` keyword
 */
export async function reprintDomainCheck(
  runner: CatalogQuery,
  base: string,
  expression: string,
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  return reprintUntilStable(expression, (current) =>
    reprintDomainCheckOnce(runner, base, current, types, extensions),
  );
}

async function reprintDomainCheckOnce(
  runner: CatalogQuery,
  base: string,
  expression: string,
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintDomainCheckOnce(query, base, expression, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  const domain = scratchName("okm_expr_domain");
  const standIns = await createStandIns(runner, [base], expression, types, extensions);
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    await runner.query(
      `create domain pg_temp.${domain} as ${standInType(base, types, extensions)} check (${standIns.text})`,
    );
    const rows = await runner.query(
      `select pg_get_constraintdef(c.oid) as definition
       from pg_constraint c
       where c.contypid = $1::regtype`,
      [`pg_temp.${domain}`],
    );
    return checkExpression(text(rows[0] ?? {}, "definition"));
  } catch (error) {
    throw readOnlyReprint(error) ?? error;
  } finally {
    try {
      await runDrops(runner, [`drop domain if exists pg_temp.${domain}`, ...standIns.drops]);
    } finally {
      await restoreSearchPath();
    }
  }
}

/** Passes a scratch reprint is allowed to take before the text is treated as stable. */
const REPRINT_PASSES = 4;

/**
 * Creates a scratch generated column and reads the expression Postgres stores.
 *
 * `("a" + 1)` is printed `(a + 1)`. The reprint repeats until that text stops
 * changing, the same way {@link reprintCheck} does. Sibling columns are plain
 * columns of the same names and types, so the expression resolves. The table
 * is temporary and is dropped before this returns.
 *
 * @param runner - Database connection
 * @param expression - Generated expression, without the `GENERATED` clause
 * @param column - Name and type of the generated column
 * @param columns - Other columns of the same table. The generated column is omitted
 * @param types - Enums and domains the columns may name
 * @param extensions - Extension type name to the schema that owns it
 * @returns The reprinted expression
 */
export async function reprintGenerated(
  runner: CatalogQuery,
  expression: string,
  column: ReprintCheckColumn,
  columns: readonly ReprintCheckColumn[] = [],
  types: readonly ReprintType[] = [],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<string> {
  return reprintUntilStable(expression, (current) =>
    reprintGeneratedOnce(runner, current, column, columns, types, extensions),
  );
}

async function reprintGeneratedOnce(
  runner: CatalogQuery,
  expression: string,
  column: ReprintCheckColumn,
  columns: readonly ReprintCheckColumn[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes,
): Promise<string> {
  const redirected = await withExtensionSchemas(runner, extensions, (query, next) =>
    reprintGeneratedOnce(query, expression, column, columns, types, next),
  );
  if (redirected !== undefined) return redirected.value;
  const table = scratchName("okm_expr_gen");
  const standIns = await createStandIns(
    runner,
    [column.dataType, ...columns.map((item) => item.dataType)],
    expression,
    types,
    extensions,
  );
  const restoreSearchPath = await revealExtensionSchemas(runner, extensions);
  try {
    const defs = [
      ...columns.map(
        (item) => `${quoteIdent(item.name)} ${standInType(item.dataType, types, extensions)}`,
      ),
      `${quoteIdent(column.name)} ${standInType(column.dataType, types, extensions)} generated always as (${standIns.text}) stored`,
    ].join(", ");
    await runner.query(`create temp table ${table} (${defs})`);
    const rows = await runner.query(
      `select pg_get_expr(ad.adbin, ad.adrelid) as expression
       from pg_attrdef ad
       join pg_attribute a on a.attrelid = ad.adrelid and a.attnum = ad.adnum
       where ad.adrelid = $1::regclass and a.attname = $2`,
      [`pg_temp.${table}`, column.name],
    );
    return flattenSqlWhitespace(text(rows[0] ?? {}, "expression"));
  } catch (error) {
    throw readOnlyReprint(error) ?? error;
  } finally {
    try {
      await runDrops(runner, [`drop table if exists pg_temp.${table}`, ...standIns.drops]);
    } finally {
      await restoreSearchPath();
    }
  }
}

async function reprintUntilStable(
  expression: string,
  reprint: (current: string) => Promise<string>,
): Promise<string> {
  let current = expression;
  for (let pass = 0; pass < REPRINT_PASSES; pass += 1) {
    const next = await reprint(current);
    if (next === current) return current;
    current = next;
  }
  return current;
}

function scratchName(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * Where an extension type lives, and which extension provides it.
 *
 * `halfvec` is a type of the `vector` extension, so the type name and the
 * extension name are not always the same.
 */
export type ExtensionHome = {
  readonly schema: string;
  readonly extension: string;
};

/** Type name, without a modifier or an array suffix, to its extension home. */
export type ExtensionTypes = ReadonlyMap<string, ExtensionHome>;

const NO_EXTENSION_SCHEMAS: ExtensionTypes = new Map();

/**
 * Points a reprint at an extension type that is already installed.
 *
 * `okm migrate verify` replays `citext` into the scratch schema, while the
 * stored catalog still names `public`. Creating it again fails, and a scratch
 * column of `"public"."citext"` does not resolve. The installed schema prints
 * the same check text. A type that is missing everywhere is installed for the
 * reprint and rolled back.
 *
 * @param runner - Database connection
 * @param extensions - Type name to the schema the catalog declares
 * @param run - Reprint, called with the schema that actually owns each type
 * @returns The reprint when a schema had to change or a type had to be installed
 */
async function withExtensionSchemas<T>(
  runner: CatalogQuery,
  extensions: ExtensionTypes,
  run: (query: CatalogQuery, extensions: ExtensionTypes) => Promise<T>,
): Promise<{ readonly value: T } | undefined> {
  const located = await installedExtensionSchemas(runner, extensions);
  if (located.missing && runner.isolate !== undefined) {
    return {
      value: await usingExtensionTypes(runner, located.extensions, (query) =>
        run(query, located.extensions),
      ),
    };
  }
  if (located.extensions !== extensions) return { value: await run(runner, located.extensions) };
  return undefined;
}

/**
 * Keeps a declared schema when that type is installed there.
 *
 * Otherwise uses the schema `pg_extension` records. The extension name is the
 * type name, which is also what {@link usingExtensionTypes} creates.
 *
 * @param runner - Database connection
 * @param extensions - Type name to the schema the catalog declares
 * @returns That map, or a copy, and whether any type is still absent
 */
async function installedExtensionSchemas(
  runner: CatalogQuery,
  extensions: ExtensionTypes,
): Promise<{ readonly extensions: ExtensionTypes; readonly missing: boolean }> {
  if (extensions.size === 0) return { extensions, missing: false };
  let copy: Map<string, ExtensionHome> | undefined;
  let missing = false;
  for (const [type, home] of extensions) {
    if (await extensionTypeExists(runner, home.schema, type)) continue;
    const installed = await installedExtensionSchema(runner, home.extension);
    if (installed === undefined) {
      missing = true;
      continue;
    }
    copy ??= new Map(extensions);
    copy.set(type, { ...home, schema: installed });
  }
  return { extensions: copy ?? extensions, missing };
}

async function extensionTypeExists(
  runner: CatalogQuery,
  schema: string,
  type: string,
): Promise<boolean> {
  const rows = await runner.query(`select to_regtype($1) as reg`, [
    `${quoteIdent(schema)}.${quoteIdent(type)}`,
  ]);
  return text(rows[0] ?? {}, "reg").length > 0;
}

/**
 * Puts each extension schema on `search_path` for one reprint.
 *
 * A column of `"ext"."citext"` still binds `''` as `text` when `ext` is not
 * on the path, so the stored check is not the citext comparison `okm push`
 * writes after it moves the extension. The previous path is restored even
 * when the reprint fails.
 *
 * @param runner - Database connection
 * @param extensions - Type name to the schema that owns it for this reprint
 * @returns Restores the path captured before the change
 */
async function revealExtensionSchemas(
  runner: CatalogQuery,
  extensions: ExtensionTypes,
): Promise<() => Promise<void>> {
  if (extensions.size === 0) return async () => {};
  const rows = await runner.query(`select current_setting('search_path') as path`);
  const current = text(rows[0] ?? {}, "path");
  const extra = [...new Set([...extensions.values()].map((home) => home.schema))].filter(
    (schema) => !pathLists(current, schema),
  );
  if (extra.length === 0) return async () => {};
  const next = `${extra.map((schema) => quoteIdent(schema)).join(", ")}, ${current}`;
  await runner.query(`select set_config('search_path', $1, false)`, [next]);
  return async () => {
    await runner.query(`select set_config('search_path', $1, false)`, [current]);
  };
}

function pathLists(path: string, schema: string): boolean {
  return path.split(",").some((part) => unquotedPathName(part) === schema);
}

function unquotedPathName(part: string): string {
  const trimmed = part.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed;
}

async function installedExtensionSchema(
  runner: CatalogQuery,
  type: string,
): Promise<string | undefined> {
  const rows = await runner.query(
    `select n.nspname as schema
     from pg_extension e
     join pg_namespace n on n.oid = e.extnamespace
     where e.extname = $1`,
    [type],
  );
  const schema = text(rows[0] ?? {}, "schema");
  return schema.length > 0 ? schema : undefined;
}

/**
 * Installs missing extension types, runs `run`, and rolls the install back.
 *
 * The scratch column can then name `citext` before `okm push` has created
 * the extension. The reprinted text is what the real type prints.
 */
async function usingExtensionTypes<T>(
  runner: CatalogQuery,
  extensions: ExtensionTypes,
  run: (query: CatalogQuery) => Promise<T>,
): Promise<T> {
  if (runner.isolate === undefined) return run(runner);
  return runner.isolate(async (query) => {
    const created = new Set<string>();
    for (const [type, home] of extensions) {
      const key = `${home.schema}.${home.extension}`;
      if (created.has(key)) continue;
      const rows = await query.query(`select to_regtype($1) as reg`, [
        `${quoteIdent(home.schema)}.${quoteIdent(type)}`,
      ]);
      if (text(rows[0] ?? {}, "reg").length > 0) continue;
      created.add(key);
      if (home.schema !== "public") {
        await query.query(createSchemaIfMissing(home.schema));
      }
      await query.query(
        `create extension if not exists ${quoteIdent(home.extension)} schema ${quoteIdent(home.schema)}`,
      );
    }
    return run(query);
  });
}

/**
 * The bare type name of a column type, with the modifier and array suffix cut.
 *
 * `vector(3)`, `"public"."vector"(3)`, `vector(3)[]`, and `vector` all name
 * `vector`. The modifier is returned so a stand-in can keep it.
 *
 * @param dataType - A column type as the catalog stores it
 * @returns The name, the modifier text such as `(3)`, and the array suffix
 */
export function splitTypeName(dataType: string): {
  readonly name: string;
  readonly modifier: string;
  readonly tail: string;
} {
  const tail = /(?:\[\d*\])+$/.exec(dataType)?.[0] ?? "";
  const body = dataType.slice(0, dataType.length - tail.length).trim();
  let end = 0;
  let name = "";
  while (end < body.length) {
    const quoted = literalEnd(body, end);
    if (quoted > end) {
      name = body.slice(end + 1, quoted - 1).replaceAll('""', '"');
      end = quoted;
    } else {
      const word = /^[^.("\s]+/.exec(body.slice(end))?.[0] ?? "";
      if (word.length === 0) break;
      name = word;
      end += word.length;
    }
    if (body[end] !== ".") break;
    end += 1;
  }
  return { name, modifier: body.slice(end).trim(), tail };
}

export function standInType(
  dataType: string,
  types: readonly ReprintType[],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): string {
  const tail = /(?:\[\])+$/.exec(dataType)?.[0] ?? "";
  const scalar = dataType.slice(0, dataType.length - tail.length);
  if (!types.some((type) => type.name === scalar)) {
    const { name, modifier } = splitTypeName(dataType);
    const home = extensions.get(name);
    if (home !== undefined) return `${qualify(home.schema, name)}${modifier}${tail}`;
  }
  return typeRef(dataType, (name) =>
    types.some((type) => type.name === name || type.multirange === name),
  );
}

function namesType(dataType: string, name: string): boolean {
  const plain = dataType.replaceAll('"', "");
  const at = plain.indexOf(name);
  if (at === -1) return false;
  const word = /[\w$]/;
  return !word.test(plain[at - 1] ?? "") && !word.test(plain[at + name.length] ?? "");
}

/**
 * The statements that create, and later drop, a temporary stand-in for each
 * type the data types name.
 *
 * A type a domain's base, a composite's field, or a range's subtype names is
 * created before the type that needs it.
 *
 * @param dataTypes - Column types the scratch table will use
 * @param types - Enums, composites, ranges, and domains the catalog declares
 * @param extensions - Extension type name to its home
 * @returns `create` statements in order, and the `drop` statements to run last first
 */
export function standInStatements(
  dataTypes: readonly string[],
  types: readonly ReprintType[],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): readonly { readonly create: string; readonly drop: readonly string[] }[] {
  if (types.length === 0) return [];
  const ordered: ReprintType[] = [];
  const seen = new Set<ReprintType>();
  const visit = (dataType: string): void => {
    for (const type of types) {
      const named =
        namesType(dataType, type.name) ||
        (type.multirange !== undefined && namesType(dataType, type.multirange));
      if (seen.has(type) || !named) continue;
      seen.add(type);
      if (type.base !== undefined) visit(type.base);
      if (type.fields !== undefined) {
        for (const field of type.fields) visit(field.dataType);
      }
      if (type.subtype !== undefined) visit(type.subtype);
      ordered.push(type);
    }
  };
  for (const dataType of dataTypes) visit(dataType);
  return ordered.map((type) => {
    const name = quoteIdent(type.name);
    // The multirange follows the range into pg_temp only when its name says so.
    // Left bare it lands in the creation schema and meets the real one.
    const range =
      type.subtype === undefined
        ? undefined
        : `as range (subtype = ${standInType(type.subtype, types, extensions)}${
            type.subtypeDiff === undefined ? "" : `, subtype_diff = ${type.subtypeDiff}`
          }, multirange_type_name = pg_temp.${quoteIdent(type.multirange ?? `${type.name}_multirange`)})`;
    const body =
      range !== undefined
        ? range
        : type.fields !== undefined
          ? `as (${type.fields
              .map(
                (field) =>
                  `${quoteIdent(field.name)} ${standInType(field.dataType, types, extensions)}`,
              )
              .join(", ")})`
          : type.labels !== undefined
            ? `as enum (${type.labels.map((label) => quoteLiteral(label)).join(", ")})`
            : `as ${standInType(type.base ?? "text", types, extensions)}`;
    const kind =
      type.labels !== undefined || type.fields !== undefined || type.subtype !== undefined
        ? "type"
        : "domain";
    return {
      create: `create ${kind} pg_temp.${name} ${body}`,
      // Dropping a range drops its multirange with it.
      drop: [`drop ${kind} pg_temp.${name}`],
    };
  });
}

/**
 * Creates a temporary enum or domain for each type the data types and the expression name.
 *
 * The temporary schema is searched before the target schema for types, so a
 * column resolves to the stand-in even when the schema has an older copy of
 * the type. {@link forStandIns} gives the expression the same name for it, so every scratch
 * object takes its text from here.
 *
 * @returns The expression as the stand-ins read it, and the `DROP` statements for what was
 * created, in the order to run them
 */
async function createStandIns(
  runner: CatalogQuery,
  dataTypes: readonly string[],
  expression: string,
  types: readonly ReprintType[],
  extensions: ExtensionTypes = NO_EXTENSION_SCHEMAS,
): Promise<{ readonly text: string; readonly drops: readonly string[] }> {
  // A replay renames the schema in stored text to its scratch schema, which is the current one.
  const rows =
    types.length > 0 && expression.includes(".")
      ? await runner.query(`select current_schema() as name`)
      : [];
  const read = forStandIns(expression, types, rows[0] && text(rows[0], "name"));
  const created: string[] = [];
  try {
    for (const item of standInStatements([...dataTypes, ...read.named], types, extensions)) {
      await runner.query(item.create);
      created.unshift(...item.drop);
    }
  } catch (error) {
    await runDrops(runner, created);
    throw error;
  }
  return { text: read.text, drops: created };
}

async function runDrops(runner: CatalogQuery, statements: readonly string[]): Promise<void> {
  for (const statement of statements) await runner.query(statement).catch(() => undefined);
}

const CHILD = "not exists (select 1 from pg_inherits i where i.inhrelid = c.oid)";

const PARTITION_CHILDREN = `
  select parent.relname as parent, child.relname as name,
    pg_get_expr(child.relpartbound, child.oid) as bound,
    child.relkind as kind, pt.partstrat as partstrat,
    pg_get_expr(pt.partexprs, pt.partrelid) as partexprs,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(pt.partattrs) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = child.oid and a.attnum = cols.attnum
    ) as partcols
  from pg_inherits i
  join pg_class parent on parent.oid = i.inhparent
  join pg_class child on child.oid = i.inhrelid
  join pg_namespace n on n.oid = parent.relnamespace
  left join pg_partitioned_table pt on pt.partrelid = child.oid
  where n.nspname = $1
    and child.relispartition
    and child.relkind in ('r', 'p', 'f')
  order by parent.relname, child.relname
`;

/**
 * Reads partition bounds in UTC and folds them onto the parent.
 *
 * The session zone is restored. A child that is not `{parent}_{suffix}` keeps
 * its own name as the suffix so a later plan can report it.
 *
 * @param runner - Introspection connection
 * @param schema - Concrete schema name
 * @returns Children keyed by parent name
 */
async function partitionChildren(
  runner: CatalogQuery,
  schema: string,
): Promise<ReadonlyMap<string, readonly PartitionChild[]>> {
  const saved = await runner.query("select current_setting('TimeZone') as tz");
  const zone = text(saved[0] ?? {}, "tz");
  await runner.query("select set_config('TimeZone', 'UTC', false)");
  try {
    const rows = await runner.query(PARTITION_CHILDREN, [schema]);
    const read: {
      parent: string;
      name: string;
      child: PartitionChild;
      sub?: TablePartition;
    }[] = [];
    for (const row of rows) {
      const parent = text(row, "parent");
      const name = text(row, "name");
      const bound = parseBound(text(row, "bound"));
      if (bound === undefined) continue;
      const prefix = `${parent}_`;
      const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : name;
      const method =
        text(row, "kind") === "p" ? partitionMethod(text(row, "partstrat")) : undefined;
      const columns = list(text(row, "partcols"));
      const expression = text(row, "partexprs");
      const keyed = method !== undefined && (columns.length > 0 || expression.length > 0);
      read.push({
        parent,
        name,
        child: { suffix, bound },
        ...(keyed
          ? {
              sub: {
                method,
                columns,
                ...(expression.length > 0 ? { expression } : {}),
                ownership: "managed" as const,
              },
            }
          : {}),
      });
    }
    // A child that is partitioned itself holds its own children under its own name. They fold
    // onto it, one level down: a grandchild is never a child of the table.
    const below = new Map<string, PartitionChild[]>();
    for (const item of read) {
      const siblings = below.get(item.parent) ?? [];
      siblings.push(item.child);
      below.set(item.parent, siblings);
    }
    const grouped = new Map<string, PartitionChild[]>();
    for (const item of read) {
      const siblings = grouped.get(item.parent) ?? [];
      siblings.push(
        item.sub === undefined
          ? item.child
          : {
              ...item.child,
              sub: { ...item.sub, children: below.get(item.name) ?? [] },
            },
      );
      grouped.set(item.parent, siblings);
    }
    return grouped;
  } finally {
    if (zone.length > 0) await runner.query("select set_config('TimeZone', $1, false)", [zone]);
  }
}

const TABLES = `
  select c.relname as name, pt.partstrat as partstrat,
    pg_get_expr(pt.partexprs, pt.partrelid) as partexprs,
    c.relpersistence as persistence, c.reloptions as reloptions,
    c.relrowsecurity::text as enabled, c.relforcerowsecurity::text as force,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(pt.partattrs) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = c.oid and a.attnum = cols.attnum
    ) as partcols
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_partitioned_table pt on pt.partrelid = c.oid
  where n.nspname = $1
    and c.relkind in ('r', 'p')
    and ${CHILD}
    and ${member("c.oid", "pg_class")}
`;

const COLUMNS = `
  select c.relname as parent, a.attname as name,
    case
      when ty.typtype in ('e', 'd') and ty.typnamespace = n.oid then ty.typname
      when el.typtype in ('e', 'd') and el.typnamespace = n.oid and ty.typcategory = 'A'
        then el.typname || '[]'
      else format_type(a.atttypid, a.atttypmod)
    end as type,
    a.attnotnull as not_null, ${unvalidatedNotNullSql("a")} as not_null_unvalidated,
    a.attidentity as identity, a.attgenerated as generated,
    case
      when a.attcollation = 0 or a.attcollation = ty.typcollation then ''
      else coalesce((select col.collname from pg_collation col where col.oid = a.attcollation), '')
    end as collation,
    pg_get_expr(ad.adbin, ad.adrelid) as expression,
    (
      select ext.extname
      from pg_depend member
      join pg_extension ext on ext.oid = member.refobjid
      where member.objid = ty.oid and member.deptype = 'e' and member.classid = 'pg_type'::regclass
      limit 1
    ) as extension,
    (
      select owned.relname
      from pg_depend d
      join pg_class owned on owned.oid = d.objid and owned.relkind = 'S'
      where d.refobjid = c.oid and d.refobjsubid = a.attnum and d.deptype in ('a', 'i')
        and d.classid = 'pg_class'::regclass
      limit 1
    ) as sequence
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  join pg_type ty on ty.oid = a.atttypid
  left join pg_type el on el.oid = ty.typelem
  left join pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum
  where n.nspname = $1
    and c.relkind in ('r', 'p')
    and ${CHILD}
    and ${member("c.oid", "pg_class")}
`;

function referencedNamespace(
  refSchema: string,
  concrete: string,
  logical: ReturnType<typeof staticNamespace>,
): ReturnType<typeof staticNamespace> {
  if (refSchema.length > 0 && refSchema !== concrete) return staticNamespace(refSchema);
  return logical;
}

const OUTSIDE_COLUMNS = `
  select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
    ${unvalidatedNotNullSql("a")} as not_null_unvalidated
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and c.relname = $2
    and a.attnum > 0 and not a.attisdropped
  order by a.attnum
`;

const CONSTRAINTS = `
  select rel.relname as parent, con.conname as name, con.contype as contype,
    con.condeferrable as deferrable, con.condeferred as deferred,
    pg_get_constraintdef(con.oid) as definition,
    pg_get_expr(con.conbin, con.conrelid) as check_expr,
    coalesce((to_jsonb(con) ->> 'conenforced'), 'true') as enforced,
    con.convalidated as validated,
    con.connoinherit as no_inherit,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(con.conkey) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = con.conrelid and a.attnum = cols.attnum
    ) as columns,
    ref.relname as ref_table,
    refn.nspname as ref_schema,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(con.confkey) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = con.confrelid and a.attnum = cols.attnum
    ) as ref_columns
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace n on n.oid = rel.relnamespace
  left join pg_class ref on ref.oid = con.confrelid
  left join pg_namespace refn on refn.oid = ref.relnamespace
  where n.nspname = $1
    and con.contype in ('p', 'u', 'f', 'c', 'x')
    and not exists (select 1 from pg_inherits i where i.inhrelid = rel.oid)
    -- A key that references a partitioned table has one more row here for each of its partitions.
    and con.conparentid = 0
`;

/**
 * What one `pg_index` row says. {@link indexForm} reads it. `i` is the index, `idx` its relation.
 *
 * `opc_custom` is empty for the class the server takes when none is named. A class can be the
 * default of its own type and not of the column's: `text_ops` on `citext`, which has `citext_ops`.
 */
const INDEX_FIELDS = `
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(i.indkey) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = cols.attnum
      where cols.attnum > 0 and cols.ord <= i.indnkeyatts
    ) as columns,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(i.indkey) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = cols.attnum
      where cols.attnum > 0 and cols.ord > i.indnkeyatts
    ) as included,
    (
      select coalesce(string_agg(cols.opt::text, ',' order by cols.ord), '')
      from unnest(i.indoption) with ordinality as cols(opt, ord)
      where cols.ord <= i.indnkeyatts
    ) as indoption,
    i.indnullsnotdistinct as nulls_not_distinct,
    idx.reloptions as reloptions,
    pg_get_expr(i.indexprs, i.indrelid) as expression,
    pg_get_expr(i.indpred, i.indrelid) as predicate,
    am.amname as am,
    (
      select coalesce(string_agg(opc.opcname, ',' order by cols.ord), '')
      from unnest(i.indclass) with ordinality as cols(opcoid, ord)
      join pg_opclass opc on opc.oid = cols.opcoid
    ) as opc,
    (
      select coalesce(string_agg(
        case when opc.opcdefault and not exists (
          select 1 from pg_opclass own
          where own.opcmethod = opc.opcmethod and own.opcdefault and own.oid <> opc.oid
            and own.opcintype = coalesce(nullif(typ.typbasetype, 0), typ.oid)
        ) then '' else opc.opcname end,
        ',' order by key.ord
      ), '')
      from unnest(i.indkey) with ordinality as key(attnum, ord)
      join unnest(i.indclass) with ordinality as class(opcoid, ord) on class.ord = key.ord
      join pg_opclass opc on opc.oid = class.opcoid
      join pg_attribute col on col.attrelid = i.indrelid and col.attnum = key.attnum
      join pg_type typ on typ.oid = col.atttypid
      where key.attnum > 0
    ) as opc_custom,
    pg_get_indexdef(i.indexrelid) as definition,
    (
      select jsonb_agg(pg_get_indexdef(i.indexrelid, key, false) order by key)
      from generate_series(1, i.indnkeyatts) as key
    )::text as keys,
    i.indkey[i.indnkeyatts - 1] = 0 as ends_in_expression
`;

const INDEXES = `
  select tbl.relname as parent, idx.relname as name, i.indisunique as is_unique,
    ${INDEX_FIELDS}
  from pg_index i
  join pg_class idx on idx.oid = i.indexrelid
  join pg_class tbl on tbl.oid = i.indrelid
  join pg_namespace n on n.oid = tbl.relnamespace
  join pg_am am on am.oid = idx.relam
  where n.nspname = $1
    and i.indisvalid
    and not i.indisprimary
    and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)
    and not exists (select 1 from pg_inherits inh where inh.inhrelid = tbl.oid)
    and not exists (select 1 from pg_inherits inh where inh.inhrelid = idx.oid)
    and ${member("idx.oid", "pg_class")}
`;

const INDEXES_AND_UNFINISHED = INDEXES.replace(
  "and i.indisvalid",
  "and (i.indisvalid or idx.relkind = 'I')",
);

const COMMENTS = `
  select 'table' as kind, c.relname as name, '' as extra, d.description
  from pg_description d
  join pg_class c on c.oid = d.objoid and c.relkind in ('r', 'p')
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and d.classoid = 'pg_class'::regclass and d.objsubid = 0
  union all
  select 'index', c.relname, '', d.description
  from pg_description d
  join pg_class c on c.oid = d.objoid and c.relkind in ('i', 'I')
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and d.classoid = 'pg_class'::regclass and d.objsubid = 0
  union all
  select case c.relkind when 'v' then 'view' when 'm' then 'matview' else 'sequence' end,
    c.relname, '', d.description
  from pg_description d
  join pg_class c on c.oid = d.objoid and c.relkind in ('v', 'm', 'S')
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and d.classoid = 'pg_class'::regclass and d.objsubid = 0
  union all
  select 'column', c.relname, a.attname, d.description
  from pg_description d
  join pg_class c on c.oid = d.objoid and c.relkind in ('r', 'p', 'v', 'm', 'c')
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum = d.objsubid
  where n.nspname = $1 and d.classoid = 'pg_class'::regclass and d.objsubid > 0
  union all
  select 'function', p.proname, ${FUNCTION_ARG_TYPES}, d.description
  from pg_description d
  join pg_proc p on p.oid = d.objoid
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = $1 and d.classoid = 'pg_proc'::regclass
  union all
  select 'trigger', c.relname, t.tgname, d.description
  from pg_description d
  join pg_trigger t on t.oid = d.objoid
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and d.classoid = 'pg_trigger'::regclass
  union all
  select 'type', t.typname, '', d.description
  from pg_description d
  join pg_type t on t.oid = d.objoid
  join pg_namespace n on n.oid = t.typnamespace
  where n.nspname = $1 and d.classoid = 'pg_type'::regclass and d.objsubid = 0
  union all
  select 'constraint', c.relname, con.conname, d.description
  from pg_description d
  join pg_constraint con on con.oid = d.objoid
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and d.classoid = 'pg_constraint'::regclass
    and con.contype in ('c', 'f')
`;

/** {@link COMMENTS} of one schema, and where the catalog stores that schema. */
type RoutineComments = {
  readonly namespace: Namespace;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
};

/**
 * Puts each comment on its object.
 *
 * @param own - The comments of the schema that was read
 * @param routines - The comments of each other schema functions were read from. Only those on
 * functions are used
 * @param storedTypes - Reads {@link FUNCTION_ARG_TYPES} the way a function's identity was read
 */
function applyComments(
  objects: CatalogObject[],
  own: RoutineComments,
  routines: readonly RoutineComments[],
  storedTypes: (printed: string) => readonly string[],
): void {
  const textOf = new Map<string, string>();
  for (const { namespace, rows } of [own, ...routines]) {
    for (const row of rows) {
      const description = text(row, "description");
      if (description.length === 0) continue;
      if (text(row, "kind") === "function") {
        const argTypes = storedTypes(text(row, "extra"));
        textOf.set(
          identityKey({ kind: "function", namespace, name: text(row, "name"), argTypes }),
          description,
        );
        continue;
      }
      // Anything else in another schema belongs to a table, which that schema's own read covers.
      if (namespace !== own.namespace) continue;
      textOf.set(`${text(row, "kind")}\t${text(row, "name")}\t${text(row, "extra")}`, description);
    }
  }
  if (textOf.size === 0) return;
  for (let index = 0; index < objects.length; index += 1) {
    const object = objects[index];
    if (object === undefined) continue;
    const next = withComment(object, textOf);
    if (next !== object) objects[index] = next;
  }
}

function withComment(object: CatalogObject, textOf: ReadonlyMap<string, string>): CatalogObject {
  const found = commentLookup(object, textOf);
  const commented = found === undefined ? object : { ...object, comment: found };
  if (commented.kind === "type" && isComposite(commented.definition)) {
    const definition = commented.definition;
    const fields = definition.fields.map((field) => {
      const description = textOf.get(`column\t${commented.identity.name}\t${field.name}`);
      return description === undefined ? field : { ...field, comment: description };
    });
    const changed = fields.some((field, index) => field !== definition.fields[index]);
    return changed ? { ...commented, definition: { ...definition, fields } } : commented;
  }
  if (commented.kind !== "view" && commented.kind !== "materializedView") return commented;
  const columns = commented.definition.columns.map((column) => {
    const description = textOf.get(`column\t${commented.identity.name}\t${column.name}`);
    return description === undefined ? column : { ...column, comment: description };
  });
  const changed = columns.some((column, index) => column !== commented.definition.columns[index]);
  return changed ? { ...commented, definition: { ...commented.definition, columns } } : commented;
}

function commentLookup(
  object: CatalogObject,
  textOf: ReadonlyMap<string, string>,
): string | undefined {
  switch (object.kind) {
    case "table":
      return textOf.get(`table\t${object.identity.name}\t`);
    case "column":
      return textOf.get(`column\t${object.identity.parent.name}\t${object.identity.name}`);
    case "index":
      return textOf.get(`index\t${object.identity.name}\t`);
    case "view":
      return textOf.get(`view\t${object.identity.name}\t`);
    case "materializedView":
      return textOf.get(`matview\t${object.identity.name}\t`);
    case "sequence":
      return textOf.get(`sequence\t${object.identity.name}\t`);
    case "function":
      return textOf.get(identityKey(object.identity));
    case "trigger":
      return textOf.get(`trigger\t${object.identity.parent.name}\t${object.identity.name}`);
    case "type":
      return textOf.get(`type\t${object.identity.name}\t`);
    case "constraint":
      if (
        object.definition.constraintKind !== "check" &&
        object.definition.constraintKind !== "foreignKey"
      ) {
        return undefined;
      }
      return textOf.get(`constraint\t${object.identity.parent.name}\t${object.identity.name}`);
    default:
      return undefined;
  }
}

/** One index with `pg_index.indisvalid = false`. */
export type InvalidIndex = {
  readonly schema: string;
  readonly name: string;
  readonly unique: boolean;
  /** The index of a partitioned table, which `drop index concurrently` refuses. */
  readonly partitioned: boolean;
};

/**
 * Indexes whose build did not finish.
 *
 * `CREATE INDEX CONCURRENTLY` leaves `indisvalid = false` when the session
 * dies. Those rows are not catalog objects: a valid index is the only shape
 * check, push, and baseline compare.
 *
 * @param runner - Database connection
 * @param schemas - Concrete schema names
 * @returns The indexes, in schema and name order
 */
export async function invalidIndexes(
  runner: CatalogQuery,
  schemas: readonly string[],
): Promise<readonly InvalidIndex[]> {
  const rows = await runner.query(
    `select n.nspname as schema, c.relname as name,
       i.indisunique::text as is_unique, (c.relkind = 'I')::text as partitioned
     from pg_index i
     join pg_class c on c.oid = i.indexrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in (${schemas.map(quoteLiteral).join(", ")}) and not i.indisvalid
     order by n.nspname, c.relname`,
  );
  return rows.map((row) => ({
    schema: text(row, "schema"),
    name: text(row, "name"),
    unique: text(row, "is_unique") === "true",
    partitioned: text(row, "partitioned") === "true",
  }));
}

const DOMAINS = `
  select t.typname as name,
    format_type(t.typbasetype, t.typtypmod) as base,
    coalesce(pg_get_constraintdef(c.oid), '') as definition
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  left join pg_constraint c on c.contypid = t.oid
  where n.nspname = $1
    and t.typtype = 'd'
    and ${member("t.oid", "pg_type")}
  order by t.typname, c.conname
`;

const COMPOSITES = `
  select t.typname as type_name, a.attname as name,
    format_type(a.atttypid, a.atttypmod) as type
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  join pg_class c on c.oid = t.typrelid
  join pg_attribute a on a.attrelid = c.oid
  where n.nspname = $1
    and t.typtype = 'c'
    and c.relkind = 'c'
    and a.attnum > 0
    and not a.attisdropped
    and ${member("t.oid", "pg_type")}
  order by t.typname, a.attnum
`;

const RANGES = `
  select t.typname as name, format_type(r.rngsubtype, null) as subtype,
    coalesce(diff.proname, '') as subtype_diff,
    case when coll.collname = 'default' then '' else coalesce(coll.collname, '') end as collation,
    mr.typname as multirange
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  join pg_range r on r.rngtypid = t.oid
  join pg_type st on st.oid = r.rngsubtype
  left join pg_proc diff on diff.oid = r.rngsubdiff
  left join pg_collation coll on coll.oid = r.rngcollation and r.rngcollation <> 0
  join pg_type mr on mr.oid = r.rngmultitypid
  where n.nspname = $1
    and t.typtype = 'r'
    and ${member("t.oid", "pg_type")}
  order by t.typname
`;

const ENUMS = `
  select t.typname as name, e.enumlabel as label
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  join pg_enum e on e.enumtypid = t.oid
  where n.nspname = $1
    and t.typtype = 'e'
    and ${member("t.oid", "pg_type")}
  order by t.typname, e.enumsortorder
`;

/**
 * Extensions installed in this schema, named by the caller, or used by a
 * column type or an index operator class in this schema.
 *
 * A type such as `ltree` and an operator class such as `gin_trgm_ops` are
 * members of the extension. The column or index that uses them may live in
 * `public` while the extension is installed in `extensions`. The dependency
 * check needs that extension row or it reports the column depends on an
 * extension which is not in the catalog. A function language is not a column
 * type: `plpgsql` stays out.
 */
const EXTENSIONS = `
  select e.extname as name, n.nspname as schema, e.extrelocatable as relocatable,
    e.extversion as version
  from pg_extension e
  join pg_namespace n on n.oid = e.extnamespace
  where n.nspname = $1
    or e.extname in (select jsonb_array_elements_text($2::text::jsonb))
    or exists (
      select 1
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace ns on ns.oid = c.relnamespace
      join pg_type ty on ty.oid = a.atttypid
      left join pg_type el on el.oid = ty.typelem
      join pg_depend member
        on member.classid = 'pg_type'::regclass
       and member.deptype = 'e'
       and member.refclassid = 'pg_extension'::regclass
       and member.refobjid = e.oid
       and (member.objid = ty.oid or member.objid = el.oid)
      where ns.nspname = $1
        and c.relkind in ('r', 'p')
        and a.attnum > 0
        and not a.attisdropped
        and not exists (select 1 from pg_inherits i where i.inhrelid = c.oid)
    )
    or exists (
      select 1
      from pg_index i
      join pg_class tbl on tbl.oid = i.indrelid
      join pg_namespace ns on ns.oid = tbl.relnamespace
      join pg_depend member
        on member.classid = 'pg_opclass'::regclass
       and member.deptype = 'e'
       and member.refclassid = 'pg_extension'::regclass
       and member.refobjid = e.oid
       and member.objid = any (i.indclass)
      where ns.nspname = $1
        and not exists (select 1 from pg_inherits inh where inh.inhrelid = tbl.oid)
    )
`;

const FUNCTIONS = `
  select p.proname as name, l.lanname as language, p.provolatile as volatility,
    p.proparallel as parallel,
    p.prosecdef as security, coalesce(p.proconfig::text, '') as config, p.prosrc as body,
    case when p.prokind = 'p' then '' else pg_get_function_result(p.oid) end as returns,
    p.prokind as kind, p.proargnames as arg_names,
    coalesce(p.proargmodes::text, '') as arg_modes,
    coalesce(pg_get_expr(p.proargdefaults, 0), '') as arg_defaults,
    ${FUNCTION_ARG_TYPES} as identity_types,
    (
      select coalesce(string_agg(format_type(t.oid, null), '|' order by t.ord), '')
      from unnest(coalesce(p.proallargtypes, p.proargtypes)) with ordinality as t(oid, ord)
    ) as arg_types,
    pg_get_functiondef(p.oid) as definition
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_language l on l.oid = p.prolang
  where n.nspname = $1
    and p.prokind in ('f', 'p')
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype in ('i', 'a', 'e')
    )
`;

const TRIGGERS = `
  select t.tgname as name, c.relname as parent, t.tgtype::text as tgtype,
    p.proname as function, fns.nspname as function_schema,
    (p.proowner = c.relowner and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    ))::text as own_function,
    ${FUNCTION_ARG_TYPES} as arg_types,
    case
      when t.tgqual is null then ''
      else coalesce(
        substring(pg_get_triggerdef(t.oid) from 'WHEN \\((.*)\\) EXECUTE'),
        ''
      )
    end as predicate,
    (
      select coalesce(string_agg(a.attname, ',' order by cols.ord), '')
      from unnest(t.tgattr) with ordinality as cols(attnum, ord)
      join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = cols.attnum
    ) as update_of,
    coalesce(t.tgoldtable::text, '') as old_table,
    coalesce(t.tgnewtable::text, '') as new_table
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_proc p on p.oid = t.tgfoid
  join pg_namespace fns on fns.oid = p.pronamespace
  where n.nspname = $1
    and not t.tgisinternal
    and ${CHILD}
`;

const EVENT_TRIGGERS = `
  select e.evtname as name, e.evtevent as event, e.evtenabled as enabled,
    coalesce(array_to_string(e.evttags, '|'), '') as tags,
    p.proname as function, n.nspname as function_schema,
    coalesce(d.description, '') as comment
  from pg_event_trigger e
  join pg_proc p on p.oid = e.evtfoid
  join pg_namespace n on n.oid = p.pronamespace
  left join pg_description d on d.objoid = e.oid and d.classoid = 'pg_event_trigger'::regclass
  where $1::text is not null
  order by e.evtname
`;

const VIEWS = `
  select c.relname as name, c.relkind as kind, pg_get_viewdef(c.oid, true) as query,
    coalesce(array_to_string(c.reloptions, ','), '') as options,
    coalesce(am.amname, '') as access_method,
    case when c.reltablespace = 0 then '' else coalesce(ts.spcname, '') end as tablespace,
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
  left join pg_am am on am.oid = c.relam
  left join pg_tablespace ts on ts.oid = c.reltablespace
  where n.nspname = $1
    and c.relkind in ('v', 'm')
    and ${CHILD}
    and ${member("c.oid", "pg_class")}
`;

const FUNCTION_DEPS = `
  select p.proname as name,
    ${FUNCTION_ARG_TYPES} as arg_types,
    c.relname as table, coalesce(a.attname, '') as column, tn.nspname as schema
  from pg_depend d
  join pg_proc p on p.oid = d.objid and d.classid = 'pg_proc'::regclass
  join pg_namespace n on n.oid = p.pronamespace
  join pg_class c on c.oid = d.refobjid and d.refclassid = 'pg_class'::regclass
  join pg_namespace tn on tn.oid = c.relnamespace
  left join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid and d.refobjsubid > 0
  where n.nspname = $1
    and d.deptype = 'n'
    and c.relkind in ('r', 'p')
    and p.prokind in ('f', 'p')
    and p.prosrc = ''
`;

const POLICIES = `
  select c.relname as table_name,
    p.polname as name,
    p.polcmd as command,
    coalesce(pg_get_expr(p.polqual, p.polrelid), '') as using_expr,
    coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') as check_expr,
    p.polpermissive::text as permissive,
    coalesce((
      select string_agg(r.rolname, ',' order by r.rolname)
      from pg_roles r
      where r.oid = any (p.polroles)
    ), '') as roles,
    coalesce((
      select d.description from pg_description d
      where d.objoid = p.oid and d.classoid = 'pg_policy'::regclass
    ), '') as comment,
    c.relforcerowsecurity::text as force,
    c.relrowsecurity::text as enabled
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1
    and c.relkind in ('r', 'p')
    and ${CHILD}
    and ${member("c.oid", "pg_class")}
`;

function securityInvokerOption(options: string): boolean {
  return viewOptionsOf(options).invoker;
}

/**
 * Reads view and materialized-view reloptions.
 *
 * Security and check options belong to views. Everything else is matview storage.
 *
 * @param options - `array_to_string(reloptions, ',')`
 * @returns The flags and the storage pairs
 */
function viewOptionsOf(options: string): {
  readonly invoker: boolean;
  readonly barrier: boolean;
  readonly checkOption: "local" | "cascaded" | undefined;
  readonly storage: readonly (readonly [string, string])[];
} {
  let invoker = false;
  let barrier = false;
  let checkOption: "local" | "cascaded" | undefined;
  const storage: (readonly [string, string])[] = [];
  if (options.length === 0) return { invoker, barrier, checkOption, storage };
  for (const item of options.split(",")) {
    const split = item.indexOf("=");
    const key = split < 0 ? item : item.slice(0, split);
    const value = split < 0 ? "" : item.slice(split + 1);
    if (key === "security_invoker" && (value === "true" || value === "on")) invoker = true;
    else if (key === "security_barrier" && (value === "true" || value === "on" || value === "")) {
      barrier = true;
    } else if (key === "check_option" && (value === "local" || value === "cascaded")) {
      checkOption = value;
    } else if (key.length > 0 && !key.startsWith("security_") && key !== "check_option") {
      storage.push([key, value]);
    }
  }
  return { invoker, barrier, checkOption, storage };
}

function policyCommand(
  command: string,
): "all" | "select" | "insert" | "update" | "delete" | undefined {
  if (command === "*") return "all";
  if (command === "r") return "select";
  if (command === "a") return "insert";
  if (command === "w") return "update";
  if (command === "d") return "delete";
  return undefined;
}

function member(oid: string, classid: string): string {
  return `not exists (
    select 1 from pg_depend member
    where member.objid = ${oid} and member.deptype = 'e' and member.classid = '${classid}'::regclass
  )`;
}

const SEQUENCES = `
  select c.relname as name, format_type(s.seqtypid, null) as type,
    s.seqstart::text as start, s.seqincrement::text as increment, s.seqcycle as cycle,
    s.seqmin::text as min, s.seqmax::text as max, s.seqcache::text as cache,
    (
      select owned.relname
      from pg_depend d
      join pg_class owned on owned.oid = d.refobjid and owned.relkind in ('r', 'p')
      where d.objid = c.oid and d.deptype in ('a', 'i')
      limit 1
    ) as owned_table,
    (
      select a.attname
      from pg_depend d
      join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
      where d.objid = c.oid and d.deptype in ('a', 'i')
        and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass
      limit 1
    ) as owned_column
  from pg_sequence s
  join pg_class c on c.oid = s.seqrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1
    and ${member("c.oid", "pg_class")}
`;

function identityFromSequence(
  always: boolean,
  sequenceName: string,
  objects: readonly CatalogObject[],
): {
  readonly always: boolean;
  readonly start?: string;
  readonly increment?: string;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
} {
  const found = objects.find(
    (object) => object.kind === "sequence" && object.identity.name === sequenceName,
  );
  if (found === undefined || found.kind !== "sequence") return { always };
  const definition = found.definition;
  return {
    always,
    ...(definition.start !== "1" ? { start: definition.start } : {}),
    ...(definition.increment !== "1" ? { increment: definition.increment } : {}),
    ...(definition.min !== undefined ? { min: definition.min } : {}),
    ...(definition.max !== undefined ? { max: definition.max } : {}),
    ...(definition.cache !== undefined ? { cache: definition.cache } : {}),
    ...(definition.cycle ? { cycle: true } : {}),
  };
}

function partitionMethod(value: string): "range" | "list" | "hash" | undefined {
  if (value === "r") return "range";
  if (value === "l") return "list";
  if (value === "h") return "hash";
  return undefined;
}

function exclusionNameKey(parent: string, name: string): string {
  const prefix = `${parent}_`;
  const suffix = "_excl";
  if (
    name.startsWith(prefix) &&
    name.endsWith(suffix) &&
    name.length > prefix.length + suffix.length
  ) {
    return name.slice(prefix.length, -suffix.length);
  }
  return name;
}

function constraintNameKey(
  kind: "primaryKey" | "unique" | "foreignKey" | "check",
  parent: string,
  name: string,
  columns: readonly string[],
): string {
  return recoveredNameKey(kind, parent, name, columns);
}

function readCheckExpression(row: Record<string, unknown>): string {
  const expression = storedCheckExpression(text(row, "check_expr"));
  if (!flag(row, "enforced")) return expression;
  if (!flag(row, "validated")) return `${expression} NOT VALID`;
  return expression;
}

function readExclusion(definition: string): {
  readonly elements: readonly {
    readonly column?: string;
    readonly expression?: string;
    readonly operator: "eq" | "overlaps" | "adjacent";
  }[];
  readonly columns: readonly string[];
  readonly where?: string;
} {
  const open = definition.toLowerCase().indexOf("exclude using gist (");
  const start = open === -1 ? -1 : definition.indexOf("(", open);
  if (start === -1) {
    catalogError("OKM1020", `Exclusion ${definition} is not EXCLUDE USING gist.`);
  }
  const end = closingParen(definition, start);
  const body = definition.slice(start + 1, end);
  const elements: {
    column?: string;
    expression?: string;
    operator: "eq" | "overlaps" | "adjacent";
  }[] = [];
  const columns: string[] = [];
  for (const part of splitTop(body)) {
    const withAt = part.toLowerCase().lastIndexOf(" with ");
    if (withAt === -1) catalogError("OKM1020", `Exclusion element ${part} has no operator.`);
    const target = part.slice(0, withAt).trim();
    const operatorText = part.slice(withAt + " with ".length).trim();
    const operator =
      operatorText === "="
        ? "eq"
        : operatorText === "&&"
          ? "overlaps"
          : operatorText === "-|-"
            ? "adjacent"
            : undefined;
    if (operator === undefined) {
      catalogError("OKM1020", `Exclusion operator ${operatorText} must be =, &&, or -|-.`);
    }
    // A name that needs no quotes is printed bare, so a plain word is a column too.
    const bare = /^[a-z_][a-z0-9_$]*$/.test(target);
    if (bare || (target.startsWith('"') && literalEnd(target, 0) === target.length)) {
      const column = bare ? target : target.slice(1, -1).replaceAll('""', '"');
      elements.push({ column, operator });
      columns.push(column);
    } else {
      elements.push({ expression: target, operator });
    }
  }
  const whereAt = definition.toLowerCase().indexOf(" where (", end);
  const where =
    whereAt === -1 ? undefined : unwrapGroup(definition.slice(whereAt + " where ".length));
  return { elements, columns, ...(where !== undefined ? { where } : {}) };
}

function constraintKind(
  value: string,
): "primaryKey" | "unique" | "foreignKey" | "check" | "exclusion" {
  if (value === "p") return "primaryKey";
  if (value === "u") return "unique";
  if (value === "f") return "foreignKey";
  if (value === "x") return "exclusion";
  return "check";
}

function sequenceType(value: string): "smallint" | "integer" | "bigint" {
  if (value === "smallint") return "smallint";
  if (value === "integer") return "integer";
  return "bigint";
}

/**
 * Check text shared by introspection and {@link reprintCheck}.
 *
 * `pg_get_expr` prints `(n > 0)`. `pg_get_constraintdef` prints
 * `CHECK ((n > 0))`. Catalogs keep the second spelling, without the
 * `CHECK` keyword, so a sealed predicate matches the live constraint.
 *
 * @param expression - `pg_get_expr` text
 * @returns The expression stored on the constraint
 */
function storedCheckExpression(expression: string): string {
  return checkExpression(`(${expression})`);
}

function checkExpression(definition: string): string {
  // CASE is pretty-printed across lines. Those newlines are control characters,
  // so reading a check apply already accepted would raise OKM1122. Spaces
  // inside quotes stay, and the author catalog is not rewritten.
  return flattenSqlWhitespace(definition.trim().replace(/^check\s+/i, ""));
}

function flattenSqlWhitespace(value: string): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? "";
    const end = literalEnd(value, index);
    if (end > index) {
      out += value.slice(index, end);
      index = end;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += " ";
    } else {
      out += char;
    }
    index += 1;
  }
  return out;
}

/**
 * Drops one balanced outer paren pair from a trigger `WHEN` extract.
 *
 * `pg_get_triggerdef` prints `WHEN ((…))` when the author wrote `WHEN (…)`.
 * The substring capture keeps the inner wrap. Stripping it once matches the
 * text `trigger({ when })` stored, so a round trip does not plan a change.
 * `pg_get_expr(tgqual, tgrelid)` cannot be used: `OLD` and `NEW` are two
 * relations and Postgres raises "expression contains variables of more than
 * one relation" (B-46).
 *
 * @param expression - Capture from `pg_get_triggerdef`, or empty
 * @returns The predicate stored on the catalog trigger
 */
function unwrapTriggerWhen(expression: string): string {
  const body = expression.trim();
  if (!body.startsWith("(") || !body.endsWith(")")) return body;
  let depth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index === body.length - 1 ? body.slice(1, -1).trim() : body;
    }
  }
  return body;
}

function deleteColumnList(definition: string): readonly string[] | undefined {
  const match = /on delete set (?:null|default) \(([^)]*)\)/i.exec(definition);
  const body = match?.[1];
  if (body === undefined) return undefined;
  const names = body
    .split(",")
    .map((name) => name.trim().replaceAll('"', ""))
    .filter((name) => name.length > 0);
  return names.length > 0 ? names : undefined;
}

function actionAfter(
  definition: string,
  event: "delete" | "update",
): ReferentialAction | undefined {
  const match = new RegExp(
    `on ${event} (cascade|restrict|no action|set null|set default)\\b`,
    "i",
  ).exec(definition);
  const words = match?.[1]?.toLowerCase() ?? "";
  if (words.length === 0 || words === "no action") return undefined;
  return referentialAction(words);
}

function list(value: string): string[] {
  if (value.length === 0) return [];
  return value.split(",");
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

function numberText(row: Record<string, unknown>, key: string): string {
  const value = text(row, key);
  return value.length === 0 ? "1" : value;
}

function flag(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  return value === true || value === "true" || value === "t";
}
