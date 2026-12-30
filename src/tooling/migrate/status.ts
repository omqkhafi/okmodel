/**
 * `okm migrate status`.
 *
 * One row per target: version, catalog hash, state, and a separate protected
 * column. The state is current, behind by expand, behind by contract, ahead
 * by expand, ahead by contract, or a partial migration: the first step not in
 * history and the last recorded step, both counted from 1. An unfinished
 * backfill is a later section: migration, step, rows so far, last key, and
 * state.
 */

import { open } from "../../adapters/pg/postgresjs.js";
import { OkmError } from "../../contracts/error.js";
import { historyOrder } from "../../runtime/namespace.js";
import { driverUrl } from "./driver-url.js";
import {
  AHEAD_CONTRACT,
  AHEAD_EXPAND,
  BEHIND_CONTRACT,
  BEHIND_EXPAND,
  CURRENT,
  Compat,
  type CompatState,
} from "../../runtime/compat-words.js";
import { actedClass } from "./acted-class.js";
import type { MigrationClass } from "./plan.js";
import type { StoredMigration } from "./files.js";
import { loadMigrations } from "./files.js";
import { asProject, projectPath, type ProjectContext } from "./paths.js";
import {
  assertTargetPolicy,
  listTargets,
  protectedRefusal,
  type InvokeFlags,
  type TargetRecord,
} from "./policy.js";
import { loadConfig } from "./project.js";
import { catalogNamespace } from "./export.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { appliedHistoryDetail, appliedHistoryGap } from "./applied-history.js";
import { markGap, markGapBlocks } from "./siblings.js";
import { expandProvisioned, isRestampHistoryId, provisionHistoryIsKnown } from "./snapshot.js";
import { postgresHasProbe } from "./pg-probe.js";
import { asMigrationRole } from "./as-role.js";
import { ledgerExists, ledgerTables } from "./ledger.js";
import { nextApplyAction, stepId, type MarkerState } from "./step-engine.js";

/** One status row. `protected` is its own column, not a state. */
export type TargetStatus = {
  readonly target: string;
  readonly version: string;
  readonly catalogHash: string;
  /** {@link Compat}. The CLI sentence is built from this, `kind`, and `resume`. */
  readonly state: CompatState;
  /** Expand or contract, when the state is behind or ahead. */
  readonly kind?: "expand" | "contract";
  /** First missing step and last recorded step, counted from 1. */
  readonly resume?: { readonly step: number; readonly recorded: number };
  /** Why a {@link Compat.diverged} row cannot be lined up. */
  readonly detail?: string;
  readonly protected: boolean;
  /**
   * What `okm migrate apply` would refuse here, when it would.
   *
   * Set on a protected target with a pending contract or unclassified step.
   * Status itself does not refuse: it stays read-only and reports this.
   */
  readonly applyRefusal?: ApplyRefusal;
  /** Unfinished `okm_backfill` rows for this target. A finished step is absent. */
  readonly backfills: readonly BackfillProgress[];
  /**
   * Stable pending step ids (`${migrationId}:${stepIndex}`), including a
   * mid-run failure that apply will resume.
   */
  readonly pending: readonly string[];
  /**
   * Committed steps that are in flight or broken.
   *
   * Empty when every committed step is in `okm_history` or has not started.
   */
  readonly steps: readonly StepProgress[];
};

/** The code and message `apply` refuses with. */
export type ApplyRefusal = {
  readonly code: string;
  readonly message: string;
};

/** One `okm_steps` row, as `okm migrate status` reports it. */
export type StepProgress = {
  /** `${migrationId}:${stepIndex}`, 0-based. */
  readonly id: string;
  readonly kind: string;
  /** `started`, `failed`, or `retry`. */
  readonly state: string;
  readonly attempt: number;
  /** What the next apply will do. */
  readonly nextAction: string;
};

/** One backfill that has committed at least one batch and is not done. */
export type BackfillProgress = {
  readonly migrationId: string;
  readonly stepIndex: number;
  /** Rows the committed batches changed. */
  readonly rows: string;
  /** Last committed boundary, or `-` when the first batch is still open. */
  readonly lastKey: string;
  readonly state: string;
};

/** A checkpoint row the state function reads. */
export type StatusHistory = {
  readonly migrationId: string;
  readonly stepIndex: number;
  readonly class: MigrationClass;
};

/**
 * Decides the status state from files and history.
 *
 * A partial migration names the first step that has no history row and the
 * last step that does. Both numbers count from 1, the same numbering as
 * apply's `failed at step N`. History does not record a step that rolled
 * back with its group, so the line does not guess which statement threw.
 * History the files do not contain is ahead by expand, or ahead by contract
 * when a stored class is not expand. A numbered id that sorts before the
 * last file, and a pending file that sorts before the last applied file,
 * are diverged. Pending files are behind by expand, or by contract when any
 * pending step is not expand. The class is the one stored on the file or in
 * `okm_history`.
 *
 * @param migrations - Files in apply order
 * @param history - Checkpoint rows
 * @param recorded - Head row in `okm_meta`, when the target has one
 * @returns Version, catalog hash, and state
 */
export function describeStatus(
  migrations: readonly StoredMigration[],
  history: readonly StatusHistory[],
  recorded: { readonly hash: string; readonly version: string } | undefined,
): {
  readonly version: string;
  readonly catalogHash: string;
  readonly state: CompatState;
  readonly kind?: "expand" | "contract";
  readonly resume?: { readonly step: number; readonly recorded: number };
  readonly detail?: string;
  readonly pending: readonly string[];
} {
  const known = new Set(migrations.map((migration) => migration.id));
  const done = expandProvisioned(
    migrations,
    new Set(history.map((row) => `${row.migrationId}:${String(row.stepIndex)}`)),
    history.map((row) => row.migrationId),
  );
  const pendingIds = pendingStepIds(migrations, done);
  const gap = markGap(
    migrations.map((migration) => migration.id),
    history.map((row) => row.migrationId),
  );
  if (
    gap !== undefined &&
    markGapBlocks(
      gap,
      pendingIds.map((stepId) => stepId.replace(/:\d+$/, "")),
    )
  ) {
    const detail =
      gap.kind === "gone"
        ? `provisioned from a file that is gone: ${gap.marked} (OKM1951)`
        : `provisioned from ${gap.marked}; ${gap.missing.join(" and ")} never ran (OKM1548)`;
    return {
      version: recorded?.version ?? gap.marked,
      catalogHash: recorded?.hash ?? "-",
      state: Compat.diverged,
      detail,
      pending: pendingIds,
    };
  }
  const historyGap = appliedHistoryGap(
    migrations.map((migration) => migration.id),
    history.map((row) => row.migrationId),
  );
  if (historyGap !== undefined) {
    return {
      version: recorded?.version ?? historyGap.id,
      catalogHash: recorded?.hash ?? "-",
      state: Compat.diverged,
      detail: appliedHistoryDetail(historyGap),
      pending: pendingIds,
    };
  }
  for (const migration of migrations) {
    let have = 0;
    let missing = -1;
    let lastRecorded = -1;
    for (let index = 0; index < migration.steps.length; index += 1) {
      if (done.has(`${migration.id}:${String(index)}`)) {
        have += 1;
        lastRecorded = index;
      } else if (missing < 0) missing = index;
    }
    if (have > 0 && missing >= 0) {
      return {
        version: migration.id,
        catalogHash: recorded?.hash ?? "-",
        state: Compat.behind,
        resume: { step: missing + 1, recorded: lastRecorded + 1 },
        pending: pendingIds,
      };
    }
  }
  const pending = migrations.filter((migration) =>
    migration.steps.some((_, index) => !done.has(`${migration.id}:${String(index)}`)),
  );
  const finished = lastComplete(migrations, done);
  const version = recorded?.version ?? finished ?? "-";
  const catalogHash = recorded?.hash ?? "-";
  const extra = history.some((row) => !provisionHistoryIsKnown(row.migrationId, known));
  if (extra) {
    return { version, catalogHash, ...aheadShape(history, known), pending: pendingIds };
  }
  if (pending.length > 0) {
    const contract = pending.some((migration) =>
      migration.steps.some((step) => actedClass(step) !== "expand"),
    );
    return {
      version,
      catalogHash,
      state: Compat.behind,
      kind: contract ? "contract" : "expand",
      pending: pendingIds,
    };
  }
  const last = migrations.at(-1);
  if (last !== undefined && recorded !== undefined && recorded.hash !== last.catalogHash) {
    // A re-stamp moves okm_meta to the live schema hash with no migration
    // file (external columns). generate says no changes; status stays current.
    if (isRestampHistoryId(recorded.version)) {
      return { version, catalogHash, state: Compat.current, pending: pendingIds };
    }
    return { version, catalogHash, ...aheadShape(history, known), pending: pendingIds };
  }
  return {
    version: recorded?.version ?? last?.id ?? "-",
    catalogHash: recorded?.hash ?? last?.catalogHash ?? "-",
    state: Compat.current,
    pending: pendingIds,
  };
}

/**
 * The CLI sentence for one status row.
 *
 * @param row - Structured state
 * @returns The words `okm migrate status` prints in the state column
 */
export function statusText(row: {
  readonly state: CompatState;
  readonly kind?: "expand" | "contract";
  readonly resume?: { readonly step: number; readonly recorded: number };
  readonly detail?: string;
}): string {
  if (row.resume !== undefined) {
    return partialMigrationState(row.resume.step - 1, row.resume.recorded - 1);
  }
  if (row.state === Compat.current) return CURRENT;
  if (row.state === Compat.behind) {
    return row.kind === "contract" ? BEHIND_CONTRACT : BEHIND_EXPAND;
  }
  if (row.state === Compat.ahead) return AHEAD_EXPAND;
  if (row.kind === "contract") return AHEAD_CONTRACT;
  if (row.detail !== undefined) return `diverged: ${row.detail}`;
  return "diverged";
}

/**
 * Stable ids for steps not yet in history.
 *
 * @param migrations - Files in apply order
 * @param done - Keys already recorded
 * @returns `${migrationId}:${stepIndex}` in apply order
 */
export function pendingStepIds(
  migrations: readonly StoredMigration[],
  done: ReadonlySet<string>,
): readonly string[] {
  const ids: string[] = [];
  for (const migration of migrations) {
    for (let index = 0; index < migration.steps.length; index += 1) {
      const id = `${migration.id}:${String(index)}`;
      if (!done.has(id)) ids.push(id);
    }
  }
  return ids;
}

/**
 * Reads one target and returns its status row.
 *
 * @param input - URL, name, protection, and the local migrations
 * @returns The row
 */
export async function readTargetStatus(input: {
  readonly url: string;
  readonly target: string;
  readonly protected: boolean;
  readonly searchPath?: string;
  readonly migrations: readonly StoredMigration[];
  /** Migration role, which reads the ledger when the login cannot. */
  readonly migrationRole?: string;
}): Promise<TargetStatus> {
  assertTargetPolicy({ name: input.target, protected: input.protected }, "status");
  const pool = open({
    url: driverUrl(input.url),
    max: 1,
    ...(input.searchPath !== undefined ? { searchPath: input.searchPath } : {}),
  });
  try {
    const inspected = await inspectTargetHistory(
      pool.execute.bind(pool),
      input.migrations,
      input.searchPath ?? "public",
      input.migrationRole,
    );
    return {
      target: input.target,
      version: inspected.described.version,
      catalogHash: inspected.described.catalogHash,
      state: inspected.described.state,
      ...(inspected.described.kind !== undefined ? { kind: inspected.described.kind } : {}),
      ...(inspected.described.resume !== undefined ? { resume: inspected.described.resume } : {}),
      ...(inspected.described.detail !== undefined ? { detail: inspected.described.detail } : {}),
      protected: input.protected,
      backfills: inspected.backfills,
      pending: inspected.described.pending,
      steps: inspected.steps,
    };
  } catch (error) {
    throw sessionFailure(error) ?? error;
  } finally {
    await finishQuiet(() => pool.close());
  }
}

/** Executor the fleet status pass and {@link readTargetStatus} share. */
export type StatusExecute = (
  text: string,
  params?: readonly string[],
) => Promise<{ readonly rows: readonly (readonly (string | null)[])[] }>;

/**
 * Reads `okm_meta`, `okm_history`, backfill, and step markers.
 *
 * The caller owns the connection. The ledger is read in `schema`, whatever
 * the session search path is. An absent ledger is an empty history, not an error.
 *
 * @param execute - One session
 * @param migrations - Files in apply order
 * @param schema - Schema that holds the ledger
 * @param role - Migration role, which reads the ledger when the login cannot
 * @returns The same facts {@link readTargetStatus} prints
 */
export async function inspectTargetHistory(
  execute: StatusExecute,
  migrations: readonly StoredMigration[],
  schema: string,
  role?: string,
): Promise<{
  readonly described: ReturnType<typeof describeStatus>;
  readonly backfills: readonly BackfillProgress[];
  readonly steps: readonly StepProgress[];
}> {
  return asMigrationRole(execute, role, () => readHistoryFacts(execute, migrations, schema));
}

async function readHistoryFacts(
  execute: StatusExecute,
  migrations: readonly StoredMigration[],
  schema: string,
): ReturnType<typeof inspectTargetHistory> {
  const pool = { execute };
  const ledger = ledgerTables(schema);
  const present = await execute(
    `select (${ledgerExists(ledger.meta)}), (${ledgerExists(ledger.history)})`,
  );
  const meta = wireTrue(present.rows[0]?.[0] ?? null);
  const history = wireTrue(present.rows[0]?.[1] ?? null);
  const recorded = meta ? await readMeta(pool, ledger.meta) : undefined;
  const rows = history ? await readHistory(pool, ledger.history) : [];
  return {
    described: describeStatus(migrations, rows, recorded),
    backfills: await readBackfills(pool, ledger.backfill),
    steps: await readSteps(pool, migrations, ledger.steps),
  };
}

/**
 * Reads status rows for every selected target (D298).
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - Optional target name
 * @returns One row per target
 */
export async function statusProjectRows(
  project: string | ProjectContext,
  flags: InvokeFlags,
): Promise<readonly TargetStatus[]> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const namespace = catalogNamespace(config);
  const targets = chosen(listTargets(config), flags.target);
  const migrations = loadMigrations(projectPath(cwd, config.migrations ?? "migrations"));
  const rows: TargetStatus[] = [];
  for (const target of targets) {
    const row = await readTargetStatus({
      url: target.url,
      target: target.name,
      protected: target.protected,
      ...(namespace === "public" ? {} : { searchPath: namespace }),
      migrations,
      ...(config.roles !== undefined ? { migrationRole: config.roles.migration.name } : {}),
    });
    const refusal = flags.allowProtected
      ? undefined
      : applyRefusalOf(target, migrations, row.pending);
    rows.push(refusal === undefined ? row : { ...row, applyRefusal: refusal });
  }
  return rows;
}

/**
 * What `apply` would refuse on a target, as data.
 *
 * `status` and `check` stay read-only on a protected target (D100). They
 * print this next to their normal output. Only `apply` and `push` throw it.
 *
 * @param target - Name and protection of the target
 * @param migrations - Files in apply order
 * @param pending - Pending step ids from status
 * @returns The OKM1850 code and message, or `undefined` when apply is not refused
 */
export function applyRefusalOf(
  target: TargetRecord,
  migrations: readonly StoredMigration[],
  pending: readonly string[],
): ApplyRefusal | undefined {
  const blocked = blockedPendingOperation(migrations, pending);
  if (blocked === undefined) return undefined;
  const refusal = protectedRefusal(target, blocked);
  return refusal === undefined ? undefined : { code: refusal.code, message: refusal.message };
}

/**
 * The line `status` and `check` print after their output when apply is refused.
 *
 * @param refusal - From {@link applyRefusalOf}
 * @returns One line, without a newline
 */
export function applyRefusalNote(refusal: ApplyRefusal): string {
  return `note: apply is refused here: ${refusal.message}`;
}

/** One `applyRefusals` entry in `status --json` and `check --json`. */
export type ApplyRefusalRecord = {
  readonly target: string;
  readonly code: string;
  readonly message: string;
};

/**
 * `data.applyRefusals` for a read-only command.
 *
 * The field is absent when no target would refuse apply. `status` and `check`
 * both use this, so the two arrays cannot differ.
 *
 * @param rows - Targets, each with the refusal `apply` would raise
 * @returns The records, or `undefined` when the field should be omitted
 */
export function applyRefusalsOf(
  rows: readonly { readonly target: string; readonly applyRefusal?: ApplyRefusal }[],
): readonly ApplyRefusalRecord[] | undefined {
  const records = rows.flatMap((row) =>
    row.applyRefusal === undefined ? [] : [{ target: row.target, ...row.applyRefusal }],
  );
  return records.length > 0 ? records : undefined;
}

/**
 * Class of a pending step that a protected target refuses.
 *
 * Contract wins over unclassified. Expand is allowed.
 *
 * @param migrations - Files in apply order
 * @param pending - Pending step ids from status
 * @returns The operation {@link assertTargetPolicy} refuses, or `undefined`
 */
export function blockedPendingOperation(
  migrations: readonly StoredMigration[],
  pending: readonly string[],
): "contract" | "unclassified" | undefined {
  const ids = new Set(pending);
  let blocked: "contract" | "unclassified" | undefined;
  for (const migration of migrations) {
    migration.steps.forEach((step, index) => {
      if (!ids.has(`${migration.id}:${String(index)}`)) return;
      const stepClass = actedClass(step);
      if (stepClass === "contract") blocked = "contract";
      else if (stepClass === "unclassified" && blocked !== "contract") blocked = "unclassified";
    });
  }
  return blocked;
}

/**
 * Prints status rows.
 *
 * The target columns stay `target`, `version`, `catalog`, `state`, and
 * `protected`. Unfinished backfills follow as their own section. The last line
 * says the live schema was not compared.
 *
 * @param rows - One per target
 * @returns Header plus one line per target, then unfinished backfills
 */
export function formatStatus(rows: readonly TargetStatus[]): string {
  const lines = ["target\tversion\tcatalog\tstate\tprotected"];
  const backfills: BackfillProgress[] = [];
  const steps: StepProgress[] = [];
  for (const row of rows) {
    lines.push(
      [
        row.target,
        row.version,
        row.catalogHash,
        statusText(row),
        row.protected ? "true" : "false",
      ].join("\t"),
    );
    backfills.push(...row.backfills);
    steps.push(...row.steps);
  }
  if (steps.length > 0) {
    lines.push("steps");
    lines.push("id\tkind\tstate\tattempt\tnext");
    for (const item of steps) {
      lines.push(
        [item.id, item.kind, item.state, String(item.attempt), item.nextAction].join("\t"),
      );
    }
  }
  if (backfills.length > 0) {
    lines.push("backfill");
    lines.push("migration\tstep\trows\tkey\tstate");
    for (const item of backfills) {
      lines.push(
        [item.migrationId, String(item.stepIndex + 1), item.rows, item.lastKey, item.state].join(
          "\t",
        ),
      );
    }
  }
  lines.push("drift not compared: run okm check to compare the database with the schema");
  for (const row of rows) {
    if (row.applyRefusal !== undefined) lines.push(applyRefusalNote(row.applyRefusal));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Status text when some steps of one migration are in history and some are not.
 *
 * `missing` and `lastRecorded` are 0-based indexes. The printed numbers count
 * from 1, matching apply's `failed at step N` and the resume hint.
 *
 * @param missing - First step index with no history row
 * @param lastRecorded - Highest step index that has a history row
 * @returns The state, including the resume hint
 */
function partialMigrationState(missing: number, lastRecorded: number): string {
  return `resumes at step ${String(missing + 1)}; the last recorded step is ${String(lastRecorded + 1)} (resume with okm migrate apply)`;
}

function chosen(
  targets: readonly TargetRecord[],
  name: string | undefined,
): readonly TargetRecord[] {
  if (targets.length === 0) {
    throw new OkmError("OKM1845", "No target is configured.", {
      fix: { summary: "Set database or targets in okmodel.config.ts." },
    });
  }
  if (name === undefined) return targets;
  const found = targets.find((target) => target.name === name);
  if (found === undefined) {
    throw new OkmError("OKM1845", `Target ${name} is not configured.`, {
      fix: { summary: "Pass a name from targets." },
    });
  }
  return [found];
}

function lastComplete(
  migrations: readonly StoredMigration[],
  done: ReadonlySet<string>,
): string | undefined {
  let version: string | undefined;
  for (const migration of migrations) {
    if (migration.steps.length === 0) continue;
    const complete = migration.steps.every((_, index) =>
      done.has(`${migration.id}:${String(index)}`),
    );
    if (!complete) break;
    version = migration.id;
  }
  return version;
}

async function readMeta(
  pool: {
    execute: (text: string) => Promise<{ rows: readonly (readonly (string | null)[])[] }>;
  },
  table: string,
): Promise<{ hash: string; version: string } | undefined> {
  const result = await pool.execute(
    `select catalog_hash, migration_id from ${table} where id = 'head'`,
  );
  const hash = result.rows[0]?.[0];
  const version = result.rows[0]?.[1];
  if (hash === null || hash === undefined || version === null || version === undefined)
    return undefined;
  return { hash, version };
}

async function readHistory(
  pool: {
    execute: (text: string) => Promise<{ rows: readonly (readonly (string | null)[])[] }>;
  },
  table: string,
): Promise<StatusHistory[]> {
  const result = await pool.execute(
    `select migration_id, step_index::text, class from ${table} ${historyOrder}`,
  );
  const rows: StatusHistory[] = [];
  for (const row of result.rows) {
    const migrationId = row[0];
    const step = row[1];
    const stepClass = row[2];
    if (migrationId == null || step == null || stepClass == null) continue;
    rows.push({
      migrationId,
      stepIndex: Number(step),
      class: storedClass(stepClass),
    });
  }
  return rows;
}

async function readBackfills(
  pool: {
    execute: (text: string) => Promise<{ rows: readonly (readonly (string | null)[])[] }>;
  },
  table: string,
): Promise<BackfillProgress[]> {
  const present = await pool.execute(`select ${ledgerExists(table)}`);
  if (!wireTrue(present.rows[0]?.[0] ?? null)) return [];
  const result = await pool.execute(
    `select migration_id, step_index::text, rows_touched::text, last_key, state
     from ${table}
     where state <> 'done'
     order by migration_id, step_index`,
  );
  const rows: BackfillProgress[] = [];
  for (const row of result.rows) {
    const migrationId = row[0];
    const step = row[1];
    const touched = row[2];
    const state = row[4];
    if (migrationId == null || step == null || touched == null || state == null) continue;
    rows.push({
      migrationId,
      stepIndex: Number(step),
      rows: touched,
      lastKey: row[3] ?? "-",
      state,
    });
  }
  return rows;
}

async function readSteps(
  pool: {
    execute: (text: string) => Promise<{ rows: readonly (readonly (string | null)[])[] }>;
  },
  migrations: readonly StoredMigration[],
  table: string,
): Promise<StepProgress[]> {
  const present = await pool.execute(`select ${ledgerExists(table)}`);
  if (!wireTrue(present.rows[0]?.[0] ?? null)) return [];
  const result = await pool.execute(
    `select migration_id, step_index::text, kind, state, attempt::text
     from ${table}
     order by migration_id, step_index`,
  );
  const rows: StepProgress[] = [];
  for (const row of result.rows) {
    const migrationId = row[0];
    const index = row[1];
    const kind = row[2];
    const state = row[3];
    const attempt = row[4];
    if (migrationId == null || index == null || kind == null || state == null || attempt == null) {
      continue;
    }
    const stepIndex = Number(index);
    const file = migrations.find((migration) => migration.id === migrationId)?.steps[stepIndex];
    const declared = file?.probe !== undefined && file.probe.trim().length > 0;
    const probed = postgresHasProbe(kind, file?.sql ?? "") || declared;
    const marker = markerState(state);
    rows.push({
      id: stepId(migrationId, stepIndex),
      kind,
      state,
      attempt: Number(attempt),
      nextAction: nextApplyAction({
        stepNumber: stepIndex + 1,
        state: marker,
        probed,
      }),
    });
  }
  return rows;
}

function markerState(value: string): MarkerState {
  if (value === "started" || value === "failed" || value === "retry") return value;
  return "failed";
}

function wireTrue(value: string | null): boolean {
  return value === "t" || value === "true";
}

/**
 * Ahead by expand only when every extra history row, or every row when the
 * catalog hash moved without a new id, stored `expand`.
 */
function aheadShape(
  history: readonly StatusHistory[],
  known: ReadonlySet<string>,
): { readonly state: CompatState; readonly kind: "expand" | "contract" } {
  let sawExtra = false;
  let expandOnly = true;
  for (const row of history) {
    if (known.has(row.migrationId)) continue;
    sawExtra = true;
    if (row.class !== "expand") expandOnly = false;
  }
  if (!sawExtra) {
    expandOnly = history.length > 0 && history.every((row) => row.class === "expand");
  }
  return expandOnly
    ? { state: Compat.ahead, kind: "expand" }
    : { state: Compat.diverged, kind: "contract" };
}

function storedClass(value: string): MigrationClass {
  if (value === "expand" || value === "contract" || value === "unclassified") return value;
  return "unclassified";
}
