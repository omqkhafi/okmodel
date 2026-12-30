/**
 * Live drift for `okm check`.
 *
 * A database that has never been pushed has no `okm_meta` and is not planned.
 * A reserved column or index that the pull record does not list is still
 * OKM1122, the same error `okm push` raises. After push, the introspected
 * catalog is planned back to the schema. Each
 * view is reprinted on this server first, so a `pg_get_viewdef` spelling is
 * not drift. A btree index expression is reprinted the same way. Any remaining
 * statement is OKM1520. `okm_meta`, `okm_history`,
 * and `okm_backfill` are omitted by the planner. Columns and constraints
 * `okm pull` left under "not pulled yet" are omitted too, so an ok report
 * does not list those drops.
 */

import postgres, { type ISql, type Sql } from "postgres";

import { OkmError } from "../../contracts/error.js";
import type {
  Catalog,
  ExclusionElement,
  IndexObject,
  PartitionChild,
  TablePartition,
} from "../../contracts/catalog/types.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { routineSchema } from "../../dialects/pg/ddl.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { asMigrationRole } from "./as-role.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import type { CatalogObject, FunctionObject } from "../../contracts/catalog/types.js";
import {
  introspectNamespaces,
  readLivePartitions,
  reprintCheck,
  reprintDomainCheck,
  reprintGenerated,
  reprintDeclaredIndex,
  reprintIndex,
  reprintDefault,
  reprintArgumentDefault,
  reprintPolicy,
  reprintTriggerWhen,
  type CatalogQuery,
  type IntrospectOptions,
  type ReprintCheckColumn,
  type ReprintedIndex,
} from "../../dialects/pg/introspect.js";
import { extensionTypeSchemas, reprintTypes } from "./reprint-types.js";
import { castsInHome } from "../../dialects/pg/type-home.js";
import { needs } from "./type-order.js";
import { withSearchStandIns } from "../../dialects/pg/search-stand-in.js";
import { sealViews } from "../../dialects/pg/view/scratch.js";
import { normalizeRoles } from "../../dialects/pg/role/config.js";
import type { RolesInput } from "../../dialects/pg/role/index.js";
import {
  assertInstalledExtensions,
  declaredExtensionState,
  extensionSchemaPath,
  searchPathWithSql,
} from "./extensions.js";
import { planMigration } from "./plan.js";
import { omitRetired, readRetired, readUnrecorded, unrecordedNotes } from "./retired.js";
import { withDeclaredRoutines } from "./routine-names.js";
import { withoutUnpulled } from "./unpulled.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { driverUrl } from "./driver-url.js";
import { readDeclaredTables } from "./ledger.js";
import { namesakeNotice, omitNamesakes, refuseUnprovenMoves } from "./namesakes.js";
import {
  invalidIndexRepair,
  invalidIndexReport,
  splitUnfinished,
  unfinishedRepair,
} from "./invalid-index.js";
import { catalogNamespaces, outsideSchemas, tableSchema } from "./namespaces.js";
import { refusePooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";

const NO_UNPULLED: ReadonlySet<string> = new Set();

/** What {@link assertAuthorDrift} read when it did not refuse. */
export type AuthorDrift = {
  /** Comments on the database that the schema does not manage. */
  readonly information: readonly string[];
  /** False when the target has no `okm_meta`, so the schema was read and not compared. */
  readonly compared: boolean;
  /** Roles the server holds as `NOINHERIT`. Empty without `roles`, which reads no role. */
  readonly noInherit: ReadonlySet<string>;
};

/**
 * Refuses when the connected database differs from the schema.
 *
 * @param url - Target URL
 * @param author - Schema catalog, including roles when the config names them
 * @param roles - `defineConfig({ roles })`, when set
 * @param allowPooler - When true, a pooler URL is accepted
 * @param unpulled - Identity keys pull listed and did not write
 * @param commentAuthority - Catalog whose comments are authoritative
 * @param connectTimeoutSeconds - Seconds to wait for the first connection. Default 5
 * @param namespace - The catalog schema, `defineConfig({ namespace })`. Omitted reads it off the first managed table
 * @param typed - {@link typedViews} of the schema. Empty when `author` is a snapshot
 * @param snapshot - The project's snapshot with a catalog hash, for a ledger with no record of its
 * tables
 * @returns The comments left alone, whether the database was compared, and the `NOINHERIT` roles
 */
export async function assertAuthorDrift(
  url: string,
  author: Catalog,
  roles?: RolesInput,
  allowPooler = false,
  unpulled: ReadonlySet<string> | undefined = NO_UNPULLED,
  commentAuthority?: Catalog,
  connectTimeoutSeconds = 5,
  namespace?: string,
  typed?: ReadonlySet<string>,
  snapshot?: (catalogHash: string) => Catalog | undefined,
): Promise<AuthorDrift> {
  const skipped = unpulled ?? NO_UNPULLED;
  refusePooler(await resolvePooler(url, allowPooler), allowPooler);
  const schema = namespace ?? authorSchema(author);
  const outside = outsideSchemas(author, schema);
  const namespaces = catalogNamespaces(author, schema);
  // pg_get_viewdef qualifies a table that is not on the search path, so a
  // namespace's views would read back as `appns.tasks` and never match.
  // An extension schema is on the path too, so a scratch column sees citext.
  const searchPath =
    extensionSchemaPath(author, schema) ?? (schema !== "public" ? quoteIdent(schema) : undefined);
  const sql = postgres(driverUrl(url), {
    max: 1,
    connect_timeout: connectTimeoutSeconds,
    idle_timeout: 1,
    onnotice: () => {},
    ...(searchPath !== undefined ? { connection: { search_path: searchPath } } : {}),
  });
  try {
    // A public catalog keeps the role's own path, and that path may not hold
    // `public`. The server would then print a cast as `public.mood`, which does
    // not match a scratch column of the temporary stand-in type.
    if (searchPath === undefined) await sql.unsafe(searchPathWithSql(schema));
    const runner = catalogQuery(sql);
    const introspectOptions: IntrospectOptions = {
      ...liveIntrospectOptions(roles, author),
      ...(skipped.size > 0 ? { omit: skipped } : {}),
      refuseReserved: true,
      unfinishedIndexes: true,
    };
    // Before any plan: a move or an upgrade the migration role cannot run is not proposed.
    await assertInstalledExtensions(
      {
        execute: async (text, params) => ({
          rows: await sql.unsafe(text, [...(params ?? [])]).values(),
        }),
      },
      declaredExtensionState(author),
      roles === undefined ? undefined : roles.migration.name,
    );
    const present = await sql<{ reg: string | null }[]>`
      select to_regclass(${metaReg(schema)})::text as reg
    `;
    if (present[0]?.reg == null) {
      const read = await introspectNamespaces(runner, schema, schema, introspectOptions, outside);
      return { information: [], compared: false, noInherit: noInheritRoles(read) };
    }
    // Retired partitions and declared tables are ledger rows. The scratch work below stays with
    // the login.
    const [retired, wasDeclared] = await asMigrationRole(
      (text) => sql.unsafe(text),
      roles?.migration.name,
      async () =>
        [
          await readRetired((text) => sql.unsafe(text), namespaces),
          await readDeclaredTables((text) => sql.unsafe(text), schema, snapshot),
        ] as const,
    );
    const found = withDeclaredRoutines(
      await introspectNamespaces(runner, schema, schema, introspectOptions, outside),
      author,
    );
    const noInherit = noInheritRoles(found);
    const { live: read, left, unproven } = omitNamesakes(found, author, wasDeclared);
    refuseUnprovenMoves(unproven);
    const omitted = omitRetired(
      await sealStoredChecks(runner, read),
      // A scratch schema needs CREATE on the database, which a `noinherit` login has as the role.
      await asMigrationRole(
        (text) => sql.unsafe(text),
        roles?.migration.name,
        () => sealAuthored(runner, author, schema, typed),
      ),
      retired,
    );
    const authorOnServer = omitted.author;
    const { live, calls } = omitUndeclaredFunctions(
      omitted.live,
      authorOnServer,
      commentAuthority,
      schema,
    );
    const livePartitions = await readLivePartitions(runner, namespaces);
    const { rest: invalid, unfinished } = splitUnfinished(
      await invalidIndexReport(runner, namespaces),
      author,
      livePartitions,
      (table) => tableSchema(author, table, schema),
    );
    // Pull lists policies and does not write them. After baseline, okm_meta
    // exists, so a full plan would drop that security. A schema with no
    // policy leaves the live policies in place. rlsTenancy declares policies
    // and still drifts when they differ.
    const comments = unmanagedComments(live, authorOnServer, commentAuthority);
    const compared = {
      before: withoutUnpulled(
        withoutUnmanagedPolicies(
          withoutRolesApplySchemaGrants(comments.catalog, authorOnServer, roles, schema, outside),
          authorOnServer,
        ),
        skipped,
      ),
      after: authorOnServer,
      name: "check",
      schema,
      livePartitions,
      ...(outside.size > 0 ? { placed: true as const } : {}),
    };
    let plan = planMigration(compared);
    if (plan.steps.length > 0) {
      const version = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
      const postgres = Math.floor(Number(version[0]?.v ?? "0") / 10_000);
      if (postgres >= 17) plan = planMigration({ ...compared, postgres });
    }
    if (invalid.indexes.length === 0 && plan.steps.length === 0) {
      const information = [...left.map(namesakeNotice), ...comments.information];
      return { information, compared: true, noInherit };
    }
    const weaker = unvalidatedNotNull(live, authorOnServer);
    const statements = plan.steps.map((step) => step.sql);
    const repair = invalid.indexes.length > 0 ? invalidIndexRepair(invalid, statements) : undefined;
    const stopped = unfinished.indexes.length > 0 ? unfinishedRepair(unfinished) : undefined;
    // 0.12.4 recorded this drop as applied when PostgreSQL had refused it.
    const undropped = plan.steps.some(
      (step) => step.kind === "drop-index" && /^drop index (?!concurrently )/.test(step.sql),
    )
      ? "If a migration already drops this index, run okm generate, which plans the drop again, then okm migrate apply."
      : undefined;
    const unrecorded = unrecordedNotes(
      (
        await asMigrationRole(
          (text) => sql.unsafe(text),
          roles?.migration.name,
          () => readUnrecorded((text) => sql.unsafe(text), author, schema, retired),
        )
      ).filter((child) =>
        statements.some((statement) => statement.includes(quoteIdent(child.name))),
      ),
    );
    const lines = [
      ...(repair?.lines ?? []),
      ...(stopped?.lines ?? []),
      ...calls,
      statements.join("\n"),
    ];
    throw new OkmError(
      "OKM1520",
      `The database differs from the schema.\n${lines.filter((line) => line.length > 0).join("\n")}${weaker}`,
      {
        fix: {
          summary: [
            ...unrecorded,
            [repair?.fix, stopped?.fix, undropped].filter((line) => line !== undefined).join(" ") ||
              "Change the schema or the database so okm check reports no difference.",
          ].join(" "),
        },
      },
    );
  } catch (error) {
    throw sessionFailure(error) ?? error;
  } finally {
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
}

function noInheritRoles(live: Catalog): ReadonlySet<string> {
  return new Set(
    live.objects.flatMap((object) =>
      object.kind === "role" && !object.definition.inherit ? [object.identity.name] : [],
    ),
  );
}

/**
 * Drops a live comment, a function's parallel marking, or a text search configuration, that the
 * schema does not declare and no earlier snapshot recorded.
 *
 * The plan then has nothing to remove. A value the snapshot recorded stays,
 * so a later plan can remove it. The returned lines are OKM2107.
 *
 * @param live - Introspected catalog
 * @param author - Schema catalog
 * @param authority - Previous migration snapshot, when one exists
 * @returns The catalog to plan and the information lines
 */
export function unmanagedComments(
  live: Catalog,
  author: Catalog,
  authority: Catalog | undefined,
): { readonly catalog: Catalog; readonly information: readonly string[] } {
  const authorBy = new Map(author.objects.map((object) => [identityKey(object.identity), object]));
  const authorityBy = new Map(
    (authority?.objects ?? []).map((object) => [identityKey(object.identity), object]),
  );
  const information: string[] = [];
  const objects = live.objects.flatMap((object) => {
    const key = identityKey(object.identity);
    if (object.kind === "searchLanguage" && !authorBy.has(key) && !authorityBy.has(key)) {
      information.push(
        `OKM2107 text search configuration ${object.identity.name} is not in the schema. okm leaves it in place.`,
      );
      return [];
    }
    return [stripUnmanaged(object, authorBy, authorityBy, information)];
  });
  return { catalog: { ...live, objects }, information };
}

function named(object: CatalogObject): string {
  return "name" in object.identity ? object.identity.name : object.kind;
}

function stripUnmanaged(
  object: CatalogObject,
  authorBy: ReadonlyMap<string, CatalogObject>,
  authorityBy: ReadonlyMap<string, CatalogObject>,
  information: string[],
): CatalogObject {
  const key = identityKey(object.identity);
  const wanted = authorBy.get(key);
  const known = authorityBy.get(key);
  let next = object;
  if (
    object.comment !== undefined &&
    wanted?.comment === undefined &&
    known?.comment === undefined
  ) {
    information.push(
      `OKM2107 ${object.kind} ${named(object)} has a comment the schema does not manage. okm pull writes it.`,
    );
    const { comment: _comment, ...rest } = object;
    next = rest;
  }
  if (next.kind === "function") return stripParallel(next, wanted, known, information);
  if (next.kind !== "view" && next.kind !== "materializedView") return next;
  const columns = next.definition.columns.map((column) => {
    if (column.comment === undefined) return column;
    const authorColumn =
      wanted?.kind === next.kind
        ? wanted.definition.columns.find((item) => item.name === column.name)
        : undefined;
    const knownColumn =
      known?.kind === next.kind
        ? known.definition.columns.find((item) => item.name === column.name)
        : undefined;
    if (authorColumn?.comment !== undefined || knownColumn?.comment !== undefined) return column;
    information.push(
      `OKM2107 ${next.kind} ${next.identity.name}.${column.name} has a comment the schema does not manage. okm pull writes it.`,
    );
    const { comment: _comment, ...rest } = column;
    return rest;
  });
  return { ...next, definition: { ...next.definition, columns } };
}

function stripParallel(
  object: FunctionObject,
  wanted: CatalogObject | undefined,
  known: CatalogObject | undefined,
  information: string[],
): FunctionObject {
  const { parallel, ...definition } = object.definition;
  if (parallel === undefined) return object;
  const stated = (other: CatalogObject | undefined): boolean =>
    other?.kind === "function" && other.definition.parallel !== undefined;
  if (stated(wanted) || stated(known)) return object;
  information.push(
    `OKM2107 function ${object.identity.name} is parallel ${parallel}, which the schema does not state. okm pull writes it.`,
  );
  return { ...object, definition };
}

/**
 * Lines naming each column the schema declares NOT NULL while the database
 * holds the constraint unvalidated (PostgreSQL 18 `NOT NULL … NOT VALID`).
 * Rows with NULL may exist, so the database is weaker than the schema even
 * though `attnotnull` is set. Empty when there is no such column.
 */
/**
 * Drops live policies whose table is not in the author catalog.
 *
 * A policy on a managed table that the schema does not declare is drift.
 * Dropping it is a contract step. A policy on a table okm does not manage
 * stays out of the plan.
 */
function withoutUnmanagedPolicies(live: Catalog, author: Catalog): Catalog {
  const managed = new Set<string>();
  for (const object of author.objects) {
    if (object.kind === "table") managed.add(object.identity.name);
  }
  let dropped = false;
  const objects = live.objects.filter((object) => {
    if (object.kind !== "policy") return true;
    if (managed.has(object.identity.parent.name)) return true;
    dropped = true;
    return false;
  });
  return dropped ? { version: live.version, objects } : live;
}

function unvalidatedNotNull(live: Catalog, author: Catalog): string {
  const required = new Set<string>();
  for (const object of author.objects) {
    if (object.kind !== "column" || object.definition.nullable) continue;
    required.add(`${object.identity.parent.name}.${object.identity.name}`);
  }
  const lines: string[] = [];
  for (const object of live.objects) {
    if (object.kind !== "column" || object.definition.unvalidatedNotNull === undefined) continue;
    const label = `${object.identity.parent.name}.${object.identity.name}`;
    if (!required.has(label)) continue;
    lines.push(
      `\n${label} is NOT NULL NOT VALID (${object.definition.unvalidatedNotNull}) in the database; rows with NULL may exist.`,
    );
  }
  return lines.join("");
}

/**
 * Reprints each domain check the way this server stores it.
 *
 * Author spellings such as `VALUE > 0` become `((VALUE > 0))`, so a plan
 * against a live catalog does not treat the reprint as a permanent change.
 * The catalog hash still uses the author text (B-37).
 *
 * @param runner - Database connection
 * @param source - Catalog whose domain checks may still be author SQL
 * @returns A catalog whose domain checks carry the server reprint
 */
export async function sealDomainChecks(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (object.kind !== "type" || !isDomain(object.definition)) {
      objects.push(object);
      continue;
    }
    let reprinted: string;
    try {
      reprinted = await reprintDomainCheck(
        runner,
        object.definition.base,
        object.definition.check,
        types,
        extensions,
      );
    } catch (error) {
      // A check may name a function or a type that a pending migration creates.
      // The author text stays, and the plan still reports that drift.
      if (!needsPending(object, source, error)) throw error;
      reprinted = object.definition.check;
    }
    if (reprinted === object.definition.check) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: { ...object.definition, check: reprinted },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Whether a domain check failed for want of something the catalog declares: a
 * function (42883) or a type (42704) that the server does not have yet.
 */
function needsPending(domain: CatalogObject, source: Catalog, error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const kind = code === "42883" ? "function" : code === "42704" ? "type" : undefined;
  return source.objects.some(
    (object) => object.kind === kind && needs(domain, object, "public", castsInHome),
  );
}

/**
 * Reprints one expression, or keeps the author's text when it calls a function that the catalog
 * declares and the server does not have yet. The migration that adds the expression adds the
 * function too, and the plan still reports both.
 */
async function reprintUnlessPending<T>(
  object: CatalogObject,
  source: Catalog,
  reprint: () => Promise<T>,
  author: T,
): Promise<T> {
  try {
    return await reprint();
  } catch (error) {
    const missing = (error as { code?: unknown } | null)?.code === "42883";
    const called = new Set(object.uses?.map((edge) => identityKey(edge.target)));
    const declared = source.objects.some(
      (item) => item.kind === "function" && called.has(identityKey(item.identity)),
    );
    if (missing && declared) return author;
    throw error;
  }
}

/**
 * Reprints table and domain checks, generated columns, and btree index
 * expressions to the text Postgres stores.
 *
 * Author and live catalogs both go through this before they are planned
 * against each other. A check, generated expression, or index expression
 * applied from author SQL and the same text applied from an earlier reprint
 * then compare equal. The catalog hash still uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose checks may still be author SQL or one reprint
 * @returns A catalog whose stored expressions carry the stable server text
 */
export async function sealStoredChecks(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  return withSearchStandIns(source, (catalog) => reprintStored(runner, catalog));
}

async function reprintStored(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const routines = await sealArgumentDefaults(runner, source);
  return sealPolicies(
    runner,
    await sealExclusions(
      runner,
      await sealPartitionKeys(
        runner,
        await sealIndexExpressions(
          runner,
          await sealGeneratedColumns(
            runner,
            await sealColumnDefaults(
              runner,
              await sealTableChecks(runner, await sealDomainChecks(runner, routines)),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * Reprints each partition key expression the way this server stores it.
 *
 * `lower("city")` becomes `lower(city)`, the text `pg_get_expr(partexprs)` reads back. The
 * expression goes through the btree index reprint on a scratch table, the way an index expression
 * does, so a spelling is never drift. The catalog hash still uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose partition key expressions may still be author SQL
 * @returns A catalog whose partition key expressions carry the server reprint
 */
export async function sealPartitionKeys(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const columnsByTable = tableColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    const partition = object.kind === "table" ? object.definition.partition : undefined;
    if (object.kind !== "table" || partition === undefined || !keysExpression(partition)) {
      objects.push(object);
      continue;
    }
    const columns = columnsByTable.get(object.identity.name) ?? [];
    const sealed = await sealPartition(partition, async (expression) => {
      const printed = await reprintIndex(runner, expression, columns, types, {}, extensions);
      return printed.expression.length > 0 ? printed.expression : expression;
    });
    changed = true;
    objects.push({
      ...object,
      definition: { ...object.definition, partition: sealed },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/** Whether the partition or one of its sub-partitions is keyed by an expression. */
function keysExpression(partition: TablePartition): boolean {
  return (
    partition.expression !== undefined ||
    (partition.children ?? []).some((child) => child.sub !== undefined && keysExpression(child.sub))
  );
}

async function sealPartition(
  partition: TablePartition,
  reprint: (expression: string) => Promise<string>,
): Promise<TablePartition> {
  const children: PartitionChild[] = [];
  for (const child of partition.children ?? []) {
    children.push(
      child.sub === undefined ? child : { ...child, sub: await sealPartition(child.sub, reprint) },
    );
  }
  return {
    ...partition,
    ...(partition.expression === undefined
      ? {}
      : { expression: await reprint(partition.expression) }),
    ...(partition.children === undefined ? {} : { children }),
  };
}

/**
 * Reprints each column default the way this server stores it.
 *
 * `-5` on an integer is `'-5'::integer` in the database, and a literal the
 * schema wrote next to it would never compare equal as text. Both catalogs go
 * through the server, so a default that was just applied is not drift. The
 * catalog hash still uses the author text. A default that calls a sequence or
 * a function the scratch table does not have stays as written.
 *
 * @param runner - Database connection
 * @param source - Catalog whose defaults may still be author SQL
 * @returns A catalog whose defaults carry the server reprint
 */
export async function sealColumnDefaults(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const printed = new Map<string, Promise<string>>();
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    const expression = object.kind === "column" ? object.definition.defaultExpression : undefined;
    if (
      object.kind !== "column" ||
      expression === undefined ||
      /\bnextval\s*\(/i.test(expression)
    ) {
      objects.push(object);
      continue;
    }
    const key = `${object.definition.dataType}\u0000${expression}`;
    let reprint = printed.get(key);
    if (reprint === undefined) {
      reprint = reprintDefault(runner, expression, object.definition.dataType, types, extensions);
      printed.set(key, reprint);
    }
    const next = await reprint;
    if (next === expression) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: { ...object.definition, defaultExpression: next },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Reprints each argument default of a function or procedure the way this server stores it.
 *
 * `default "a"` on a `text` argument is `'a'::text` in the database. Both catalogs go through the
 * server, in every namespace. The catalog hash still uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose argument defaults may still be author SQL
 * @returns A catalog whose argument defaults carry the server reprint
 */
async function sealArgumentDefaults(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const printed = new Map<string, string>();
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (object.kind !== "function") {
      objects.push(object);
      continue;
    }
    const next: FunctionObject["definition"]["arguments"][number][] = [];
    let rewritten = false;
    for (const argument of object.definition.arguments) {
      const expression = argument.default;
      if (expression === undefined) {
        next.push(argument);
        continue;
      }
      const key = `${argument.type}\u0000${expression}`;
      const reprinted =
        printed.get(key) ??
        (await reprintArgumentDefault(runner, expression, argument.type, types, extensions));
      printed.set(key, reprinted);
      rewritten ||= reprinted !== expression;
      next.push({ ...argument, default: reprinted });
    }
    changed ||= rewritten;
    objects.push(
      rewritten ? { ...object, definition: { ...object.definition, arguments: next } } : object,
    );
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Reprints each policy `USING` and `WITH CHECK` the way this server stores them.
 *
 * `"title" = 'kept'` becomes `(title = 'kept'::text)`, the text `pg_policies`
 * shows, so a policy that was just applied is not drift. The expression goes
 * through the same scratch table as a check. The catalog hash still uses the
 * author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose policy text may still be author SQL
 * @returns A catalog whose policy expressions carry the server reprint
 */
export async function sealPolicies(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const columnsByTable = tableColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (object.kind !== "policy") {
      objects.push(object);
      continue;
    }
    const table = object.identity.parent.name;
    const columns = columnsByTable.get(table) ?? [];
    const { expression, check, checkOnly } = object.definition;
    const printed = async (text: string | undefined, kind: "using" | "check") =>
      text === undefined || text.length === 0
        ? text
        : await reprintPolicy(runner, text, kind, table, columns, types, extensions);
    const nextExpression =
      (await printed(expression, checkOnly === true ? "check" : "using")) ?? expression;
    const nextCheck = await printed(check, "check");
    if (nextExpression === expression && nextCheck === check) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: {
        ...object.definition,
        expression: nextExpression,
        ...(nextCheck !== undefined ? { check: nextCheck } : {}),
      },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * `live` with the text `author` has for each policy that is unchanged under a new column type.
 *
 * A server stores an expression for the types its columns have: `"st" = 'a'` on a `varchar` is
 * `((st)::text = 'a'::text)`, and on `text` it is not. So the author's expression is printed on
 * the columns of `live`, and a policy that prints as `live` has it did not change.
 *
 * @param runner - Database connection
 * @param live - Sealed catalog of the database
 * @param author - Sealed catalog of the schema
 * @returns `live`, with those policies written as `author` writes them
 */
export async function asAuthoredPolicies(
  runner: CatalogQuery,
  live: Catalog,
  author: Catalog,
): Promise<Catalog> {
  const written = new Map(
    author.objects.map((object) => [identityKey(object.identity), object] as const),
  );
  const others = live.objects.filter((object) => object.kind !== "policy");
  const objects: CatalogObject[] = [];
  for (const object of live.objects) {
    const own = written.get(identityKey(object.identity));
    if (object.kind !== "policy" || own?.kind !== "policy") {
      objects.push(object);
      continue;
    }
    // An expression the old type does not accept is a changed one.
    const printed = await sealPolicies(runner, {
      version: live.version,
      objects: [...others, own],
    }).then(
      (sealed) => sealed.objects.at(-1),
      () => undefined,
    );
    const { expression, check } = object.definition;
    const same =
      printed?.kind === "policy" &&
      printed.definition.expression === expression &&
      printed.definition.check === check;
    objects.push(
      same
        ? {
            ...object,
            definition: {
              ...object.definition,
              expression: own.definition.expression,
              ...(own.definition.check === undefined ? {} : { check: own.definition.check }),
            },
          }
        : object,
    );
  }
  return { version: live.version, objects };
}

/**
 * Reprints each exclusion expression element and `WHERE` the way this server stores them.
 *
 * `tstzrange(a, b, '[)')` is stored as `tstzrange(a, b, '[)'::text)`. Each
 * expression goes through the btree index reprint on a scratch table, so no
 * `btree_gist` is needed. The catalog hash still uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose exclusion text may still be author SQL
 * @returns A catalog whose exclusion expressions carry the server reprint
 */
export async function sealExclusions(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const columnsByParent = indexParentColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    const exclusion = object.kind === "constraint" ? object.definition.exclusion : undefined;
    if (object.kind !== "constraint" || exclusion === undefined) {
      objects.push(object);
      continue;
    }
    const columns = columnsByParent.get(object.identity.parent.name) ?? [];
    const first = columns[0];
    const reprint = async (expression: string, predicate?: string): Promise<ReprintedIndex> =>
      reprintUnlessPending(
        object,
        source,
        () =>
          reprintIndex(
            runner,
            expression,
            columns,
            types,
            { unique: false, ...(predicate !== undefined ? { predicate } : {}) },
            extensions,
          ),
        { expression, predicate: predicate ?? "" } as ReprintedIndex,
      );
    const elements: ExclusionElement[] = [];
    for (const element of exclusion) {
      if (element.expression === undefined) {
        elements.push(element);
        continue;
      }
      const printed = (await reprint(element.expression)).expression;
      elements.push(printed.length > 0 ? { ...element, expression: printed } : element);
    }
    const where = object.definition.expression;
    const printedWhere =
      where === undefined || first === undefined
        ? undefined
        : (await reprint(quoteIdent(first.name), where)).predicate;
    const expression = printedWhere !== undefined && printedWhere.length > 0 ? printedWhere : where;
    if (expression === where && elements.every((element, index) => element === exclusion[index])) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: {
        ...object.definition,
        exclusion: elements,
        ...(expression !== undefined ? { expression } : {}),
      },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Reprints each index expression and predicate the way this server stores them.
 *
 * `lower( email )` becomes `lower(email)`. An index with an expression, or with
 * a named operator class, is created on a scratch table and read back the way
 * introspection reads it, so a spelling is not a permanent change, and nor is
 * the name of the class the server would take anyway. The catalog hash still
 * uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose index text may still be author SQL
 * @returns A catalog whose index text carries the server reprint
 */
export async function sealIndexExpressions(
  runner: CatalogQuery,
  source: Catalog,
): Promise<Catalog> {
  const columnsByParent = indexParentColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (
      object.kind !== "index" ||
      (object.definition.expression === undefined &&
        object.definition.predicate === undefined &&
        !namesOpclass(object.definition))
    ) {
      objects.push(object);
      continue;
    }
    const definition = object.definition;
    const columns = columnsByParent.get(object.identity.parent.name) ?? [];
    let next: typeof definition;
    try {
      next = await reprintUnlessPending(
        object,
        source,
        async () => {
          if (definition.expression !== undefined || namesOpclass(definition)) {
            return reprintDeclaredIndex(runner, definition, columns, types, extensions);
          }
          const { predicate } = await reprintIndex(
            runner,
            definition.columns[0] !== undefined ? quoteIdent(definition.columns[0]) : "true",
            columns,
            types,
            { unique: definition.unique, predicate: definition.predicate as string },
            extensions,
          );
          return predicate.length > 0 ? { ...definition, predicate } : definition;
        },
        definition,
      );
    } catch (error) {
      // A pending index names an access method or operator class the migration
      // has not installed yet. Keep the author text so check still reports the drift.
      if (indexClosed(definition, error)) {
        objects.push(object);
        continue;
      }
      throw error;
    }
    changed = true;
    objects.push({ ...object, definition: next });
  }
  return changed ? { version: source.version, objects } : source;
}

function namesOpclass(definition: IndexObject["definition"]): boolean {
  return definition.elements?.some((element) => element.opclass !== undefined) === true;
}

/**
 * An index whose access method or operator class is not installed yet.
 *
 * Check compares the author catalog before the migration that creates the
 * extension has run. Creating the scratch index then fails with sqlstate
 * 42704. A class that does not take the column's type fails with 42804. The author text stays,
 * and the plan still reports that drift.
 *
 * @param definition - Index that was being reprinted
 * @param error - Failure from the scratch index
 * @returns Whether the index should be left as the author wrote it
 */
function indexClosed(definition: IndexObject["definition"], error: unknown): boolean {
  if (
    definition.method === undefined &&
    !namesOpclass(definition) &&
    !/^using\s/i.test(definition.expression ?? "")
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : "";
  if (/does not exist/i.test(message)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === "42704" || code === "42804";
}

/**
 * Reprints each generated expression the way this server stores it.
 *
 * `("a" + 1)` becomes `(a + 1)`. A plan against a live catalog does not
 * treat that reprint as a permanent change. The catalog hash still uses the
 * author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose generated expressions may still be author SQL
 * @returns A catalog whose generated expressions carry the server reprint
 */
export async function sealGeneratedColumns(
  runner: CatalogQuery,
  source: Catalog,
): Promise<Catalog> {
  const columnsByTable = tableColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (object.kind !== "column" || object.definition.generated === undefined) {
      objects.push(object);
      continue;
    }
    const parent = object.identity.parent.name;
    const siblings = (columnsByTable.get(parent) ?? []).filter(
      (column) => column.name !== object.identity.name,
    );
    const author = object.definition.generated.expression;
    const own = { name: object.identity.name, dataType: object.definition.dataType };
    const reprinted = await reprintUnlessPending(
      object,
      source,
      () => reprintGenerated(runner, author, own, siblings, types, extensions),
      author,
    );
    if (reprinted === object.definition.generated.expression) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: {
        ...object.definition,
        generated: { ...object.definition.generated, expression: reprinted },
      },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Reprints each table check the way this server stores it.
 *
 * Picklists and `IN (...)` checks become `= ANY (ARRAY[...])` (and
 * `varchar(n)` adds its casts). The reprint is the text Postgres stores when
 * that statement is applied, not the first printer pass, so push and check
 * agree. The catalog hash still uses the author text (D128, §19.3).
 *
 * @param runner - Database connection
 * @param source - Catalog whose table checks may still be author SQL
 * @returns A catalog whose table-check expressions carry the server reprint
 */
/**
 * Reprints views, checks, and trigger `WHEN` clauses the way this server stores them.
 *
 * Generate, check, and migrate verify all call this, so none of them can
 * compare author text with a reprint the others skipped.
 *
 * @param runner - Database connection
 * @param source - Catalog whose stored text may still be author SQL
 * @param home - Namespace of the catalog schema
 * @param typed - {@link typedViews} of the schema `source` comes from. Empty for a snapshot
 * @returns A catalog whose comparison text is the server reprint
 */
export async function sealAuthored(
  runner: CatalogQuery,
  source: Catalog,
  home = "public",
  typed?: ReadonlySet<string>,
): Promise<Catalog> {
  const views = await sealViews(runner, source, home, typed);
  return sealTriggerWhens(runner, await sealStoredChecks(runner, views));
}

/**
 * The views of a loaded schema whose column types their author wrote (`q.sql`).
 *
 * Read after `schema.catalog`, which compiles each view. The catalog does not say which
 * they are, and it must not: its hash is what `connect()` checks.
 *
 * @param schema - A `schema()` result
 */
export function typedViews(schema: object): ReadonlySet<string> {
  const views = (schema as { readonly views?: readonly unknown[] }).views ?? [];
  const typed = new Set<string>();
  for (const view of views as readonly { readonly name: string; typed(): boolean }[]) {
    if (view.typed()) typed.add(view.name);
  }
  return typed;
}

export async function sealTableChecks(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const columnsByTable = tableColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (
      object.kind !== "constraint" ||
      object.definition.constraintKind !== "check" ||
      object.definition.expression === undefined ||
      object.definition.expression.endsWith(" NOT VALID")
    ) {
      objects.push(object);
      continue;
    }
    const parent = object.identity.parent.name;
    const author = object.definition.expression;
    const reprinted = await reprintUnlessPending(
      object,
      source,
      () => reprintCheck(runner, author, columnsByTable.get(parent) ?? [], types, extensions),
      author,
    );
    if (reprinted === object.definition.expression) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: { ...object.definition, expression: reprinted },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Reprints each trigger `WHEN` the way this server prints it.
 *
 * `OLD.n IS DISTINCT FROM NEW.n` in any keyword case, with or without outer
 * parentheses, becomes the text `pg_get_triggerdef` prints, so a plan against
 * a live catalog does not drop and recreate the trigger every time. The
 * catalog hash still uses the author text.
 *
 * @param runner - Database connection
 * @param source - Catalog whose trigger conditions may still be author SQL
 * @returns A catalog whose trigger `WHEN` text carries the server reprint
 */
export async function sealTriggerWhens(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  return withSearchStandIns(source, (catalog) => reprintWhens(runner, catalog));
}

async function reprintWhens(runner: CatalogQuery, source: Catalog): Promise<Catalog> {
  const columnsByTable = tableColumns(source);
  const types = reprintTypes(source);
  const extensions = extensionTypeSchemas(source);
  const objects: CatalogObject[] = [];
  let changed = false;
  for (const object of source.objects) {
    if (object.kind !== "trigger" || object.definition.when === undefined) {
      objects.push(object);
      continue;
    }
    const reprinted = await reprintTriggerWhen(
      runner,
      object.definition.when,
      object.definition,
      columnsByTable.get(object.identity.parent.name) ?? [],
      types,
      extensions,
    );
    if (reprinted === undefined || reprinted === object.definition.when) {
      objects.push(object);
      continue;
    }
    changed = true;
    objects.push({
      ...object,
      definition: { ...object.definition, when: reprinted },
    });
  }
  return changed ? { version: source.version, objects } : source;
}

/**
 * Columns a scratch index can name.
 *
 * Table columns are catalog objects. A materialized view's output columns
 * live on the view, so an expression index on one still resolves.
 */
function indexParentColumns(source: Catalog): ReadonlyMap<string, readonly ReprintCheckColumn[]> {
  const grouped = new Map(tableColumns(source));
  for (const object of source.objects) {
    if (object.kind !== "materializedView" || grouped.has(object.identity.name)) continue;
    grouped.set(
      object.identity.name,
      object.definition.columns.map((column) => ({
        name: column.name,
        dataType: column.dataType,
      })),
    );
  }
  return grouped;
}

function tableColumns(source: Catalog): ReadonlyMap<string, readonly ReprintCheckColumn[]> {
  const grouped = new Map<string, ReprintCheckColumn[]>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    const parent = object.identity.parent.name;
    const list = grouped.get(parent) ?? [];
    list.push({
      name: object.identity.name,
      dataType: object.definition.dataType,
    });
    grouped.set(parent, list);
  }
  return grouped;
}

type TransactionSql = postgres.TransactionSql;

/**
 * Turns a postgres.js handle into the query shape introspection uses.
 *
 * @param sql - One connection, or the transaction `okm migrate verify` already holds
 * @returns A {@link CatalogQuery}
 */
export function catalogQuery(sql: ISql | Sql | TransactionSql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
    async isolate(body) {
      // `okm migrate verify` reserves a connection and opens the transaction
      // with `BEGIN`. That handle has neither `begin` nor `savepoint`.
      if (!("savepoint" in sql) && !("begin" in sql)) return isolateSavepoint(sql, body);
      const token = new IsolateRollback();
      let value: unknown;
      let captured = false;
      const run = async (tx: ISql | Sql | TransactionSql): Promise<void> => {
        value = await body(catalogQuery(tx));
        captured = true;
        throw token;
      };
      try {
        if ("savepoint" in sql) await sql.savepoint(run);
        else await sql.begin(run);
      } catch (error) {
        if (!(error instanceof IsolateRollback)) throw error;
      }
      if (!captured) {
        throw new Error("The extension reprint rolled back before it finished.");
      }
      return value as Awaited<ReturnType<typeof body>>;
    },
  };
}

/**
 * Rolls a reprint back with `SAVEPOINT` on a transaction that is already open.
 *
 * postgres.js only attaches `begin` to the pool handle and `savepoint` to the
 * handle `begin` creates. The check connection is neither of those. A failed
 * statement stays inside the savepoint, so the check transaction is not aborted.
 *
 * @param sql - Connection already running in a transaction
 * @param body - Reprint that may install an extension type
 * @returns The body's result, after the savepoint is rolled back
 */
async function isolateSavepoint<T>(
  sql: ISql | Sql | TransactionSql,
  body: (query: CatalogQuery) => Promise<T>,
): Promise<T> {
  const name = `okm_ext_${crypto.randomUUID().replaceAll("-", "")}`;
  await sql.unsafe(`savepoint ${name}`);
  try {
    const value = await body(catalogQuery(sql));
    await sql.unsafe(`rollback to savepoint ${name}`);
    await sql.unsafe(`release savepoint ${name}`);
    return value;
  } catch (error) {
    await sql.unsafe(`rollback to savepoint ${name}`).catch(() => undefined);
    await sql.unsafe(`release savepoint ${name}`).catch(() => undefined);
    throw error;
  }
}

/** Marks the end of a rolled-back reprint. The result is already in memory. */
class IsolateRollback extends Error {
  constructor() {
    super("okm-isolate-rollback");
  }
}

/**
 * Role names introspection should read, when the config names them.
 *
 * @param roles - `defineConfig({ roles })`, when set
 * @returns The introspect option, or `undefined` when roles are not configured
 */
export function managedRoleOptions(roles: RolesInput | undefined): IntrospectOptions | undefined {
  const names = managedRoleNames(roles);
  return names === undefined ? undefined : { managedRoles: names };
}

/**
 * Introspection options for a live catalog compared with `author`.
 *
 * Declared extensions are named so one installed outside the table schema
 * is still read. A column or index that depends on an extension finds it
 * even when this list is empty.
 *
 * @param roles - `defineConfig({ roles })`, when set
 * @param author - Schema catalog
 * @returns Options, or `undefined` when there is nothing to add
 */
export function liveIntrospectOptions(
  roles: RolesInput | undefined,
  author: Catalog,
): IntrospectOptions | undefined {
  const hosted = extensionNames(author);
  const routines = routineSchemas(author);
  const managed = managedRoleOptions(roles);
  const usage = managed === undefined ? new Map<string, string[]>() : declaredUsage(author);
  if (hosted.length === 0 && routines.length === 0 && usage.size === 0) return managed;
  return {
    ...managed,
    ...(usage.size > 0 ? { declaredUsage: usage } : {}),
    ...(hosted.length > 0 ? { hostedExtensions: hosted } : {}),
    ...(routines.length > 0
      ? { routineSchemas: new Map(routines.map((name) => [name, name])) }
      : {}),
  };
}

/** Each schema to the roles the catalog grants `USAGE` on it. */
function declaredUsage(catalog: Catalog): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  for (const object of catalog.objects) {
    if (object.kind !== "grant") continue;
    const { role, object: target, privilege } = object.identity;
    if (target.kind !== "namespace" || privilege.toUpperCase() !== "USAGE") continue;
    const roles = usage.get(target.name);
    if (roles === undefined) usage.set(target.name, [role]);
    else roles.push(role);
  }
  return usage;
}

function extensionNames(catalog: Catalog): string[] {
  const names: string[] = [];
  for (const object of catalog.objects) {
    if (object.kind === "extension") names.push(object.identity.name);
  }
  return names;
}

/**
 * Leaves out a function the project never declared, in a schema it declares no function in.
 *
 * Introspection reads such a function only because a trigger calls it. A plan may drop it when
 * the stored catalog of the last apply or push names it. Any other one was written by hand, so
 * it stays out of the plan and the trigger that calls it is named.
 *
 * @param live - Introspected catalog
 * @param author - Schema catalog
 * @param stored - Catalog of the last migration snapshot, when one exists
 * @param schema - Catalog schema
 * @returns The catalog to plan, and one line for each trigger that calls a function left out
 */
export function omitUndeclaredFunctions(
  live: Catalog,
  author: Catalog,
  stored: Catalog | undefined,
  schema: string,
): { readonly live: Catalog; readonly calls: readonly string[] } {
  const read = new Set([schema, ...routineSchemas(author)]);
  const named = new Set(
    [...author.objects, ...(stored?.objects ?? [])].map((object) => identityKey(object.identity)),
  );
  const omitted = new Set<string>();
  const objects = live.objects.filter((object) => {
    if (object.kind !== "function") return true;
    const home = object.identity.namespace;
    if (home.form !== "static" || read.has(home.name)) return true;
    const key = identityKey(object.identity);
    if (named.has(key)) return true;
    omitted.add(key);
    return false;
  });
  if (omitted.size === 0) return { live, calls: [] };
  const calls = objects.flatMap((object) => {
    if (object.kind !== "trigger") return [];
    const called = object.definition.calls;
    if (!omitted.has(identityKey({ kind: "function", ...called }))) return [];
    if (called.namespace.form !== "static") return [];
    return [
      `Trigger ${object.identity.name} on ${object.identity.parent.name} calls ${called.namespace.name}.${called.name}(), which the schema does not declare. okm does not drop that function.`,
    ];
  });
  // A plan refuses an edge to an object the catalog does not hold.
  const unlinked = objects.map((object) => {
    const dependencies = object.dependencies.filter(
      (edge) => !omitted.has(identityKey(edge.target)),
    );
    return dependencies.length === object.dependencies.length
      ? object
      : ({ ...object, dependencies } as CatalogObject);
  });
  return { live: { version: live.version, objects: unlinked }, calls };
}

/**
 * Schemas other than `public` that the catalog installs a routine in.
 *
 * @param author - Schema catalog
 */
export function routineSchemas(author: Catalog): readonly string[] {
  const names = new Set<string>();
  for (const object of author.objects) {
    const namespace = object.kind === "function" ? object.identity.namespace : undefined;
    if (namespace?.form === "static" && routineSchema(namespace, "public") !== "public") {
      names.add(namespace.name);
    }
  }
  return [...names].sort();
}

/**
 * Drops schema grants `okm roles apply` writes and the catalog does not declare.
 *
 * `roles apply` gives the migration role `USAGE` and `CREATE`, and the app role
 * `USAGE`, on the schema `namespace` names (`decision:roles-apply-grants-schema-access`).
 * Those grants are not catalog objects, so the hash does not include them.
 * A live row for one of them is not drift. A grant the catalog does declare
 * stays, and so does every sequence grant and every other privilege.
 *
 * @param live - Introspected catalog
 * @param author - Schema catalog
 * @param roles - `defineConfig({ roles })`, when set
 * @param schema - Catalog schema
 * @param outside - Schemas tables declare with `namespace`. `roles apply` gives the migration role
 *   access to each and gives the app role nothing there
 * @returns `live` when nothing is dropped
 */
function withoutRolesApplySchemaGrants(
  live: Catalog,
  author: Catalog,
  roles: RolesInput | undefined,
  schema: string,
  outside: ReadonlyMap<string, string> = new Map(),
): Catalog {
  if (roles === undefined) return live;
  const named = normalizeRoles(roles);
  const migration = named.find((entry) => entry.key === "migration")?.name;
  const app = named.find((entry) => entry.key === "app")?.name;
  const declared = new Set<string>();
  for (const object of author.objects) {
    if (object.kind === "grant") declared.add(identityKey(object.identity));
  }
  let dropped = false;
  const objects = live.objects.filter((object) => {
    if (
      !rolesApplySchemaGrant(object, schema, migration, app) &&
      ![...outside.keys()].some((name) => rolesApplySchemaGrant(object, name, migration, undefined))
    ) {
      return true;
    }
    if (declared.has(identityKey(object.identity))) return true;
    dropped = true;
    return false;
  });
  return dropped ? { ...live, objects } : live;
}

/**
 * A schema `USAGE` or `CREATE` grant that `roles apply` is specified to leave.
 *
 * @param object - One live catalog object
 * @param schema - Catalog schema
 * @param migration - Migration role name
 * @param app - Application role name
 * @returns Whether the object is that grant
 */
function rolesApplySchemaGrant(
  object: CatalogObject,
  schema: string,
  migration: string | undefined,
  app: string | undefined,
): boolean {
  if (object.kind !== "grant") return false;
  const target = object.identity.object;
  if (target.kind !== "namespace" || target.name !== schema) return false;
  const privilege = object.identity.privilege.toUpperCase();
  if (object.identity.role === app && privilege === "USAGE") return true;
  return object.identity.role === migration && (privilege === "USAGE" || privilege === "CREATE");
}

function authorSchema(author: Catalog): string {
  for (const object of author.objects) {
    if (
      object.kind === "table" &&
      object.owner !== "external" &&
      object.identity.namespace.form === "static"
    ) {
      return object.identity.namespace.name;
    }
  }
  return "public";
}

function metaReg(schema: string): string {
  if (schema === "public") return "public.okm_meta";
  return `${quoteIdent(schema)}.okm_meta`;
}

function managedRoleNames(roles: RolesInput | undefined): readonly string[] | undefined {
  if (roles === undefined) return undefined;
  return normalizeRoles(roles).map((entry) => entry.name);
}
