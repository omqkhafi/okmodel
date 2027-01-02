/**
 * `okm pull` reads a database and writes table files plus a schema file.
 *
 * The selected namespaces are only read. A scratch schema is created and
 * dropped to verify functions and views, then dropped before this returns.
 * A protected target is allowed. An existing file is refused before anything
 * is written. A pooler URL is refused (OKM1854) unless `--allow-pooler` or the
 * config says otherwise, because the read and the scratch schema rely on
 * session state.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

import type { Sql } from "postgres";

import { OkmError } from "../../contracts/error.js";
import type { Casing } from "../../dialects/pg/casing.js";
import { cliNotice } from "../cli/notices.js";
import {
  introspectSchema,
  type CatalogQuery,
  type IntrospectSkip,
} from "../../dialects/pg/introspect.js";
import { catalog } from "../../contracts/catalog/build.js";
import { CATALOG_VERSION } from "../../contracts/catalog/types.js";
import { identityKey, staticNamespace } from "../../contracts/catalog/identity.js";
import type {
  Catalog,
  CatalogObject,
  Namespace,
  ObjectIdentity,
} from "../../contracts/catalog/types.js";
import { driverUrl } from "./driver-url.js";
import { catalogNamespace } from "./export.js";
import { MANAGED_TABLES, omitManagedObjects } from "./managed.js";
import { withPulledCalls } from "./pull-calls.js";
import { foldSeries } from "./series-plan.js";
import { refusePooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { asProject, projectPath, type ProjectContext } from "./paths.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import { omitNamesakes } from "./namesakes.js";
import { catalogNamespaces } from "./namespaces.js";
import { assertTargetPolicy, listTargets, selectTarget } from "./policy.js";
import {
  emitPull,
  accessCounts,
  formatPullReport,
  planPullRoutines,
  tableExportNames,
  type PullCount,
  type PullFile,
  type PullImportExt,
  type PullLayout,
  type PullSkip,
} from "./pull-emit.js";
import { partitionCounts, readPartitionFacts } from "./pull-partition.js";
import { recognizeTenancy } from "./pull-tenancy.js";
import { readTenancyRecord } from "./tenancy-record.js";
import { writeUnpulled } from "./unpulled.js";
import { verifyPulled } from "./pull-verify.js";
import { coversSelect } from "../../contracts/catalog/policy.js";
import { loadBuiltSchema, loadConfig } from "./project.js";
import type { MigrateConfig } from "./config.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let postgresModule: Promise<typeof import("postgres")> | undefined;

/** What `okm pull` prints, and the objects the files leave out. */
export type PullResult = {
  /** Report text, including the trailing newline. */
  readonly text: string;
  /** Objects that were not written. */
  readonly skipped: readonly PullSkip[];
};

/**
 * Introspects the selected namespaces and writes the schema source.
 *
 * Without `--namespace` pull reads every namespace the schema file declares, and the
 * configured one (`public` when the config sets none), which holds the ledger. With no schema
 * file to declare them it reads the configured one and every namespace that holds a table the
 * ledger's owner owns. `--namespace` selects instead and may be repeated. `--out` is the directory that receives `schema.ts` and
 * `tables/`. Without it, the project's schema path and tables directory are
 * used. A tables directory that the config omits is `tables` beside the
 * schema file. `.okm/pull.json` is written at the project root for that pull.
 * `--out` of the target named `default`, or of the only target, refreshes it.
 * `--out` of any other `--target`, or one that passes `--namespace`, leaves the
 * existing record in place.
 *
 * @param cwd - Project directory
 * @param argv - Arguments after `pull`
 * @returns The report
 */
export async function pullProject(
  project: string | ProjectContext,
  argv: readonly string[],
): Promise<PullResult> {
  const { cwd } = asProject(project);
  const flags = parsePullArgs(argv);
  const config = await loadConfig(project);
  const target = selectTarget(config, flags.target);
  assertTargetPolicy(target, "pull", false);
  const layout = layoutOf(cwd, config.schema, config.tables, flags.out);
  // Loaded here: `okm import drizzle` shares this module and needs no database.
  const postgres = (await (postgresModule ??= import("postgres"))).default;
  const sql = postgres(driverUrl(target.url), {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => {},
  });
  try {
    // Inside the try, so an unreachable target is the same refusal it was before the probe.
    const allowPooler = flags.allowPooler || config.allowPooler === true;
    refusePooler(await resolvePooler(target.url, allowPooler), allowPooler);
    const query = queryOf(sql);
    const base = catalogNamespace(config);
    const chosen =
      flags.schemas.length > 0
        ? { schemas: flags.schemas }
        : await defaultSchemas(cwd, config, query);
    const read = await readCatalog(sql, chosen.schemas, base, chosen.declared);
    // Tenancy is written back as `tenancy`, so the files declare tables without its key.
    const stored = await readTenancyRecord(
      (text) => sql.unsafe(text),
      base,
      config.roles?.migration.name,
    );
    const reading = recognizeTenancy(
      read.catalog,
      stored.state === "record" ? stored.record : undefined,
    );
    const found = reading !== undefined && "tenancy" in reading ? reading : undefined;
    const declared = leaveOutDefaultRoles(found?.catalog ?? read.catalog, config.roles);
    const plan = planPullRoutines(declared, tableExportNames(declared, flags.casing));
    const verdicts = await verifyPulled(query, read.catalog, plan);
    const partitions = await readPartitionFacts(query, read.schemas);
    const unexpressed = [
      ...(await countUnexpressed(query, read.schemas)),
      ...partitionCounts(partitions, declared.objects),
      ...(reading !== undefined && "reason" in reading
        ? [{ kind: "tenancy", count: 1, reason: reading.reason }]
        : []),
    ];
    if (stored.state === "denied") {
      cliNotice(
        `notice: OKM1825: this role cannot read okm_meta, so tables are written without the recorded tenancy and global() reasons. ${stored.grant}.`,
      );
    } else if (
      reading === undefined &&
      (stored.state === "missing" || stored.state === "unreadable")
    ) {
      cliNotice(noRecordNotice(stored.state, read.catalog));
    }
    const emitted = emitPull(
      declared,
      layout,
      { plan, verdicts, unexpressed, partitions },
      {
        importExt: flags.importExt,
        ...(read.inPublic.size === 0 ? {} : { inPublic: read.inPublic }),
        ...(found === undefined ? {} : { tenancy: found.tenancy }),
        ...(flags.casing === undefined ? {} : { casing: flags.casing }),
      },
    );
    const written = Object.values(emitted.counts).reduce((sum, count) => sum + count, 0);
    if (written === 0) {
      const name = read.schemas.join(", ");
      throw new OkmError(
        "invalid",
        `Namespace ${name} has no tables, functions, triggers, or views.`,
        {
          fix: {
            summary:
              "Pass --namespace <name> for a namespace that has tables, functions, triggers, or views.",
          },
        },
      );
    }
    commitPullFiles(emitted.files, "Pull");
    const skipped = [...emitted.skipped, ...read.outside];
    // `--out` of another target or an explicit schema is a scratch copy.
    // Replacing the record would let the next push of the project target
    // drop an identity column the first pull had kept. `--out` of the
    // target named `default` is a refresh of that database.
    if (replacesPullRecord(flags, listTargets(config).length)) {
      writeUnpulled(cwd, skipped);
    }
    return {
      text: formatPullReport(
        emitted.counts,
        skipped,
        emitted.verdicts,
        unexpressed,
        "pulled",
        emitted.unvalidated,
        emitted.renames,
        emitted.findings,
        emitted.serials,
      ),
      skipped,
    };
  } catch (error) {
    if (error instanceof OkmError) throw error;
    throw sessionFailure(error) ?? unavailable(error);
  } finally {
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
}

/**
 * Marks each policy that a missing `to` would produce, so the files write none.
 *
 * With `roles.reporting`, a SELECT policy on exactly the application and reporting roles is what
 * `okm` builds from no `to`.
 */
function leaveOutDefaultRoles(source: Catalog, roles: MigrateConfig["roles"]): Catalog {
  const reader = roles?.reporting?.name;
  if (roles === undefined || reader === undefined) return source;
  const both = [roles.app.name, reader].sort().join();
  return {
    version: source.version,
    objects: source.objects.map((object) => {
      if (object.kind !== "policy" || !coversSelect(object.definition.command)) return object;
      if ([...(object.definition.roles ?? [])].sort().join() !== both) return object;
      return { ...object, definition: { ...object.definition, unaddressed: true as const } };
    }),
  };
}

/** The one line a database migrated before the tenancy record gets. */
function noRecordNotice(state: "missing" | "unreadable", read: Catalog): string {
  const tables = read.objects
    .filter((object) => object.kind === "table")
    .map((object) => object.identity.name)
    .join(", ");
  const why =
    state === "missing"
      ? "okm_meta has no tenancy record"
      : "this okm cannot read the tenancy record in okm_meta";
  return `notice: ${why}, so these tables are written without tenancy: ${tables}. okm migrate apply writes the record.`;
}

/**
 * Reads `--out`, `--namespace`, `--casing`, `--target`, and `--allow-pooler` from a pull invocation.
 *
 * @param argv - Arguments after `pull`
 * @returns The flags this command reads
 */
export function parsePullArgs(argv: readonly string[]): {
  readonly target: string | undefined;
  readonly allowPooler: boolean;
  readonly out: string | undefined;
  readonly schemas: readonly string[];
  readonly importExt: PullImportExt;
  /** Omitted keeps every database name as the TypeScript key. */
  readonly casing: Casing | undefined;
} {
  let target: string | undefined;
  let out: string | undefined;
  let allowPooler = false;
  let importExt: PullImportExt = "ts";
  let casing: Casing | undefined;
  const schemas: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--allow-pooler") {
      allowPooler = true;
      continue;
    }
    if (
      arg === "--target" ||
      arg === "--namespace" ||
      arg === "--out" ||
      arg === "--import-ext" ||
      arg === "--casing"
    ) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new OkmError("invalid", `${arg} needs a value.`, {
          fix: { summary: `Pass ${arg} <value>.` },
        });
      }
      if (arg === "--target") target = value;
      else if (arg === "--out") out = value;
      else if (arg === "--import-ext") importExt = importExtValue(value);
      else if (arg === "--casing") casing = casingValue(value);
      else schemas.push(...splitSchemas(value));
      index += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      continue;
    }
    if (arg.startsWith("--namespace=")) {
      schemas.push(...splitSchemas(arg.slice("--namespace=".length)));
      continue;
    }
    if (arg.startsWith("--import-ext=")) {
      importExt = importExtValue(arg.slice("--import-ext=".length));
      continue;
    }
    if (arg.startsWith("--casing=")) {
      casing = casingValue(arg.slice("--casing=".length));
      continue;
    }
    throw new OkmError("invalid", `Unknown flag ${arg}.`, {
      fix: {
        summary:
          "okm pull accepts --target, --namespace, --out, --import-ext, --casing, and --allow-pooler.",
      },
    });
  }
  return { target, allowPooler, out, schemas, importExt, casing };
}

function casingValue(value: string): Casing {
  if (value === "snake" || value === "camel") return value;
  throw new OkmError("invalid", "--casing accepts snake or camel.", {
    fix: { summary: "Pass --casing snake or --casing camel. Omit it to keep database names." },
  });
}

function importExtValue(value: string): PullImportExt {
  if (value === "ts" || value === "js" || value === "none") return value;
  throw new OkmError("invalid", "--import-ext accepts ts, js, or none.", {
    fix: { summary: "Pass --import-ext ts, --import-ext js, or --import-ext none." },
  });
}

/**
 * Namespaces that hold a table of the role that owns the ledger, or a function of that role a
 * trigger calls: what okm made there.
 *
 * Schemas of other software (`auth`, `storage`) have other owners. A namespace with its own
 * `okm_meta` is another catalog's. With no ledger this returns nothing.
 */
const OWNED_SCHEMAS = `
  select n.nspname as name, c.relname as relation
  from pg_class meta
  join pg_class c on c.relowner = meta.relowner and c.relkind in ('r', 'p')
  join pg_namespace n on n.oid = c.relnamespace
  where meta.oid = to_regclass($1)
    and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and c.relname !~ '^okm_'
    and not exists (select 1 from pg_class other where other.relnamespace = n.oid and other.relname = 'okm_meta' and other.oid <> meta.oid)
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
  union
  select n.nspname, '(' || n.nspname || ')'
  from pg_class meta
  join pg_class c on c.relowner = meta.relowner
  join pg_trigger t on t.tgrelid = c.oid and not t.tgisinternal
  join pg_proc p on p.oid = t.tgfoid and p.proowner = meta.relowner
  join pg_namespace n on n.oid = p.pronamespace
  where meta.oid = to_regclass($1)
    and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and not exists (select 1 from pg_class other where other.relnamespace = n.oid and other.relname = 'okm_meta' and other.oid <> meta.oid)
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  order by 1, 2
`;

/**
 * The namespaces `okm pull` reads when `--namespace` names none, and the catalog of the schema
 * they come from when it loaded.
 */
async function defaultSchemas(
  cwd: string,
  config: MigrateConfig,
  query: CatalogQuery,
): Promise<{ readonly schemas: readonly string[]; readonly declared?: Catalog }> {
  const base = catalogNamespace(config);
  if (existsSync(projectPath(cwd, config.schema))) {
    try {
      const declared = (await loadBuiltSchema(cwd, config)).catalog;
      return { schemas: catalogNamespaces(declared, base), declared };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      cliNotice(
        `notice: ${config.schema} did not load, so pull reads the namespaces the database shows. ${why}`,
      );
    }
  }
  const rows = await query.query(
    OWNED_SCHEMAS.replaceAll("$1", quoteLiteral(qualify(base, "okm_meta"))),
  );
  return { schemas: [base, ...distinctlyNamed(rows, base)] };
}

/**
 * The namespaces that can be in the base catalog. A catalog holds one table of a name, so a
 * namespace that repeats one of another is left out, with a notice.
 */
function distinctlyNamed(rows: readonly Record<string, unknown>[], base: string): string[] {
  const holders = new Map<string, Set<string>>();
  for (const row of rows) {
    const relation = String(row.relation);
    holders.set(relation, (holders.get(relation) ?? new Set()).add(String(row.name)));
  }
  const repeated = new Set([...holders.values()].flatMap((in_) => (in_.size > 1 ? [...in_] : [])));
  repeated.delete(base);
  if (repeated.size > 0) {
    cliNotice(
      `notice: pull left out ${[...repeated].join(", ")}: a table name there is in another namespace too. Pass --namespace to choose.`,
    );
  }
  const names = new Set(rows.map((row) => String(row.name)));
  return [...names].filter((name) => name !== base && !repeated.has(name));
}

async function readCatalog(
  sql: Sql,
  requested: readonly string[],
  base: string,
  declared: Catalog | undefined,
): Promise<{
  readonly inPublic: ReadonlySet<string>;
  readonly catalog: Catalog;
  readonly schemas: readonly string[];
  readonly outside: readonly PullSkip[];
}> {
  try {
    const chosen = uniqueNames(requested);
    // A trigger on a table of one selected schema may call a function in another.
    const calledSchemas = new Map(chosen.map((name) => [name, name]));
    const parts: { schema: string; objects: readonly CatalogObject[] }[] = [];
    const reserved: IntrospectSkip[] = [];
    const notPulled: IntrospectSkip[] = [];
    for (const name of chosen) {
      // Logical name is the concrete schema so a foreign key to another
      // schema is recorded, instead of looking like a missing public table.
      const live = await introspectSchema(queryOf(sql), name, name, {
        reserved,
        notPulled,
        calledSchemas,
        keepSeries: true,
      });
      // A schema lists configurations of its own namespace only.
      const objects =
        name === base
          ? live.objects
          : live.objects.filter((object) => object.kind !== "searchLanguage");
      parts.push({ schema: name, objects });
    }
    // Before the folding: PostgreSQL's records name each schema as it is.
    const called = await withPulledCalls(
      queryOf(sql),
      // The extended protocol takes one statement, so a body cannot smuggle in a second.
      async (statement) => void (await sql.unsafe(statement, [], { simple: false } as never)),
      { version: CATALOG_VERSION, objects: parts.flatMap((part) => part.objects) },
      chosen,
    );
    let from = 0;
    for (const [index, part] of parts.entries()) {
      const end = from + part.objects.length;
      parts[index] = { schema: part.schema, objects: called.objects.slice(from, end) };
      from = end;
    }
    // A table of a declared name in another schema is not the schema's table, and `schema()`
    // has room for one. Named with `--namespace`, both are asked for, and the merge refuses.
    const namesakes =
      declared === undefined
        ? undefined
        : omitNamesakes(
            { version: CATALOG_VERSION, objects: parts.flatMap((part) => part.objects) },
            declared,
            () => true,
          );
    const held = new Set(namesakes?.live.objects);
    const merged = mergePulledSchemas(
      namesakes === undefined
        ? parts
        : parts.map((part) => ({
            ...part,
            objects: part.objects.filter((item) => held.has(item)),
          })),
      base,
    );
    return {
      inPublic: merged.inPublic,
      catalog: omitManagedObjects(foldSeries(merged.catalog)),
      schemas: chosen,
      outside: [
        ...merged.outside,
        ...(namesakes?.left ?? []).map((label) => ({
          key: label,
          kind: "table",
          label,
          reason: "the schema declares a table of this name in another namespace",
          sql: "",
        })),
        ...[...reserved, ...notPulled].map((item) => ({ ...item, sql: "" })),
      ],
    };
  } catch (error) {
    if (error instanceof OkmError) throw error;
    throw sessionFailure(error) ?? unavailable(error);
  }
}

/**
 * Folds every selected schema into the one namespace `schema()` can hold.
 *
 * A foreign key whose target was not selected is omitted and reported.
 * Two selected schemas that share a table name are OKM1023: the files would
 * both become `public` and `catalog()` would only say "Duplicate identity".
 */
function mergePulledSchemas(
  parts: readonly { schema: string; objects: readonly CatalogObject[] }[],
  configured: string,
): {
  /** Tables kept in `public` beside another catalog schema. Their files have to say so. */
  readonly inPublic: ReadonlySet<string>;
  readonly catalog: Catalog;
  readonly outside: readonly PullSkip[];
} {
  const selected = new Set(parts.map((part) => part.schema));
  // The catalog schema is the configured one when it is selected, then `public`, and else the
  // first schema chosen. A table in any other selected schema keeps that schema as its
  // `namespace` option.
  const base = selected.has(configured)
    ? configured
    : selected.has("public")
      ? "public"
      : (parts[0]?.schema ?? "public");
  const kept = new Set([...selected].filter((name) => name !== base));
  const tables = new Map<string, string[]>();
  for (const part of parts) {
    for (const object of part.objects) {
      if (object.kind !== "table" || schemaOf(object.identity) !== part.schema) continue;
      const list = tables.get(object.identity.name) ?? [];
      list.push(part.schema);
      tables.set(object.identity.name, list);
    }
  }
  for (const [name, schemas] of tables) {
    if (schemas.length < 2) continue;
    const list = schemas.length === 2 ? `${schemas[0]} and ${schemas[1]}` : schemas.join(", ");
    throw new OkmError(
      "OKM1023",
      `Table ${name} is in ${list}. schema() has one namespace, so okm pull cannot keep both.`,
      {
        fix: {
          summary: "Pull one of those schemas, or rename one table. schema() has one namespace.",
        },
      },
    );
  }
  const selectedTables = new Set<string>();
  for (const [name, schemas] of tables) {
    const schema = schemas[0];
    if (schema !== undefined) selectedTables.add(`${schema}.${name}`);
  }
  const objects: CatalogObject[] = [];
  const outside: PullSkip[] = [];
  for (const part of parts) {
    for (const object of part.objects) {
      const home = schemaOf(object.identity);
      if (home !== undefined && home !== part.schema) continue;
      if (
        object.kind === "constraint" &&
        object.definition.references !== undefined &&
        !selectedTarget(object.definition.references.parent, selected, selectedTables)
      ) {
        outside.push({
          key: identityKey(object.identity),
          kind: "constraint",
          label: `${object.identity.parent.name}.${object.identity.name}`,
          reason: "references a table outside the selected schemas",
          sql: "",
        });
        continue;
      }
      // A routine from a later schema keeps it: that is `fn({ schema })` on the way back.
      const keepHome = object.kind === "function" && part.schema !== base;
      const moved = rewriteSchema(object, selected, kept);
      // What it calls and reads is still named where that ends up.
      objects.push(
        !keepHome ? moved : moved.uses === undefined ? object : { ...object, uses: moved.uses },
      );
    }
  }
  const inPublic = new Set<string>();
  if (base !== "public") {
    for (const [name, schemas] of tables) if (schemas[0] === "public") inPublic.add(name);
  }
  return { inPublic, catalog: adoptCatalog(objects), outside };
}

function selectedTarget(
  parent: { readonly namespace: Namespace; readonly name: string },
  selected: ReadonlySet<string>,
  tables: ReadonlySet<string>,
): boolean {
  if (parent.namespace.form !== "static") return false;
  return (
    tables.has(`${parent.namespace.name}.${parent.name}`) && selected.has(parent.namespace.name)
  );
}

function adoptCatalog(objects: readonly CatalogObject[]): Catalog {
  try {
    return catalog(objects);
  } catch (error) {
    if (error instanceof OkmError && error.code === "OKM1023") {
      throw new OkmError(
        "OKM1023",
        `${error.message} schema() has one namespace, so okm pull cannot keep both.`,
        {
          fix: {
            summary: "Pull one schema, or rename one of the objects. schema() has one namespace.",
          },
        },
      );
    }
    throw error;
  }
}

function rewriteSchema(
  source: CatalogObject,
  selected: ReadonlySet<string>,
  kept: ReadonlySet<string>,
): CatalogObject {
  const edges = (list: CatalogObject["dependencies"]): CatalogObject["dependencies"] =>
    list
      .filter((edge) => {
        const home = schemaOf(edge.target);
        return home === undefined || selected.has(home);
      })
      .map((edge) => ({ target: rewriteIdentity(edge.target, selected, kept) }));
  const object =
    source.uses === undefined ? source : ({ ...source, uses: edges(source.uses) } as CatalogObject);
  const identity = rewriteIdentity(object.identity, selected, kept);
  const dependencies = edges(object.dependencies);
  if (object.kind === "constraint" && object.definition.references !== undefined) {
    const references = object.definition.references;
    return {
      ...object,
      identity,
      dependencies,
      definition: {
        ...object.definition,
        references: {
          ...references,
          parent: {
            name: references.parent.name,
            namespace: mapNamespace(references.parent.namespace, selected, kept),
          },
        },
      },
    } as CatalogObject;
  }
  if (object.kind === "trigger" || object.kind === "eventTrigger") {
    // The call names the function where its own entry ends up.
    const calls = object.definition.calls;
    const namespace = mapNamespace(calls.namespace, selected, kept);
    return {
      ...object,
      identity,
      dependencies,
      definition: { ...object.definition, calls: { ...calls, namespace } },
    } as CatalogObject;
  }
  return { ...object, identity, dependencies } as CatalogObject;
}

function rewriteIdentity(
  identity: ObjectIdentity,
  selected: ReadonlySet<string>,
  kept: ReadonlySet<string>,
): ObjectIdentity {
  switch (identity.kind) {
    case "table":
    case "sequence":
    // A function outside the catalog schema keeps its schema, as `fn({ namespace })`.
    case "function":
      return { ...identity, namespace: mapNamespace(identity.namespace, selected, kept) };
    case "view":
    case "materializedView":
    case "type":
    case "searchLanguage":
    case "defaultPrivilege":
      return { ...identity, namespace: mapNamespace(identity.namespace, selected) };
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return {
        ...identity,
        parent: {
          name: identity.parent.name,
          namespace: mapNamespace(identity.parent.namespace, selected, kept),
        },
      };
    case "grant":
      return {
        ...identity,
        object: {
          ...identity.object,
          namespace: mapNamespace(
            identity.object.namespace,
            selected,
            identity.object.kind === "table" || identity.object.kind === "sequence"
              ? kept
              : undefined,
          ),
        },
      };
    case "role":
    case "extension":
    case "eventTrigger":
      return identity;
  }
}

/**
 * `public` for a selected schema, unless `kept` names it: a table keeps the schema it is in.
 *
 * @param namespace - Schema an identity names
 * @param selected - Every schema pulled
 * @param kept - Schemas a table of which keeps its place, as its `namespace` option
 */
function mapNamespace(
  namespace: Namespace,
  selected: ReadonlySet<string>,
  kept?: ReadonlySet<string>,
): Namespace {
  if (namespace.form !== "static" || namespace.name === "public" || !selected.has(namespace.name)) {
    return namespace;
  }
  if (kept?.has(namespace.name) === true) return namespace;
  return staticNamespace("public");
}

function schemaOf(identity: ObjectIdentity): string | undefined {
  switch (identity.kind) {
    case "table":
    case "view":
    case "materializedView":
    case "sequence":
    case "type":
    case "searchLanguage":
    case "function":
    case "defaultPrivilege":
      return identity.namespace.form === "static" ? identity.namespace.name : undefined;
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return identity.parent.namespace.form === "static"
        ? identity.parent.namespace.name
        : undefined;
    case "grant":
      return identity.object.namespace.form === "static"
        ? identity.object.namespace.name
        : undefined;
    case "role":
    case "extension":
    case "eventTrigger":
      return undefined;
  }
}

function uniqueNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const chosen: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    chosen.push(name);
  }
  return chosen;
}

const NOT_LEDGER = `c.relname not in (${[...MANAGED_TABLES].map(quoteLiteral).join(", ")})`;

/**
 * Privileges granted to a role other than the owner, one row for each object and grantee.
 *
 * A schema, a relation, a column, and a function carry them. PUBLIC is grantee 0. The usage on
 * schema `public` that every new database gives PUBLIC is not counted, and neither are the grants
 * OKModel puts on its own ledger tables.
 */
const GRANTS = `
  select 'n' || n.oid::text as obj, a.grantee
    from pg_namespace n, aclexplode(n.nspacl) a
    where n.nspname = $1 and a.grantee <> n.nspowner
      and not (n.nspname = 'public' and a.grantee = 0 and a.privilege_type = 'USAGE')
  union
  select 'c' || c.oid::text, a.grantee
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
    where n.nspname = $1 and a.grantee <> c.relowner and ${NOT_LEDGER}
  union
  select 'a' || t.attrelid::text || '.' || t.attnum::text, a.grantee
    from pg_attribute t
    join pg_class c on c.oid = t.attrelid
    join pg_namespace n on n.oid = c.relnamespace, aclexplode(t.attacl) a
    where n.nspname = $1 and ${NOT_LEDGER}
  union
  select 'p' || p.oid::text, a.grantee
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace, aclexplode(p.proacl) a
    where n.nspname = $1 and a.grantee <> p.proowner
`;

/** One row for each default-privilege entry and grantee in the namespace. */
const DEFAULTS = `
  select d.oid::text as obj, a.grantee
    from pg_default_acl d
    join pg_namespace n on n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
    where n.nspname = $1 and a.grantee <> d.defaclrole
`;

const UNEXPRESSED = `
  select
    (select count(*)::int from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = $1 and p.prokind = 'a') as aggregates,
    (select count(*)::int from pg_rewrite r
      join pg_class c on c.oid = r.ev_class
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and r.rulename <> '_RETURN') as rules,
    (select count(*)::int from (${GRANTS}) granted) as grants,
    (select count(*)::int from (${DEFAULTS}) defaults) as defaults,
    (select string_agg(distinct r.rolname, ',') from (${GRANTS} union ${DEFAULTS}) held
      join pg_roles r on r.oid = held.grantee where r.rolname !~ '^pg_') as roles
`;

async function countUnexpressed(
  query: CatalogQuery,
  schemas: readonly string[],
): Promise<readonly PullCount[]> {
  let aggregates = 0;
  let rules = 0;
  let grants = 0;
  let defaults = 0;
  const roles = new Set<string>();
  for (const name of schemas) {
    const rows = await query.query(UNEXPRESSED, [name]);
    const row = rows[0];
    aggregates += countCell(row?.aggregates);
    rules += countCell(row?.rules);
    grants += countCell(row?.grants);
    defaults += countCell(row?.defaults);
    const named = row?.roles;
    if (typeof named === "string") for (const role of named.split(",")) roles.add(role);
  }
  return [
    ...accessCounts(roles.size, grants, defaults),
    { kind: "aggregate", count: aggregates, reason: "the catalog has no aggregate kind" },
    { kind: "rule", count: rules, reason: "the catalog has no rule kind" },
  ];
}

function countCell(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.length > 0) return Number(value);
  return 0;
}

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}

/**
 * Resolves the schema file and the tables directory for a pull or an import.
 *
 * `--out` writes `schema.ts` and `tables/` under that directory. Without it,
 * the project's schema path and tables directory are used.
 *
 * @param cwd - Project directory
 * @param schema - Config schema path
 * @param tables - Config tables directory, when set
 * @param out - `--out` directory, when set
 * @returns Absolute paths
 */
export function pullLayout(
  cwd: string,
  schema: string,
  tables: string | undefined,
  out: string | undefined,
): PullLayout {
  return layoutOf(cwd, schema, tables, out);
}

/**
 * Refuses an existing file, writes the rest, and formats them.
 *
 * When `oxfmt` is missing or fails, the files stay as written and a notice is
 * printed on stderr. The pull or import report still returns.
 *
 * @param files - Files from {@link emitPull}
 * @param verb - `Pull` or `Import`, named in OKM1855
 */
export function commitPullFiles(
  files: readonly PullFile[],
  verb: "Pull" | "Import" = "Pull",
): void {
  refuseExisting(files, verb);
  for (const file of files) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.text);
  }
  formatFiles(files.map((file) => file.path));
}

/**
 * Whether this pull should replace `.okm/pull.json`.
 *
 * A pull with no `--out` writes the project schema, so it replaces the record.
 * `--out` of the target named `default`, or of the only target, refreshes that
 * database and replaces the record too. `--out` of any other target leaves the
 * record, including when the directory is the project schema directory. Any
 * `--out` that passes `--namespace` leaves the record.
 */
function replacesPullRecord(
  flags: {
    readonly out: string | undefined;
    readonly schemas: readonly string[];
    readonly target: string | undefined;
  },
  targetCount: number,
): boolean {
  if (flags.out === undefined) return true;
  if (flags.schemas.length > 0) return false;
  if (flags.target !== undefined && flags.target !== "default" && targetCount > 1) return false;
  return true;
}

function layoutOf(
  cwd: string,
  schema: string,
  tables: string | undefined,
  out: string | undefined,
): { readonly schemaFile: string; readonly tablesDir: string } {
  if (out !== undefined) {
    const root = projectPath(cwd, out);
    return { schemaFile: join(root, "schema.ts"), tablesDir: join(root, "tables") };
  }
  const schemaFile = projectPath(cwd, schema);
  const tablesDir =
    tables !== undefined ? projectPath(cwd, tables) : join(dirname(schemaFile), "tables");
  return { schemaFile, tablesDir };
}

function refuseExisting(files: readonly PullFile[], verb: "Pull" | "Import"): void {
  for (const file of files) {
    if (!existsSync(file.path)) continue;
    throw new OkmError("OKM1855", `${verb} would overwrite ${file.path}.`, {
      fix: {
        summary: `Pass --out <directory> to write somewhere else, or move ${file.path}.`,
      },
    });
  }
}

function formatFiles(files: readonly string[]): void {
  if (files.length === 0) return;
  const root = formatterRoot(dirname(files[0] ?? "."));
  const pathEnv = [join(root, "node_modules", ".bin"), process.env.PATH ?? ""].join(delimiter);
  const result = spawnSync("oxfmt", ["--write", ...files], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: pathEnv },
  });
  if (result.error !== undefined || result.status !== 0) {
    const detail = (
      result.stderr ||
      result.stdout ||
      result.error?.message ||
      "oxfmt failed"
    ).trim();
    cliNotice(`notice: oxfmt missing or failed; wrote unformatted files. ${detail}`);
  }
}

function formatterRoot(start: string): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, ".oxfmtrc.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function splitSchemas(value: string): readonly string[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new OkmError("invalid", "--namespace needs a name.", {
      fix: { summary: "Pass --namespace <name>. Repeat the flag to read more than one." },
    });
  }
  return names;
}

function unavailable(error: unknown): OkmError {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "The database is unavailable.";
  return new OkmError("unavailable", message, {
    kind: "unavailable",
    cause: error,
    fix: { summary: "Check the target URL. okm pull only reads." },
  });
}
