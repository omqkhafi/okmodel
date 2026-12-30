/**
 * Applies migrations on one target.
 *
 * A run holds one session advisory lock for the database. Transactional steps of one migration
 * share a transaction. Steps Postgres cannot run there (`CREATE INDEX
 * CONCURRENTLY`, `ADD VALUE`, `VACUUM`) and backfill steps are their own
 * units. {@link runTarget} runs those units. Each finished step is a history
 * row. A later apply skips those rows. A backfill records each committed
 * batch in `okm_backfill` and resumes from that boundary.
 */

import { open } from "../../adapters/pg/postgresjs.js";
import { createSchemaIfMissing } from "../../dialects/pg/create-schema.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { startupHash } from "../../contracts/catalog/document.js";
import type { Catalog } from "../../contracts/catalog/types.js";
import { hasError, lintMigrationDirectory, lintPlan, lintRefusal } from "./lint.js";
import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { refuseValue, requireDuration } from "../../contracts/option.js";
import {
  assertCreateRole,
  assertRoleHealth,
  currentUser,
  roleExists,
} from "../../dialects/pg/role/check.js";
import type { RolesInput } from "../../dialects/pg/role/index.js";
import { createsScratchSchema } from "../../dialects/pg/view/scratch.js";
import { changesRole } from "../../dialects/pg/role/sql.js";
import {
  introspectNamespaces,
  readHeldForeignKeys,
  readLivePartitions,
} from "../../dialects/pg/introspect.js";
import { withLiveUses } from "./live-uses.js";
import {
  buildsInMigration,
  invalidIndexRepair,
  invalidIndexReport,
  splitUnfinished,
  unfinishedRepair,
} from "./invalid-index.js";
import { catalogNamespaces, outsideSchemas, tableSchema } from "./namespaces.js";
import { batchSizeField } from "./backfill.js";
import {
  assumeRole,
  runTarget,
  statementOutsideTransaction,
  type BackfillBatch,
} from "./runner.js";
import { assertSupported } from "../capabilities/check.js";
import { POSTGRES_FEATURES } from "../capabilities/postgres.js";
import { featuresUsed } from "../capabilities/used.js";
import {
  assertExtensionsAvailable,
  assertInstalledExtensions,
  declaredExtensionState,
  extensionSchemaPath,
  installedState,
  pendingExtensionState,
} from "./extensions.js";
import {
  assertTemporalKeysAvailable,
  assertUuidV7Available,
  assertVirtualAvailable,
} from "./engine.js";
import { assertSchemaMajor } from "./server-requirements.js";
import { assertSnapshots } from "./export.js";
import { asProject, projectPath, type ProjectContext } from "./paths.js";
import { configDuration } from "./config.js";
import { loadBuiltSchema, loadConfig, projectHead } from "./project.js";
import { loadHeadSnapshot, loadMigrations, snapshotByHash } from "./files.js";
import { readReference, referenceInserts, type ReferenceTable } from "./reference.js";
import { expandProvisioned, installSnapshot, provisionMark } from "./snapshot.js";
import {
  omitRetired,
  readRetired,
  readUnrecorded,
  unrecordedNotes,
  wireRun,
  type RetiredRun,
} from "./retired.js";
import { retiredSteps, type RetiredSteps } from "./retired-steps.js";
import { withDeclaredRoutines } from "./routine-names.js";
import {
  assertNoSiblings,
  markGap,
  markGapBlocks,
  markGapText,
  type SiblingRuns,
} from "./siblings.js";
import { formatPlan, planStatements, type PlanStep } from "./plan.js";
import { assertNoDataLoss, dataLossObjects, lossesIn, type DataLossObject } from "./data-loss.js";
import {
  asLedgerReader,
  assertLedgerOwner,
  assertLedgerTables,
  grantMetaReaders,
  headUpsertSql,
  ledgerExists,
  ledgerTables,
  otherMetaReaders,
  declaredTablesOf,
  readDeclaredTables,
  recordHead,
  writeDeclaredTables,
  type DeclaredTables,
} from "./ledger.js";
import {
  readUnpulled,
  refuseUnpulledDrops,
  unpulledDropLabels,
  unpulledKeys,
  type UnpulledObject,
} from "./unpulled.js";
import type { StoredMigration } from "./files.js";
import { finishQuiet } from "./lost.js";
import { assertSchemasCreatable, mayCreate, schemaNotCreatable } from "./schema-right.js";
import { REPEAT_NOTE } from "./step-failure.js";
import type { StepBoundary } from "./step-engine.js";
import {
  catalogQuery,
  liveIntrospectOptions,
  typedViews,
  omitUndeclaredFunctions,
  sealAuthored,
  sealStoredChecks,
  unmanagedComments,
} from "./drift.js";
import {
  assertDirectConnection,
  assertStoreTerminal,
  assertTargetPolicy,
  guardStoredDriverUrl,
  listTargets,
  policySubject,
  selectTarget,
  type InvokeFlags,
  type ProtectionMatch,
} from "./policy.js";
import { detectPooler, type PoolerDetection } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { appliedHistoryGap, appliedHistoryMessage } from "./applied-history.js";
import { driverLock, lockDatabase, lockKey, unlockDatabase } from "./database-lock.js";
import {
  APPLY_APPLICATION,
  DEFAULT_LOCK_WAIT_MS,
  lockObserver,
  span,
  type LockObserver,
} from "./lock-wait.js";
import { counted } from "./plural.js";
import { driverUrl } from "./driver-url.js";
import type { DeclaredRename } from "../../dialects/pg/declarations.js";
import postgres from "postgres";
import { refuseGeneratedRows } from "./generated-probe.js";
import { refuseBlocking, weightedSteps } from "./weight.js";
import { syncSessionKeys, type SessionKeyRow } from "./session-keys.js";
import { namesakeNotice, omitNamesakes, refuseUnprovenMoves } from "./namesakes.js";
import { headTenancyRecord, writeTenancyRecord, type TenancyRecord } from "./tenancy-record.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let partitionMaintainModule: Promise<typeof import("./partition-maintain.js")> | undefined;
let dataSpliceModule: Promise<typeof import("./data-splice.js")> | undefined;
let dataProbeModule: Promise<typeof import("./data-probe.js")> | undefined;
let rowViolationsModule: Promise<typeof import("./row-violations.js")> | undefined;

/** One step with its index in the migration file. */
export type IndexedStep = {
  readonly index: number;
  readonly step: PlanStep;
};

/** Steps that commit together, or one step that cannot. */
export type ApplyUnit = {
  readonly migrationId: string;
  readonly catalogHash: string;
  /** True when this unit is the last step of its migration. */
  readonly finishes: boolean;
  /** The tables the migration's snapshot declares, recorded when it finishes. */
  readonly tables?: DeclaredTables;
  readonly transactional: boolean;
  readonly steps: readonly IndexedStep[];
  /** Every step of the migration, including the ones already applied. */
  readonly migrationSteps: readonly IndexedStep[];
};

/** What {@link applyTarget} needs. The URL is resolved by the caller. */
export type ApplyRequest = {
  readonly url: string;
  readonly target: string;
  readonly protected: boolean;
  readonly protection?: ProtectionMatch;
  readonly allowProtected?: boolean;
  readonly allowPooler?: boolean;
  /** Run a `blocking` or `rewrite` step over 100,000 rows. */
  readonly allowBlocking?: boolean;
  readonly searchPath?: string;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  /** How long a blocked step keeps retrying, in milliseconds. 0 tries once. */
  readonly lockWaitMs?: number;
  readonly migrations: readonly StoredMigration[];
  /**
   * Keys of a signed session. Apply and push make `okm_session_keys` hold exactly these rows.
   * Unset for a schema that is not signed.
   */
  readonly sessionKeys?: readonly SessionKeyRow[];
  /**
   * `migrations` is every file in the directory.
   *
   * Apply then refuses a missing file that sorts before the last file, and
   * a pending file that sorts before the last applied file. A caller that
   * passes a subset leaves this unset.
   */
  readonly directoryComplete?: boolean;
  /** Runs after the advisory lock is held and before the first step. */
  readonly onLocked?: () => void;
  /**
   * Role that runs the migration.
   *
   * When it already exists and is not `current_user`, the runner issues one
   * `SET ROLE` before any statement. That statement is not a plan step.
   */
  readonly migrationRole?: string;
  /** Declared roles. Apply refuses when one of them is missing. */
  readonly roles?: RolesInput;
  /**
   * Application role.
   *
   * After the plan, this role receives `SELECT` on `okm_meta` and on four
   * columns of `okm_history`, and nothing else. `connect()` can then read the
   * stored hash and the migrations since a build. Check scratch paths leave
   * this unset.
   */
  readonly appRole?: string;
  /** The other managed roles. Each that exists gets the same grants. */
  readonly otherMetaReaders?: readonly string[];
  /**
   * Schema the migration role may create in.
   *
   * When this run creates that role, the runner grants `USAGE` and `CREATE`
   * on this schema before `SET ROLE`. The default is `public`.
   */
  readonly schema?: string;
  /** Milliseconds to wait after each committed backfill batch. */
  readonly backfillPauseMs?: number;
  /** `statement_timeout` for one backfill batch. Falls back to {@link ApplyRequest.statementTimeoutMs}. */
  readonly backfillStatementTimeoutMs?: number;
  /** One line after each committed backfill batch. */
  readonly onProgress?: (line: string) => void;
  /** Runs after each committed backfill batch, before the pause. */
  readonly afterBatch?: (batch: BackfillBatch) => void | Promise<void>;
  /**
   * Migrations directory to lint before any DDL.
   *
   * Only a migration with a step missing from `okm_history` is checked.
   * `push` omits this: its steps are not files.
   */
  readonly lintDirectory?: string;
  /**
   * The tenancy to record in `okm_meta` when the run finishes, for `okm pull`.
   *
   * Set only when the schema is the one the head snapshot was made from.
   */
  readonly tenancy?: TenancyRecord;
  /**
   * The other configured targets, which apply does not read.
   *
   * Named in the OKM1548 refusal as `not read`, because a sibling may have run there.
   */
  readonly otherTargets?: readonly string[];
  /**
   * Head snapshot.
   *
   * Set by `okm migrate apply` and `provision()`. An empty target installs
   * this catalog instead of replaying files. `only` refuses a target that
   * is not empty (OKM1851) and does not fall through to replay.
   */
  readonly snapshot?: {
    readonly catalog: Catalog;
    readonly migrationId: string;
    readonly catalogHash: string;
    readonly reference: readonly ReferenceTable[];
    readonly only?: boolean;
  };
  /**
   * Catalog hash `okm_meta` must record when this run finishes.
   *
   * When the plan (or pending units) leave the database matching the schema
   * but `okm_meta` still holds an older hash — for example an external table
   * gained a column and the dependent exported a new snapshot — the runner
   * re-stamps `okm_meta` and `okm_history` under a fresh id. File apply only
   * enables that path when `defineConfig({ external })` is set; a foreign or
   * legacy hash without external snapshots is left for connect or the pre-D208
   * restamp.
   */
  readonly headHash?: string;
  /** When true, an empty apply may re-stamp `okm_meta` to {@link headHash}. */
  readonly restampHead?: boolean;
  /**
   * Stops a committed step at one crash boundary.
   *
   * Tests use this. A stop does not write `failed`. The next apply resumes.
   */
  readonly failAt?: StepBoundary;
};

/** Migrations that ran at least one step in this invocation. */
export type ApplyReport = {
  readonly target: string;
  readonly applied: readonly string[];
  /** Migrations whose stored hash moved from the pre-D208 hash to the startup hash. */
  readonly restamped?: readonly string[];
  /** Set when the runner issued `SET ROLE` at session start. */
  readonly setRole?: string;
  /** Data-loss objects applied with `--allow-data-loss`. Printed as `dropped <label>`. */
  readonly dropped?: readonly string[];
  /** Partitions `retain` removed from this target, whose steps were recorded and not run. */
  readonly retired?: readonly string[];
  /** Present when a step had to wait for a lock. */
  readonly lock?: { readonly attempts: number; readonly waitedMs: number };
};

/** `lock_timeout` for one attempt when neither a flag nor `timeouts.lock` names one. */
export const DEFAULT_LOCK_MS = 1_000;
/** `statement_timeout` apply sets when neither a flag nor `timeouts.statement` names one. */
export const DEFAULT_STATEMENT_MS = 30_000;

/**
 * The statements that create the four ledger tables in one schema.
 *
 * @param schema - Catalog schema
 */
function ledgerDdl(schema: string): readonly string[] {
  const ledger = ledgerTables(schema);
  return [
    `create table if not exists ${ledger.meta} (
  id text primary key,
  catalog_hash text not null,
  migration_id text not null
)`,
    `create table if not exists ${ledger.history} (
  migration_id text not null,
  step_index integer not null,
  class text not null,
  catalog_hash text not null,
  applied_at timestamptz not null default now(),
  primary key (migration_id, step_index)
)`,
    `create table if not exists ${ledger.backfill} (
  migration_id text not null,
  step_index integer not null,
  last_key text,
  rows_touched bigint not null default 0,
  batches integer not null default 0,
  state text not null,
  updated_at timestamptz not null default now(),
  primary key (migration_id, step_index)
)`,
    `create table if not exists ${ledger.steps} (
  migration_id text not null,
  step_index integer not null,
  kind text not null,
  sql_hash text not null,
  state text not null,
  attempt integer not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  runner text,
  error_code text,
  error_text text,
  primary key (migration_id, step_index),
  constraint okm_steps_state check (state in ('started', 'failed', 'retry'))
)`,
  ];
}

/**
 * Creates `okm_meta`, `okm_history`, `okm_backfill`, and `okm_steps` when they are absent.
 *
 * @param execute - Runs one statement on the apply or check connection
 * @param schema - Schema that holds the ledger
 */
export async function ensureMigrationTables(
  execute: (sql: string) => Promise<unknown>,
  schema: string,
): Promise<void> {
  for (const statement of ledgerDdl(schema)) await execute(statement);
}

/**
 * Groups pending steps into the transactions apply will run.
 *
 * A step Postgres cannot run inside a transaction is its own unit even when
 * the plan marked it transactional.
 *
 * @param migration - One file
 * @param done - Keys `${migrationId}:${stepIndex}` already in history
 * @returns Units in apply order
 */
export function applyUnits(
  migration: StoredMigration,
  done: ReadonlySet<string>,
): readonly ApplyUnit[] {
  const migrationSteps = migration.steps.map((step, index) => ({ index, step }));
  const pending = migrationSteps.filter(
    (item) => !done.has(`${migration.id}:${String(item.index)}`),
  );
  const units: ApplyUnit[] = [];
  let batch: IndexedStep[] = [];
  const tables = migration.tables === undefined ? {} : { tables: migration.tables };
  const flush = (): void => {
    if (batch.length === 0) return;
    const last = batch.at(-1);
    units.push({
      migrationId: migration.id,
      catalogHash: migration.catalogHash,
      ...tables,
      finishes: last !== undefined && last.index === migration.steps.length - 1,
      transactional: true,
      steps: batch,
      migrationSteps,
    });
    batch = [];
  };
  for (const item of pending) {
    if (
      item.step.backfill === undefined &&
      item.step.transactional &&
      !statementOutsideTransaction(item.step.sql)
    ) {
      batch.push(item);
      continue;
    }
    flush();
    units.push({
      migrationId: migration.id,
      catalogHash: migration.catalogHash,
      ...tables,
      finishes: item.index === migration.steps.length - 1,
      transactional: false,
      steps: [item],
      migrationSteps,
    });
  }
  flush();
  return units;
}

/**
 * Applies pending migrations on one target.
 *
 * The connection is reserved for the whole run so the advisory lock stays
 * session-scoped. Lock timeout retries that step, including `NOT VALID`,
 * `VALIDATE CONSTRAINT`, `SET NOT NULL`, `ADD CONSTRAINT … USING INDEX`, and
 * a concurrent index create or drop. A committed step writes `okm_steps`
 * before its statement and deletes that row in the same transaction as its
 * history row. The next apply probes. When cleanup of an INVALID index
 * fails, the error names the index and `DROP INDEX CONCURRENTLY`. Any other
 * failure stops at that step. A ledger name that already belongs to another
 * table is OKM1899 before any of that.
 *
 * @param request - Target, flags, and the migrations to consider
 * @returns The target and the migration ids that ran
 */
export async function applyTarget(request: ApplyRequest): Promise<ApplyReport> {
  assertDirectConnection(request.url, request.allowPooler === true);
  const url = driverUrl(request.url, APPLY_APPLICATION);
  const pool = open({
    url,
    max: 1,
    ...(request.searchPath !== undefined ? { searchPath: request.searchPath } : {}),
  });
  if (pool.reserve === undefined) {
    await pool.close();
    throw new OkmError("invalid", "The driver cannot reserve a connection.", {
      fix: { summary: "Apply needs a driver with interactive transactions." },
    });
  }
  const reserved = await pool.reserve();
  const connection = reserved;
  let locked = false;
  let direct: DirectSession | undefined;
  let poolerDetail: string | undefined;
  try {
    if (request.roles !== undefined) await assertRoleHealth(connection, request.roles, []);
    await assertStandardStrings(connection);
    await lockDatabase(driverLock(connection));
    locked = true;
    request.onLocked?.();
    // A `noinherit` login reads what the migration role owns only as that role.
    const retired = await asLedgerReader(
      (sql) => connection.execute(sql),
      request.migrationRole,
      async () => {
        const skip = await retiredSteps(
          retiredRun(connection),
          requestNamespaces(request),
          request.migrations,
        );
        await refuseMarkGap(connection, request);
        await refuseAppliedHistory(connection, request);
        await refuseEmptyRequired(connection, request);
        await refuseHeavySteps(connection, request, skip);
        await refuseGeneratedApply(connection, request, skip);
        await refuseStoredRows(connection, request, skip);
        if (request.lintDirectory !== undefined) {
          await refusePendingLint(
            connection,
            request.lintDirectory,
            request.migrations,
            concreteSchema(request),
            request.target,
            request.otherTargets ?? [],
          );
        }
        return skip;
      },
    );
    const session: { setRole?: string } = {};
    await prepareMigrationRole(connection, request, session);
    await assertExtensionsAvailable(connection, request.migrations);
    await assertUuidV7Available(connection, request.migrations);
    await assertVirtualAvailable(connection, request.migrations);
    await assertTemporalKeysAvailable(connection, request.migrations);
    await assertLedgerTables(connection, concreteSchema(request));
    await assertNoForeignLedger(connection, request);
    const state =
      request.snapshot === undefined
        ? undefined
        : await targetState(connection, concreteSchema(request));
    await assertPendingExtensions(connection, request, state?.kind);
    await enterCatalogSchema(connection, request.schema ?? "public");
    if (request.snapshot !== undefined && state !== undefined) {
      if (state.kind === "empty") {
        return await provisionEmpty(connection, request, session);
      }
      if (state.kind === "interrupted") throw interruptedProvision(request.target, state.object);
      if (state.kind === "occupied" || request.snapshot.only === true) {
        throw notEmpty(request.target, state.kind === "occupied" ? state.object : "okm_meta");
      }
    }
    await ensureMigrationTables((sql) => connection.execute(sql), concreteSchema(request));
    const restamped = await restampLegacy(connection, request);
    const history = await readHistory(connection, concreteSchema(request));
    const done = expandProvisioned(request.migrations, history.done, history.ids);
    const units = request.migrations.flatMap((migration) => applyUnits(migration, done));
    const armed = await armDirect(connection, request, url, units);
    direct = armed.direct;
    poolerDetail = armed.detail;
    const report = await runTarget(
      connection,
      {
        policy: request,
        units,
        lockWaitMs: request.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
        lockTimeoutMs: request.lockTimeoutMs ?? DEFAULT_LOCK_MS,
        ...directFields(direct, request, poolerDetail),
        statementTimeoutMs: request.statementTimeoutMs ?? DEFAULT_STATEMENT_MS,
        backfillStatementTimeoutMs:
          request.backfillStatementTimeoutMs ?? request.statementTimeoutMs ?? DEFAULT_STATEMENT_MS,
        ...(request.backfillPauseMs !== undefined
          ? { backfillPauseMs: request.backfillPauseMs }
          : {}),
        ...(request.migrationRole !== undefined ? { migrationRole: request.migrationRole } : {}),
        schema: concreteSchema(request),
        ...(request.onProgress !== undefined ? { onProgress: request.onProgress } : {}),
        ...(request.afterBatch !== undefined ? { afterBatch: request.afterBatch } : {}),
        ...(request.failAt !== undefined ? { failAt: request.failAt } : {}),
        retired,
      },
      session,
    ).catch(async (error: unknown) => {
      throw await withUnrecorded(connection, request, error);
    });
    // With no step left, role DDL in an applied file still deferred `set role` above.
    if (session.setRole === undefined) {
      await prepareMigrationRole(connection, { ...request, migrations: [] }, session);
    }
    if (request.snapshot !== undefined) {
      await insertReference(connection, request.snapshot.reference, request);
    }
    const desiredHash = request.headHash;
    const headStamp =
      desiredHash === undefined || request.restampHead !== true
        ? []
        : await restampHeadHash(
            connection,
            request,
            nextSequenceId("restamp", history.ids),
            desiredHash,
            concreteSchema(request),
          );
    await syncSessionKeys(connection, concreteSchema(request), request.sessionKeys);
    await recordTenancy(connection, concreteSchema(request), request.tenancy);
    await grantMetaReaders(
      connection,
      request.appRole,
      request.otherMetaReaders,
      session,
      concreteSchema(request),
    );
    const stamped = [...restamped, ...headStamp];
    return stamped.length === 0 ? report : { ...report, restamped: stamped };
  } finally {
    if (locked) {
      await finishQuiet(() => unlockDatabase(driverLock(connection)));
    }
    const clean = direct === undefined ? true : await direct.end();
    if (clean) await finishQuiet(() => connection.release());
    await finishQuiet(() => pool.close());
  }
}

/**
 * Applies the migrations in the project to the selected target.
 *
 * Pending migrations are linted after `okm_history` is read and before any
 * DDL. A migration the target already applied is left as it ran.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - `--target`, protection, pooler, and timeouts
 * @param write - Receives each backfill progress line, including the newline
 * @returns Text for stdout, including the target name
 */
export async function applyProject(
  project: string | ProjectContext,
  flags: InvokeFlags,
  write?: (text: string) => void,
): Promise<string> {
  return (await applyProjectResult(project, flags, write)).text;
}

/**
 * Applies pending migrations and returns the report plus CLI text (D298).
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - Target, protection, pooler, and timeouts
 * @param write - Optional progress sink (each line already ends with `\n` when used from the CLI)
 * @returns Target name, applied migration ids, and stdout text
 */
export async function applyProjectResult(
  project: string | ProjectContext,
  flags: InvokeFlags,
  write?: (text: string) => void,
): Promise<{ readonly report: ApplyReport; readonly text: string }> {
  const result = await runApply(project, flags, write);
  if (result.kind === "empty") {
    return {
      report: { target: result.target, applied: [] },
      text: `target ${result.target}\nnothing to apply\n`,
    };
  }
  const summary = formatApplyText(result.report);
  const text =
    write !== undefined || result.progress.length === 0
      ? summary
      : `${result.progress.join("\n")}\n${summary}`;
  return { report: result.report, text };
}

/**
 * Applies pending migrations to one URL (D366).
 *
 * The same path as `okm migrate apply`: snapshot on an empty database,
 * history replay otherwise, advisory lock, fill, blocking, and pooler checks.
 * A store fingerprint still needs a terminal.
 *
 * @param project - Project directory or context
 * @param direct - Name, URL, and the optional protected flag
 * @param flags - Protection, pooler, and timeouts. `target` is ignored
 * @param write - Optional progress sink
 * @returns The report and the CLI text
 */
export async function applyDirect(
  project: string | ProjectContext,
  direct: { readonly name: string; readonly url: string; readonly protected?: boolean },
  flags: InvokeFlags,
  write?: (text: string) => void,
): Promise<{ readonly report: ApplyReport; readonly text: string }> {
  guardStoredDriverUrl(direct.url);
  const flag = (direct as { readonly protected?: unknown }).protected;
  if (flag !== undefined && typeof flag !== "boolean") {
    refuseValue(
      "apply()",
      "the option `protected`",
      flag,
      "Pass true or false. A protected target refuses contract and push work.",
    );
  }
  const target = {
    name: direct.name,
    url: direct.url,
    protected: flag === true,
    ...(flag === true ? { protection: "project" as const } : {}),
  };
  if (target.protected) assertStoreTerminal(target, "contract");
  const result = await runResolved(project, target, flags, write);
  if (result.kind === "empty") {
    return {
      report: { target: result.target, applied: [] },
      text: `target ${result.target}\nnothing to apply\n`,
    };
  }
  const summary = formatApplyText(result.report);
  const text =
    write !== undefined || result.progress.length === 0
      ? summary
      : `${result.progress.join("\n")}\n${summary}`;
  return { report: result.report, text };
}

type ResolvedTarget = {
  readonly name: string;
  readonly url: string;
  readonly protected: boolean;
  readonly protection?: ProtectionMatch;
};

async function runApply(
  project: string | ProjectContext,
  flags: InvokeFlags,
  write?: (text: string) => void,
): Promise<
  | { readonly kind: "empty"; readonly target: string }
  | {
      readonly kind: "ran";
      readonly report: ApplyReport;
      readonly progress: readonly string[];
    }
> {
  const config = await loadConfig(project);
  const target = selectTarget(config, flags.target);
  assertStoreTerminal(target, "contract");
  return runResolved(project, target, flags, write);
}

async function runResolved(
  project: string | ProjectContext,
  target: ResolvedTarget,
  flags: InvokeFlags,
  write?: (text: string) => void,
): Promise<
  | { readonly kind: "empty"; readonly target: string }
  | {
      readonly kind: "ran";
      readonly report: ApplyReport;
      readonly progress: readonly string[];
    }
> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const directory = joinMigrations(cwd, config.migrations);
  const migrations = loadMigrations(directory);
  const head = loadHeadSnapshot(directory);
  if (migrations.length === 0 || head === undefined) return { kind: "empty", target: target.name };
  const built = await loadBuiltSchema(cwd, config).catch((error: unknown) => {
    if (error instanceof OkmError && error.message.endsWith("must export a schema()."))
      return undefined;
    throw error;
  });
  if (built !== undefined) {
    assertSnapshots(cwd, config, built.catalog);
    const features = featuresUsed(built.catalog);
    assertSupported(features, POSTGRES_FEATURES, "postgres");
    // `uuidv7()` raises the described floor to 18. Apply still reports
    // OKM1812 for a missing function, and a hand-installed `uuidv7()` is
    // accepted. The major gate would report OKM1802 before either of those.
    if (!features.includes("type.uuidv7")) await assertSchemaMajor(target.url, built);
  }
  const progress: string[] = [];
  const externalConfigured = (config.external ?? []).length > 0;
  const report = await applyTarget({
    url: target.url,
    target: target.name,
    protected: target.protected,
    ...(target.protection !== undefined ? { protection: target.protection } : {}),
    allowProtected: flags.allowProtected,
    allowPooler: flags.allowPooler || config.allowPooler === true,
    allowBlocking: flags.allowBlocking === true,
    ...(flags.lockTimeoutMs !== undefined
      ? { lockTimeoutMs: flags.lockTimeoutMs }
      : config.timeouts?.lock !== undefined
        ? { lockTimeoutMs: configDuration(config.timeouts.lock, "timeouts.lock") }
        : {}),
    ...(flags.statementTimeoutMs !== undefined
      ? { statementTimeoutMs: flags.statementTimeoutMs }
      : config.timeouts?.statement !== undefined
        ? { statementTimeoutMs: configDuration(config.timeouts.statement, "timeouts.statement") }
        : {}),
    ...(flags.lockWaitMs !== undefined ? { lockWaitMs: flags.lockWaitMs } : {}),
    ...backfillTiming(config.backfill),
    migrations,
    directoryComplete: true,
    snapshot: {
      catalog: head.catalog,
      migrationId: head.id,
      catalogHash: head.catalogHash,
      reference: built === undefined ? [] : readReference(built.tables, built.casing, head.catalog),
    },
    ...(built !== undefined ? { headHash: startupHash(built.catalog) } : {}),
    ...tenancyField(built, config, head.catalogHash),
    ...(built?.session?.keys !== undefined ? { sessionKeys: built.session.keys() } : {}),
    ...(externalConfigured ? { restampHead: true } : {}),
    ...(config.roles !== undefined
      ? {
          migrationRole: config.roles.migration.name,
          appRole: config.roles.app.name,
          otherMetaReaders: otherMetaReaders(config.roles) ?? [],
          roles: config.roles,
        }
      : {}),
    ...catalogSchema(config.namespace),
    lintDirectory: directory,
    otherTargets: listTargets(config)
      .map((item) => item.name)
      .filter((name) => name !== target.name),
    onProgress: (line) => {
      if (write !== undefined) write(`${line}\n`);
      else progress.push(line);
    },
  });
  if (built !== undefined) {
    const { ensurePartitionWindow } = await (partitionMaintainModule ??=
      import("./partition-maintain.js"));
    await ensurePartitionWindow({
      url: target.url,
      catalog: built.catalog,
      schema: config.namespace ?? "public",
      lockTimeoutMs: flags.lockTimeoutMs ?? DEFAULT_LOCK_MS,
      lockWaitMs: flags.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
      ...(config.roles !== undefined ? { migrationRole: config.roles.migration.name } : {}),
    });
  }
  return { kind: "ran", report, progress };
}

/**
 * Prototype sync. Blocked on a protected target.
 *
 * Plans from the live catalog on the target (not the last migration file),
 * applies under a fresh `push-<n>` id from `okm_history`, and re-stamps
 * `okm_meta` when the schema hash moved with no DDL (B-29, B-21).
 *
 * A comment on that live catalog is removed only when the previous migration
 * snapshot recorded it (D345). A comment OKM did not write stays.
 *
 * Declared `reference` rows are inserted when their key is missing, by the
 * function apply uses, with or without a plan to run. The keys of a signed
 * session are written the same way, so changing only the key list and pushing
 * works.
 *
 * With a migration role, push assumes it before it creates the schema and the
 * ledger, as apply does.
 *
 * `--dry-run` plans the same way, runs the same refusals that need no write,
 * and stops. It creates no schema or ledger table and re-stamps nothing.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - Target and protection flags
 * @returns Text for stdout
 */
export async function pushProject(
  project: string | ProjectContext,
  flags: InvokeFlags,
): Promise<string> {
  return (await pushProjectResult(project, flags)).text;
}

/**
 * Runs {@link pushProject} and returns the report next to the CLI text.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - Target, protection, and `--dry-run`
 * @returns The report (`planned` and `applied` migration ids) and stdout text
 */
export async function pushProjectResult(
  project: string | ProjectContext,
  flags: InvokeFlags,
): Promise<{ readonly report: PushReport; readonly text: string }> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const target = selectTarget(config, flags.target);
  assertTargetPolicy(target, "push", flags.allowProtected);
  const head = await projectHead(project);
  assertSnapshots(cwd, config, head.catalog);
  const catalogHash = startupHash(head.catalog);
  const report = await pushTarget({
    url: target.url,
    target: target.name,
    protected: target.protected,
    typedViews: typedViews(head.built),
    protection: target.protection,
    allowProtected: flags.allowProtected,
    allowPooler: flags.allowPooler || config.allowPooler === true,
    allowBlocking: flags.allowBlocking === true,
    ...backfillTiming(config.backfill),
    after: head.catalog,
    reference: head.reference,
    commentAuthority: head.previous,
    renames: head.renames,
    tenancy: head.tenancy,
    headSnapshot: (hash) => snapshotByHash(joinMigrations(cwd, config.migrations), hash),
    allowTableMove: flags.allowTableMove === true,
    ...(head.sessionKeys !== undefined ? { sessionKeys: head.sessionKeys } : {}),
    catalogHash,
    ...(config.roles !== undefined
      ? {
          migrationRole: config.roles.migration.name,
          appRole: config.roles.app.name,
          otherMetaReaders: otherMetaReaders(config.roles) ?? [],
          roles: config.roles,
        }
      : {}),
    ...catalogSchema(config.namespace),
    ...batchSizeField(config.backfill?.batchSize),
    unpulled: readUnpulled(cwd),
    allowDataLoss: flags.allowDataLoss === true,
    dryRun: flags.dryRun === true,
  });
  return { report, text: formatPushText(report) };
}

function formatPushText(report: PushReport): string {
  const notes = (report.notes ?? []).map((note) => `${note}\n`).join("");
  if (report.preview !== undefined) {
    return `target ${report.target}\nwould apply ${report.planned.join(" ")}\n\n${report.preview}${notes}`;
  }
  if (report.applied.length === 0 && (report.restamped ?? []).length === 0) {
    return `target ${report.target}\nno changes\n${notes}`;
  }
  return `${formatApplyText(report)}${notes}`;
}

const PUSH_RLS_FIX =
  "okm push does not weaken row-level security. Run okm generate, review the migration, then okm migrate apply it with `-- okm-allow OKM1550: <reason>` on the step.";

type PushRequest = {
  readonly url: string;
  readonly target: string;
  readonly protected: boolean;
  readonly protection?: ProtectionMatch;
  readonly allowProtected?: boolean;
  readonly allowPooler?: boolean;
  readonly allowBlocking?: boolean;
  readonly after: Catalog;
  /** {@link typedViews} of the schema `after` comes from. */
  readonly typedViews: ReadonlySet<string>;
  /** Rows the schema declares with `reference`. */
  readonly reference: readonly ReferenceTable[];
  /** Previous migration snapshot. A comment it did not record is unmanaged. */
  readonly commentAuthority: Catalog;
  readonly renames: readonly DeclaredRename[];
  readonly catalogHash: string;
  readonly migrationRole?: string;
  readonly appRole?: string;
  readonly otherMetaReaders?: readonly string[];
  readonly roles?: import("../../dialects/pg/role/index.js").RolesInput;
  readonly schema?: string;
  readonly searchPath?: string;
  readonly backfillPauseMs?: number;
  readonly backfillStatementTimeoutMs?: number;
  readonly batchSize?: number;
  readonly unpulled: readonly UnpulledObject[];
  /** When true, a drop of a populated column or table is applied. */
  readonly allowDataLoss?: boolean;
  /** When true, nothing is written: no schema, ledger table, step, or re-stamp. */
  readonly dryRun?: boolean;
  /** The tenancy to record in `okm_meta` when the push succeeds, for `okm pull`. */
  readonly tenancy?: TenancyRecord;
  /** The snapshot with the ledger's head hash, for a ledger with no record of its tables. */
  readonly headSnapshot: (catalogHash: string) => Catalog | undefined;
  /** When true, a table nothing shows okm declared is moved. */
  readonly allowTableMove?: boolean;
  /** Keys of a signed session, as on {@link ApplyRequest}. Unset for a schema that is not signed. */
  readonly sessionKeys?: readonly SessionKeyRow[];
};

/**
 * What a push planned and what it applied.
 *
 * `planned` is the migration id the plan would run, or none for an empty plan.
 * `preview` is the plan text of a dry run that has steps, and is never set on a real run.
 */
type PushReport = ApplyReport & {
  readonly planned: readonly string[];
  readonly preview?: string;
  readonly notes?: readonly string[];
};

/**
 * Plans from the connected catalog and applies or re-stamps under one lock.
 *
 * A ledger name that already belongs to another table is OKM1899 before any step.
 *
 * @param request - Target, schema catalog, and push options
 * @returns Apply report for {@link formatApplyText}
 */
async function pushTarget(request: PushRequest): Promise<PushReport> {
  assertDirectConnection(request.url, request.allowPooler === true);
  const url = driverUrl(request.url, APPLY_APPLICATION);
  const pool = open({
    url,
    max: 1,
    ...(request.searchPath !== undefined ? { searchPath: request.searchPath } : {}),
  });
  if (pool.reserve === undefined) {
    await pool.close();
    throw new OkmError("invalid", "The driver cannot reserve a connection.", {
      fix: { summary: "Push needs a driver with interactive transactions." },
    });
  }
  const connection = await pool.reserve();
  let locked = false;
  let direct: DirectSession | undefined;
  let poolerDetail: string | undefined;
  try {
    await assertStandardStrings(connection);
    await lockDatabase(driverLock(connection));
    locked = true;
    const session: { setRole?: string } = {};
    const schema = request.schema ?? "public";
    const dryRun = request.dryRun === true;
    await assertInstalledExtensions(
      connection,
      declaredExtensionState(request.after),
      request.migrationRole,
    );
    if (dryRun) {
      // A ledger the role cannot write is read as the login, which may own it.
      const ledger = concreteSchema(request);
      if (await assertLedgerOwner(connection, ledger, request.migrationRole, true)) {
        await readAsRole(connection, request.migrationRole, session);
      }
      if (schema !== "public") await connection.execute(`set search_path to ${quoteIdent(schema)}`);
    } else {
      // The same order as apply: the migration role creates the schema and owns the ledger.
      await prepareMigrationRole(connection, { ...request, migrations: [] }, session);
      await createSchemaForRole(connection, schema, session.setRole);
      await enterCatalogSchema(connection, schema);
    }
    const extensionPath = extensionSchemaPath(request.after, schema);
    if (extensionPath !== undefined) {
      await connection.execute(`set search_path to ${extensionPath}`);
    }
    await assertLedgerTables(connection, concreteSchema(request));
    if (!dryRun) {
      await assertLedgerOwner(connection, concreteSchema(request), request.migrationRole);
      await ensureMigrationTables((sql) => connection.execute(sql), concreteSchema(request));
    }
    const history = await readHistory(connection, concreteSchema(request), dryRun);
    const pushId = nextSequenceId("push", history.ids);
    const searchPath = extensionPath ?? (schema !== "public" ? quoteIdent(schema) : undefined);
    const sql = postgres(url, {
      max: 1,
      connect_timeout: 5,
      idle_timeout: 1,
      onnotice: () => {},
      ...(searchPath !== undefined ? { connection: { search_path: searchPath } } : {}),
    });
    let planSteps: readonly PlanStep[] = [];
    let preview = "";
    // The lines of the plan that carry no code: what it cannot know. A dry run has them already.
    let notes: readonly string[] = [];
    let losses: readonly DataLossObject[] = [];
    // Tables of a declared name in another schema, which the plan does not see.
    let namesakes: readonly string[] = [];
    try {
      const runner = catalogQuery(sql);
      if (schema !== "public" && !dryRun) {
        await sql.unsafe(createSchemaIfMissing(schema));
      }
      if (searchPath !== undefined) await sql.unsafe(`set search_path to ${searchPath}`);
      // The scratch work needs a role that may create a schema. The reads after it need the
      // migration role, which owns the ledger and the tables.
      const sealed = await asScratchRole(sql, request, session.setRole, () =>
        sealAuthored(runner, request.after, schema, request.typedViews),
      );
      const unpulled = unpulledKeys(request.unpulled);
      const found = withDeclaredRoutines(
        await introspectNamespaces(
          runner,
          schema,
          schema,
          {
            ...liveIntrospectOptions(request.roles, sealed),
            ...(unpulled.size > 0 ? { omit: unpulled } : {}),
            refuseReserved: true,
            unfinishedIndexes: true,
          },
          outsideSchemas(sealed, schema),
        ),
        sealed,
      );
      const namesakeFree = omitNamesakes(
        found,
        sealed,
        await readDeclaredTables(
          (text) => sql.unsafe(text),
          concreteSchema(request),
          request.headSnapshot,
        ),
        request.renames,
      );
      if (request.allowTableMove !== true) refuseUnprovenMoves(namesakeFree.unproven);
      namesakes = namesakeFree.left;
      const readRows: RetiredRun = (text) => sql.unsafe(text);
      const retired = await readRetired(readRows, catalogNamespaces(sealed, schema));
      const { live: read, author } = omitRetired(
        await sealStoredChecks(runner, namesakeFree.live),
        sealed,
        retired,
      );
      const { live } = omitUndeclaredFunctions(read, author, request.commentAuthority, schema);
      const livePartitions = await readLivePartitions(runner, catalogNamespaces(sealed, schema));
      const { rest: invalid, unfinished } = splitUnfinished(
        await invalidIndexReport(runner, catalogNamespaces(sealed, schema)),
        author,
        livePartitions,
        (table) => tableSchema(author, table, schema),
      );
      // A migration that stopped finishes its own index, and its next step needs the names it made.
      if (unfinished.indexes.length > 0 && buildsInMigration(unfinished)) {
        const { lines, fix } = unfinishedRepair(unfinished);
        throw new OkmError("OKM1520", lines.join("\n"), { fix: { summary: fix } });
      }
      if (invalid.indexes.length > 0) {
        const { lines, fix } = invalidIndexRepair(invalid, "push");
        throw new OkmError("OKM1520", lines.join("\n"), { fix: { summary: fix } });
      }
      const heldForeignKeys = await readHeldForeignKeys(runner, catalogNamespaces(sealed, schema));
      const input = {
        heldForeignKeys,
        livePartitions,
        before: await withLiveUses(
          runner,
          unmanagedComments(live, author, request.commentAuthority).catalog,
          [...new Set([schema, ...catalogNamespaces(live, schema)])],
        ),
        after: author,
        renames: request.renames,
        name: pushId,
        schema: concreteSchema(request),
        placed: true as const,
        ...(request.batchSize !== undefined ? { batchSize: request.batchSize } : {}),
      };
      let plan = planStatements(input);
      if (plan.steps.length > 0) {
        const version = await sql<
          { v: string }[]
        >`select current_setting('server_version_num') as v`;
        const postgres = Math.floor(Number(version[0]?.v ?? "0") / 10_000);
        if (postgres >= 17) plan = planStatements({ ...input, postgres });
      }
      const weakened = lintPlan(plan, live, author).filter((item) => item.code === "OKM1550");
      if (weakened.length > 0) throw lintRefusal(weakened, PUSH_RLS_FIX);
      refuseUnpulledDrops(unpulledDropLabels(plan.steps, live, request.unpulled, schema));
      planSteps = plan.steps;
      if (dryRun) preview = formatPlan(plan);
      notes = [
        ...namesakes.map(namesakeNotice),
        ...unrecordedNotes(await readUnrecorded(readRows, sealed, schema, retired)),
        ...(plan.warnings ?? []).flatMap((item) => (item.code === undefined ? [item.summary] : [])),
      ];
      losses = dataLossObjects(plan.steps, live, schema);
    } finally {
      await finishQuiet(() => sql.end({ timeout: 5 }));
    }
    if (planSteps.length === 0) {
      if (dryRun) return { target: request.target, applied: [], planned: [], notes };
      await insertReference(connection, request.reference, request);
      await recordTenancy(connection, schema, request.tenancy);
      await writeDeclaredTables(
        (sql, params) => connection.execute(sql, [...params]),
        ledgerTables(concreteSchema(request)).meta,
        declaredTablesOf(request.after),
      );
      const stamped = await restampHeadHash(
        connection,
        request,
        pushId,
        request.catalogHash,
        concreteSchema(request),
      );
      await syncPushKeys(connection, request, session);
      await grantMetaReaders(
        connection,
        request.appRole,
        request.otherMetaReaders,
        session,
        concreteSchema(request),
      );
      if (stamped.length === 0) {
        return { target: request.target, applied: [], planned: [], notes };
      }
      return { target: request.target, applied: [], planned: [], restamped: stamped, notes };
    }
    const migration: StoredMigration = {
      id: pushId,
      catalogHash: request.catalogHash,
      tables: declaredTablesOf(request.after),
      steps: planSteps,
    };
    const units = applyUnits(migration, new Set());
    if (dryRun) {
      await refuseBlocking(
        (text, params) => connection.execute(text, params),
        schema,
        weightedSteps(units),
        request.allowBlocking === true,
      );
      if (request.allowDataLoss !== true) await assertNoDataLoss(connection, schema, losses);
      return { target: request.target, applied: [], planned: [pushId], preview, notes };
    }
    await prepareMigrationRole(
      connection,
      {
        url: request.url,
        target: request.target,
        protected: request.protected,
        migrations: [migration],
        ...(request.migrationRole !== undefined ? { migrationRole: request.migrationRole } : {}),
        schema: concreteSchema(request),
      },
      session,
    );
    await assertExtensionsAvailable(connection, [migration]);
    await assertUuidV7Available(connection, [migration]);
    await assertVirtualAvailable(connection, [migration]);
    await assertTemporalKeysAvailable(connection, [migration]);
    const armed = await armDirect(connection, request, url, units);
    direct = armed.direct;
    poolerDetail = armed.detail;
    await refuseBlocking(
      (text, params) => connection.execute(text, params),
      schema,
      weightedSteps(units),
      request.allowBlocking === true,
    );
    const report = await runTarget(
      connection,
      {
        policy: {
          target: request.target,
          protected: request.protected,
          allowProtected: request.allowProtected === true,
          allowBlocking: request.allowBlocking === true,
          ...(request.protection !== undefined ? { protection: request.protection } : {}),
        },
        command: "push",
        units,
        lockWaitMs: DEFAULT_LOCK_WAIT_MS,
        lockTimeoutMs: DEFAULT_LOCK_MS,
        statementTimeoutMs: DEFAULT_STATEMENT_MS,
        ...directFields(direct, request, poolerDetail),
        backfillStatementTimeoutMs: request.backfillStatementTimeoutMs ?? DEFAULT_STATEMENT_MS,
        ...(request.backfillPauseMs !== undefined
          ? { backfillPauseMs: request.backfillPauseMs }
          : {}),
        ...(request.migrationRole !== undefined ? { migrationRole: request.migrationRole } : {}),
        schema: concreteSchema(request),
        ...(request.allowDataLoss !== true && losses.length > 0
          ? {
              beforeStatements: async (held, unit) => {
                await assertNoDataLoss(
                  held,
                  schema,
                  lossesIn(
                    unit.steps.map((item) => item.step),
                    losses,
                  ),
                );
              },
            }
          : {}),
        retired: await retiredSteps(
          retiredRun(connection),
          catalogNamespaces(request.after, schema),
          [migration],
        ),
      },
      session,
    );
    await insertReference(connection, request.reference, request);
    await syncPushKeys(connection, request, session);
    await recordTenancy(connection, schema, request.tenancy);
    await grantMetaReaders(
      connection,
      request.appRole,
      request.otherMetaReaders,
      session,
      concreteSchema(request),
    );
    if (request.allowDataLoss === true && losses.length > 0) {
      return { ...report, planned: [pushId], notes, dropped: losses.map((item) => item.label) };
    }
    return { ...report, planned: [pushId], notes };
  } finally {
    if (locked) {
      await finishQuiet(() => unlockDatabase(driverLock(connection)));
    }
    const clean = direct === undefined ? true : await direct.end();
    if (clean) await finishQuiet(() => connection.release());
    await finishQuiet(() => pool.close());
  }
}

/**
 * Writes the signing keys as the migration role, which owns the key table.
 *
 * A plan that changed roles may have left the session as the login. An unsigned schema sends
 * nothing.
 *
 * @param connection - Locked push connection
 * @param request - The push
 * @param session - Role already assumed
 */
async function syncPushKeys(
  connection: DriverConnection,
  request: PushRequest,
  session: { setRole?: string },
): Promise<void> {
  if (request.sessionKeys === undefined) return;
  // No migrations: the role DDL of this run, if any, is already done.
  await prepareMigrationRole(connection, { ...request, migrations: [] }, session);
  await syncSessionKeys(connection, concreteSchema(request), request.sessionKeys);
}

function tenancyField(
  built: Parameters<typeof headTenancyRecord>[0] | undefined,
  config: Parameters<typeof headTenancyRecord>[1],
  headHash: string,
): { readonly tenancy?: TenancyRecord } {
  const tenancy = built === undefined ? undefined : headTenancyRecord(built, config, headHash);
  return tenancy === undefined ? {} : { tenancy };
}

/** Writes the tenancy row on the locked connection, when the run has a record to write. */
async function recordTenancy(
  connection: DriverConnection,
  schema: string,
  record: TenancyRecord | undefined,
): Promise<void> {
  if (record === undefined) return;
  await writeTenancyRecord((sql, params) => connection.execute(sql, [...params]), schema, record);
}

/**
 * Re-stamps `okm_meta` and appends a history row when the stored hash drifted.
 *
 * @param connection - Locked apply connection
 * @param request - Target policy
 * @param migrationId - Fresh id for the history row
 * @param catalogHash - Hash the schema requires
 * @returns The id when a row was written, otherwise empty
 */
async function restampHeadHash(
  connection: DriverConnection,
  request: {
    readonly target: string;
    readonly protected: boolean;
    readonly protection?: ProtectionMatch;
    readonly allowProtected?: boolean;
  },
  migrationId: string,
  catalogHash: string,
  schema: string,
): Promise<readonly string[]> {
  const ledger = ledgerTables(schema);
  const present = await connection.execute(`select ${ledgerExists(ledger.meta)}`);
  if (!wireTrue(present.rows[0]?.[0])) return [];
  const current = await connection.execute(
    `select catalog_hash from ${ledger.meta} where id = 'head'`,
  );
  const stored = current.rows[0]?.[0];
  if (typeof stored === "string" && stored === catalogHash) return [];
  assertTargetPolicy(
    policySubject({
      name: request.target,
      protected: request.protected,
      ...(request.protection !== undefined ? { protection: request.protection } : {}),
    }),
    "history-repair",
    request.allowProtected === true,
  );
  await connection.execute("begin");
  try {
    await connection.execute(
      `insert into ${ledger.history} (migration_id, step_index, class, catalog_hash) values ($1, 0, 'expand', $2)`,
      [migrationId, catalogHash],
    );
    await connection.execute(headUpsertSql(ledger.meta), [catalogHash, migrationId]);
    await connection.execute("commit");
  } catch (error) {
    await connection.execute("rollback").catch(() => undefined);
    throw error;
  }
  return [migrationId];
}

/**
 * Next `prefix-<n>` id that is not already in history.
 *
 * @param prefix - `push` or `restamp`
 * @param ids - Migration ids already recorded
 * @returns A fresh id
 */
function nextSequenceId(prefix: string, ids: readonly string[]): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  for (const id of ids) {
    const match = pattern.exec(id);
    if (match === null) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return `${prefix}-${String(max + 1)}`;
}

/**
 * Pause and statement timeout `defineConfig({ backfill })` sets for a run.
 *
 * Omitted fields stay unset so the runner uses its built-in defaults.
 *
 * @param backfill - Config block, when the project set one
 * @returns The fields {@link applyTarget} reads
 */
export function backfillTiming(
  backfill:
    | {
        readonly pause?: number | string;
        readonly statementTimeout?: number | string;
      }
    | undefined,
): {
  readonly backfillPauseMs?: number;
  readonly backfillStatementTimeoutMs?: number;
} {
  const pause =
    backfill?.pause === undefined
      ? undefined
      : requireDuration(backfill.pause, "defineConfig({ backfill })", "pause");
  const statement =
    backfill?.statementTimeout === undefined
      ? undefined
      : requireDuration(
          backfill.statementTimeout,
          "defineConfig({ backfill })",
          "statementTimeout",
        );
  return {
    ...(pause !== undefined ? { backfillPauseMs: pause } : {}),
    ...(statement !== undefined ? { backfillStatementTimeoutMs: statement } : {}),
  };
}

/**
 * The stdout `okm migrate apply` and {@link apply} share (D298).
 *
 * @param report - Target and the migrations that ran
 * @returns Text ending in a newline
 */
export function formatApplyText(report: ApplyReport): string {
  const role = report.setRole !== undefined ? `set role ${report.setRole}\n` : "";
  const restamped = (report.restamped ?? []).map((id) => `restamped ${id}\n`).join("");
  if (report.applied.length === 0) {
    return `target ${report.target}\n${role}${restamped}nothing to apply\n`;
  }
  const dropped = (report.dropped ?? []).map((label) => `dropped ${label}\n`).join("");
  const waited =
    report.lock === undefined
      ? ""
      : `waited for a lock: ${counted(report.lock.attempts, "attempt")}, ${span(report.lock.waitedMs)}\n`;
  const retired = (report.retired ?? [])
    .map((name) => `skipped the steps on ${name}: retain removed that partition\n`)
    .join("");
  return `target ${report.target}\n${role}${restamped}${dropped}${report.applied.map((id) => `applied ${id}`).join("\n")}\n${retired}${waited}`;
}

/**
 * Moves a hash written before D208 to the startup hash.
 *
 * A row changes only when its migration is one of these files, already in
 * `okm_history`, and its stored hash is that file's pre-D208 hash. Any other
 * hash is left for the startup check to report as drift. The rewrite is a
 * history repair, so a protected target needs `--allow-protected`.
 *
 * @param connection - Reserved connection holding the advisory lock
 * @param request - Target, protection, and the migrations on disk
 * @returns Migration ids whose rows changed
 */
async function restampLegacy(
  connection: DriverConnection,
  request: ApplyRequest,
): Promise<readonly string[]> {
  const pairs: { id: string; mark: string; legacy: string; startup: string }[] = [];
  for (const migration of request.migrations) {
    if (migration.legacyHash === undefined) continue;
    pairs.push({
      id: migration.id,
      mark: provisionMark(migration.id),
      legacy: migration.legacyHash,
      startup: migration.catalogHash,
    });
  }
  if (pairs.length === 0) return [];
  await connection.execute("begin");
  try {
    const result = await connection.execute(restampSql(concreteSchema(request)), [
      JSON.stringify(pairs),
    ]);
    const restamped = result.rows.flatMap((row) => (typeof row[0] === "string" ? [row[0]] : []));
    if (restamped.length > 0) {
      assertTargetPolicy(
        policySubject({
          name: request.target,
          protected: request.protected,
          ...(request.protection !== undefined ? { protection: request.protection } : {}),
        }),
        "history-repair",
        request.allowProtected === true,
      );
    }
    await connection.execute("commit");
    return restamped;
  } catch (error) {
    await connection.execute("rollback");
    throw error;
  }
}

function restampSql(schema: string): string {
  const ledger = ledgerTables(schema);
  return `with pairs as (
  select * from json_to_recordset($1::json) as p(id text, mark text, legacy text, startup text)
), history as (
  update ${ledger.history} h set catalog_hash = p.startup from pairs p
   where h.migration_id in (p.id, p.mark) and h.catalog_hash = p.legacy
  returning p.id, h.migration_id
), meta as (
  update ${ledger.meta} m set catalog_hash = p.startup from pairs p
   where m.id = 'head' and m.migration_id in (p.id, p.mark) and m.catalog_hash = p.legacy
     and m.migration_id in (select migration_id from history)
  returning m.id
)
select distinct id from history order by id`;
}

function joinMigrations(cwd: string, migrations: string | undefined): string {
  return projectPath(cwd, migrations ?? "migrations");
}

async function backendPid(connection: DriverConnection): Promise<string> {
  const result = await connection.execute("select pg_backend_pid()::text");
  const cell = result.rows[0]?.[0];
  return cell === null || cell === undefined ? "" : String(cell);
}

async function assertStandardStrings(connection: DriverConnection): Promise<void> {
  const result = await connection.execute("show standard_conforming_strings");
  const value = result.rows[0]?.[0];
  if (value === "on") return;
  throw new OkmError(
    "invalid",
    `standard_conforming_strings is ${value === null || value === undefined ? "off" : String(value)}. Apply refuses to run.`,
    { fix: { summary: "Turn standard_conforming_strings on for this database." } },
  );
}

/** What a connection that passed the direct check holds until the run ends. */
export type DirectSession = {
  /** Backend pid of the checked connection. */
  readonly pid: string;
  readonly observer: LockObserver;
  /** Gives the session settings back and closes the observer. `false` when the reset did not verify. */
  readonly end: () => Promise<boolean>;
};

const SESSION_TIMEOUTS =
  "select set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)";

/** A session, when the URL was proven direct, plus the detection that decided it. */
export type DirectAttempt = {
  readonly session?: DirectSession;
  readonly detection: PoolerDetection;
};

/**
 * Proves the URL with eight overlapping clients, then sets the session timeouts.
 *
 * A URL signal or `--allow-pooler` skips the clients. The session form is set
 * only when those clients kept one backend each. `end` puts the original
 * values back and reads them again.
 *
 * @param connection - Reserved connection
 * @param request - Pooler opt-in and the timeouts
 * @param url - Driver URL, for the observer's own connection
 * @returns The session when proven direct, otherwise only the detection
 */
export async function openDirectSession(
  connection: DriverConnection,
  request: {
    readonly url: string;
    readonly allowPooler?: boolean;
    readonly lockTimeoutMs?: number;
    readonly statementTimeoutMs?: number;
  },
  url: string,
): Promise<DirectAttempt> {
  const detection = await resolvePooler(request.url, request.allowPooler === true);
  if (!detection.provenDirect) return { detection };
  const pid = await backendPid(connection);
  const before = (await connection.execute(READ_TIMEOUTS)).rows[0] ?? [];
  const lock = String(request.lockTimeoutMs ?? DEFAULT_LOCK_MS);
  const statement = String(request.statementTimeoutMs ?? DEFAULT_STATEMENT_MS);
  await connection.execute(SESSION_TIMEOUTS, [lock, statement]);
  const observer = lockObserver(() => open({ url, max: 1 }));
  const session: DirectSession = {
    pid,
    observer,
    async end() {
      await finishQuiet(() => observer.close());
      try {
        await connection.execute(SESSION_TIMEOUTS, [String(before[0]), String(before[1])]);
        const after = (await connection.execute(READ_TIMEOUTS)).rows[0] ?? [];
        return after[0] === before[0] && after[1] === before[1];
      } catch {
        return false;
      }
    },
  };
  return { session, detection };
}

/**
 * Session timeouts for a proven-direct connection.
 *
 * @param connection - Reserved connection
 * @param request - Pooler opt-in and the timeouts
 * @param url - Driver URL, for the observer's own connection
 * @returns The session, or `undefined` when the URL is not proven direct
 */
export async function directSession(
  connection: DriverConnection,
  request: {
    readonly url: string;
    readonly allowPooler?: boolean;
    readonly lockTimeoutMs?: number;
    readonly statementTimeoutMs?: number;
  },
  url: string,
): Promise<DirectSession | undefined> {
  return (await openDirectSession(connection, request, url)).session;
}

const READ_TIMEOUTS =
  "select current_setting('lock_timeout'), current_setting('statement_timeout')";

/**
 * Attaches the lock observer on every apply, and the eight-client probe only
 * when a step cannot run inside a transaction.
 *
 * A transactional apply on a direct URL keeps the observer and does not open
 * the eight clients. An empty pid is not proof, so the non-transactional step
 * still refuses when the probe did not prove a direct connection.
 *
 * @param connection - Reserved connection
 * @param request - Pooler opt-in and the timeouts
 * @param url - Driver URL
 * @param units - Steps about to run
 * @returns The session to close, and the refusal detail when a session step is pending
 */
async function armDirect(
  connection: DriverConnection,
  request: {
    readonly url: string;
    readonly allowPooler?: boolean;
    readonly lockTimeoutMs?: number;
    readonly statementTimeoutMs?: number;
  },
  url: string,
  units: readonly { readonly transactional: boolean }[],
): Promise<{ readonly direct?: DirectSession; readonly detail?: string }> {
  const needsDirect = units.some((unit) => !unit.transactional);
  if (needsDirect) {
    const attempt = await openDirectSession(connection, request, url);
    if (attempt.session !== undefined) return { direct: attempt.session };
    return { detail: attempt.detection.detail ?? "the connection is not proven direct" };
  }
  if (request.allowPooler === true) return {};
  return { direct: await watchSession(connection, url) };
}

/**
 * One extra client that names lock holders.
 *
 * The pid is the reserved connection's backend, so a lock timeout can name
 * the holder. It is one idle read. It is not the eight-client proof, and this
 * path runs only when every step is transactional.
 *
 * @param connection - Reserved connection
 * @param url - Driver URL
 * @returns A session the caller closes
 */
async function watchSession(connection: DriverConnection, url: string): Promise<DirectSession> {
  const pid = await backendPid(connection);
  const observer = lockObserver(() => open({ url, max: 1 }));
  return {
    pid,
    observer,
    async end() {
      await finishQuiet(() => observer.close());
      return true;
    },
  };
}

function directFields(
  direct: DirectSession | undefined,
  request: { readonly url: string; readonly allowPooler?: boolean },
  detail?: string,
):
  | { readonly directPid: string; readonly observer: LockObserver }
  | { readonly observer: LockObserver }
  | { readonly observer: LockObserver; readonly poolerReason: string }
  | { readonly poolerReason: string }
  | Record<string, never> {
  if (direct !== undefined && direct.pid.length > 0) {
    return { directPid: direct.pid, observer: direct.observer };
  }
  if (detail === undefined) {
    return direct?.observer !== undefined ? { observer: direct.observer } : {};
  }
  const found = detectPooler({ url: request.url, marker: request.allowPooler === true });
  const poolerReason =
    detail.length > 0 ? detail : (found.detail ?? "the connection is not proven direct");
  return direct?.observer !== undefined
    ? { observer: direct.observer, poolerReason }
    : { poolerReason };
}

export { lockDatabase, lockKey, unlockDatabase };

/**
 * Refuses when a migration that still has a step to run has an error finding.
 *
 * `okm_history` is read first. When that table does not exist, every
 * migration is pending. The throw happens before any DDL or data statement.
 *
 * @param connection - Reserved connection, after the advisory lock
 * @param directory - Migrations directory, walked from the first file
 * @param migrations - Files apply loaded, in apply order
 */
async function refuseEmptyRequired(
  connection: DriverConnection,
  request: ApplyRequest,
): Promise<void> {
  const schema = concreteSchema(request);
  const pending = await pendingMigrationIds(connection, request.migrations, schema);
  const interesting = request.migrations.some(
    (migration) =>
      pending.has(migration.id) && migration.steps.some((step) => step.sql.includes("not null")),
  );
  if (!interesting) return;
  const { unfilledError, unfilledRequired } = await (dataSpliceModule ??=
    import("./data-splice.js"));
  const { hasRows, probeConnection } = await (dataProbeModule ??= import("./data-probe.js"));
  for (const migration of request.migrations) {
    if (!pending.has(migration.id)) continue;
    const gaps = unfilledRequired(migration.steps);
    if (gaps.length === 0) continue;
    const hits = await probeConnection(
      (text, params) => connection.execute(text, params),
      schema,
      gaps.map((gap) =>
        gap.added
          ? { table: gap.table, which: "rows" as const }
          : { table: gap.table, column: gap.column, which: "null" as const },
      ),
    );
    for (const gap of gaps) {
      const count = hits.find(
        (hit) =>
          hit.table === gap.table &&
          hit.which === (gap.added ? "rows" : "null") &&
          hit.column === (gap.added ? undefined : gap.column),
      )?.count;
      if (count !== undefined && hasRows(count)) throw unfilledError(gap.table, gap.column, count);
    }
  }
}

async function refusePendingLint(
  connection: DriverConnection,
  directory: string,
  migrations: readonly StoredMigration[],
  schema: string,
  target: string,
  others: readonly string[],
): Promise<void> {
  const pending = await pendingMigrationIds(connection, migrations, schema);
  const { ids } = await readHistory(connection, schema, true);
  assertNoSiblings(directory, pending, ranOnTarget(target, ids, others));
  const findings = lintMigrationDirectory(directory, pending);
  if (hasError(findings)) throw lintRefusal(findings);
}

/**
 * The ledger ids of the target apply is on, a provision mark counting as the id it names.
 *
 * Apply reads this target only. The other configured targets are `unread`.
 */
function ranOnTarget(
  target: string,
  ids: readonly string[],
  others: readonly string[],
): SiblingRuns {
  return {
    ran: new Map([
      [target, new Set(ids.map((id) => /^(?:provisioned|baselined)@(.+)$/.exec(id)?.[1] ?? id))],
    ]),
    unread: others,
  };
}

/**
 * Refuses a target whose provision mark the files cannot honour.
 *
 * `provisioned@<id>` covers every file up to `<id>`. If another file shares
 * that number, the target never ran the other. If `<id>` is not a file, the
 * mark covers nothing and the apply would replay the first file on a
 * database that already has its objects. Nothing is written.
 *
 * @param connection - Reserved connection, after the advisory lock
 * @param request - The apply request
 * @throws OkmError OKM1548 for a sibling, OKM1951 for a mark whose file is gone
 */
async function refuseMarkGap(connection: DriverConnection, request: ApplyRequest): Promise<void> {
  const schema = concreteSchema(request);
  const { ids } = await readHistory(connection, schema, true);
  const gap = markGap(
    request.migrations.map((migration) => migration.id),
    ids,
  );
  if (gap === undefined) return;
  if (gap.kind === "gone") {
    const pending = await pendingMigrationIds(connection, request.migrations, schema);
    if (!markGapBlocks(gap, pending)) return;
  }
  const text = markGapText(gap);
  throw new OkmError(gap.kind === "gone" ? "OKM1951" : "OKM1548", text.message, {
    fix: { summary: text.fix },
  });
}

async function refuseAppliedHistory(
  connection: DriverConnection,
  request: ApplyRequest,
): Promise<void> {
  if (request.directoryComplete !== true) return;
  const { ids } = await readHistory(connection, concreteSchema(request), true);
  const gap = appliedHistoryGap(
    request.migrations.map((migration) => migration.id),
    ids,
  );
  if (gap === undefined) return;
  const text = appliedHistoryMessage(gap);
  throw new OkmError(text.code, text.summary, { fix: { summary: text.fix } });
}

/**
 * Migration ids with at least one step absent from `okm_history`.
 *
 * @param connection - Reserved connection
 * @param migrations - Files in apply order
 * @returns Every id when `okm_history` does not exist yet
 */
async function pendingMigrationIds(
  connection: DriverConnection,
  migrations: readonly StoredMigration[],
  schema: string,
): Promise<ReadonlySet<string>> {
  const done = await doneSteps(connection, migrations, schema);
  if (done === undefined) return new Set(migrations.map((migration) => migration.id));
  const pending = new Set<string>();
  for (const migration of migrations) {
    for (let index = 0; index < migration.steps.length; index += 1) {
      if (!done.has(`${migration.id}:${String(index)}`)) {
        pending.add(migration.id);
        break;
      }
    }
  }
  return pending;
}

/**
 * Steps `okm_history` records as applied, as `${migrationId}:${stepIndex}`.
 *
 * @param connection - Reserved connection
 * @param migrations - Files in apply order
 * @returns `undefined` when `okm_history` does not exist yet
 */
async function doneSteps(
  connection: DriverConnection,
  migrations: readonly StoredMigration[],
  schema: string,
): Promise<ReadonlySet<string> | undefined> {
  const present = await connection.execute(`select ${ledgerExists(ledgerTables(schema).history)}`);
  if (!wireTrue(present.rows[0]?.[0])) return undefined;
  const history = await readHistory(connection, schema);
  return expandProvisioned(migrations, history.done, history.ids);
}

/** The units that will run a statement: no applied step, and none on a retired partition. */
async function unitsToRun(
  connection: DriverConnection,
  request: ApplyRequest,
  retired: RetiredSteps,
): Promise<readonly ApplyUnit[]> {
  const done = await doneSteps(connection, request.migrations, concreteSchema(request));
  const settled = new Set([...(done ?? []), ...retired.keys()]);
  return request.migrations.flatMap((migration) => applyUnits(migration, settled));
}

function stepsOf(units: readonly ApplyUnit[]): readonly PlanStep[] {
  return units.flatMap((unit) => unit.steps.map((item) => item.step));
}

function retiredRun(connection: DriverConnection): RetiredRun {
  return wireRun(async (text) => (await connection.execute(text)).rows);
}

/** Schemas whose `okm_meta` can hold a retired partition. The head snapshot names them. */
function requestNamespaces(request: ApplyRequest): readonly [string, ...string[]] {
  const schema = concreteSchema(request);
  const catalog = request.snapshot?.catalog;
  return catalog === undefined ? [schema] : catalogNamespaces(catalog, schema);
}

/**
 * Adds what to run to a step that failed on a partition `retain` may have dropped.
 *
 * 0.12.4 dropped partitions and recorded none, so the first step on one does not find it.
 *
 * @param connection - Locked connection, after the step rolled back
 * @param request - The run. The head snapshot has the declared partitions
 * @param error - What the step threw
 * @returns The same error, or a copy whose fix names the command
 */
async function withUnrecorded(
  connection: DriverConnection,
  request: ApplyRequest,
  error: unknown,
): Promise<unknown> {
  const catalog = request.snapshot?.catalog;
  if (catalog === undefined || !(error instanceof OkmError)) return error;
  if (!error.message.includes("does not exist")) return error;
  try {
    const run = retiredRun(connection);
    const retired = await readRetired(run, requestNamespaces(request));
    const gone = await readUnrecorded(run, catalog, concreteSchema(request), retired);
    if (!gone.some((child) => error.message.includes(`${child.name}"`))) return error;
    return new OkmError(error.code, error.message, {
      kind: error.kind,
      cause: error.cause ?? error,
      fix: { summary: `${unrecordedNotes(gone).join(" ")} Then run apply again. ${REPEAT_NOTE}` },
      ...(error.sqlstate !== undefined ? { sqlstate: error.sqlstate } : {}),
    });
  } catch {
    return error;
  }
}

async function refuseGeneratedApply(
  connection: DriverConnection,
  request: ApplyRequest,
  retired: RetiredSteps,
): Promise<void> {
  const steps = stepsOf(await unitsToRun(connection, request, retired));
  await refuseGeneratedRows(
    (text, params) => connection.execute(text, params),
    concreteSchema(request),
    steps,
  );
}

/**
 * Counts the stored rows a pending foreign key or check would reject, before the first step.
 *
 * An `-- okm-allow` line does not skip this: VALIDATE would fail on those rows.
 */
async function refuseStoredRows(
  connection: DriverConnection,
  request: ApplyRequest,
  retired: RetiredSteps,
): Promise<void> {
  const steps = stepsOf(await unitsToRun(connection, request, retired));
  if (!steps.some((step) => /\bconstraint\b/i.test(step.sql))) return;
  const { refuseRowViolations } = await (rowViolationsModule ??= import("./row-violations.js"));
  await refuseRowViolations(
    async (text, params) => (await connection.execute(text, params)).rows.map((row) => [...row]),
    concreteSchema(request),
    steps,
  );
}

/**
 * Stops before any step when a `blocking` or `rewrite` step would run on a
 * table over 100,000 rows and `--allow-blocking` was not passed.
 *
 * The count is taken here, on the real target, so a table that grew since the
 * plan was printed is counted as it is now. Nothing is written before this
 * returns: the history tables are not created yet.
 *
 * @param connection - Reserved connection, after the advisory lock
 * @param request - The apply request
 * @param retired - Steps this target skips
 */
async function refuseHeavySteps(
  connection: DriverConnection,
  request: ApplyRequest,
  retired: RetiredSteps,
): Promise<void> {
  if (request.allowBlocking === true) return;
  if (!request.migrations.some((migration) => migration.steps.some((step) => step.weight))) return;
  await refuseBlocking(
    (text, params) => connection.execute(text, params),
    concreteSchema(request),
    weightedSteps(await unitsToRun(connection, request, retired)),
    false,
  );
}

async function readHistory(
  connection: DriverConnection,
  schema: string,
  mayBeAbsent = false,
): Promise<{ readonly done: Set<string>; readonly ids: string[] }> {
  const done = new Set<string>();
  const ids: string[] = [];
  const history = ledgerTables(schema).history;
  if (mayBeAbsent) {
    const present = await connection.execute(`select ${ledgerExists(history)}`);
    if (!wireTrue(present.rows[0]?.[0])) return { done, ids };
  }
  const result = await connection.execute(`select migration_id, step_index::text from ${history}`);
  for (const row of result.rows) {
    const id = row[0];
    const step = row[1];
    if (id === null || id === undefined || step === null || step === undefined) continue;
    done.add(`${id}:${step}`);
    ids.push(id);
  }
  return { done, ids };
}

/**
 * Refuses a schema a table declares when another catalog keeps its ledger there (OKM1826).
 *
 * One database keeps one ledger for each catalog. A schema that already holds `okm_meta` was
 * built by another config, and writing this catalog's tables into it would record them twice.
 *
 * @param connection - Locked connection
 * @param request - The run. Only the head snapshot names the schemas the catalog declares
 */
async function assertNoForeignLedger(
  connection: DriverConnection,
  request: ApplyRequest,
): Promise<void> {
  const catalog = request.snapshot?.catalog;
  if (catalog === undefined) return;
  for (const name of outsideSchemas(catalog, request.schema ?? "public").keys()) {
    const found = await connection.execute(`select to_regclass($1) is not null`, [
      `${quoteIdent(name)}.okm_meta`,
    ]);
    if (!wireTrue(found.rows[0]?.[0])) continue;
    throw new OkmError(
      "OKM1826",
      `Schema ${name} already holds okm_meta, the ledger of another catalog, and a table here declares namespace ${name}.`,
      {
        fix: {
          summary: `Run okm migrate baseline, then drop the old ledger tables in ${name}. Or give the table a namespace no other catalog owns.`,
        },
      },
    );
  }
}

async function provisionEmpty(
  connection: DriverConnection,
  request: ApplyRequest,
  session: { setRole?: string },
): Promise<ApplyReport> {
  const snapshot = request.snapshot;
  if (snapshot === undefined) throw new Error("provision requires a snapshot");
  assertTargetPolicy(
    policySubject({
      name: request.target,
      protected: request.protected,
      ...(request.protection !== undefined ? { protection: request.protection } : {}),
    }),
    "provision",
    request.allowProtected === true,
  );
  if (snapshot.reference.length > 0) {
    assertTargetPolicy(
      policySubject({
        name: request.target,
        protected: request.protected,
        ...(request.protection !== undefined ? { protection: request.protection } : {}),
      }),
      "reference",
      request.allowProtected === true,
    );
  }
  const schema = concreteSchema(request);
  const ledger = ledgerTables(schema);
  await ensureMigrationTables((sql) => connection.execute(sql), schema);
  try {
    await installSnapshot(
      connection,
      snapshot.catalog,
      schema,
      snapshot.reference,
      session,
      request.migrationRole,
    );
    await syncSessionKeys(connection, concreteSchema(request), request.sessionKeys);
    await grantMetaReaders(
      connection,
      request.appRole,
      request.otherMetaReaders,
      session,
      concreteSchema(request),
    );
    const mark = provisionMark(snapshot.migrationId);
    await connection.execute("begin");
    try {
      await connection.execute(
        `insert into ${ledger.history} (migration_id, step_index, class, catalog_hash) values ($1, 0, 'expand', $2)`,
        [mark, snapshot.catalogHash],
      );
      await recordHead((sql, params) => connection.execute(sql, [...params]), ledger.meta, {
        catalogHash: snapshot.catalogHash,
        migrationId: mark,
        tables: declaredTablesOf(snapshot.catalog),
      });
      await recordTenancy(connection, schema, request.tenancy);
      await connection.execute("commit");
    } catch (error) {
      await connection.execute("rollback").catch(() => undefined);
      throw error;
    }
    return {
      target: request.target,
      applied: [mark],
      ...(session.setRole !== undefined ? { setRole: session.setRole } : {}),
    };
  } catch (error) {
    // Drop empty bootstrap tables so a retry starts clean. Roles are cluster
    // objects and stay; createRoleOnce and the ownership grants tolerate that.
    // RESET ROLE first: bootstrap tables were created as the connecting user.
    if (session.setRole !== undefined) {
      await connection.execute("reset role").catch(() => undefined);
      delete session.setRole;
    }
    await dropEmptyBootstrapTables(connection, schema).catch(() => undefined);
    throw error;
  }
}

/**
 * Compares the installed extensions with what this run leaves behind: the
 * snapshot on an empty target, the pending statements otherwise. A target that
 * is refused for its shape is left to that refusal.
 *
 * @param connection - Locked connection
 * @param request - The run
 * @param shape - Target shape, read when the run has a snapshot
 */
async function assertPendingExtensions(
  connection: DriverConnection,
  request: ApplyRequest,
  shape: TargetShape["kind"] | undefined,
): Promise<void> {
  if (shape === "occupied" || shape === "interrupted") return;
  if (shape === "empty" && request.snapshot !== undefined) {
    const expected = installedState(request.snapshot.catalog);
    await assertInstalledExtensions(connection, expected, request.migrationRole);
    return;
  }
  if (request.snapshot?.only === true) return;
  const history = await readHistory(connection, concreteSchema(request), true);
  const done = expandProvisioned(request.migrations, history.done, history.ids);
  const pending = request.migrations.flatMap((migration) =>
    migration.steps.flatMap((step, index) =>
      done.has(`${migration.id}:${String(index)}`) ? [] : [step.sql],
    ),
  );
  await assertInstalledExtensions(
    connection,
    pendingExtensionState(pending),
    request.migrationRole,
  );
}

/**
 * Drops `okm_meta`, `okm_history`, `okm_backfill`, and `okm_steps` when they have no rows
 * and the schema has no other user objects.
 *
 * Used after a failed provision so a retry that left nothing behind sees an
 * empty target. When another object remains (for example a table from a
 * mid-provision failure), the bootstrap tables stay so the next apply reports
 * OKM1851 and names what was left.
 *
 * @param connection - Reserved connection
 * @param schema - Schema that holds the ledger
 */
async function dropEmptyBootstrapTables(
  connection: DriverConnection,
  schema: string,
): Promise<void> {
  if ((await namespaceObject(connection, schema)) !== undefined) return;
  for (const name of Object.values(ledgerTables(schema))) {
    const present = await connection.execute(`select ${ledgerExists(name)}`);
    if (!wireTrue(present.rows[0]?.[0])) continue;
    const counted = await connection.execute(`select count(*)::text from ${name}`);
    const text = counted.rows[0]?.[0];
    if (text !== "0") continue;
    await connection.execute(`drop table if exists ${name}`);
  }
}

/**
 * Inserts the declared reference rows that are missing. Apply and push use this one function.
 *
 * @param connection - Locked connection
 * @param reference - Rows each table declares
 * @param request - Target policy and namespace
 */
async function insertReference(
  connection: DriverConnection,
  reference: readonly ReferenceTable[],
  request: {
    readonly target: string;
    readonly protected: boolean;
    readonly protection?: ProtectionMatch;
    readonly allowProtected?: boolean;
    readonly searchPath?: string;
    readonly schema?: string;
  },
): Promise<void> {
  if (reference.length === 0) return;
  assertTargetPolicy(
    policySubject({
      name: request.target,
      protected: request.protected,
      ...(request.protection !== undefined ? { protection: request.protection } : {}),
    }),
    "reference",
    request.allowProtected === true,
  );
  const statements = referenceInserts(reference, concreteSchema(request));
  if (statements.length === 0) return;
  await connection.execute("begin");
  try {
    for (const sql of statements) await connection.execute(sql);
    await connection.execute("commit");
  } catch (error) {
    await connection.execute("rollback").catch(() => undefined);
    throw error;
  }
}

function concreteSchema(request: {
  readonly searchPath?: string;
  readonly schema?: string;
}): string {
  return request.searchPath ?? request.schema ?? "public";
}

function catalogSchema(namespace: string | undefined): { readonly schema: string } | undefined {
  if (namespace === undefined || namespace === "public") return undefined;
  return { schema: namespace };
}

/**
 * Creates a non-public schema and points this session at it.
 *
 * `okm_meta` is unqualified, so the search path is what gives each catalog
 * its own history during apply. `connect()` reads the namespace `okm build` stored.
 */
export async function enterCatalogSchema(
  connection: DriverConnection,
  schema: string,
): Promise<void> {
  if (schema === "public") return;
  await assertSchemasCreatable(connection, [`create schema if not exists ${quoteIdent(schema)}`], {
    namespace: schema,
  });
  await connection.execute(createSchemaIfMissing(schema));
  await connection.execute(`set search_path to ${quoteIdent(schema)}`);
}

type TargetShape =
  | { readonly kind: "empty" }
  | { readonly kind: "tracked" }
  | { readonly kind: "occupied"; readonly object: string }
  | { readonly kind: "interrupted"; readonly object: string };

async function targetState(connection: DriverConnection, schema: string): Promise<TargetShape> {
  const ledger = ledgerTables(schema);
  const meta = await connection.execute(
    `select ${Object.values(ledger)
      .map((name) => ledgerExists(name))
      .join("\n         or ")}`,
  );
  if (wireTrue(meta.rows[0]?.[0])) {
    const historyRows = await tableRows(connection, ledger.history);
    const metaRows = await tableRows(connection, ledger.meta);
    if (historyRows === 0 && metaRows === 0) {
      const object = await namespaceObject(connection, schema);
      if (object === undefined) return { kind: "empty" };
      return { kind: "interrupted", object };
    }
    return { kind: "tracked" };
  }
  const object = await namespaceObject(connection, schema);
  if (object === undefined) return { kind: "empty" };
  return { kind: "occupied", object };
}

async function tableRows(connection: DriverConnection, name: string): Promise<number> {
  const present = await connection.execute(`select ${ledgerExists(name)}`);
  if (!wireTrue(present.rows[0]?.[0])) return 0;
  const counted = await connection.execute(`select count(*)::text from ${name}`);
  const text = counted.rows[0]?.[0];
  if (text === null || text === undefined) return 0;
  return Number(text);
}

/**
 * The first object a person made in `schema`, or `undefined` when there is none.
 *
 * An object an extension owns (`pg_depend.deptype = 'e'`), and the extension
 * itself, is not the person's: a platform installs `pg_stat_statements` or
 * `pg_trgm` in `public` before any migration runs.
 *
 * @param connection - Reserved connection
 * @param schema - Schema to look in
 * @returns Name of a table, view, sequence, enum, or domain, or `undefined`
 */
async function namespaceObject(
  connection: DriverConnection,
  schema: string,
): Promise<string | undefined> {
  const found = await connection.execute(
    `select name from (
       select c.relname as name from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1
          and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
          and c.relname not in ('okm_meta', 'okm_history', 'okm_backfill', 'okm_steps')
          and not exists (
            select 1 from pg_depend d
             where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
       union all
       select t.typname from pg_type t
         join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = $1 and t.typtype in ('e', 'd')
          and not exists (
            select 1 from pg_depend d
             where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')
     ) objects limit 1`,
    [schema],
  );
  const object = found.rows[0]?.[0];
  if (object === null || object === undefined) return undefined;
  return object;
}

function interruptedProvision(target: string, object: string): OkmError {
  return new OkmError(
    "OKM1851",
    `Target ${target} is not empty (${object}): a previous provision stopped part-way; drop the schema or database and run again`,
    {
      kind: "forbidden",
      fix: {
        summary: "Drop the schema or database and run again. A partial provision is not repaired.",
      },
    },
  );
}

function notEmpty(target: string, object: string): OkmError {
  const message =
    object === "okm_meta"
      ? `Target ${target} already has migration history and cannot be provisioned.`
      : `Target ${target} is not empty (${object}) and has no migration history.`;
  return new OkmError("OKM1851", message, {
    kind: "forbidden",
    fix: {
      summary: "Provision an empty schema or an empty database. A non-empty target is refused.",
    },
  });
}

async function prepareMigrationRole(
  connection: DriverConnection,
  request: ApplyRequest,
  session: { setRole?: string },
): Promise<void> {
  const role = request.migrationRole;
  const changes = request.migrations.some((migration) =>
    migration.steps.some((step) => changesRole(step.sql)),
  );
  // Role DDL runs as the connecting user before SET ROLE (D293). The managed
  // migration role is NOSUPERUSER NOCREATEROLE, so never check it for CREATEROLE.
  if (role === undefined) {
    if (changes) await assertCreateRole(connection, await currentUser(connection));
    return;
  }
  const current = await currentUser(connection);
  const exists = await roleExists(connection, role);
  if (changes) await assertCreateRole(connection, current);
  // Push assumed the role for its ledger before the plan was known.
  if (changes && session.setRole !== undefined) {
    await connection.execute("reset role");
    delete session.setRole;
    return;
  }
  // Defer SET ROLE while the plan still creates or alters roles; otherwise a
  // managed migration role (NOCREATEROLE) would refuse later CREATE ROLE steps.
  if (exists && current !== role && !changes) await assumeRole(connection, role, session);
}

/** Whether the current role of a session may create a schema in this database. */
const MAY_CREATE = "select has_database_privilege(current_database(), 'CREATE')::text as may";

/**
 * Runs the scratch work of a push as a role that may create a schema.
 *
 * The login does it when it can, and the migration role when only that one can. A schema
 * with no view and no atomic function creates none, and stays in the role the session has.
 * The session is back in `assumed` afterwards, also when `work` throws.
 *
 * @param sql - Planning connection, as the login
 * @param request - The push
 * @param assumed - Role the planning reads run as. Omitted for the login
 * @param work - Seals the schema
 */
async function asScratchRole<T>(
  sql: postgres.Sql,
  request: PushRequest,
  assumed: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const become = (role: string | undefined) =>
    sql.unsafe(role === undefined ? "reset role" : `set role ${quoteIdent(role)}`);
  const may = async () => wireTrue((await sql.unsafe(MAY_CREATE))[0]?.may);
  if (!createsScratchSchema(request.after)) {
    if (assumed !== undefined) await become(assumed);
    return work();
  }
  try {
    if (!(await may())) {
      const role = request.migrationRole;
      // A dry run that may not take the role stays the login, and reports the right.
      if (role !== undefined) await become(role).catch(() => undefined);
      if (!(await may())) throw await cannotCreateSchema(sql, role);
    }
    return await work();
  } finally {
    await become(assumed);
  }
}

/** The refusal when no role of this push may create a schema, with the grant that fixes it. */
async function cannotCreateSchema(sql: postgres.Sql, role: string | undefined): Promise<OkmError> {
  await sql.unsafe("reset role");
  const [named] = await sql<{ login: string; database: string }[]>`
    select session_user::text as login, current_database()::text as database
  `;
  const login = named?.login ?? "";
  const database = named?.database ?? "";
  const who =
    role === undefined || role === login
      ? `the login ${login} has no`
      : `neither the login ${login} nor the migration role ${role} has`;
  return new OkmError(
    "forbidden",
    `Push creates a schema, and ${who} CREATE on database ${database}.`,
    {
      fix: {
        summary: `As the owner of the database or a superuser, run: grant create on database ${quoteIdent(database)} to ${quoteIdent(login)};`,
      },
    },
  );
}

/**
 * Creates a missing catalog schema that the migration role may not create itself.
 *
 * The login creates it for the role, which then owns it and can hold the ledger there.
 *
 * @param connection - Push connection, as `role`
 * @param schema - Catalog schema
 * @param role - Role the session assumed. Omitted for the login, which creates it itself
 */
async function createSchemaForRole(
  connection: DriverConnection,
  schema: string,
  role: string | undefined,
): Promise<void> {
  if (schema === "public" || role === undefined) return;
  const found = await connection.execute(
    "select (to_regnamespace($1) is null and not has_database_privilege(current_database(), 'CREATE'))::text",
    [quoteIdent(schema)],
  );
  if (!wireTrue(found.rows[0]?.[0])) return;
  await connection.execute("reset role");
  try {
    if (!(await mayCreate(connection))) throw await schemaNotCreatable(connection, schema, role);
    await connection.execute(
      `create schema ${quoteIdent(schema)} authorization ${quoteIdent(role)}`,
    );
  } finally {
    await connection.execute(`set role ${quoteIdent(role)}`);
  }
}

/**
 * Lets a dry run read what the migration role owns. It takes the role only when the login
 * already may, because {@link assumeRole} can grant.
 */
async function readAsRole(
  connection: DriverConnection,
  role: string | undefined,
  session: { setRole?: string },
): Promise<void> {
  if (role === undefined || !(await roleExists(connection, role))) return;
  try {
    await connection.execute(`set role ${quoteIdent(role)}`);
    session.setRole = role;
  } catch {
    // The reads below report what the login cannot see.
  }
}

function wireTrue(value: string | null | undefined): boolean {
  return value === "t" || value === "true";
}
