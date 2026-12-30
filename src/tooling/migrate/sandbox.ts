/**
 * Replays `okm migrate verify` inside one transaction and rolls it back.
 *
 * The scratch schema is created in that transaction. Nothing here updates a
 * system catalog or a real ACL. A step that cannot run in a transaction is
 * rewritten to the transactional form, or skipped and named.
 */

import postgres, { type ISql } from "postgres";

import { catalog } from "../../contracts/catalog/build.js";
import { identityKey } from "../../contracts/catalog/identity-key.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import { rewriteSearchLanguageUses } from "../../contracts/catalog/search-language.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import { SESSION_PROVENANCE } from "../../contracts/catalog/policy.js";
import { isConnectionLost } from "../../contracts/connection.js";
import type { DriverConnection, ExecuteResult, WireValue } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { notAsRole, orAsRole } from "./as-role.js";
import { mapPartText } from "../../dialects/pg/part-text.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { renameQualifiers } from "../../dialects/pg/qualifier.js";
import { introspectNamespaces } from "../../dialects/pg/introspect.js";
import { outsideSchemas } from "./namespaces.js";
import { roleExists } from "../../dialects/pg/role/check.js";
import { changesRole, createdRoleName, createRoleOnce } from "../../dialects/pg/role/sql.js";
import { migrationJournalGrants } from "./managed.js";
import { ensureMigrationTables } from "./apply.js";
import { configDuration, type MigrateConfig } from "./config.js";
import {
  catalogQuery,
  managedRoleOptions,
  sealAuthored,
  routineSchemas,
  sealStoredChecks,
  unmanagedComments,
} from "./drift.js";
import { assertTemporalKeysAvailable, assertUuidV7Available } from "./engine.js";
import {
  ensureExtensionSchemaSql,
  extensionStatement,
  type ExtensionStatement,
} from "./extensions.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { lintReprints, type Finding } from "./lint.js";
import { planMigration, type MigrationPlan, type PlanStep } from "./plan.js";
import { driverUrl } from "./driver-url.js";
import { refusePooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import {
  assumeRole,
  assertSchemaUsageLanded,
  describeEventTriggers,
  grantSchema,
  ownSchema,
  readEnabledEventTriggers,
  stepFailureFix,
  withNote,
  type EnabledEventTrigger,
} from "./runner.js";
import { withServerDetail } from "./step-failure.js";
import { isLockTimeout } from "./lock-wait.js";
import { withDeclaredRoutines } from "./routine-names.js";
import { withDeclaredChildren } from "./retired.js";
import { snapshotDifference } from "./snapshot.js";
import { replaceSchemaName, sqlStatements } from "./sql-lex.js";

/** One migration the check replays. */
type CheckMigration = {
  readonly id: string;
  readonly catalog: Catalog;
  readonly steps: readonly PlanStep[];
};

/** What the catalogs declare, each as `schema\0name`. */
type Declared = {
  /** Relations, functions, and types, for a reference a reprint or an author wrote without quotes. */
  readonly members: ReadonlySet<string>;
  /** Text search configurations, which SQL also names inside a literal. */
  readonly configurations: ReadonlySet<string>;
};

const NONE_DECLARED: Declared = { members: new Set(), configurations: new Set() };

/** Installed extension version against the version the catalog pins. */
type ExtensionMismatch = {
  readonly name: string;
  readonly want: string;
  readonly have: string;
};

/** The first migration whose replay does not match its catalog. */
type ReplayStop = {
  readonly index: number;
  readonly back: MigrationPlan;
  /** Set when every back step is an extension version update. */
  readonly extensions?: readonly ExtensionMismatch[];
};

/** Replay result. `skips` are statements check did not execute. */
type ReplayOutcome = {
  readonly skips: readonly string[];
  readonly reprints: readonly Finding[];
  readonly stop?: ReplayStop;
};

/**
 * An extension installed outside the scratch schema.
 *
 * The replay never alters it. Create, drop, and alter statements for it are
 * tracked here, and the catalog read after each migration is corrected from
 * this record. A step that ends the transaction cannot make a change to the
 * real extension permanent, because none was made.
 */
type Hosted = {
  readonly home: string;
  present: boolean;
  schema: string;
  version: string;
};

type Session = {
  setRole?: string;
  readonly hosted: Map<string, Hosted | null>;
  /** Event triggers enabled before the replay, so a failure can name the one that raised it. */
  events: readonly EnabledEventTrigger[];
  /** Extensions this replay creates. Recorded after the statement runs. */
  readonly creating: { name: string; schema: string }[];
};

async function openSession(connection: DriverConnection): Promise<Session> {
  return {
    hosted: new Map(),
    creating: [],
    events: await readEnabledEventTriggers(connection),
  };
}

/**
 * Replays `history` in one transaction and rolls it back.
 *
 * @param url - Target URL
 * @param scratch - Schema created inside the transaction
 * @param config - Roles and timeouts
 * @param allowPooler - Passed through to the pooler guard
 * @param history - Migrations in apply order
 * @returns Skipped statements, and the first catalog mismatch
 */
export async function replayCheckHistory(
  url: string,
  scratch: string,
  config: MigrateConfig,
  allowPooler: boolean,
  history: readonly CheckMigration[],
): Promise<ReplayOutcome> {
  const skips: string[] = [];
  const reprints: Finding[] = [];
  let stop: ReplayStop | undefined;
  const logical = config.namespace ?? "public";
  const historyOutside = historyNamespaces(history, logical);
  const names = declaredNames(history.map((migration) => migration.catalog));
  await replayAsNeeded(url, scratch, config, allowPooler, async (sql) => {
    // A second attempt, as the migration role, starts over.
    skips.length = 0;
    reprints.length = 0;
    stop = undefined;
    const xid = await readXid(sql);
    const connection = driverOf(sql);
    await assertUuidV7Available(connection, history);
    await assertTemporalKeysAvailable(connection, history);
    const session = await openSession(connection);
    const version = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
    const postgres = Math.floor(Number(version[0]?.v ?? "0") / 10_000);
    for (let index = 0; index < history.length; index += 1) {
      const migration = history[index];
      if (migration === undefined) continue;
      await replayMigration(
        sql,
        connection,
        scratch,
        config,
        migration,
        session,
        skips,
        historyOutside,
        names,
      );
      // A step that committed leaves no transaction for the reprints below.
      if ((await readXid(sql)) !== xid) throw xidChanged();
      await restoreSession(sql, session);
      const runner = catalogQuery(sql);
      const live = await introspectReplay(
        sql,
        scratch,
        logical,
        config,
        session,
        migration.catalog,
      );
      for (const item of lintReprints(migration.catalog, live, migration.steps)) {
        reprints.push({ ...item, place: `${migration.id} ${item.place}` });
      }
      // Seal views, checks, and btree index expressions the way this server
      // stores them so a non-canonical author spelling is not OKM1547 when
      // generate is empty (B-37, D128). The live catalog is sealed too: author
      // SQL stores the first printer pass, and that pass is not always stable.
      const stored = retargetStoredText(migration.catalog, scratch, logical, names);
      const sealed = withoutEventTriggers(await sealAuthored(runner, stored, logical));
      const sealedLive = withDeclaredRoutines(await sealStoredChecks(runner, live), sealed);
      // A comment the previous snapshot did not record is unmanaged (D345).
      const previous = index === 0 ? undefined : history[index - 1]?.catalog;
      const back = planMigration({
        before: withDeclaredChildren(
          unmanagedComments(sealedLive, sealed, previous).catalog,
          sealed,
        ),
        after: sealed,
        name: migration.id,
        postgres,
        placed: true,
        catalogNamespace: logical,
      });
      if (back.steps.length === 0) continue;
      const extensions = extensionVersionDrift(live, sealed, back);
      stop = extensions.length > 0 ? { index, back, extensions } : { index, back };
      return;
    }
  });
  return stop === undefined ? { skips, reprints } : { skips, reprints, stop };
}

/**
 * Version pins that are the whole difference between the replay and the catalog.
 *
 * A plan that also changes a table stays ordinary history drift. Only an
 * `update-extension` plan is named as OKM1812.
 *
 * @param live - Catalog introspection read after the replay
 * @param sealed - Stored catalog, expressions reprinted
 * @param back - Plan from the live catalog to the stored catalog
 * @returns One row per pinned extension whose installed version differs
 */
function extensionVersionDrift(
  live: Catalog,
  sealed: Catalog,
  back: MigrationPlan,
): readonly ExtensionMismatch[] {
  if (!back.steps.every((step) => step.kind === "update-extension")) return [];
  const have = new Map<string, string>();
  for (const object of live.objects) {
    if (object.kind !== "extension" || object.definition.version === undefined) continue;
    have.set(object.identity.name, object.definition.version);
  }
  const found: ExtensionMismatch[] = [];
  for (const object of sealed.objects) {
    if (object.kind !== "extension" || object.definition.version === undefined) continue;
    const installed = have.get(object.identity.name);
    if (installed === undefined || installed === object.definition.version) continue;
    found.push({ name: object.identity.name, want: object.definition.version, have: installed });
  }
  return found;
}

/**
 * Compares a head snapshot with a full replay. Both run in rolled-back transactions.
 *
 * Roles belong to the cluster, and the two reads are apart in time, so only the roles the
 * catalog declares or the migrations create are compared.
 *
 * @param url - Target URL
 * @param provided - Scratch schema for the snapshot
 * @param replayed - Scratch schema for the history
 * @param config - Roles and timeouts
 * @param allowPooler - Passed through to the pooler guard
 * @param history - Migrations in apply order
 * @returns The difference, or `undefined` when the catalogs match
 */
export async function proveCheckSnapshot(
  url: string,
  provided: string,
  replayed: string,
  config: MigrateConfig,
  allowPooler: boolean,
  history: readonly CheckMigration[],
): Promise<string | undefined> {
  const head = history.at(-1);
  if (head === undefined) return undefined;
  const logical = config.namespace ?? "public";
  const installed = await replayAsNeeded(url, provided, config, allowPooler, async (sql) => {
    const connection = driverOf(sql);
    const session = await openSession(connection);
    const planned = planMigration({
      before: catalog([]),
      after: head.catalog,
      schema: provided,
      name: "provision",
      placed: true,
      catalogNamespace: logical,
    });
    await assertUuidV7Available(connection, [{ id: head.id, steps: planned.steps }]);
    await assertTemporalKeysAvailable(connection, [{ id: head.id, steps: planned.steps }]);
    await runSteps(
      sql,
      connection,
      provided,
      config.roles === undefined ? undefined : config.roles.migration.name,
      {
        id: "snapshot",
        catalog: head.catalog,
        steps: retargetSteps(
          planned.steps,
          provided,
          logical,
          scratchRoutineSchemas(head.catalog, provided, logical),
          declaredNames([head.catalog]),
        ),
      },
      session,
      [],
    );
    await restoreSession(sql, session);
    return introspectReplay(sql, provided, logical, config, session, head.catalog, true);
  });
  const historyOutside = historyNamespaces(history, logical);
  const names = declaredNames(history.map((migration) => migration.catalog));
  const again = await replayAsNeeded(url, replayed, config, allowPooler, async (sql) => {
    const connection = driverOf(sql);
    await assertUuidV7Available(connection, history);
    await assertTemporalKeysAvailable(connection, history);
    const session = await openSession(connection);
    for (const migration of history) {
      await replayMigration(
        sql,
        connection,
        replayed,
        config,
        migration,
        session,
        [],
        historyOutside,
        names,
      );
    }
    await restoreSession(sql, session);
    return introspectReplay(sql, replayed, logical, config, session, head.catalog, true);
  });
  const roles = ownRoles(history);
  return snapshotDifference(onlyRoles(installed, roles), onlyRoles(again, roles));
}

/** The roles the head catalog declares, and those a migration creates. */
function ownRoles(history: readonly CheckMigration[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const object of history.at(-1)?.catalog.objects ?? []) {
    if (object.kind === "role") names.add(object.identity.name);
  }
  for (const migration of history) {
    for (const step of migration.steps) {
      const created = createdRoleName(step.sql);
      if (created !== undefined) names.add(created);
    }
  }
  return names;
}

/** `source` without the role rows of other roles. */
function onlyRoles(source: Catalog, roles: ReadonlySet<string>): Catalog {
  const objects = source.objects.filter(
    (object) => object.kind !== "role" || roles.has(object.identity.name),
  );
  return { version: source.version, objects };
}

/**
 * Rewrites the catalog schema to the scratch schema.
 *
 * `source` defaults to `public`. A foreign key aimed at another schema is
 * left in place. `CREATE EXTENSION … SCHEMA` names the schema without a
 * trailing dot, so that clause is retargeted too. Identifiers change, and so
 * does the schema in a literal that names a sequence in `nextval()` or a declared
 * text search configuration. Any other string literal or comment stays as written.
 *
 * @param steps - Plan steps
 * @param schema - Scratch schema
 * @param source - Schema the statements currently name
 * @param names - {@link declaredNames} of the catalogs
 * @returns The same steps, aimed at `schema`
 */
export function retargetSteps(
  steps: readonly PlanStep[],
  schema: string,
  source = "public",
  routines: ReadonlyMap<string, string> = new Map(),
  names: Declared = NONE_DECLARED,
): readonly PlanStep[] {
  const retarget = (sql: string): string => retargetText(sql, schema, source, routines, names);
  return steps.map((step) => ({
    ...step,
    sql: retarget(step.sql),
    ...(step.backfill === undefined
      ? {}
      : { backfill: { ...step.backfill, table: retarget(step.backfill.table) } }),
  }));
}

/** A policy statement. The server reprints its function calls with a bare schema name. */
const POLICY_STATEMENT = /^\s*(?:--[^\n]*\n\s*)*(?:create|alter)\s+policy\b/i;

/**
 * Aims one piece of stored SQL at the scratch schemas.
 *
 * Step SQL and a policy's stored text name the same schemas, so both take the same map.
 *
 * @param sql - SQL text
 * @param schema - Scratch schema
 * @param source - Schema the text currently names
 * @param routines - Scratch schema for each routine schema
 * @returns `sql` aimed at the scratch schemas
 */
function retargetText(
  sql: string,
  schema: string,
  source: string,
  routines: ReadonlyMap<string, string>,
  names: Declared,
  bare = POLICY_STATEMENT.test(sql),
): string {
  const scratches = new Map([[source, schema], ...routines]);
  let next = sql;
  for (const [named, scratch] of scratches) {
    // A `nextval()` default names its sequence in a literal, which the identifier pass keeps.
    next = replaceSchemaName(next, named, scratch, bare).replaceAll(
      `nextval('${named}.`,
      `nextval('${scratch}.`,
    );
  }
  for (const configuration of names.configurations) {
    const [namespace = "", name = ""] = configuration.split("\u0000");
    const scratch = scratches.get(namespace);
    if (scratch === undefined) continue;
    next = rewriteSearchLanguageUses(next, name, (literal, named) =>
      named === namespace ? literal.replace(namespace, scratch) : literal,
    );
  }
  // Postgres reprints `"app"."n"` as `app.n`, and a generated view or policy carries that text.
  return retargetNames(next, scratches, names);
}

/** Aims each `schema.name` of a declared object at its scratch schema, quoted or not. */
function retargetNames(
  sql: string,
  scratches: ReadonlyMap<string, string>,
  names: Declared,
): string {
  return renameQualifiers(sql, (named, name) => {
    const scratch = names.members.has(`${named}\u0000${name}`) ? scratches.get(named) : undefined;
    return scratch === undefined ? undefined : quoteIdent(scratch);
  });
}

/** The {@link Declared} names of `catalogs`. */
function declaredNames(catalogs: readonly Catalog[]): Declared {
  const members = new Set<string>();
  const configurations = new Set<string>();
  for (const source of catalogs) {
    for (const object of source.objects) {
      if (
        object.kind !== "table" &&
        object.kind !== "view" &&
        object.kind !== "materializedView" &&
        object.kind !== "function" &&
        object.kind !== "sequence" &&
        object.kind !== "type" &&
        object.kind !== "searchLanguage"
      ) {
        continue;
      }
      const { namespace, name } = object.identity;
      if (namespace.form !== "static") continue;
      const found = object.kind === "searchLanguage" ? configurations : members;
      found.add(`${namespace.name}\u0000${name}`);
      if (object.kind === "type" && isRange(object.definition)) {
        found.add(`${namespace.name}\u0000${object.definition.multirange}`);
      }
    }
  }
  return { members, configurations };
}

/**
 * The catalog with each policy's text, each trigger's `WHEN`, and each part of a table and
 * each domain check that names a declared function or type aimed at the scratch schemas.
 *
 * A policy that calls `"oke"."f"()` is stored with that name. The replay creates the function
 * in a scratch schema, so the stored text has to name the scratch one or the server cannot
 * reprint it, and the comparison reads that as drift (OKM1547). A policy that reads a table
 * with its own `namespace` names that schema the same way. A view and an atomic body keep the
 * declared names: sealing creates its own stand-ins, and {@link introspectReplay} names the
 * declared schemas in what the replay reads back.
 *
 * @param source - Catalog of the migration
 * @param scratch - Scratch schema of the replay
 * @param logical - Namespace the catalog stores
 * @returns `source` when nothing names a schema
 */
function retargetStoredText(
  source: Catalog,
  scratch: string,
  logical: string,
  names: Declared,
): Catalog {
  const routines = scratchRoutineSchemas(source, scratch, logical);
  const scratches = new Map([[logical, scratch], ...routines]);
  let changed = false;
  const objects = source.objects.map((object) => {
    if (object.kind === "function" && object.provenance.name === SESSION_PROVENANCE) {
      // The verifier and getters name their catalog's schema in the body. The replay ran the
      // body with that name aimed at the scratch schema.
      const body = object.definition.body.replaceAll(
        `${quoteIdent(logical)}.`,
        `${quoteIdent(scratch)}.`,
      );
      if (body === object.definition.body) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, body } } as CatalogObject;
    }
    if (object.kind === "trigger" && object.definition.when !== undefined) {
      const when = retargetText(object.definition.when, scratch, logical, routines, names, true);
      if (when === object.definition.when) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, when } };
    }
    if (object.kind === "column" || object.kind === "constraint" || object.kind === "index") {
      // A typed call is stored with the schema of its function, as in a policy. Text the author
      // wrote can name a declared object with its schema too, as in `'ok'::"public"."mood"`.
      changed = true;
      return mapPartText(object, (text) =>
        object.uses === undefined
          ? retargetNames(text, scratches, names)
          : retargetText(text, scratch, logical, routines, names, true),
      );
    }
    if (object.kind === "type" && isDomain(object.definition)) {
      const check = retargetNames(object.definition.check, scratches, names);
      if (check === object.definition.check) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, check } };
    }
    if (object.kind !== "policy") return object;
    const { expression, check } = object.definition;
    const nextExpression = retargetText(expression, scratch, logical, routines, names, true);
    const nextCheck =
      check === undefined
        ? undefined
        : retargetText(check, scratch, logical, routines, names, true);
    if (nextExpression === expression && nextCheck === check) return object;
    changed = true;
    return {
      ...object,
      definition: {
        ...object.definition,
        expression: nextExpression,
        ...(nextCheck !== undefined ? { check: nextCheck } : {}),
      },
    };
  });
  return changed ? { version: source.version, objects } : source;
}

/** Every namespace outside `logical` that a table of any migration in the history lived in. */
function historyNamespaces(
  history: readonly CheckMigration[],
  logical: string,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const migration of history) {
    for (const name of outsideSchemas(migration.catalog, logical).keys()) names.add(name);
  }
  return names;
}

/**
 * Scratch schema for each schema a routine in `source` is installed in.
 *
 * A routine's schema is database-wide, so a replay that created it under its
 * own name would meet the real routine. The scratch name sits next to the
 * scratch schema and goes away with the transaction. The catalog schema is not listed: it
 * maps to the scratch schema.
 *
 * @param source - Catalog of the migration
 * @param scratch - Scratch schema of the replay
 * @param logical - Namespace the catalog stores
 * @returns Declared schema to scratch schema
 */
function scratchRoutineSchemas(
  source: Catalog,
  scratch: string,
  logical: string,
): ReadonlyMap<string, string> {
  const schemas = new Set(routineSchemas(source));
  for (const name of outsideSchemas(source, logical).keys()) schemas.add(name);
  // The catalog schema is the scratch schema itself, even when a routine names it.
  schemas.delete(logical);
  return new Map([...schemas].map((name) => [name, `${scratch}_${name}`]));
}

/**
 * The refusal for a role that cannot create the scratch schema.
 *
 * `create schema` needs CREATE on the database, even for a role that owns the
 * schema it writes. `okm migrate apply` creates no schema, so only the replay does.
 *
 * @param error - Failure from `create schema`
 * @param role - Migration role, which the replay also tried
 * @returns A forbidden error that names the grant, or `undefined` for any other failure
 */
function scratchDenied(error: unknown, role: string | undefined): OkmError | undefined {
  const message = error instanceof Error ? error.message : "";
  const database = /^permission denied for database (.+)$/.exec(message)?.[1];
  if (database === undefined) return undefined;
  return new OkmError(
    "forbidden",
    `okm migrate verify replays into a scratch schema, and ${
      role === undefined ? "this role has" : `neither this login nor the migration role ${role} has`
    } no CREATE on the database ${database}.`,
    {
      kind: "forbidden",
      cause: error,
      fix: {
        summary: `Run GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${
          role === undefined ? "the role" : quoteIdent(role)
        }, or verify with a role that has it. okm migrate apply does not need it.`,
      },
    },
  );
}

/** {@link inCheckTransaction} as the login, or as the migration role when the login is refused. */
function replayAsNeeded<T>(
  url: string,
  scratch: string,
  config: MigrateConfig,
  allowPooler: boolean,
  run: (sql: ISql) => Promise<T>,
): Promise<T> {
  // The transaction rolls back, so a refused replay starts again as the migration role. A
  // refused step is not tried again: it already ran as that role.
  return orAsRole(
    config.roles?.migration.name,
    () => inCheckTransaction(url, scratch, config, allowPooler, run, undefined),
    (role) => inCheckTransaction(url, scratch, config, allowPooler, run, role),
  );
}

/** @param as - Role the whole session has, so `reset role` returns to it. Omitted for the login */
async function inCheckTransaction<T>(
  url: string,
  scratch: string,
  config: MigrateConfig,
  allowPooler: boolean,
  run: (sql: ISql) => Promise<T>,
  as: string | undefined,
): Promise<T> {
  refusePooler(await resolvePooler(url, allowPooler), allowPooler);
  const sql = postgres(driverUrl(url), {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => {},
    ...(as === undefined ? {} : { connection: { role: as } }),
  });
  const reserved = await sql.reserve().catch(async (error: unknown) => {
    await finishQuiet(() => sql.end({ timeout: 5 }));
    throw error;
  });
  const lost = { on: false };
  refuseWhenLost(reserved, lost);
  let open = false;
  let failure: unknown;
  let value: T | undefined;
  let created = false;
  let sawCommit = false;
  // Set when ROLLBACK landed and the transaction id never changed. The schema
  // was created in that transaction, so nothing remains to drop.
  let rolledBack = false;
  let xid = "";
  try {
    await reserved.unsafe("begin");
    open = true;
    xid = await readXid(reserved);
    const events = await readEnabledEventTriggers(driverOf(reserved));
    try {
      await reserved.unsafe(`create schema ${quoteIdent(scratch)}`);
    } catch (error) {
      // An event trigger on this database sees the scratch schema like any other DDL.
      const named = describeEventTriggers(events, error);
      throw named === undefined
        ? (scratchDenied(error, config.roles?.migration.name) ?? error)
        : withNote(error, named);
    }
    created = true;
    await reserved.unsafe(`set local search_path to ${quoteIdent(scratch)}`);
    // A guardDdl trigger on this database would stop the drops and rewrites a
    // migration makes. The replay changes only this scratch schema and rolls
    // back, so the guard is armed for it the way apply arms it per step.
    await reserved.unsafe(
      "select set_config('okm.allow_drop', 'true', true), set_config('okm.allow_rewrite', 'true', true)",
    );
    await setLocalTimeout(
      reserved,
      "lock_timeout",
      configDuration(config.timeouts?.lock, "timeouts.lock"),
    );
    await setLocalTimeout(
      reserved,
      "statement_timeout",
      configDuration(config.timeouts?.statement, "timeouts.statement"),
    );
    await ownScratch(
      reserved,
      scratch,
      config.roles === undefined ? undefined : config.roles.migration.name,
    );
    await ensureMigrationTables((text) => reserved.unsafe(text), scratch);
    value = await run(reserved);
    const after = await readXid(reserved).catch((error: unknown) => {
      if (isConnectionLost(error)) lost.on = true;
      return undefined;
    });
    if (!lost.on && after !== xid) {
      sawCommit = true;
      throw xidChanged();
    }
    if (!lost.on) {
      await reserved.unsafe("rollback");
      rolledBack = true;
    }
    open = false;
  } catch (error) {
    if (isConnectionLost(error)) lost.on = true;
    failure = error;
  } finally {
    if (open && !lost.on && !sawCommit) {
      const after = await readXid(reserved).catch((error: unknown) => {
        if (isConnectionLost(error)) lost.on = true;
        return undefined;
      });
      if (!lost.on && after !== xid) sawCommit = true;
    }
    if (open && !lost.on) {
      await reserved.unsafe("rollback").catch((error: unknown) => {
        if (isConnectionLost(error)) lost.on = true;
      });
      if (!lost.on && !sawCommit) rolledBack = true;
    }
    if (!lost.on) await reserved.unsafe("reset role").catch(() => undefined);
    if (!lost.on) {
      try {
        reserved.release();
      } catch {
        lost.on = true;
      }
    }
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
  if (!created || rolledBack) {
    if (failure !== undefined) throw sessionFailure(failure) ?? failure;
    return value as T;
  }
  const left = await dropScratch(url, scratch);
  if (left !== undefined) {
    const note = `Scratch schema ${left} is still present.`;
    failure =
      failure === undefined
        ? new OkmError("unavailable", note, { kind: "unavailable", fix: UNAVAILABLE_FIX })
        : noteOn(failure, note);
  }
  if (failure !== undefined) throw sessionFailure(failure) ?? failure;
  return value as T;
}

const UNAVAILABLE_FIX = {
  summary:
    "The connection to Postgres closed. Run the command again when the database is reachable.",
};

/**
 * Stops a later statement from writing after the reserved socket has closed.
 *
 * `watchReserved` records the close. This wrapper reads that flag before
 * `socket.write`, including the `setImmediate` write postgres.js queues.
 *
 * @param sql - Reserved connection
 * @param lost - Set when that socket closes
 */
function refuseWhenLost(sql: ISql, lost: { on: boolean }): void {
  const unsafe = sql.unsafe.bind(sql);
  sql.unsafe = ((text: string, params?: unknown, options?: object) => {
    if (lost.on) return Promise.reject(closedError());
    const pending =
      options !== undefined
        ? unsafe(text, params as never, options as never)
        : params !== undefined
          ? unsafe(text, params as never)
          : unsafe(text);
    return pending.catch((error: unknown) => {
      if (isConnectionLost(error)) lost.on = true;
      throw error;
    });
  }) as ISql["unsafe"];
}

function closedError(): Error {
  return Object.assign(new Error("CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
}

/**
 * Drops a scratch schema on a new connection.
 *
 * Called only when the replay did not roll back. A killed backend has already
 * aborted an uncommitted schema. A step that committed can leave it behind.
 *
 * @param url - Target URL
 * @param scratch - Schema name
 * @returns The name when it is still present, or when the drop could not be confirmed
 */
async function dropScratch(url: string, scratch: string): Promise<string | undefined> {
  const sql = postgres(driverUrl(url), {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => {},
  });
  try {
    await sql.unsafe(`drop schema if exists ${quoteIdent(scratch)} cascade`);
    const rows = await sql<{ nspname: string }[]>`
      select nspname from pg_namespace where nspname = ${scratch}
    `;
    return rows.length > 0 ? scratch : undefined;
  } catch {
    return scratch;
  } finally {
    await finishQuiet(() => sql.end({ timeout: 5 }));
  }
}

function noteOn(error: unknown, note: string): unknown {
  if (error instanceof Error) {
    return new OkmError("unavailable", `${error.message} ${note}`, {
      kind: "unavailable",
      cause: error,
      fix: UNAVAILABLE_FIX,
    });
  }
  return new OkmError("unavailable", note, { kind: "unavailable", fix: UNAVAILABLE_FIX });
}

async function restoreSession(sql: ISql, session: Session): Promise<void> {
  if (session.setRole === undefined) return;
  await sql.unsafe("reset role");
  delete session.setRole;
}

async function replayMigration(
  sql: ISql,
  connection: DriverConnection,
  scratch: string,
  config: MigrateConfig,
  migration: CheckMigration,
  session: Session,
  skips: string[],
  historyOutside: ReadonlySet<string>,
  names: Declared,
): Promise<void> {
  const logical = config.namespace ?? "public";
  const routines = new Map(scratchRoutineSchemas(migration.catalog, scratch, logical));
  // A table moved out of a namespace names it in the move, though the migration's catalog no longer does.
  for (const name of historyOutside)
    if (!routines.has(name)) routines.set(name, `${scratch}_${name}`);
  await runSteps(
    sql,
    connection,
    scratch,
    config.roles === undefined ? undefined : config.roles.migration.name,
    {
      ...migration,
      steps: retargetSteps(migration.steps, scratch, logical, routines, names),
    },
    session,
    skips,
  );
}

async function runSteps(
  sql: ISql,
  connection: DriverConnection,
  scratch: string,
  migrationRole: string | undefined,
  migration: CheckMigration,
  session: Session,
  skips: string[],
): Promise<void> {
  for (let index = 0; index < migration.steps.length; index += 1) {
    const step = migration.steps[index];
    if (step === undefined) continue;
    const prepared = prepareCheckSql(step.sql);
    if (prepared.skip !== undefined) {
      skips.push(`${migration.id} step ${String(index + 1)}: ${prepared.skip}`);
    }
    if (prepared.sql.length === 0) continue;
    try {
      if (
        migrationRole !== undefined &&
        !changesRole(step.sql) &&
        session.setRole !== migrationRole &&
        (await roleExists(connection, migrationRole))
      ) {
        await assumeRole(connection, migrationRole, session);
      }
      const notes: string[] = [];
      const replaySql = await replayExtensions(sql, prepared.sql, scratch, session, notes);
      for (const note of notes) skips.push(`${migration.id} step ${String(index + 1)}: ${note}`);
      const created = createdRoleName(step.sql);
      const existed = created !== undefined && (await roleExists(connection, created));
      if (step.backfill !== undefined) {
        await sql.unsafe(prepared.sql, [null, null]);
      } else if (created === undefined) {
        if (replaySql.length > 0) {
          await sql.unsafe(replaySql);
          await assertSchemaUsageLanded(connection, replaySql);
          await rememberCreated(sql, scratch, session);
        }
      } else if (!existed) {
        await sql.unsafe(createRoleOnce(prepared.sql.replace(/;\s*$/, "")));
      }
      if (created !== undefined && created === migrationRole && !existed) {
        await grantSchema(connection, scratch, created);
        await ownSchema(connection, scratch, created);
        for (const grant of migrationJournalGrants(created, scratch))
          await connection.execute(grant);
      }
    } catch (error) {
      const named = describeEventTriggers(session.events, error);
      const failed = failStep(
        migration.id,
        index,
        named === undefined ? error : withNote(error, named),
      );
      throw notAsRole(failed);
    }
  }
  if (
    migrationRole !== undefined &&
    session.setRole !== migrationRole &&
    (await roleExists(connection, migrationRole))
  ) {
    await assumeRole(connection, migrationRole, session);
  }
}

/**
 * Replays extension statements without touching an installed extension.
 *
 * Extensions are database-wide, so a replay after apply would fail with
 * "already exists". A statement about an extension that is installed outside
 * the scratch schema is not executed. It updates the {@link Hosted} record
 * instead, and the scratch schema reads that extension through `search_path`.
 * Any other extension statement runs in the scratch transaction.
 *
 * @param sql - Check connection
 * @param text - Statements for one step, after transactional rewrites
 * @param scratch - Scratch schema
 * @param session - Extensions tracked so far
 * @param notes - Receives a note for each statement that is not replayed
 * @returns The statements still to run
 */
async function replayExtensions(
  sql: ISql,
  text: string,
  scratch: string,
  session: Session,
  notes: string[],
): Promise<string> {
  const parts = sqlStatements(text);
  const source = parts.length === 0 ? [text] : parts;
  const kept: string[] = [];
  let moved = false;
  for (const statement of source) {
    const parsed = extensionStatement(statement);
    // A hosted DROP EXTENSION is checked before this step runs. Statements
    // earlier in the same step, such as the column drop that removed the
    // last dependent, have to land first.
    if (
      parsed?.kind === "drop" &&
      kept.length > 0 &&
      (await dropsHostedExtension(sql, parsed, scratch, session))
    ) {
      await sql.unsafe(`${kept.join(";\n")};`);
      kept.length = 0;
    }
    const remaining =
      parsed === undefined
        ? statement
        : await replayExtension(sql, parsed, statement, scratch, session, notes);
    if (remaining !== statement) moved = true;
    const trimmed = remaining.trim().replace(/;\s*$/, "");
    if (trimmed.length > 0) kept.push(trimmed);
  }
  if (moved) await placeHosted(sql, scratch, session);
  return kept.length === 0 ? "" : `${kept.join(";\n")};`;
}

async function dropsHostedExtension(
  sql: ISql,
  parsed: Extract<ExtensionStatement, { kind: "drop" }>,
  scratch: string,
  session: Session,
): Promise<boolean> {
  for (const name of parsed.names) {
    if ((await hostedExtension(sql, session, name, scratch)) !== undefined) return true;
  }
  return false;
}

async function replayExtension(
  sql: ISql,
  parsed: ExtensionStatement,
  statement: string,
  scratch: string,
  session: Session,
  notes: string[],
): Promise<string> {
  if (parsed.kind === "drop") {
    const rest: string[] = [];
    for (const name of parsed.names) {
      const host = await hostedExtension(sql, session, name, scratch);
      if (host === undefined) {
        rest.push(name);
        continue;
      }
      if (parsed.cascade) {
        notes.push(`DROP EXTENSION ${name} CASCADE is not replayed on an installed extension`);
      } else if (host.present) {
        await assertNoDependents(sql, name, scratch);
      }
      host.present = false;
    }
    if (rest.length === parsed.names.length) return statement;
    if (rest.length === 0) return "";
    const tail = parsed.cascade ? " cascade" : "";
    return `drop extension ${parsed.ifExists ? "if exists " : ""}${rest.map(quoteIdent).join(", ")}${tail}`;
  }
  const host = await hostedExtension(sql, session, parsed.name, scratch);
  if (host === undefined) {
    if (parsed.kind !== "create") return statement;
    const schema = parsed.schema ?? scratch;
    session.creating.push({ name: parsed.name, schema });
    const ensure = ensureExtensionSchemaSql(statement, scratch);
    return ensure === undefined ? statement : `${ensure};\n${statement}`;
  }
  if (parsed.kind === "create") {
    host.present = true;
    host.schema = parsed.schema ?? scratch;
  } else if (parsed.kind === "set-schema") {
    host.schema = parsed.schema;
  } else if (parsed.kind === "update") {
    host.version = parsed.version;
  } else {
    notes.push(`ALTER EXTENSION ${parsed.name} is not replayed on an installed extension`);
  }
  return "";
}

/**
 * Looks up an extension once. It is hosted when it is installed outside the scratch schema.
 */
async function hostedExtension(
  sql: ISql,
  session: Session,
  name: string,
  scratch: string,
): Promise<Hosted | undefined> {
  const known = session.hosted.get(name);
  if (known !== undefined) return known ?? undefined;
  const rows = await sql.unsafe(
    `select n.nspname as schema, e.extversion as version
     from pg_extension e
     join pg_namespace n on n.oid = e.extnamespace
     where e.extname = $1`,
    [name],
  );
  const home = cell(rows[0], "schema");
  const found: Hosted | null =
    home === undefined || home === scratch
      ? null
      : { home, present: true, schema: home, version: cell(rows[0], "version") ?? "" };
  session.hosted.set(name, found);
  return found ?? undefined;
}

/**
 * Refuses `DROP EXTENSION` while a scratch object still uses a member of it.
 *
 * This is the check Postgres would make if the extension were in the scratch
 * schema. A column, an index operator class, a default, a constraint, a
 * function, or a type in the scratch schema counts.
 */
async function assertNoDependents(sql: ISql, name: string, scratch: string): Promise<void> {
  const rows = await sql.unsafe(
    `select 1
     from pg_depend d
     join pg_depend m on m.classid = d.refclassid and m.objid = d.refobjid
       and m.refclassid = 'pg_extension'::regclass and m.deptype = 'e'
     join pg_extension e on e.oid = m.refobjid and e.extname = $1
     where d.deptype in ('n', 'a')
       and not exists (
         select 1 from pg_depend self
         where self.classid = d.classid
           and self.objid = d.objid
           and self.objsubid = d.objsubid
           and self.refclassid = 'pg_extension'::regclass
           and self.refobjid = e.oid
           and self.deptype = 'e'
       )
       and case d.classid
         when 'pg_class'::regclass
           then (select c.relnamespace from pg_class c where c.oid = d.objid)
         when 'pg_attrdef'::regclass
           then (select c.relnamespace from pg_attrdef a join pg_class c on c.oid = a.adrelid
                 where a.oid = d.objid)
         when 'pg_constraint'::regclass
           then (select c.relnamespace from pg_constraint k join pg_class c on c.oid = k.conrelid
                 where k.oid = d.objid)
         when 'pg_proc'::regclass
           then (select p.pronamespace from pg_proc p where p.oid = d.objid)
         when 'pg_type'::regclass
           then (select t.typnamespace from pg_type t where t.oid = d.objid)
       end = (select oid from pg_namespace where nspname = $2)
     limit 1`,
    [name, scratch],
  );
  if (rows.length > 0) {
    throw new Error(`cannot drop extension ${name} because other objects depend on it`);
  }
}

/**
 * Records an extension this replay just created so introspection sees it.
 *
 * The extension is database-wide. Its schema may be the scratch schema or a
 * declared schema such as `extensions`. The declared schema is what the
 * catalog comparison uses. The installed schema goes on `search_path`.
 */
async function rememberCreated(sql: ISql, scratch: string, session: Session): Promise<void> {
  if (session.creating.length === 0) return;
  for (const created of session.creating) {
    const rows = await sql.unsafe(
      `select n.nspname as schema, e.extversion as version
       from pg_extension e
       join pg_namespace n on n.oid = e.extnamespace
       where e.extname = $1`,
      [created.name],
    );
    const home = cell(rows[0], "schema") ?? created.schema;
    // Created in the scratch schema: it is not a hosted extension. DROP has
    // to run, or a later check still sees the extension introspection found.
    if (home === scratch) {
      session.hosted.set(created.name, null);
      continue;
    }
    session.hosted.set(created.name, {
      home,
      present: true,
      schema: created.schema,
      version: cell(rows[0], "version") ?? "",
    });
  }
  session.creating.length = 0;
  await placeHosted(sql, scratch, session);
}

/** Puts the schemas of the extensions still present after the scratch schema on `search_path`. */
async function placeHosted(sql: ISql, scratch: string, session: Session): Promise<void> {
  const homes = new Set<string>();
  for (const host of session.hosted.values()) {
    if (host !== null && host.present) homes.add(host.home);
  }
  const path = [scratch, ...homes].map((name) => quoteIdent(name)).join(", ");
  await sql.unsafe(`set local search_path to ${path}`);
}

/** Renames each scratch schema in a reprint to the declared one, spelled as this server prints. */
async function declaredSchemas(
  sql: ISql,
  concrete: string,
  logical: string,
  schemas: readonly string[],
): Promise<(text: string) => string> {
  const spelled = new Map<string, string>();
  for (const [scratch, name] of [
    [concrete, logical] as const,
    ...schemas.map((name) => [`${concrete}_${name}`, name] as const),
  ]) {
    const rows = await sql<{ name: string }[]>`select quote_ident(${name}) as name`;
    spelled.set(scratch, rows[0]?.name ?? name);
  }
  return (text) => renameQualifiers(text, (schema) => spelled.get(schema));
}

/**
 * A routine body with the declared schema names back.
 *
 * {@link retargetSteps} renames a quoted schema in a body, a `nextval()` literal, and the
 * literal of a text search configuration. The scratch names are random, so each form of them
 * is the replay's own. A table in another namespace was replayed into `<scratch>_<namespace>`.
 *
 * @param body - Body read from the scratch schema
 * @param concrete - Scratch schema name
 * @param logical - Namespace the migration catalog stores
 */
function declaredBody(body: string, concrete: string, logical: string): string {
  return body
    .replaceAll(quoteIdent(concrete), quoteIdent(logical))
    .replaceAll(`"${concrete}_`, '"')
    .replaceAll(`nextval('${concrete}.`, `nextval('${logical}.`)
    .replaceAll(`nextval('${concrete}_`, "nextval('")
    .replaceAll(`'${concrete}.`, `'${logical}.`);
}

/**
 * Reads the scratch schema as the catalog a migration stores.
 *
 * Introspection reads `extnamespace`, which is the scratch name for this
 * replay. The stored catalog names `public` (or the configured namespace).
 * An extension that is installed outside the scratch schema is read with the
 * schema and version the replay gave it.
 *
 * @param sql - Check connection
 * @param concrete - Scratch schema name
 * @param logical - Namespace the migration catalog stores
 * @param config - Roles
 * @param session - Extensions the replay tracks
 * @returns The catalog of the scratch schema
 */
async function introspectReplay(
  sql: ISql,
  concrete: string,
  logical: string,
  config: MigrateConfig,
  session: Session,
  stored: Catalog,
  twoReplays = false,
): Promise<Catalog> {
  const hosted = new Map<string, Hosted>();
  for (const [name, host] of session.hosted) {
    if (host !== null && host.present) hosted.set(name, host);
  }
  const options = {
    ...managedRoleOptions(config.roles),
    hostedExtensions: [...hosted.keys()],
    omitEventTriggers: true,
    routineSchemas: scratchRoutineSchemas(stored, concrete, logical),
  };
  const outside = [...outsideSchemas(stored, logical).keys()];
  const source = await introspectNamespaces(
    catalogQuery(sql),
    concrete,
    logical,
    options,
    new Map(outside.map((name) => [name, `${concrete}_${name}`])),
  );
  const declared = await declaredSchemas(sql, concrete, logical, [
    ...outside,
    ...scratchRoutineSchemas(stored, concrete, logical).keys(),
  ]);
  let changed = false;
  // The history check compares the verifier and getters of a signed session in scratch names,
  // which {@link retargetStoredText} puts in the stored catalog. Two replays have two.
  const signed = new Set(
    stored.objects
      .filter((object) => object.provenance.name === SESSION_PROVENANCE)
      .map((object) => identityKey(object.identity)),
  );
  const objects = source.objects.map((object) => {
    // A body is stored as written, and the replay ran it with its quoted schema names aimed
    // at the scratch schemas. A watch function and the audit function also name their tables
    // in the schema they were created in.
    if (object.kind === "function" && (twoReplays || !signed.has(identityKey(object.identity)))) {
      const body = declaredBody(
        object.definition.atomic === true
          ? declared(object.definition.body)
          : object.definition.body,
        concrete,
        logical,
      );
      if (body === object.definition.body) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, body } };
    }
    // A reprint names the scratch schema of each relation it reads. The stored catalog names
    // the declared one.
    if (object.kind === "view" || object.kind === "materializedView") {
      const query = declared(object.definition.query);
      if (query === object.definition.query) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, query } } as CatalogObject;
    }
    // Two replays have two scratch names, so comparing them needs the declared ones in a
    // policy and a trigger too. The history check compares both in scratch names instead.
    if (object.kind === "trigger" && twoReplays && object.definition.when !== undefined) {
      const when = declared(object.definition.when);
      if (when === object.definition.when) return object;
      changed = true;
      return { ...object, definition: { ...object.definition, when } };
    }
    if (object.kind === "policy" && twoReplays) {
      const { expression, check } = object.definition;
      const nextExpression = declared(expression);
      const nextCheck = check === undefined ? undefined : declared(check);
      if (nextExpression === expression && nextCheck === check) return object;
      changed = true;
      return {
        ...object,
        definition: {
          ...object.definition,
          expression: nextExpression,
          ...(nextCheck === undefined ? {} : { check: nextCheck }),
        },
      };
    }
    if (object.kind !== "extension") return object;
    const host = hosted.get(object.identity.name);
    const schema = host?.schema ?? object.definition.schema;
    const mapped = schema === concrete ? logical : schema;
    const version = host?.version ?? object.definition.version;
    if (mapped === object.definition.schema && version === object.definition.version) {
      return object;
    }
    changed = true;
    return {
      ...object,
      definition: {
        ...object.definition,
        schema: mapped,
        ...(version !== undefined && version.length > 0 ? { version } : {}),
      },
    };
  });
  return changed ? { version: source.version, objects } : source;
}

/**
 * The catalog without its event triggers.
 *
 * The replay leaves event triggers to apply, because their names are
 * database-wide, so its read holds none and the stored catalog drops them too.
 *
 * @param source - A catalog
 */
function withoutEventTriggers(source: Catalog): Catalog {
  const objects = source.objects.filter((object) => object.kind !== "eventTrigger");
  return objects.length === source.objects.length ? source : { version: source.version, objects };
}

function prepareCheckSql(sql: string): { readonly sql: string; readonly skip?: string } {
  const parts = sqlStatements(sql);
  const source = parts.length === 0 ? [sql] : parts;
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const statement of source) {
    const kind = skipKind(statement);
    if (kind !== undefined) {
      skipped.push(kind);
      continue;
    }
    kept.push(rewriteConcurrent(statement));
  }
  return {
    sql: kept.length === 0 ? "" : `${kept.join(";\n")};`,
    ...(skipped.length > 0 ? { skip: skipped.join(", ") } : {}),
  };
}

function skipKind(sql: string): string | undefined {
  const text = sql.trim().replace(/\s+/g, " ").toLowerCase();
  if (text.startsWith("vacuum")) return "VACUUM is not run inside the check transaction";
  if (/^(?:create|drop)\s+database\b/.test(text)) {
    return "CREATE or DROP DATABASE is not run inside the check transaction";
  }
  if (text.startsWith("alter system"))
    return "ALTER SYSTEM is not run inside the check transaction";
  if (/^(?:(?:create|alter|drop)\s+event\s+trigger|comment\s+on\s+event\s+trigger)\b/.test(text)) {
    return "an event trigger name is database-wide, so the replay leaves it to apply";
  }
  return undefined;
}

function rewriteConcurrent(sql: string): string {
  const text = sql.trim().replace(/\s+/g, " ").toLowerCase();
  if (
    /^(?:create\s+(?:unique\s+)?index|drop\s+index|reindex|refresh\s+materialized\s+view)\b/.test(
      text,
    )
  ) {
    return sql.replace(/\s+concurrently\b/gi, "");
  }
  return sql;
}

async function ownScratch(sql: ISql, scratch: string, role: string | undefined): Promise<void> {
  if (role === undefined) return;
  const exists = await sql.unsafe(
    "select exists (select 1 from pg_roles where rolname = $1) as ok",
    [role],
  );
  const present = cell(exists[0], "ok");
  if (present === "t" || present === "true") {
    await sql.unsafe(`alter schema ${quoteIdent(scratch)} owner to ${quoteIdent(role)}`);
  }
}

async function setLocalTimeout(sql: ISql, name: string, ms: number | undefined): Promise<void> {
  if (ms === undefined) return;
  await sql.unsafe("select set_config($1, $2, true)", [name, String(ms)]);
}

async function readXid(sql: ISql): Promise<string> {
  const rows = await sql.unsafe("select pg_current_xact_id()::text as xid");
  return cell(rows[0], "xid") ?? "";
}

function cell(row: unknown, key: string): string | undefined {
  if (typeof row !== "object" || row === null || !(key in row)) return undefined;
  const value: unknown = Reflect.get(row, key);
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  return undefined;
}

function xidChanged(): OkmError {
  return new OkmError(
    "invalid",
    "okm migrate verify left its transaction. A step committed, so the replay did not stay in one transaction.",
    {
      kind: "invalid",
      fix: {
        summary:
          "Remove COMMIT, ROLLBACK, and other transaction control from the step. The check always rolls the replay back.",
      },
    },
  );
}

function failStep(id: string, index: number, error: unknown): OkmError {
  const lost = sessionFailure(error);
  if (lost !== undefined) {
    return new OkmError(
      lost.code,
      `Migration ${id} failed at step ${String(index + 1)}: ${lost.message}`,
      { kind: lost.kind, cause: error, fix: lost.fix },
    );
  }
  if (error instanceof OkmError) return error;
  const message = withServerDetail(
    error instanceof Error ? error.message : "The step failed.",
    error,
  );
  const owner = /must be owner of (extension|type)\b/i.test(message);
  return new OkmError(
    owner ? "OKM1814" : "invalid",
    `Migration ${id} failed at step ${String(index + 1)}: ${message}`,
    {
      cause: error,
      fix: stepFailureFix(error, "check"),
      ...(isLockTimeout(error) ? { retryable: true } : {}),
    },
  );
}

function driverOf(sql: ISql): DriverConnection {
  return {
    async execute(text, params): Promise<ExecuteResult> {
      const query =
        params === undefined || params.length === 0
          ? sql.unsafe(text)
          : sql.unsafe(text, [...params] as string[]);
      const rows = await query;
      const wire = Array.from(rows, (row) => cells(row));
      return { rows: wire, count: rows.count ?? wire.length, notices: [] };
    },
    batch() {
      return Promise.reject(new Error("okm migrate verify does not batch."));
    },
    release() {
      return Promise.resolve();
    },
  };
}

function cells(row: unknown): WireValue[] {
  const values = Array.isArray(row) ? row : Object.values(row as Record<string, unknown>);
  return values.map((value: unknown) => {
    if (value === null || value === undefined) return null;
    if (value === true) return "t";
    if (value === false) return "f";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    return null;
  });
}
