/**
 * `okm migrate verify` proves a migration history is sound (D196).
 *
 * The command replays every file into a scratch schema inside one transaction
 * and rolls that transaction back. It also checks the previous catalog, the
 * head, and the linter. Nothing here changes apply.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { catalog } from "../../contracts/catalog/build.js";
import { parseCatalog } from "../../contracts/catalog/document.js";
import { isComposite } from "../../contracts/catalog/composite.js";
import { isRange } from "../../contracts/catalog/range.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  TypeDefinition,
} from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { failureText } from "../cli/failure.js";
import { cliNote } from "../cli/notices.js";
import { attachPartial, exitCodeFor } from "../cli/outcome.js";
import { checkEventTriggers } from "./event-check.js";
import { canonicalTypeName } from "../../dialects/type-name.js";
import { classOf, strictestClass, type MigrationClass } from "./classify.js";
import type { MigrateConfig } from "./config.js";
import { catalogsEqual } from "./equal.js";
import { loadMigrations, readMigrationPlan } from "./files.js";
import { asProject, projectPath, type ProjectContext } from "./paths.js";
import {
  formatFindings,
  hasError,
  lintMigrationDirectory,
  lintRefusal,
  type Finding,
} from "./lint.js";
import { planMigration, type MigrationPlan, type PlanStep } from "./plan.js";
import {
  assertDirectConnection,
  listTargets,
  protectionReason,
  selectTarget,
  type InvokeFlags,
} from "./policy.js";
import { assertLiveExternal, assertSnapshots, loadSnapshots } from "./export.js";
import { openProject } from "./project.js";
import { proveCheckSnapshot, replayCheckHistory } from "./sandbox.js";
import { assertCreatableExtensions } from "./server-requirements.js";
import { createExtensionName } from "./extensions.js";
import {
  NOTHING_READ,
  siblingFix,
  siblingGroups,
  siblingSentence,
  type SiblingRuns,
} from "./siblings.js";
import { transactionControl } from "./sql-lex.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let siblingRunsModule: Promise<typeof import("./sibling-runs.js")> | undefined;

/** Prefix of the scratch schema. The random suffix makes the name unique. */
export const CHECK_SCHEMA_PREFIX = "okm_check_";

/**
 * Line printed after `ok N migrations`.
 *
 * The scratch schema starts empty. A step that fails only when rows already
 * exist is not caught by this command.
 */
export const CHECK_REPLAY_LIMIT =
  "This check replays empty tables. A step that only fails on real data is not caught: NOT NULL on a populated column, a unique index over duplicates, a check over existing rows, a foreign key validation, or a cast.";

const HISTORY_CODE = "OKM1547";
const PREVIOUS_CODE = "OKM1548";
const STALE_CODE = "OKM1549";

const HISTORY_FIX =
  "Regenerate the migration so the stored catalog matches the schema the SQL applies.";
const FORK_FIX =
  "Generate the later migration from the previous migration's catalog, not from an older parent.";
const PREVIOUS_FIX =
  "Keep every table, column, constraint, and type the previous catalog relies on, or classify the migration as contract.";
const STALE_FIX = "Run okm generate.";

type HistoryEntry = {
  readonly id: string;
  readonly catalogHash: string;
  readonly steps: readonly PlanStep[];
  readonly plan: MigrationPlan;
  readonly catalog: Catalog;
};

type CheckFailure = {
  readonly code: string;
  readonly message: string;
  readonly fix: string;
};

/**
 * Runs `okm migrate verify` for the project in `cwd`.
 *
 * A protected target is refused before any statement. The scratch schema is
 * dropped before this returns, including when a check fails. The command does
 * not take `--allow-protected`.
 *
 * @param cwd - Project directory
 * @param flags - `--target`, pooler, and the timeout flags. Protection is ignored
 * @param options - `--provision` also compares a snapshot install with a full replay
 * @returns `ok N migrations`, then {@link CHECK_REPLAY_LIMIT}, then skipped
 *   statements and reprint warnings
 */
export async function checkMigrations(
  project: string | ProjectContext,
  flags: InvokeFlags,
  options?: { readonly provision?: boolean },
): Promise<string> {
  const { cwd } = asProject(project);
  const opened = await openProject(project);
  const directory = projectPath(cwd, opened.config.migrations ?? "migrations");
  // Read once: the replay below needs the findings, and so does a target that fails before it.
  let read: Promise<readonly CheckFailure[]> | undefined;
  const siblings = (): Promise<readonly CheckFailure[]> =>
    (read ??= siblingFailures(directory, opened.config));
  try {
    return await checkOpened(cwd, opened, directory, flags, options, siblings);
  } catch (error) {
    throw await withSiblingFindings(error, siblings);
  }
}

async function checkOpened(
  cwd: string,
  opened: Awaited<ReturnType<typeof openProject>>,
  directory: string,
  flags: InvokeFlags,
  options: { readonly provision?: boolean } | undefined,
  siblings: () => Promise<readonly CheckFailure[]>,
): Promise<string> {
  const target = selectTarget(opened.config, flags.target);
  const allowPooler = flags.allowPooler || opened.config.allowPooler === true;
  assertDirectConnection(target.url, allowPooler);
  const eventLine = await checkEventTriggers(target.url, opened.built.catalog);
  if (target.protected) {
    throw new OkmError(
      "OKM1850",
      `okm migrate verify writes a scratch schema and refuses protected target ${target.name} (${protectionReason(target)}). Point it at a throwaway Postgres.`,
      {
        kind: "forbidden",
        fix: {
          summary: "Point okm migrate verify at a throwaway Postgres.",
        },
      },
    );
  }
  assertSnapshots(cwd, opened.config, opened.built.catalog);
  await assertLiveExternal(
    target.url,
    opened.built.catalog,
    loadSnapshots(cwd, opened.config),
    opened.config.roles?.migration.name,
  );
  const history = readHistory(directory);
  const sibling = await siblings();
  const previous = previousFailures(history);
  const stale = staleFailure(history, opened.built.catalog);
  const lint = lintFailure(directory, history, opened.config.lintFrom);
  if (lint.length > 0) throwFailure([...sibling, ...previous, ...stale, ...lint]);
  refuseTransactionControl(history);
  const timed = withFlagTimeouts(opened.config, flags);
  if (options?.provision === true) {
    const equivalence = await proveSnapshot(timed, target.url, flags, history);
    if (equivalence !== undefined) throwFailure([equivalence]);
  }
  await assertCreatableExtensions(target.url, extensionCreates(history));
  const replayed = await replayHistory(timed, target.url, flags, history);
  const reprintErrors = replayed.reprints.filter((item) => item.severity === "error");
  const reprintWarnings = replayed.reprints.filter((item) => item.severity === "warning");
  const failures = [...sibling, ...replayed.failures, ...previous, ...stale, ...lint];
  if (reprintErrors.length > 0) {
    const refusal = lintRefusal(reprintErrors);
    failures.push({ code: refusal.code, message: refusal.message, fix: refusal.fix.summary });
  }
  if (failures.length > 0) throwFailure(failures, reprintWarnings);
  const summary = `ok ${String(history.length)} migrations\n${CHECK_REPLAY_LIMIT}\n`;
  const skipped = replayed.skips.length === 0 ? "" : `${replayed.skips.join("\n")}\n`;
  return `${summary}${eventLine}${skipped}${formatFindings(reprintWarnings)}`;
}

/**
 * Objects in `before` that `after` no longer satisfies.
 *
 * A table, column, constraint, or type that disappeared is a gap. A column
 * whose type changed is a gap. Nullability tightened without a default is a
 * gap. An added object is not, and neither is an added enum label.
 *
 * @param before - Previous release catalog
 * @param after - Catalog the migration stores
 * @returns One sentence per gap, in catalog order
 */
export function previousCatalogGaps(before: Catalog, after: Catalog): readonly string[] {
  const afterBy = new Map(after.objects.map((object) => [identityKey(object.identity), object]));
  const gaps: string[] = [];
  for (const object of before.objects) {
    if (!checkedKind(object.kind)) continue;
    const next = afterBy.get(identityKey(object.identity));
    if (next === undefined || next.kind !== object.kind) {
      gaps.push(`${objectLabel(object)} is missing`);
      continue;
    }
    if (object.kind === "column" && next.kind === "column") {
      gaps.push(...columnGaps(object, next));
    }
    if (
      object.kind === "type" &&
      next.kind === "type" &&
      !sameType(object.definition, next.definition)
    ) {
      gaps.push(`${objectLabel(object)} changed`);
    }
  }
  return gaps;
}

/**
 * Class of a migration, from step kinds.
 *
 * A step with no kind is planned from `before` to `after` instead. The
 * `-- class:` comment is not read.
 *
 * @param plan - Parsed migration file
 * @param before - Catalog before the migration
 * @param after - Catalog the file stores
 * @returns The strictest recomputed class
 */
export function recomputedMigrationClass(
  plan: MigrationPlan,
  before: Catalog,
  after: Catalog,
): MigrationClass {
  if (plan.steps.length === 0) return "expand";
  if (plan.steps.some((step) => step.kind === undefined)) {
    return planMigration({ before, after, name: plan.name, placed: true }).class;
  }
  return strictestClass(plan.steps.map((step) => classOf(step.kind ?? "raw-sql")));
}

/**
 * Whether a previous-catalog gap is allowed.
 *
 * The recomputed class must be `contract`. A file whose steps are classified
 * `expand`, including a hand-edited `-- class:` line, does not allow the gap.
 *
 * @param plan - Parsed migration file
 * @param before - Catalog before the migration
 * @param after - Catalog the file stores
 * @returns `true` when the gap may stand
 */
export function migrationAllowsPreviousGaps(
  plan: MigrationPlan,
  before: Catalog,
  after: Catalog,
): boolean {
  return recomputedMigrationClass(plan, before, after) === "contract" && plan.class !== "expand";
}

/** One failure per group. The targets are read only when a group exists. */
async function siblingFailures(
  directory: string,
  config: MigrateConfig,
): Promise<readonly CheckFailure[]> {
  const groups = siblingGroups(directory);
  if (groups.length === 0) return [];
  const runs = await readRuns(config);
  return groups.map((group) => ({
    code: PREVIOUS_CODE,
    message: siblingSentence(group, runs),
    fix: siblingFix(group, runs),
  }));
}

/** No configured target has no history to read, which is not the same as no file having run. */
async function readRuns(config: MigrateConfig): Promise<SiblingRuns> {
  try {
    if (listTargets(config).length === 0) return NOTHING_READ;
    return await (
      await (siblingRunsModule ??= import("./sibling-runs.js"))
    ).readSiblingRuns(config);
  } catch {
    return NOTHING_READ;
  }
}

/**
 * Prints the sibling findings before a failure of the target itself.
 *
 * A check that cannot select or reach its target stops at that error and used to say nothing
 * about two files that share a number. The findings come first, then the target's own error is
 * thrown unchanged, so the exit code stays the target failure's. The history of an unusable
 * target was not read, so the keeper is not confirmed and no file is advised for deletion. A
 * `--json` run carries the findings as warnings instead.
 *
 * @param error - What the check threw
 * @param siblings - The findings, read at most once
 * @returns `error`, to throw
 */
async function withSiblingFindings(
  error: unknown,
  siblings: () => Promise<readonly CheckFailure[]>,
): Promise<unknown> {
  if (!isTargetFailure(error)) return error;
  const found = await siblings().catch((): readonly CheckFailure[] => []);
  if (found.length === 0 || typeof error !== "object" || error === null) return error;
  for (const failure of found) {
    const finding = new OkmError(failure.code, failure.message, { fix: { summary: failure.fix } });
    cliNote(failureText(finding).trimEnd());
  }
  return attachPartial(error, {
    data: {},
    warnings: found.map((failure) => ({
      code: failure.code,
      summary: failure.message,
      fix: failure.fix,
    })),
    outFile: null,
  });
}

/** The target is missing or ambiguous (OKM1845, OKM1853), or does not answer (exit 5). */
function isTargetFailure(error: unknown): boolean {
  if (error instanceof OkmError && (error.code === "OKM1845" || error.code === "OKM1853")) {
    return true;
  }
  return exitCodeFor(error) === 5;
}

function previousFailures(history: readonly HistoryEntry[]): readonly CheckFailure[] {
  const failures: CheckFailure[] = [];
  let before = catalog([]);
  for (const migration of history) {
    const gaps = previousCatalogGaps(before, migration.catalog);
    if (
      gaps.length > 0 &&
      !migrationAllowsPreviousGaps(migration.plan, before, migration.catalog)
    ) {
      const stated =
        migration.plan.class === "expand"
          ? "expand"
          : recomputedMigrationClass(migration.plan, before, migration.catalog);
      failures.push({
        code: PREVIOUS_CODE,
        message: `${migration.id}: previous catalog is not satisfied (${gaps.join("; ")}). The migration is classified ${stated}.`,
        fix: PREVIOUS_FIX,
      });
    }
    before = migration.catalog;
  }
  return failures;
}

function staleFailure(history: readonly HistoryEntry[], head: Catalog): readonly CheckFailure[] {
  const last = history.at(-1)?.catalog ?? catalog([]);
  if (catalogsEqual(last, head)) return [];
  // Align with generate: an empty plan (external-only drift after a re-stamp)
  // is not a stale head (B-45).
  if (planMigration({ before: last, after: head, name: "stale", placed: true }).steps.length === 0)
    return [];
  return [
    {
      code: STALE_CODE,
      message: "The last migration's catalog does not match the schema.",
      fix: STALE_FIX,
    },
  ];
}

function lintFailure(
  directory: string,
  history: readonly HistoryEntry[],
  lintFrom: string | undefined,
): readonly CheckFailure[] {
  const findings = lintMigrationDirectory(directory, lintIds(history, lintFrom));
  if (!hasError(findings)) return [];
  const refusal = lintRefusal(findings);
  return [{ code: refusal.code, message: refusal.message, fix: refusal.fix.summary }];
}

function lintIds(
  history: readonly HistoryEntry[],
  lintFrom: string | undefined,
): ReadonlySet<string> | undefined {
  if (lintFrom === undefined) return undefined;
  const ids = history.map((migration) => migration.id);
  const start = ids.indexOf(lintFrom);
  if (start < 0) {
    throw new OkmError("invalid", `lintFrom ${lintFrom} is not a migration id.`, {
      fix: {
        summary:
          "Set lintFrom to a migration id. Files before that id are the adoption baseline and are not linted.",
      },
    });
  }
  return new Set(ids.slice(start));
}

function withFlagTimeouts(config: MigrateConfig, flags: InvokeFlags): MigrateConfig {
  if (flags.lockTimeoutMs === undefined && flags.statementTimeoutMs === undefined) return config;
  return {
    ...config,
    timeouts: {
      ...config.timeouts,
      ...(flags.lockTimeoutMs !== undefined ? { lock: flags.lockTimeoutMs } : {}),
      ...(flags.statementTimeoutMs !== undefined ? { statement: flags.statementTimeoutMs } : {}),
    },
  };
}

async function proveSnapshot(
  config: MigrateConfig,
  url: string,
  flags: InvokeFlags,
  history: readonly HistoryEntry[],
): Promise<CheckFailure | undefined> {
  const provided = `${CHECK_SCHEMA_PREFIX}p${crypto.randomUUID().replaceAll("-", "")}`;
  const replayed = `${CHECK_SCHEMA_PREFIX}r${crypto.randomUUID().replaceAll("-", "")}`;
  const difference = await proveCheckSnapshot(
    url,
    provided,
    replayed,
    config,
    flags.allowPooler || config.allowPooler === true,
    history,
  );
  if (difference === undefined) return undefined;
  return {
    code: "OKM1521",
    message: `Provisioning from the snapshot does not match the replayed history.\n${difference}`,
    fix: "Regenerate the snapshot from the history. okm migrate verify --provision is the command that reports this.",
  };
}

async function replayHistory(
  config: MigrateConfig,
  url: string,
  flags: InvokeFlags,
  history: readonly HistoryEntry[],
): Promise<{
  readonly failures: readonly CheckFailure[];
  readonly skips: readonly string[];
  readonly reprints: readonly Finding[];
}> {
  if (history.length === 0) return { failures: [], skips: [], reprints: [] };
  const scratch = `${CHECK_SCHEMA_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
  const outcome = await replayCheckHistory(
    url,
    scratch,
    config,
    flags.allowPooler || config.allowPooler === true,
    history,
  );
  if (outcome.stop === undefined) {
    return { failures: [], skips: outcome.skips, reprints: outcome.reprints };
  }
  return {
    failures: [
      historyFailure(history, outcome.stop.index, outcome.stop.back, outcome.stop.extensions),
    ],
    skips: outcome.skips,
    reprints: outcome.reprints,
  };
}

function extensionCreates(history: readonly HistoryEntry[]): readonly string[] {
  const names: string[] = [];
  for (const migration of history) {
    for (const step of migration.steps) {
      const name = createExtensionName(step.sql);
      if (name !== undefined) names.push(name);
    }
  }
  return names;
}

function refuseTransactionControl(history: readonly HistoryEntry[]): void {
  for (const migration of history) {
    migration.steps.forEach((step, index) => {
      const word = transactionControl(step.sql);
      if (word === undefined) return;
      throw new OkmError(
        "OKM1551",
        `Migration ${migration.id} step ${String(index + 1)} contains ${word}.`,
        {
          fix: {
            summary:
              "Remove transaction control from the step. okm migrate verify replays one transaction and rolls it back.",
          },
        },
      );
    });
  }
}

function historyFailure(
  history: readonly HistoryEntry[],
  index: number,
  back: MigrationPlan,
  extensions?: readonly { readonly name: string; readonly want: string; readonly have: string }[],
): CheckFailure {
  const migration = history[index];
  const id = migration?.id ?? "migration";
  const fork = migration === undefined ? undefined : forkMessage(history, index);
  if (fork !== undefined) return { code: HISTORY_CODE, message: fork, fix: FORK_FIX };
  if (extensions !== undefined && extensions.length > 0) {
    const named = extensions
      .map((item) => `Extension ${item.name} needs ${item.want}. The server has ${item.have}.`)
      .join(" ");
    return {
      code: "OKM1812",
      message: `${id}: ${named} Run okm ext verify.`,
      fix: "Run okm ext verify. Install a version the declaration accepts, or change the pin.",
    };
  }
  const steps = back.steps.map((step) => step.sql).join("\n");
  return {
    code: HISTORY_CODE,
    message: `${id}: history differs from the stored catalog\n${steps}`,
    fix: HISTORY_FIX,
  };
}

function forkMessage(history: readonly HistoryEntry[], index: number): string | undefined {
  const current = history[index];
  const previous = history[index - 1];
  if (current === undefined || previous === undefined) return undefined;
  if (samePlan(previous.catalog, current.catalog, current.plan)) return undefined;
  for (let parentIndex = 0; parentIndex < index; parentIndex += 1) {
    const parent = parentIndex === 0 ? catalog([]) : history[parentIndex - 1]?.catalog;
    if (parent === undefined) continue;
    if (!samePlan(parent, current.catalog, current.plan)) continue;
    return `migration ${current.id} was generated from a different parent than ${previous.id}`;
  }
  return undefined;
}

function samePlan(before: Catalog, after: Catalog, file: MigrationPlan): boolean {
  try {
    return sameSql(planMigration({ before, after, name: "parent", placed: true }), file);
  } catch (error) {
    if (error instanceof OkmError && error.code === "OKM1530") return false;
    throw error;
  }
}

function sameSql(planned: MigrationPlan, file: MigrationPlan): boolean {
  if (planned.steps.length !== file.steps.length) return false;
  return planned.steps.every(
    (step, index) => comparable(step.sql) === comparable(file.steps[index]?.sql ?? ""),
  );
}

/** A file written before `create extension` printed `if not exists` is the same plan. */
function comparable(sql: string): string {
  return sql.replace(/^create extension if not exists /, "create extension ");
}

function readHistory(directory: string): readonly HistoryEntry[] {
  return loadMigrations(directory).map((migration) => ({
    id: migration.id,
    catalogHash: migration.catalogHash,
    steps: migration.steps,
    plan: readMigrationPlan(join(directory, `${migration.id}.sql`)),
    catalog: parseCatalog(readFileSync(join(directory, `${migration.id}.catalog.json`), "utf8")),
  }));
}

function throwFailure(failures: readonly CheckFailure[], warnings: readonly Finding[] = []): never {
  const first = failures[0];
  if (first === undefined) throw new Error("okm migrate verify has no failure to report.");
  // The CLI prints `error <first code>:` before the message, so the first line carries no code.
  // Later findings are indented under it, and repeat a code only when it differs from the first.
  const message = failures
    .map((failure, index) => {
      if (index === 0) return failure.message;
      return `  ${failure.code === first.code ? "" : `${failure.code} `}${failure.message}`;
    })
    .join("\n");
  const notes = formatFindings(warnings).trim();
  const text = notes.length === 0 ? message : `${message}\n${notes}`;
  throw new OkmError(first.code, text, { fix: { summary: first.fix } });
}

function checkedKind(kind: CatalogObject["kind"]): boolean {
  return kind === "table" || kind === "column" || kind === "constraint" || kind === "type";
}

function columnGaps(before: ColumnObject, after: ColumnObject): readonly string[] {
  const gaps: string[] = [];
  const place = objectLabel(before);
  if (
    canonicalTypeName(before.definition.dataType) !== canonicalTypeName(after.definition.dataType)
  ) {
    gaps.push(
      `${place} changed type from ${before.definition.dataType} to ${after.definition.dataType}`,
    );
  }
  if (before.definition.nullable && !after.definition.nullable && !columnHasDefault(after)) {
    gaps.push(`${place} nullability tightened without a default`);
  }
  return gaps;
}

function columnHasDefault(column: ColumnObject): boolean {
  return (
    column.definition.defaultExpression !== undefined ||
    column.definition.identity !== undefined ||
    column.definition.generated !== undefined
  );
}

function sameType(before: TypeDefinition, after: TypeDefinition): boolean {
  const beforeDomain = isDomain(before);
  const afterDomain = isDomain(after);
  if (beforeDomain !== afterDomain) return false;
  if (beforeDomain && afterDomain) {
    return (
      canonicalTypeName(before.base) === canonicalTypeName(after.base) &&
      before.check === after.check
    );
  }
  if (!beforeDomain && !afterDomain) {
    if (isComposite(before) || isComposite(after)) {
      return isComposite(before) && isComposite(after) && sameComposite(before, after);
    }
    if (isRange(before) || isRange(after)) {
      return (
        isRange(before) &&
        isRange(after) &&
        canonicalTypeName(before.subtype) === canonicalTypeName(after.subtype) &&
        before.subtypeDiff === after.subtypeDiff &&
        before.collation === after.collation &&
        before.multirange === after.multirange
      );
    }
    // Added labels are expand: readers of the previous catalog still see
    // every label they knew, in the same order.
    const kept = after.labels.filter((label) => before.labels.includes(label));
    return (
      kept.length === before.labels.length && kept.every((label, i) => label === before.labels[i])
    );
  }
  return false;
}

function sameComposite(
  before: Extract<TypeDefinition, { readonly fields: readonly unknown[] }>,
  after: Extract<TypeDefinition, { readonly fields: readonly unknown[] }>,
): boolean {
  // An added field that may be null is expand: a value written without it is still valid.
  const known = new Set(before.fields.map((field) => field.name));
  if (after.fields.some((field) => !known.has(field.name) && !field.nullable)) return false;
  const right = new Map(after.fields.map((field) => [field.name, field]));
  for (const field of before.fields) {
    const match = right.get(field.name);
    if (
      match === undefined ||
      match.dataType !== field.dataType ||
      match.nullable !== field.nullable
    ) {
      return false;
    }
  }
  return true;
}

function objectLabel(object: CatalogObject): string {
  if (object.kind === "column" || object.kind === "constraint") {
    return `${object.kind} ${object.identity.parent.name}.${object.identity.name}`;
  }
  if (object.kind === "table" || object.kind === "type") {
    return `${object.kind} ${object.identity.name}`;
  }
  return object.kind;
}
