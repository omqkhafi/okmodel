/**
 * `okm build`, `okm generate`, `okm check`, and `okm migrate plan`.
 *
 * Build writes the catalog it already validated. Check and dev read
 * `.catalog`, which runs that validation. Generate writes SQL only.
 */

import { withAuthoredText } from "./authored-text.js";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { catalog } from "../../contracts/catalog/build.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { isRange } from "../../contracts/catalog/range.js";
import {
  catalogFileText,
  catalogHash,
  serializeCatalog,
  settleChecks,
  startupCatalog,
  startupRecord,
} from "../../contracts/catalog/document.js";
import { sha256 } from "../../contracts/sha256.js";
import { OkmError } from "../../contracts/error.js";
import { asMigrationRole } from "./as-role.js";
import "../../dialects/pg/policy.js";
import { coversSelect } from "../../contracts/catalog/policy.js";
import { withDeclaredRoutines } from "./routine-names.js";
import { normalizeRoles } from "../../dialects/pg/role/config.js";
import { resolveRoleTokens } from "../../dialects/pg/event/tags.js";
import { assertProjectWarnings } from "../../runtime/warnings/config.js";
import { missingPostgres, tagOutcome } from "../cli/outcome.js";
import { cliNote, cliNotice } from "../cli/notices.js";
import { assertSupported, formatEmulation } from "../capabilities/check.js";
import { POSTGRES_FEATURES } from "../capabilities/postgres.js";
import { featuresUsed } from "../capabilities/used.js";
import { attachCliDetail } from "../errors/shape.js";
import { schemaDeclarations, type DeclaredRename } from "../../dialects/pg/declarations.js";
import { sealGenerated } from "../../dialects/pg/generated-print.js";
import { emitRowTypes, jsonColumnTypes } from "../../dialects/pg/emit.js";
import { stampOwnership, tableOwner } from "../../dialects/pg/owner.js";
import { grantsNeedRoles } from "../../dialects/pg/role/grants.js";
import { readGrants, rememberGrants } from "../../dialects/pg/role/grant-slot.js";
import { attachRoles, type RolesInput, type TableExposure } from "../../dialects/pg/role/index.js";
import type { BuiltSchema } from "../../dialects/pg/schema.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { Catalog, CatalogObject, PolicyObject } from "../../contracts/catalog/types.js";
import { compareText } from "../../contracts/catalog/object.js";
import { assertNotEnforcedDeclared, assertVirtualDeclared } from "./requirements.js";
import { vectorSources } from "./vector-sources.js";
import { batchSizeField } from "./backfill.js";
import { type MigrateConfig } from "./config.js";
import { checkConfig } from "./config-check.js";
import {
  assertLiveExternal,
  assertSnapshots,
  catalogNamespace,
  couplingFindings,
  externalNamespaceMap,
  loadSnapshots,
  renderExport,
} from "./export.js";
import { strictestClass } from "./classify.js";
import { assertKnownClasses, loadMigrations, readSnapshot, snapshotByHash } from "./files.js";
import { recordedOwners, replayOwners, withOwners } from "./sequence-owners.js";
import { declaredPlacement, placeCatalog } from "../../dialects/pg/place-catalog.js";
import type { ApplyRefusalRecord } from "./status.js";
import { stepTables } from "./weight.js";
import { annotateLock, readRowEstimates, renameAliases, type RowEstimate } from "./estimate.js";
import { OPTIONAL_CONNECT_SECONDS, SKIPPED_READ_NOTE, skippableRead } from "./optional-read.js";
import {
  assertTargetAlias,
  assertTargetPolicy,
  listTargets,
  selectTarget,
  type InvokeFlags,
} from "./policy.js";
import { refuseAmbiguousConfigs } from "./discover.js";
import { asProject, CONFIG_FILE, projectPath, type ProjectContext } from "./paths.js";
import { importProjectFile } from "./project-import.js";
import { readUnpulled, unpulledKeys } from "./unpulled.js";
import { headTenancyRecord, tenancyRecordOf, type TenancyRecord } from "./tenancy-record.js";
import { formatPlanJson, type WeightEstimate } from "./plan-json.js";
import type { Fill, ProbeCount } from "./data-probe.js";
import type { RowViolation } from "./row-violations.js";
import {
  columnSwaps,
  formatPlan,
  planStatements,
  requiredChanges,
  staleRenames,
  type ColumnSwap,
  type MigrationPlan,
  type PlanStep,
} from "./plan.js";

/** Flags and the terminal shared by generate and plan. */
type DataOptions = {
  readonly renames?: readonly string[];
  readonly dropAndAdd?: boolean;
  readonly fills?: readonly string[];
  /** `--ack CODE=reason` values. */
  readonly allows?: readonly string[];
  readonly terminal?: boolean;
  readonly ask?: (label: string) => Promise<string>;
  readonly write?: (text: string) => void;
  readonly url?: string;
};
import { allowFindings, listAllows, type AllowEntry } from "./allows.js";
import {
  acknowledge,
  applyAllowFlags,
  parseAllowFlags,
  plannedAllows,
  unacknowledged,
  type ConfirmAllows,
} from "./confirm-allow.js";
import { projectFilterUses } from "./filter-scan.js";
import { assertNoSiblings, siblingGroups } from "./siblings.js";
import {
  hasError,
  lintCatalog,
  lintMigrationDirectory,
  lintPlan,
  lintRefusal,
  type Finding,
} from "./lint.js";
import {
  adviceForMajor,
  adviceRefusal,
  schemaAdvice,
  type IgnoreReport,
  type SchemaAdvice,
} from "./schema-rules.js";
import { readReference, type ReferenceTable } from "./reference.js";
import type { SessionKeyRow } from "./session-keys.js";
import { unverifiedReason, type Unverified } from "./scratch-unverified.js";
import { parseReplace } from "./values.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let siblingRunsModule: Promise<typeof import("./sibling-runs.js")> | undefined;
let rowViolationsModule: Promise<typeof import("./row-violations.js")> | undefined;
let dataQuestionsModule: Promise<typeof import("./data-questions.js")> | undefined;
let generatedCheckModule: Promise<typeof import("./generated-check.js")> | undefined;
let generatedProbeModule: Promise<typeof import("./generated-probe.js")> | undefined;
let leftoverIndexModule: Promise<typeof import("./leftover-index.js")> | undefined;
let dataSpliceModule: Promise<typeof import("./data-splice.js")> | undefined;
let dataProbeModule: Promise<typeof import("./data-probe.js")> | undefined;
let statusModule: Promise<typeof import("./status.js")> | undefined;
let commandModule: Promise<typeof import("../describe/command.js")> | undefined;
let indexRulesModule: Promise<typeof import("./index-rules.js")> | undefined;
let driftModule: Promise<typeof import("./drift.js")> | undefined;
let serverRequirementsModule: Promise<typeof import("./server-requirements.js")> | undefined;
let partitionMaintainModule: Promise<typeof import("./partition-maintain.js")> | undefined;
let tenancyCheckModule: Promise<typeof import("./tenancy-check.js")> | undefined;
let sessionKeyCheckModule: Promise<typeof import("./session-key-check.js")> | undefined;
let postgresjsModule: Promise<typeof import("../../adapters/pg/postgresjs.js")> | undefined;
let replicationCheckModule: Promise<typeof import("./replication-check.js")> | undefined;
let weightModule: Promise<typeof import("./weight.js")> | undefined;
let driverUrlModule: Promise<typeof import("./driver-url.js")> | undefined;
let postgresModule: Promise<typeof import("postgres")> | undefined;
let configModule: Promise<typeof import("../../dialects/pg/role/config.js")> | undefined;

export type { ProjectContext };

type Built = BuiltSchema<readonly AnyTable[]>;

type Previous = {
  readonly catalog: Catalog;
};

/**
 * Validates the schema and writes `.okm/`.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @returns The output directory and emulation notes. Notes are empty when every used feature is native
 */
export async function buildProject(
  project: string | ProjectContext,
): Promise<{ readonly directory: string; readonly emulation: string }> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const built = withRoles(await loadSchema(cwd, config.schema), config, cwd);
  return {
    directory: writeArtifact(cwd, config, built),
    emulation: featureNotes(built.catalog),
  };
}

/**
 * Plans the current schema against the latest snapshot and writes SQL.
 *
 * An empty plan writes nothing. A pending migration that still has an error
 * finding is returned again, so a retry does not look clean. The file is SQL,
 * not TypeScript.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param name - Migration name
 * @param flags - `--replace` values
 * @param confirm - Asked about each step that `okm migrate apply` would refuse. A reason writes `-- okm-allow` on those steps. Absent without a terminal
 * @returns The SQL path and lint findings, or `undefined` when nothing changed
 * @throws OkmError OKM1510 when a step has no `--ack` reason and `confirm` is absent or declines. Nothing is written
 */
export async function generateProject(
  project: string | ProjectContext,
  name: string,
  flags: readonly string[],
  confirm?: ConfirmAllows,
  data?: DataOptions,
): Promise<
  | { readonly path: string; readonly findings: readonly Finding[]; readonly preface?: string }
  | undefined
> {
  const { cwd } = asProject(project);
  const opened = await openProject(project);
  const migrationsDirectory = projectPath(cwd, opened.config.migrations ?? "migrations");
  if (siblingGroups(migrationsDirectory).length > 0) {
    const { readSiblingRuns } = await (siblingRunsModule ??= import("./sibling-runs.js"));
    assertNoSiblings(migrationsDirectory, undefined, await readSiblingRuns(opened.config));
  }
  const shaped = await shapePlan(opened, name, flags, data, "generate");
  if (shaped.unreachable) cliNote(SKIPPED_READ_NOTE);
  if (shaped.note !== undefined) cliNote(shaped.note);
  writeArtifact(cwd, shaped.config, shaped.built);
  const directory = projectPath(cwd, shaped.config.migrations ?? "migrations");
  // A partition rule can change with no SQL. The migration still carries the
  // new catalog, so the hash advances.
  if (!writesMigration(shaped.plan, opened.previous, shaped.built.catalog)) {
    return pendingLint(directory);
  }
  let plan = shaped.plan;
  let findings = lintPrepared(shaped);
  const stored = await storedRows(shaped);
  const planned = withStoredRows(
    confirm === undefined
      ? plannedAllows(plan, findings)
      : await notedAllows(plan, findings, shaped),
    stored,
  );
  const flagged = parseAllowFlags(data?.allows ?? []);
  if (planned.length > 0 || flagged.size > 0) {
    const applied = applyAllowFlags(planned, flagged);
    const reasons = [...applied.given];
    // A constraint no stored row fails needs no promise. The file records what was counted.
    const clean = applied.left.filter((item) => countedClean(item, stored));
    reasons.push(...clean.map(({ step, code }) => ({ step, code, reason: COUNTED_CLEAN })));
    const left = applied.left.filter((item) => !clean.includes(item));
    for (const item of applied.given) noteAcknowledgedRows(item, stored);
    if (left.length > 0) {
      const failing = stored.filter((item) => item.failing);
      if (confirm === undefined && failing.length > 0) {
        const { rowViolationError } = await (rowViolationsModule ??= import("./row-violations.js"));
        throw rowViolationError(failing, "generate");
      }
      if (confirm === undefined) throw unacknowledged(left, rerunCommand(name, flags, data));
      const reason = await confirm(left);
      if (reason === undefined) {
        throw new OkmError("OKM1510", "The migration was not acknowledged. Nothing was written.", {
          fix: {
            summary:
              "Change the schema so the step is gone, or run okm generate again and answer y.",
          },
        });
      }
      reasons.push(...left.map(({ step, code }) => ({ step, code, reason })));
    }
    plan = acknowledge(plan, reasons);
    findings = lintPrepared({ ...shaped, plan });
  }
  if (hasError(findings)) throw lintRefusal(findings);
  mkdirSync(directory, { recursive: true });
  const firstMigration = !hasMigrationSql(directory);
  const base = `${nextNumber(directory)}_${safeName(name)}`;
  const sqlPath = join(directory, `${base}.sql`);
  writeFileSync(sqlPath, formatPlan(plan));
  const owners = replayOwners(recordedOwners(opened.previous) ?? new Map(), plan.steps);
  const snapshot = withOwners(shaped.built.catalog, owners);
  writeFileSync(join(directory, `${base}.catalog.json`), serializeCatalog(snapshot));
  if (firstMigration) writeGitAttributes(cwd);
  const preface = prefaceOf(sqlPath, shaped);
  return { path: sqlPath, findings, ...(preface === undefined ? {} : { preface }) };
}

/** Whether `okm generate` writes a file for this plan. `false` is its "no changes". */
function writesMigration(plan: MigrationPlan, stored: Catalog, next: Catalog): boolean {
  return plan.steps.length > 0 || storedOnlyChange(stored, next);
}

/**
 * Whether `okm generate` would write a migration for the schema, compared on the server at `url`.
 *
 * `okm migrate verify` calls a head stale by this, so the two commands cannot disagree about two
 * spellings of one expression. A server that does not answer leaves the plan of the written texts.
 *
 * @param opened - Result of {@link openProject}
 * @param url - The database that prints both catalogs
 * @returns `false` when there is nothing to generate
 */
export async function hasSchemaChange(
  opened: Awaited<ReturnType<typeof openProject>>,
  url: string,
): Promise<boolean> {
  const { plan } = await comparedPlan(opened, "stale", [], { url });
  return writesMigration(plan, opened.previous, opened.built.catalog);
}

/**
 * Whether the schema changed something only the stored catalog holds.
 *
 * A partition rule (`ahead`, `keep`) and an array rank (`dims`) plan no SQL
 * when the children already exist or PostgreSQL ignores the change, and nor
 * does the edge from a domain to the range it is over, which a snapshot written
 * before the edge was recorded does not have, and what {@link startupRecord}
 * returns for a policy or a function. With an empty plan they still
 * need a migration, because `okm_meta` records the
 * catalog hash and `connect()` compares it. Any other catalog difference with
 * an empty plan stays "no changes".
 *
 * @param stored - Latest snapshot
 * @param next - Catalog the schema builds
 */
function storedOnlyChange(stored: Catalog, next: Catalog): boolean {
  const previous = withDeclaredRoutines(stored, next);
  const records = new Map<string, string>();
  const rules = new Map<string, string>();
  const types = new Map<string, string>();
  const domains = new Map<string, CatalogObject>();
  const ranges = new Set<string>();
  for (const object of previous.objects) {
    const key = identityKey(object.identity);
    if (object.kind === "table" && object.definition.partition !== undefined) {
      rules.set(key, JSON.stringify(object.definition.partition.rule ?? null));
    } else if (object.kind === "column") {
      types.set(key, object.definition.dataType);
    } else if (object.kind === "type" && isDomain(object.definition)) {
      domains.set(key, object);
    } else {
      records.set(key, startupRecord(object));
    }
  }
  for (const object of next.objects) {
    if (object.kind === "type" && isRange(object.definition)) ranges.add(object.identity.name);
  }
  for (const object of next.objects) {
    const key = identityKey(object.identity);
    if (object.kind === "table" && object.definition.partition !== undefined) {
      const was = rules.get(key);
      if (was !== undefined && was !== JSON.stringify(object.definition.partition.rule ?? null)) {
        return true;
      }
    } else if (object.kind === "column") {
      const was = types.get(key);
      if (was !== undefined && was !== object.definition.dataType) return true;
    } else if (object.kind === "type") {
      const was = domains.get(key);
      if (was !== undefined && gainedEdge(was, object, ranges)) return true;
    } else {
      const was = records.get(key);
      if (was !== undefined && was !== startupRecord(object)) return true;
    }
  }
  return false;
}

/** Whether a domain now depends on a range it did not depend on. */
function gainedEdge(was: CatalogObject, now: CatalogObject, ranges: ReadonlySet<string>): boolean {
  const named = (object: CatalogObject): readonly string[] =>
    object.dependencies.flatMap((edge) =>
      edge.target.kind === "type" && ranges.has(edge.target.name) ? [edge.target.name] : [],
    );
  const before = named(was);
  return named(now).some((name) => !before.includes(name));
}

/**
 * The pending SQL that still has an error finding, when the new plan is empty.
 *
 * @param directory - Migrations directory
 * @returns That file and its findings, or `undefined` when none remain
 */
async function shapePlan(
  opened: Awaited<ReturnType<typeof openProject>>,
  name: string,
  flags: readonly string[],
  data: DataOptions | undefined,
  mode: "generate" | "plan",
): Promise<{
  readonly config: MigrateConfig;
  readonly built: Built;
  readonly plan: MigrationPlan;
  readonly before: Catalog;
  readonly after: Catalog;
  readonly unreachable: boolean;
  readonly written?: LintCatalogs;
  readonly empty: ReadonlyMap<string, ProbeCount>;
  readonly fills: readonly Fill[];
  readonly lines: readonly string[];
  readonly note?: string;
  readonly renamed: boolean;
  readonly schema: string;
  readonly url?: string;
}> {
  const schema = catalogNamespace(opened.config);
  const url = data?.url ?? targetUrl(opened.config);
  const swaps = columnSwaps(opened.previous, opened.built.catalog, opened.renames);
  const choice: { extra: DeclaredRename[]; accept: ColumnSwap[] } = { extra: [], accept: [] };
  if (!swaps.blocked && swaps.clear.length > 0) {
    const { decideSwaps } = await (dataQuestionsModule ??= import("./data-questions.js"));
    const decidedSwaps = await decideSwaps({
      before: opened.previous,
      after: opened.built.catalog,
      renames: opened.renames,
      schema,
      ...(url === undefined ? {} : { url }),
      terminal: data?.terminal === true && mode === "generate",
      renameFlags: data?.renames ?? [],
      dropAndAdd: data?.dropAndAdd === true,
      ...(data?.ask === undefined ? {} : { ask: data.ask }),
      ...(data?.write === undefined ? {} : { write: data.write }),
    });
    choice.extra.push(...decidedSwaps.extra);
    choice.accept.push(...decidedSwaps.accept);
  }
  const { assertGeneratedImmutable } = await (generatedCheckModule ??=
    import("./generated-check.js"));
  const unverified = await assertGeneratedImmutable(
    opened.built.catalog,
    url,
    opened.config.roles?.migration.name,
  );
  const { parseFillFlag } = await (dataQuestionsModule ??= import("./data-questions.js"));
  const columnFills = (data?.fills ?? []).map((flag) => parseFillFlag(flag));
  const compared = await comparedPlan(
    opened,
    name,
    flags.map((flag) => parseReplace(flag)),
    {
      extraRenames: choice.extra,
      acceptSwaps: choice.accept,
      columnFills,
    },
  );
  if (url !== undefined && !compared.unreachable) {
    const { refuseGeneratedRowsOnTarget } = await (generatedProbeModule ??=
      import("./generated-probe.js"));
    await refuseGeneratedRowsOnTarget(url, schema, compared.plan.steps);
  }
  const live = compared.unreachable ? undefined : url;
  const renames = [...opened.renames, ...choice.extra];
  const changes = requiredChanges(opened.previous, opened.built.catalog, renames);
  let decided: {
    fills: readonly Fill[];
    lines: readonly string[];
    empty: ReadonlyMap<string, ProbeCount>;
    unfilled: readonly { readonly table: string; readonly column: string }[];
    note?: string;
  } = { fills: [], lines: [], empty: new Map(), unfilled: [] };
  if (changes.length > 0 || (data?.fills?.length ?? 0) > 0) {
    const { decideFills } = await (dataQuestionsModule ??= import("./data-questions.js"));
    decided = await decideFills({
      before: opened.previous,
      after: opened.built.catalog,
      schema,
      ...(live === undefined ? {} : { url: live }),
      mode,
      terminal: data?.terminal === true && mode === "generate",
      fillFlags: data?.fills ?? [],
      renames,
      ...(data?.ask === undefined ? {} : { ask: data.ask }),
      ...(data?.write === undefined ? {} : { write: data.write }),
    });
  }
  let plan = compared.plan;
  if (decided.fills.length > 0 || decided.unfilled.length > 0) {
    const { spliceFills } = await (dataSpliceModule ??= import("./data-splice.js"));
    plan = spliceFills(
      compared.plan,
      decided.fills,
      [opened.previous, opened.built.catalog, compared.before, compared.after],
      schema,
      opened.config.backfill?.batchSize,
      decided.unfilled,
    );
  }
  const partitions = opened.built.catalog.objects.some(
    (object) => object.kind === "table" && object.definition.partition !== undefined,
  );
  if (live !== undefined && partitions) {
    const { withLeftoverDrops } = await (leftoverIndexModule ??= import("./leftover-index.js"));
    const role = opened.config.roles?.migration.name;
    plan = await withLeftoverDrops(
      plan,
      { url: live, schema, ...(role === undefined ? {} : { role }) },
      loadMigrations(projectPath(opened.cwd, opened.config.migrations ?? "migrations")),
    );
  }
  return {
    config: opened.config,
    built: opened.built,
    plan,
    before: compared.before,
    after: compared.after,
    unreachable: compared.unreachable,
    ...(compared.written === undefined ? {} : { written: compared.written }),
    empty: decided.empty,
    fills: decided.fills,
    lines: [
      ...decided.lines,
      ...unverified.map((item) => `warn OKM2213 ${unverifiedReason(item)}`),
    ],
    ...(decided.note === undefined ? {} : { note: decided.note }),
    renamed: choice.extra.length > 0,
    schema,
    ...(live === undefined ? {} : { url: live }),
  };
}

/** The `okm generate` line a refusal asks the person to run again. */
function rerunCommand(
  name: string,
  flags: readonly string[],
  data: DataOptions | undefined,
): string {
  const quote = (value: string): string =>
    /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  const parts = ["okm generate", quote(name)];
  for (const flag of flags) parts.push("--replace", quote(flag));
  for (const flag of data?.renames ?? []) parts.push("--rename", quote(flag));
  if (data?.dropAndAdd === true) parts.push("--drop-and-add");
  for (const flag of data?.fills ?? []) parts.push("--fill", quote(flag));
  return parts.join(" ");
}

function targetUrl(config: MigrateConfig, invoke?: InvokeFlags): string | undefined {
  const targets = listTargets(config);
  if (invoke?.target !== undefined) return selectTarget(config, invoke.target).url;
  return targets.length === 1 ? targets[0]?.url : undefined;
}

/** What `-- okm-allow` says when the probe found no stored row failing the constraint. */
const COUNTED_CLEAN = "checked at okm generate: no stored row fails it";

/** Stored rows the new foreign keys and checks of this plan would reject. Empty with no target. */
async function storedRows(shaped: {
  readonly url?: string;
  readonly schema: string;
  readonly plan: MigrationPlan;
}): Promise<readonly RowViolation[]> {
  if (shaped.url === undefined) return [];
  const { probeRowViolations } = await (rowViolationsModule ??= import("./row-violations.js"));
  const found = await probeRowViolations(shaped.url, shaped.schema, shaped.plan.steps);
  return found === "unreachable" ? [] : found;
}

function rowsOf(
  item: { readonly step: number; readonly code: string },
  stored: readonly RowViolation[],
): RowViolation | undefined {
  return stored.find((hit) => hit.step === item.step && hit.code === item.code);
}

/** Adds the count and the keys to the question of a step the probe read. */
function withStoredRows(
  items: ReturnType<typeof plannedAllows>,
  stored: readonly RowViolation[],
): ReturnType<typeof plannedAllows> {
  return items.map((item) => {
    const hit = rowsOf(item, stored);
    return hit === undefined || item.holds !== undefined
      ? item
      : { ...item, holds: `${hit.text}. ` };
  });
}

function countedClean(
  item: { readonly step: number; readonly code: string },
  stored: readonly RowViolation[],
): boolean {
  const hit = rowsOf(item, stored);
  return hit !== undefined && hit.count.kind === "exact" && hit.count.n === 0;
}

function noteAcknowledgedRows(
  item: { readonly step: number; readonly code: string },
  stored: readonly RowViolation[],
): void {
  const hit = rowsOf(item, stored);
  if (hit === undefined || !hit.failing) return;
  cliNote(
    `note: ${hit.text}. The step is acknowledged, and okm migrate apply stops before changing anything while those rows remain.`,
  );
}

/** Planned steps, with the live row count on each column drop. */
async function notedAllows(
  plan: MigrationPlan,
  findings: readonly Finding[],
  shaped: { readonly url?: string; readonly schema: string },
): Promise<ReturnType<typeof plannedAllows>> {
  const items = plannedAllows(plan, findings);
  if (shaped.url === undefined || !items.some((item) => item.sql.includes("drop column")))
    return items;
  const { dropHolds, probeTarget } = await (dataProbeModule ??= import("./data-probe.js"));
  const parsed = items.map((item) => ({ item, column: columnOfDrop(item.sql) }));
  const hits = await probeTarget(
    shaped.url,
    shaped.schema,
    parsed.flatMap((item) =>
      item.column === undefined
        ? []
        : [{ table: item.column.table, column: item.column.column, which: "notNull" as const }],
    ),
  );
  if (hits === "unreachable") return items;
  return parsed.map(({ item, column }) => {
    if (column === undefined) return item;
    const count = hits.find(
      (hit) =>
        hit.table === column.table && hit.column === column.column && hit.which === "notNull",
    )?.count;
    const holds = dropHolds(column.column, count);
    return holds.length === 0 ? item : { ...item, holds };
  });
}

function columnOfDrop(
  sql: string,
): { readonly table: string; readonly column: string } | undefined {
  const match = /^alter table\s+(\S+)\s+drop column\s+(\S+)/.exec(sql);
  if (match === null) return undefined;
  const tableNames = [...(match[1] ?? "").matchAll(/"((?:[^"]|"")*)"/g)];
  const table = tableNames.at(-1)?.[1]?.replaceAll('""', '"') ?? match[1] ?? "";
  const quoted = /^"((?:[^"]|"")*)"$/.exec(match[2] ?? "");
  const column = quoted === null ? (match[2] ?? "") : (quoted[1] ?? "").replaceAll('""', '"');
  return { table, column };
}

function prefaceOf(
  path: string,
  shaped: {
    readonly lines: readonly string[];
    readonly fills: readonly Fill[];
    readonly renamed: boolean;
    readonly plan: MigrationPlan;
  },
): string | undefined {
  const lines = [...shaped.lines];
  const file = basename(path);
  if (shaped.fills.length > 0) {
    const batch =
      shaped.plan.steps.find((step) => step.backfill !== undefined)?.backfill?.batch ?? 1000;
    lines.push(
      `I wrote ${file}: fill in batches of ${batch.toLocaleString("en-US")}, add the check not valid, fill again, validate, set not null.`,
    );
  } else if (shaped.renamed) {
    lines.push(`I wrote ${file}. Nothing runs until you apply it.`);
  }
  if (lines.length === 0) return undefined;
  return `${lines.join("\n")}\n`;
}

function pendingLint(
  directory: string,
): { readonly path: string; readonly findings: readonly Finding[] } | undefined {
  const findings = lintMigrationDirectory(directory);
  if (!hasError(findings)) return undefined;
  const id = findings.find((item) => item.severity === "error")?.place.split(" ")[0];
  const path = id === undefined ? directory : join(directory, `${id}.sql`);
  return { path, findings };
}

/**
 * Plans and returns the text. Nothing is written.
 *
 * When one target is configured, or `--target` names one, and that database
 * answers, the printed lock lines include `pg_class` row estimates. No
 * target, several targets without `--target`, or a target that cannot be
 * reached leaves the text identical to {@link formatPlan}.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param name - Plan name
 * @param flags - `--replace` values
 * @param invoke - Target and protection flags, when the command passed them
 * @returns The plan, its lint findings, the human text, and the `--json` document. Both forms use the same lock lines
 */
export async function planProject(
  project: string | ProjectContext,
  name: string,
  flags: readonly string[],
  invoke?: InvokeFlags,
  data?: DataOptions,
): Promise<{
  readonly plan: MigrationPlan;
  readonly findings: readonly Finding[];
  readonly text: string;
  readonly json: string;
}> {
  const opened = await openProject(project);
  const url = data?.url ?? targetUrl(opened.config, invoke);
  const prepared = await shapePlan(
    opened,
    name,
    flags,
    { ...data, ...(url === undefined ? {} : { url }) },
    "plan",
  );
  let plan = prepared.plan;
  let findings = lintPrepared(prepared);
  let hashes = { from: catalogHash(prepared.before), to: catalogHash(prepared.after) };
  if (plan.steps.length === 0 && url !== undefined) {
    const pending = await pendingFiles(prepared.config, opened.cwd, name, url);
    if (pending !== undefined) {
      plan = pending.plan;
      findings = lintMigrationDirectory(pending.directory, pending.ids);
      hashes = pending.hashes;
    }
  }
  const locks = await planLockText(prepared.config, plan, invoke, prepared.unreachable);
  const stored = await storedRows({
    ...(prepared.url === undefined ? {} : { url: prepared.url }),
    schema: prepared.schema,
    plan,
  });
  if (prepared.unreachable || locks.skipped) cliNote(SKIPPED_READ_NOTE);
  let show = locks.annotate;
  let rows:
    | readonly ({ readonly emptyRows: number | string; readonly fill?: string } | undefined)[]
    | undefined;
  if (prepared.empty.size > 0) {
    const { annotateProbe, stepData } = await (dataProbeModule ??= import("./data-probe.js"));
    show = (step) => {
      const base = locks.annotate === undefined ? step.lock : locks.annotate(step);
      return annotateProbe(step, base, prepared.empty, prepared.fills);
    };
    rows = plan.steps.map((step) => stepData(step, prepared.empty, prepared.fills));
  }
  if (stored.length > 0) {
    const counted = show;
    show = (step) => {
      const base = counted === undefined ? step.lock : counted(step);
      const index = plan.steps.indexOf(step) + 1;
      const hit = stored.find((item) => item.step === index);
      return hit === undefined ? base : `${base}; ${hit.text}`;
    };
  }
  return {
    plan,
    findings,
    text: formatPlan(plan, show),
    json: formatPlanJson(
      plan,
      findings,
      show,
      {
        dialect: "postgres",
        fromCatalogHash: hashes.from,
        toCatalogHash: hashes.to,
      },
      rows,
      locks.weigh,
    ),
  };
}

/**
 * The steps of written migration files the target has not run.
 *
 * `okm migrate plan` prints these when the schema already matches the last
 * file: that file is the migration about to run, and its lock lines and row
 * estimates are what the person is asking for. A target that cannot be read,
 * has nothing pending, or has a head that none of the files produced (a
 * database made by `okm push`) leaves the plan empty.
 *
 * @param config - Project config
 * @param cwd - Project directory
 * @param name - Plan name
 * @param url - Target URL
 * @returns The pending steps as one plan, or `undefined`
 */
async function pendingFiles(
  config: MigrateConfig,
  cwd: string,
  name: string,
  url: string,
): Promise<
  | {
      readonly plan: MigrationPlan;
      readonly ids: ReadonlySet<string>;
      readonly directory: string;
      readonly hashes: { readonly from: string; readonly to: string };
    }
  | undefined
> {
  const directory = projectPath(cwd, config.migrations ?? "migrations");
  const migrations = loadMigrations(directory);
  const head = migrations.at(-1);
  if (head === undefined) return undefined;
  const namespace = catalogNamespace(config);
  let status;
  try {
    const { readTargetStatus } = await (statusModule ??= import("./status.js"));
    status = await readTargetStatus({
      url,
      target: name,
      protected: false,
      ...(namespace === "public" ? {} : { searchPath: namespace }),
      migrations,
      ...(config.roles !== undefined ? { migrationRole: config.roles.migration.name } : {}),
    });
  } catch (error) {
    if (error instanceof OkmError || !skippableRead(error)) throw error;
    return undefined;
  }
  const pending = new Set(status.pending);
  // A target with a recorded head and none of these files in its history was not made by
  // them (okm push, or another tool). Apply does not replay the files there.
  const total = migrations.reduce((count, migration) => count + migration.steps.length, 0);
  if (status.version !== "-" && pending.size === total) return undefined;
  const ids = new Set<string>();
  const steps = migrations.flatMap((migration) =>
    migration.steps.flatMap((step, index) => {
      if (!pending.has(`${migration.id}:${String(index)}`)) return [];
      ids.add(migration.id);
      // A file does not store the tables a step touches. The estimate needs them.
      return [{ ...step, tables: stepTables(step) }];
    }),
  );
  if (steps.length === 0) return undefined;
  return {
    plan: { name, class: strictestClass(steps.map((step) => step.class)), steps },
    ids,
    directory,
    hashes: { from: status.catalogHash, to: head.catalogHash },
  };
}

/**
 * Lint warnings from {@link checkProject}, plus an optional server-check notice.
 */
export type CheckProjectResult = {
  readonly findings: readonly Finding[];
  /**
   * Printed when the server checks did not run: several targets exist and
   * `--target` was omitted, or no target is configured and only lint ran.
   * Server major, extension, and drift checks did not run. Also printed when
   * the target has no `okm_meta`: the server checks ran and the comparison did not.
   */
  readonly notice?: string;
  /**
   * Comments on the database that the schema does not manage.
   * OKM leaves them in place. `okm pull` writes them.
   */
  readonly information?: readonly string[];
  /**
   * Emulated features this schema uses. Absent when there are none.
   * A refused feature throws OKM1860 before this returns.
   */
  readonly emulation?: string;
  /**
   * Project ignores from `defineConfig({ warnings })`, with `applied` or
   * `stale` on a rule `okm check` evaluates.
   *
   * Absent when the config lists none. `okm check` prints them.
   */
  readonly ignores?: readonly IgnoreReport[];
  /**
   * Scratch checks that did not run, because `@electric-sql/pglite` is not
   * installed and no scratch database was given. Each is also an OKM2213
   * finding in `advice`. Absent when every check ran.
   */
  readonly unverified?: readonly Unverified[];
  /**
   * Schema rule findings (OKM2101 to OKM2103) that are not ignored and not
   * `off`. Absent when there are none. A finding at level `error` throws
   * instead.
   */
  readonly advice?: readonly SchemaAdvice[];
  /**
   * Every `-- okm-allow` line in the migrations directory.
   *
   * Empty when there are none. A weak reason is already a warning in
   * `findings`.
   */
  readonly allows: readonly AllowEntry[];
  /**
   * `note: apply is refused here: ...`, on a protected target where apply
   * would refuse a pending contract or unclassified step. `check` itself
   * stays read-only and does not refuse.
   */
  readonly applyNote?: string;
  /**
   * `data.applyRefusals` for `okm check --json`.
   *
   * The same records `okm migrate status --json` returns, from
   * {@link applyRefusalsOf}. Absent when apply is not refused.
   */
  readonly applyRefusals?: readonly ApplyRefusalRecord[];
};

/**
 * Validates the schema, then reports stale renames and unlisted table files.
 *
 * When exactly one target is configured, or `--target` names one, the
 * read-only `check` and `drift` classes are allowed and a database that
 * already has `okm_meta` is compared with the schema. A difference is
 * OKM1520. Several targets and no `--target`, and a project with no target,
 * are OKM1853. `--lint-only` lints and does not open a database.
 *
 * The Postgres major (OKM1802 / OKM1803) is checked before author drift. A
 * missing extension is OKM1811 only when no applied or pending migration
 * creates it; that check runs after drift (#400).
 *
 * Lint findings are computed from the plan and the catalog before any
 * connection. An error finding is OKM1510. Warnings are returned.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @param flags - `--target`, when the caller passed one
 * @returns Warning findings and an optional skip notice. Errors throw
 */
export async function checkProject(
  project: string | ProjectContext,
  flags?: InvokeFlags,
  options?: { readonly lintOnly?: boolean },
): Promise<CheckProjectResult> {
  const noted: {
    applyNote?: string;
    applyRefusals?: readonly ApplyRefusalRecord[];
  } = {};
  try {
    return await checkOpenedProject(project, flags, options, noted);
  } catch (error) {
    // A drift failure is the output. The note that apply is refused follows it.
    if (noted.applyNote !== undefined) cliNote(noted.applyNote);
    throw error;
  }
}

async function checkOpenedProject(
  project: string | ProjectContext,
  flags: InvokeFlags | undefined,
  options: { readonly lintOnly?: boolean } | undefined,
  noted: {
    applyNote?: string;
    applyRefusals?: readonly ApplyRefusalRecord[];
  },
): Promise<CheckProjectResult> {
  const opened = await openProject(
    project,
    options?.lintOnly === true ? undefined : (config) => checkTargetMajor(config, flags),
  );
  const { cwd } = opened;
  const emulation = featureNotes(opened.built.catalog);
  const targets = listTargets(opened.config);
  assertTargetAlias(targets);
  if (opened.config.tables !== undefined) {
    const directory = projectPath(cwd, opened.config.tables);
    const files = existsSync(directory) ? readdirSync(directory) : [];
    const source = readFileSync(projectPath(cwd, opened.config.schema), "utf8");
    const missing = unlistedTableFiles(source, files);
    if (missing.length > 0) {
      throw attachCliDetail(
        new OkmError("OKM1024", `Table file not in schema: ${missing.join(", ")}.`, {
          fix: { summary: "Add the file's table to the schema() call that okm check reads." },
        }),
        { location: { file: projectPath(cwd, opened.config.schema) } },
      );
    }
  }
  assertSnapshots(cwd, opened.config, opened.built.catalog);
  const migrationsDirectory = projectPath(cwd, opened.config.migrations ?? "migrations");
  assertKnownClasses(migrationsDirectory);
  const { rawOnlineCheck } = await (commandModule ??= import("../describe/command.js"));
  const allows = listAllows(migrationsDirectory);
  const findings = [...(await offlineFindings(opened))];
  if (hasError(findings)) throw lintRefusal(findings);
  findings.push(...allowFindings(allows));
  const { assertIndexImmutable } = await (indexRulesModule ??= import("./index-rules.js"));
  const { assertGeneratedImmutable } = await (generatedCheckModule ??=
    import("./generated-check.js"));
  const unverified = [
    ...(await assertIndexImmutable(opened.built.catalog)),
    ...(await assertGeneratedImmutable(
      opened.built.catalog,
      targetUrl(opened.config, flags),
      opened.config.roles?.migration.name,
    )),
  ];
  const uses = projectFilterUses(cwd, opened.config);
  const advise = (noInherit?: ReadonlySet<string>): ReturnType<typeof schemaAdvice> =>
    schemaAdvice(
      opened.built,
      uses,
      opened.config.warnings ?? {},
      opened.config.roles,
      unverified,
      noInherit,
    );
  let { advice, ignores } = advise();
  const refusal = adviceRefusal(advice);
  if (refusal !== undefined) throw refusal;
  const named = flags?.target;
  const finish = (result: Omit<CheckProjectResult, "allows">): CheckProjectResult => {
    const listed = {
      ...result,
      ...(advice.length > 0 ? { advice } : {}),
      ...(unverified.length > 0 ? { unverified } : {}),
      ...(ignores.length > 0 ? { ignores } : {}),
      ...(noted.applyNote !== undefined ? { applyNote: noted.applyNote } : {}),
      ...(noted.applyRefusals !== undefined ? { applyRefusals: noted.applyRefusals } : {}),
      allows,
    };
    return checked(listed, emulation);
  };
  if (options?.lintOnly === true) return finish({ findings });
  if (targets.length === 0) {
    throw new OkmError("OKM1853", "No target is configured, so nothing was compared.", {
      fix: {
        summary:
          "Set database or targets in okmodel.config.ts. DATABASE_URL is empty or unset. Pass --lint-only to lint without a database.",
      },
    });
  }
  if (targets.length > 1 && named === undefined) {
    throw new OkmError("OKM1853", "Several targets are configured and --target was not passed.", {
      fix: {
        summary:
          "Pass --target <name>. The command does not guess. Pass --lint-only to lint without a database.",
      },
    });
  }
  const target = selectTarget(opened.config, named);
  assertTargetPolicy(target, "check", flags?.allowProtected ?? false);
  assertTargetPolicy(target, "drift", flags?.allowProtected ?? false);
  if (target.protected && flags?.allowProtected !== true) {
    const { applyRefusalNote, applyRefusalOf, applyRefusalsOf, readTargetStatus } =
      await (statusModule ??= import("./status.js"));
    const migrations = loadMigrations(migrationsDirectory);
    const namespace = catalogNamespace(opened.config);
    const row = await readTargetStatus({
      url: target.url,
      target: target.name,
      protected: true,
      migrations,
      ...(namespace === "public" ? {} : { searchPath: namespace }),
      ...(opened.config.roles !== undefined
        ? { migrationRole: opened.config.roles.migration.name }
        : {}),
    });
    const refusal = applyRefusalOf(target, migrations, row.pending);
    if (refusal !== undefined) {
      noted.applyNote = applyRefusalNote(refusal);
      const records = applyRefusalsOf([{ target: target.name, applyRefusal: refusal }]);
      if (records !== undefined) noted.applyRefusals = records;
    }
  }
  const { assertAuthorDrift, typedViews } = await (driftModule ??= import("./drift.js"));
  const allowPooler = flags?.allowPooler === true || opened.config.allowPooler === true;
  await assertLiveExternal(
    target.url,
    opened.built.catalog,
    loadSnapshots(cwd, opened.config),
    opened.config.roles?.migration.name,
  );
  const { assertSchemaMajor, assertSchemaExtensions, noMetaComparisonNotice } =
    await (serverRequirementsModule ??= import("./server-requirements.js"));
  const directory = projectPath(cwd, opened.config.migrations ?? "migrations");
  const major = await assertSchemaMajor(target.url, opened.built);
  advice = adviceForMajor(advice, major);
  const drift = await assertAuthorDrift(
    target.url,
    opened.built.catalog,
    opened.config.roles,
    allowPooler,
    unpulledKeys(readUnpulled(cwd)),
    opened.previous,
    undefined,
    catalogNamespace(opened.config),
    typedViews(opened.built),
    (hash) => snapshotByHash(directory, hash),
  );
  // PostgreSQL 15 reads the role attribute on every inheritance. From 16 each grant has its own option.
  if (major < 16 && drift.noInherit.size > 0) {
    const read = advise(drift.noInherit);
    advice = adviceForMajor(read.advice, major);
    ignores = read.ignores;
  }
  await assertSchemaExtensions(
    target.url,
    opened.built,
    directory,
    opened.config.namespace ?? "public",
    opened.config.roles?.migration.name,
  );
  const { assertPartitionManager, partitionDoctorLines } = await (partitionMaintainModule ??=
    import("./partition-maintain.js"));
  await assertPartitionManager(
    target.url,
    opened.built.catalog,
    opened.config.namespace ?? "public",
  );
  const partitionNotes = await partitionDoctorLines(
    target.url,
    opened.built.catalog,
    opened.config.namespace ?? "public",
    opened.config.roles?.migration.name,
  );
  await rawOnlineCheck(cwd, opened.config, target.url, allowPooler);
  await assertSessionKeysOnTarget(target.url, opened.built.catalog);
  const replication = await liveReplication(target.url, catalogNamespace(opened.config));
  findings.push(...replication.findings);
  const { tenancyRecordNotes } = await (tenancyCheckModule ??= import("./tenancy-check.js"));
  const recorded = drift.compared
    ? await tenancyRecordNotes(
        target.url,
        opened.built,
        catalogNamespace(opened.config),
        opened.config.roles?.migration.name,
      )
    : [];
  const information = [
    ...drift.information,
    ...recorded,
    ...partitionNotes,
    ...replication.information,
  ];
  return finish({
    findings,
    ...(information.length > 0 ? { information } : {}),
    ...(drift.compared ? {} : { notice: noMetaComparisonNotice() }),
  });
}

/**
 * Refuses a target whose login role can reach the signed session's key table (OKM1710).
 *
 * Reads nothing for an unsigned schema.
 *
 * @param url - Target URL
 * @param catalog - The built schema's catalog
 */
async function assertSessionKeysOnTarget(
  url: string,
  catalog: import("../../contracts/catalog/types.js").Catalog,
): Promise<void> {
  const keys = await (sessionKeyCheckModule ??= import("./session-key-check.js"));
  const table = keys.signedKeyTable(catalog);
  if (table === undefined) return;
  const { open } = await (postgresjsModule ??= import("../../adapters/pg/postgresjs.js"));
  const pool = open({ url, max: 1 });
  try {
    keys.assertTargetKeys(await keys.readSessionKeyFacts(pool, table));
  } finally {
    await pool.close().catch(() => undefined);
  }
}

/**
 * Runs the replication guards on the target.
 *
 * @param url - Target URL
 * @param namespace - Catalog schema
 * @returns Warnings and information lines. A publication that includes an `okm_*` table throws OKM1807
 */
async function liveReplication(
  url: string,
  namespace: string,
): Promise<import("./replication-check.js").ReplicationReport> {
  const [{ open }, { replicationReport }] = await Promise.all([
    (postgresjsModule ??= import("../../adapters/pg/postgresjs.js")),
    (replicationCheckModule ??= import("./replication-check.js")),
  ]);
  const pool = open({ url, max: 1 });
  try {
    return await replicationReport(pool, namespace);
  } finally {
    await pool.close().catch(() => undefined);
  }
}

/**
 * Postgres features this catalog uses, or OKM1860 when one is refused.
 *
 * @param catalog - Catalog about to be written or checked
 * @returns Emulation notes, or `""` when every used feature is native
 */
function featureNotes(catalog: Catalog): string {
  return formatEmulation(assertSupported(featuresUsed(catalog), POSTGRES_FEATURES, "postgres"));
}

function checked(result: CheckProjectResult, emulation: string): CheckProjectResult {
  if (emulation.length === 0) return result;
  return { ...result, emulation };
}

/**
 * Table files whose names do not appear in the schema module.
 *
 * The stem is compared without case, so `Tasks.ts` matches `tasks` in the
 * schema text. A case-insensitive volume still loads that import.
 *
 * @param schemaSource - Source text of the schema module
 * @param fileNames - File names in the tables directory
 * @returns Files `okm check` reports as OKM1024
 */
export function unlistedTableFiles(
  schemaSource: string,
  fileNames: readonly string[],
): readonly string[] {
  const folded = schemaSource.toLowerCase();
  const missing: string[] = [];
  for (const file of fileNames) {
    if (!file.endsWith(".ts")) continue;
    const stem = basename(file, ".ts");
    if (stem.length === 0 || stem.startsWith(".")) continue;
    if (!folded.includes(stem.toLowerCase())) missing.push(file);
  }
  return missing;
}

/**
 * The catalogs `okm push` diffs, after stale renames are refused.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @returns The previous snapshot, the current catalog, the reference rows it declares, declared renames,
 * and the key rows of a signed session
 */
export async function projectHead(project: string | ProjectContext): Promise<{
  readonly previous: Catalog;
  readonly catalog: Catalog;
  readonly reference: readonly ReferenceTable[];
  readonly renames: readonly DeclaredRename[];
  readonly tenancy: TenancyRecord;
  readonly sessionKeys?: readonly SessionKeyRow[];
  /** The loaded schema, which {@link typedViews} reads. */
  readonly built: object;
}> {
  const opened = await openProject(project);
  const { built } = opened;
  return {
    built,
    previous: opened.previous,
    catalog: built.catalog,
    reference: readReference(built.tables, built.casing, built.catalog),
    renames: opened.renames,
    tenancy: tenancyRecordOf(built),
    ...(built.session?.keys !== undefined ? { sessionKeys: built.session.keys() } : {}),
  };
}

type LintCatalogs = { readonly before: Catalog; readonly after: Catalog };

/**
 * Lints a plan against the text its statements are printed from, the text apply lints it with. A
 * server's reprint of an expression differs under a column that changes type.
 */
function lintPrepared(
  prepared: LintCatalogs & { readonly plan: MigrationPlan; readonly written?: LintCatalogs },
): readonly Finding[] {
  const { plan, before, after, written } = prepared;
  if (written === undefined) return lintPlan(plan, before, after);
  return lintPlan(
    plan,
    withAuthoredText(before, written.before),
    withAuthoredText(after, written.after),
  );
}

/**
 * Lock callback when a selected target answers.
 *
 * A connection or query failure returns no callback and `skipped: true`, and
 * does not throw. The printed lock is then the offline lock. `known` says a
 * read of this target has already failed in this command, so it is not tried
 * again. Protection and an unknown `--target` still throw: those are the same
 * refusals the other read-only commands use. A pooler is not refused.
 *
 * @param config - Project config
 * @param plan - Plan to annotate
 * @param invoke - Target flags
 * @param known - `true` when the live comparison already found the target unreachable
 * @returns Annotated locks, or none for the offline lock text, and whether the read was skipped
 */
async function planLockText(
  config: MigrateConfig,
  plan: MigrationPlan,
  invoke: InvokeFlags | undefined,
  known: boolean,
): Promise<{
  readonly annotate?: (step: PlanStep) => string;
  readonly weigh?: (step: PlanStep) => WeightEstimate | undefined;
  readonly skipped: boolean;
}> {
  const targets = listTargets(config);
  if (targets.length === 0) return { skipped: false };
  assertTargetAlias(targets);
  const named = invoke?.target;
  if (named === undefined && targets.length !== 1) return { skipped: false };
  const target = selectTarget(config, named);
  assertTargetPolicy(target, "plan", invoke?.allowProtected ?? false);
  if (known) return { skipped: true };
  let estimates: ReadonlyMap<string, RowEstimate>;
  try {
    const names = plan.steps.flatMap((step) => step.tables ?? []);
    estimates = await readRowEstimates(target.url, catalogNamespace(config), names);
  } catch {
    return { skipped: true };
  }
  const aliases = renameAliases(plan.steps);
  if (!plan.steps.some((step) => step.weight !== undefined)) {
    return { annotate: (step) => annotateLock(step, estimates, aliases), skipped: false };
  }
  const { exclusionPerMillion, planCounts, weightPhrase, widest, estimateMs } =
    await (weightModule ??= import("./weight.js"));
  const counts = await planCounts(target.url, catalogNamespace(config), plan.steps, estimates);
  return {
    annotate: (step) => {
      const base = annotateLock(step, estimates, aliases);
      if (step.weight === undefined) return base;
      const big = widest(step, counts);
      return `${base}; ${weightPhrase(step.weight, big?.table ?? "", big?.count, exclusionPerMillion(step.sql, step.weight))}`;
    },
    weigh: (step) => {
      const big = step.weight === undefined ? undefined : widest(step, counts);
      if (step.weight === undefined || big === undefined) return undefined;
      return {
        estimatedRows: big.count.least
          ? `${big.count.rows.toLocaleString("en-US")} or more`
          : Math.round(big.count.rows),
        estimateMs: estimateMs(step.weight, big.count.rows),
      };
    },
    skipped: false,
  };
}

/**
 * Findings `okm check` computes before it connects: the plan lint, the type
 * preferences, cross-catalog keys, and typed raw drift.
 *
 * @param opened - Result of {@link openProject}
 * @returns Findings of every severity, in the order `okm check` reports them
 */
export async function offlineFindings(opened: {
  readonly cwd: string;
  readonly built: Built;
  readonly previous: Catalog;
  readonly renames: readonly DeclaredRename[];
  readonly config: MigrateConfig;
}): Promise<readonly Finding[]> {
  const { rawOfflineFindings } = await (commandModule ??= import("../describe/command.js"));
  return [
    ...(await lintOpened(opened)),
    ...couplingFindings(opened.built.catalog),
    ...(await rawOfflineFindings(opened.cwd, opened.config)),
  ];
}

async function lintOpened(opened: {
  readonly built: Built;
  readonly previous: Catalog;
  readonly renames: readonly DeclaredRename[];
  readonly config: MigrateConfig;
}): Promise<readonly Finding[]> {
  const compared = await comparedPlan(opened, "check");
  return [...lintPrepared(compared), ...lintCatalog(opened.built.catalog)];
}

/**
 * Plans `previous` against the schema.
 *
 * An empty plan does not connect. A first migration has nothing to compare
 * against and does not connect. One target, or the `url` of the caller, with steps reprints both catalogs
 * and plans again, so server normalisation is not a migration. That read is
 * optional (D329): a connection that fails or a missing `postgres` package
 * keeps the unsealed plan and sets `unreachable`.
 */
async function comparedPlan(
  opened: {
    readonly built: Built;
    readonly previous: Catalog;
    readonly renames: readonly DeclaredRename[];
    readonly config: MigrateConfig;
  },
  name: string,
  replacements: ReturnType<typeof parseReplace>[] = [],
  choice?: {
    /** The database to compare on. Absent, the one configured target. */
    readonly url?: string;
    readonly extraRenames?: readonly DeclaredRename[];
    readonly acceptSwaps?: readonly {
      readonly table: string;
      readonly from: string;
      readonly to: string;
    }[];
    readonly columnFills?: readonly {
      readonly table: string;
      readonly column: string;
      readonly expression: string;
    }[];
  },
): Promise<{
  readonly plan: MigrationPlan;
  readonly before: Catalog;
  readonly after: Catalog;
  readonly unreachable: boolean;
  /** The two catalogs as written, when the plan was compared on a server. */
  readonly written?: LintCatalogs;
}> {
  const input = {
    before: opened.previous,
    after: opened.built.catalog,
    renames: [...opened.renames, ...(choice?.extraRenames ?? [])],
    replacements,
    ...(choice?.acceptSwaps !== undefined && choice.acceptSwaps.length > 0
      ? { acceptSwaps: choice.acceptSwaps }
      : {}),
    ...(choice?.columnFills !== undefined && choice.columnFills.length > 0
      ? { columnFills: choice.columnFills }
      : {}),
    name,
    placed: true as const,
    ...placedSchema(opened.config),
    ...batchSizeField(opened.config.backfill?.batchSize),
  };
  const draft = planStatements(input);
  const plain = {
    plan: draft,
    before: opened.previous,
    after: opened.built.catalog,
    unreachable: false,
  };
  if (draft.steps.length === 0 || opened.previous.objects.length === 0) return plain;
  const url = choice?.url ?? targetUrl(opened.config);
  if (url === undefined) return plain;
  const sealed = await sealCatalogs(
    url,
    catalogNamespace(opened.config),
    opened.previous,
    opened.built.catalog,
    opened.built,
    opened.config.roles?.migration.name,
  );
  if (sealed === undefined) return { ...plain, unreachable: true };
  return {
    plan: planStatements({
      ...input,
      before: sealed.before,
      after: sealed.after,
      postgres: sealed.postgres,
      authored: { before: opened.previous, after: opened.built.catalog },
    }),
    before: sealed.before,
    after: sealed.after,
    unreachable: false,
    written: { before: opened.previous, after: opened.built.catalog },
  };
}

async function sealCatalogs(
  url: string,
  schema: string,
  before: Catalog,
  after: Catalog,
  built: object,
  role: string | undefined,
): Promise<
  { readonly before: Catalog; readonly after: Catalog; readonly postgres: number } | undefined
> {
  try {
    const [{ catalogQuery, sealAuthored, typedViews }, { driverUrl }, postgres] = await Promise.all(
      [
        (driftModule ??= import("./drift.js")),
        (driverUrlModule ??= import("./driver-url.js")),
        (postgresModule ??= import("postgres")),
      ],
    );
    const sql = postgres.default(driverUrl(url), {
      max: 1,
      connect_timeout: OPTIONAL_CONNECT_SECONDS,
      idle_timeout: 1,
      onnotice: () => {},
    });
    try {
      const version = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
      const runner = catalogQuery(sql);
      const asRole = <T>(work: () => Promise<T>): Promise<T> =>
        asMigrationRole((text) => sql.unsafe(text), role, work);
      const sealedBefore = await asRole(() => sealAuthored(runner, before, schema));
      const partitioned = after.objects.some(
        (object) => object.kind === "table" && object.definition.partition !== undefined,
      );
      return {
        before: partitioned
          ? await (
              await (partitionMaintainModule ??= import("./partition-maintain.js"))
            ).adoptExistingChildren(url, schema, sealedBefore, after, role)
          : sealedBefore,
        after: await asRole(() => sealAuthored(runner, after, schema, typedViews(built))),
        postgres: Math.floor(Number(version[0]?.v ?? "0") / 10_000),
      };
    } finally {
      await sql.end({ timeout: 5 }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof OkmError || !skippableRead(error)) throw error;
    return undefined;
  }
}

/**
 * Loads the config, the schema, and the previous catalog snapshot.
 *
 * A `renamedFrom` that the previous catalog does not contain is OKM1020.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @returns The loaded project
 */
export async function openProject(
  project: string | ProjectContext,
  majorOf?: (config: MigrateConfig) => Promise<number | undefined>,
): Promise<{
  readonly cwd: string;
  readonly config: MigrateConfig;
  readonly built: Built;
  readonly previous: Catalog;
  readonly renames: readonly DeclaredRename[];
}> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project, majorOf);
  const built = await loadBuiltSchema(cwd, config);
  assertNotEnforcedDeclared(built.catalog, built.requires?.postgres);
  assertVirtualDeclared(built.catalog, built.requires?.postgres);
  const declarations = schemaDeclarations(built);
  const previous = readPrevious(projectPath(cwd, config.migrations ?? "migrations"));
  const stale = staleRenames(previous?.catalog, declarations.renames);
  if (stale.length > 0) {
    throw new OkmError("OKM1020", stale.join(" "), {
      fix: { summary: "Remove renamedFrom once the migration that used it has been applied." },
    });
  }
  return {
    cwd,
    config,
    built,
    previous: previous?.catalog ?? catalog([]),
    renames: declarations.renames,
  };
}

/**
 * Turns role keys in policy `to` lists into the configured role names.
 *
 * The keys stay on the policy, because `connect` hashes what the schema wrote.
 *
 * A policy with no `to` that covers SELECT also applies to `roles.reporting`, so the read-only
 * client reads the rows the application role reads (decision:a-policy-with-no-to-also-covers-the-reporting-role).
 */
function resolvePolicyRoles(source: Catalog, roles: RolesInput): Catalog {
  const names = new Map(normalizeRoles(roles).map((entry) => [entry.key, entry.name]));
  let changed = false;
  const objects = source.objects.map((object) => {
    if (object.kind !== "policy") return object;
    const renamed = renamePolicyRoles(object, names);
    const reader = names.get("reporting");
    const { unaddressed, command, roles: held } = renamed.definition;
    if (reader === undefined || unaddressed !== true || !coversSelect(command)) {
      if (renamed !== object) changed = true;
      return renamed;
    }
    changed = true;
    // Sorted, because a database read back lists a policy's roles by name.
    const both = [...(held ?? []), reader].sort();
    return { ...renamed, definition: { ...renamed.definition, roles: both, reader } };
  });
  return changed ? catalog(objects) : source;
}

function renamePolicyRoles(object: PolicyObject, names: ReadonlyMap<string, string>): PolicyObject {
  if (object.definition.roles === undefined) return object;
  const next = object.definition.roles.map((role) => names.get(role) ?? role);
  if (next.every((name, index) => name === object.definition.roles?.[index])) return object;
  // A copy, so a field a policy gains later is not lost here.
  return {
    ...object,
    definition: { ...object.definition, roles: next, roleKeys: object.definition.roles },
  };
}

function resolveEventRoles(source: Catalog, roles: RolesInput | undefined): Catalog {
  const names = new Map(
    roles === undefined ? [] : normalizeRoles(roles).map((entry) => [entry.key, entry.name]),
  );
  let changed = false;
  const objects = source.objects.map((object) => {
    if (object.kind === "function") {
      const body = object.definition.body.includes("{okm_role:")
        ? resolveRoleTokens(object.definition.body, names, `function ${object.identity.name}`)
        : object.definition.body;
      const ownedBy =
        object.definition.ownedBy !== undefined && object.definition.ownedBy.includes("okm_role:")
          ? resolveRoleTokens(object.definition.ownedBy, names, `function ${object.identity.name}`)
          : object.definition.ownedBy;
      if (body === object.definition.body && ownedBy === object.definition.ownedBy) return object;
      changed = true;
      return {
        ...object,
        definition: {
          ...object.definition,
          body,
          // `connect` has no roles config, so it hashes the text with the keys.
          ...(body === object.definition.body ? {} : { bodyKeys: object.definition.body }),
          ...(ownedBy !== undefined ? { ownedBy } : {}),
        },
      };
    }
    if (object.kind !== "eventTrigger" || object.definition.ownedBy === undefined) return object;
    if (!object.definition.ownedBy.includes("okm_role:")) return object;
    changed = true;
    return {
      ...object,
      definition: {
        ...object.definition,
        ownedBy: resolveRoleTokens(
          object.definition.ownedBy,
          names,
          `event trigger ${object.identity.name}`,
        ),
      },
    };
  });
  return changed ? catalog(objects) : source;
}

function withRoles(built: Built, config: MigrateConfig, cwd: string): Built {
  const marks = ownershipMarks(built);
  const stamped = marks.size === 0 ? built.catalog : stampOwnership(built.catalog, marks);
  const declared = declaredPlacement(built);
  const placed = placeCatalog(
    stamped,
    catalogNamespace(config),
    externalNamespaceMap(loadSnapshots(cwd, config)),
    declared.functions,
    declared.tables,
  );
  const roles = config.roles;
  const grants = tableGrantMap(built);
  if (config.grants !== undefined) {
    const namespace = catalogNamespace(config);
    rememberGrants("namespace", namespace, namespace, config.grants);
  }
  if ((grants.size > 0 || catalogRememberedGrants(placed)) && roles === undefined) {
    throw grantsNeedRoles("the schema");
  }
  const resolved = resolveEventRoles(placed, roles);
  const withPolicies = roles === undefined ? resolved : resolvePolicyRoles(resolved, roles);
  const catalog =
    roles === undefined
      ? withPolicies
      : attachRoles(
          withPolicies,
          roles,
          exposureFor(built, roles),
          grants,
          postgresFloor(built.requires?.postgres),
          catalogNamespace(config),
        );
  if (catalog === built.catalog) return built;
  return { ...built, catalog };
}

function placedSchema(config: MigrateConfig): { readonly schema: string } | undefined {
  const namespace = catalogNamespace(config);
  if (namespace === "public") return undefined;
  return { schema: namespace };
}

function ownershipMarks(built: Built): ReadonlyMap<string, "external" | "ignored"> {
  const marks = new Map<string, "external" | "ignored">();
  const models = built.model as Readonly<Record<string, { readonly sql: string }>>;
  for (const table of built.tables) {
    const owner = tableOwner(table);
    if (owner === undefined) continue;
    const model = models[table.name];
    if (model === undefined) continue;
    marks.set(model.sql, owner);
  }
  return marks;
}

function postgresFloor(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /(\d+)/.exec(value);
  if (match === null) return undefined;
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : undefined;
}

function catalogRememberedGrants(source: Catalog): boolean {
  for (const object of source.objects) {
    if (
      object.kind !== "view" &&
      object.kind !== "materializedView" &&
      object.kind !== "function"
    ) {
      continue;
    }
    const namespace = object.identity.namespace;
    const schema = namespace.form === "static" ? namespace.name : undefined;
    if (schema === undefined) continue;
    if (readGrants(object.kind, schema, object.identity.name) !== undefined) return true;
  }
  return false;
}

function tableGrantMap(built: Built): ReadonlyMap<string, unknown> {
  const map = new Map<string, unknown>();
  const models = built.model as Readonly<Record<string, { readonly sql: string }>>;
  for (const table of built.tables) {
    const options = (table as { readonly options?: { readonly grants?: unknown } }).options;
    if (options?.grants === undefined) continue;
    map.set(models[table.name]?.sql ?? table.name, options.grants);
  }
  return map;
}

function exposureFor(built: Built, roles: RolesInput): readonly TableExposure[] | undefined {
  if (roles.reporting === undefined) return undefined;
  return Object.values(built.model).map((model) => ({
    table: model.sql,
    columns: model.columns.map((column) => ({
      field: column.field,
      sql: column.sql,
      hidden: column.hidden === true || column.hidden === "filter",
      sensitive: column.sensitive,
      ...(column.hiddenByDefault !== true || column.generatedBuild === undefined
        ? {}
        : { vector: { reads: vectorSources(column.generatedBuild, model.columns) } }),
    })),
  }));
}

const GIT_ATTRIBUTES = [
  "migrations/*.sql text eol=lf",
  "*.catalog.json text eol=lf",
  ".okm/** text eol=lf",
  "",
].join("\n");

/**
 * Whether the migrations directory already holds a numbered SQL file.
 *
 * The first file written is the first migration, whatever its name is.
 */
function hasMigrationSql(directory: string): boolean {
  if (!existsSync(directory)) return false;
  return readdirSync(directory).some((file) => /^\d+_.*\.sql$/.test(file));
}

/**
 * Text `okm init` and the first migration write for LF migration files.
 *
 * An existing `.gitattributes` is left unchanged. These commands do not
 * append to a file the project already has.
 *
 * @returns The file body, including the trailing newline
 */
export function migrationGitAttributes(): string {
  return GIT_ATTRIBUTES;
}

/**
 * Writes `.gitattributes` for LF migration and catalog files.
 *
 * An existing file is left unchanged, including one that does not list these
 * patterns.
 *
 * @param cwd - Project directory
 */
function writeGitAttributes(cwd: string): void {
  const path = projectPath(cwd, ".gitattributes");
  if (existsSync(path)) return;
  writeFileSync(path, migrationGitAttributes());
}

/**
 * Row types for `.okm/types.d.ts`.
 *
 * `t.jsonb<T>()` is erased at runtime. The type argument is read from the
 * schema file. A bare `t.jsonb()` stays `jsonb<unknown>`.
 *
 * @param cwd - Project directory
 * @param spec - Schema path from the config
 * @param built - Loaded schema
 * @returns Declaration text
 */
function typesText(cwd: string, spec: string, built: Built): string {
  return `${emitRowTypes(built, jsonColumnTypes(readSchemaSource(cwd, spec)))}${referenceAugmentation(built)}`;
}

/**
 * Schema source plus the local files it imports.
 *
 * @param cwd - Project directory
 * @param spec - Schema path from the config
 * @returns The concatenated source
 */
function readSchemaSource(cwd: string, spec: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file) || !existsSync(file)) return;
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    parts.push(text);
    for (const match of text.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
      const rel = match[1];
      if (rel === undefined) continue;
      const base = join(dirname(file), rel);
      const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, "index.ts")];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          visit(candidate);
          break;
        }
      }
    }
  };
  visit(projectPath(cwd, spec));
  return parts.join("\n");
}

function writeArtifact(cwd: string, config: MigrateConfig, built: Built): string {
  const directory = projectPath(cwd, config.out ?? ".okm");
  mkdirSync(directory, { recursive: true });
  const startup = startupCatalog(built.catalog);
  const text = catalogFileText(serializeCatalog(startup));
  writeFileSync(join(directory, "catalog.json"), text);
  writeFileSync(join(directory, "catalog.hash"), `${sha256(text)}\n`);
  writeFileSync(join(directory, "types.d.ts"), typesText(cwd, config.schema, built));
  writeNamespace(directory, catalogNamespace(config));
  writeExternals(directory, externalHomes(built.catalog, catalogNamespace(config)));
  return directory;
}

/**
 * The schema of each external table that is not in the catalog's own schema.
 *
 * Placement already put every external table where its snapshot says, so the
 * placed catalog is the one record. A table in the catalog schema needs no entry:
 * `connect` reads a missing entry as "the catalog schema".
 *
 * @param source - Placed catalog
 * @param namespace - Schema from `defineConfig`
 * @returns SQL table name to schema, sorted by table name
 */
export function externalHomes(
  source: Catalog,
  namespace: string,
): Readonly<Record<string, string>> {
  const homes: Record<string, string> = {};
  for (const object of source.objects) {
    if (object.kind !== "table" && object.kind !== "view" && object.kind !== "materializedView") {
      continue;
    }
    if (object.owner !== "external" || object.identity.namespace.form !== "static") continue;
    if (object.identity.namespace.name === namespace) continue;
    homes[object.identity.name] = object.identity.namespace.name;
  }
  return Object.fromEntries(
    Object.entries(homes).sort(([left], [right]) => compareText(left, right)),
  );
}

/**
 * Records where `external(...)` tables live, for `connect`.
 *
 * Nothing is written when every external table is in the catalog schema, and a
 * stale file is deleted, so a project without cross-schema tables keeps no extra file.
 *
 * @param directory - `.okm` directory
 * @param homes - The map {@link externalHomes} returns
 */
function writeExternals(directory: string, homes: Readonly<Record<string, string>>): void {
  const path = join(directory, "externals");
  if (Object.keys(homes).length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  writeFileSync(path, `${JSON.stringify(homes, null, 2)}\n`);
}

/**
 * Records the catalog schema next to the hash.
 *
 * `connect()` reads this file. `public` deletes a stale file so the startup
 * query stays the unqualified text.
 *
 * @param directory - `.okm` directory
 * @param namespace - Schema from `defineConfig`
 */
function writeNamespace(directory: string, namespace: string): void {
  const path = join(directory, "namespace");
  if (namespace === "public") {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  writeFileSync(path, `${namespace}\n`);
}

/**
 * Loads the schema named by `config`.
 *
 * @param cwd - Project directory
 * @param config - Project config
 * @returns The built schema, with roles attached when the config declares them
 */
export async function loadBuiltSchema(cwd: string, config: MigrateConfig): Promise<Built> {
  return withRoles(await loadSchema(cwd, config.schema), config, cwd);
}

/**
 * The tenancy `baseline` and `resolve` record, when the schema file still describes the head
 * snapshot. Neither command needs the schema, so one that does not load is a notice and the next
 * `migrate apply` writes the record.
 *
 * @param cwd - Project directory
 * @param config - Project config
 * @param headHash - Catalog hash of the head snapshot
 * @returns The record, or `undefined`
 */
export async function headTenancy(
  cwd: string,
  config: MigrateConfig,
  headHash: string,
): Promise<TenancyRecord | undefined> {
  try {
    return headTenancyRecord(await loadBuiltSchema(cwd, config), config, headHash);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    cliNotice(
      `notice: tenancy was not recorded because the schema did not load. okm migrate apply records it. ${why}`,
    );
    return undefined;
  }
}

/**
 * Prints or writes the catalog snapshot.
 *
 * @param cwd - Project directory
 * @param args - Arguments after `export`
 * @returns Stdout
 */
export async function exportProject(
  project: string | ProjectContext,
  args: readonly string[],
): Promise<string> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const built = await loadBuiltSchema(cwd, config);
  return renderExport(cwd, config, built.catalog, args);
}

/**
 * Loads `okmodel.config.ts` (or the path from `--config`).
 *
 * The file is the nearest config upward from the working directory. Two
 * configs at that same distance are OKM1891. `--config` skips the search.
 *
 * @param project - Project directory or {@link ProjectContext}
 * @returns The config object
 */
export async function loadConfig(
  project: string | ProjectContext,
  majorOf?: (config: MigrateConfig) => Promise<number | undefined>,
): Promise<MigrateConfig> {
  const resolved = asProject(project);
  if (resolved.ambiguous !== undefined) refuseAmbiguousConfigs(resolved.ambiguous);
  const { configPath } = resolved;
  if (!existsSync(configPath)) {
    throw tagOutcome(
      new OkmError("OKM1895", `Missing ${configPath}.`, {
        fix: {
          summary: `Create ${configPath}, or pass --config <path>.`,
        },
      }),
      "usage",
    );
  }
  const imported: unknown = await importProjectFile(configPath);
  const record = isRecord(imported) ? imported : {};
  const config = record.default ?? record.config;
  if (!isConfig(config)) {
    throw tagOutcome(
      new OkmError("invalid", `${CONFIG_FILE} must default-export defineConfig(...).`),
      "usage",
    );
  }
  try {
    checkConfig(config as Readonly<Record<string, unknown>>);
    assertProjectWarnings(config.warnings);
    // One OKM1910 for every command, before any of them reads `roles.migration`.
    if (config.roles !== undefined) {
      (await (configModule ??= import("../../dialects/pg/role/config.js"))).normalizeRoles(
        config.roles,
      );
    }
  } catch (error) {
    if (!(error instanceof OkmError)) throw error;
    throw tagOutcome(await errorForMajor(error, config, majorOf), "usage");
  }
  return config;
}

/** The OKM1910 for `roles` again, with the fix for the major of the target `majorOf` reads. */
async function errorForMajor(
  error: OkmError,
  config: MigrateConfig,
  majorOf: ((config: MigrateConfig) => Promise<number | undefined>) | undefined,
): Promise<OkmError> {
  if (error.code !== "OKM1910" || config.roles === undefined || majorOf === undefined) return error;
  const major = await majorOf(config);
  if (major === undefined) return error;
  const { normalizeRoles } = await (configModule ??= import("../../dialects/pg/role/config.js"));
  try {
    normalizeRoles(config.roles, major);
  } catch (narrowed) {
    if (narrowed instanceof OkmError) return narrowed;
  }
  return error;
}

/**
 * Major of the one target `okm check` would compare with, for a config it refuses.
 *
 * @returns `undefined` with no target, several and no `--target`, a refused target, or no answer
 */
async function checkTargetMajor(
  config: MigrateConfig,
  flags: InvokeFlags | undefined,
): Promise<number | undefined> {
  try {
    if (flags?.target === undefined && listTargets(config).length !== 1) return undefined;
    const target = selectTarget(config, flags?.target);
    assertTargetPolicy(target, "check", flags?.allowProtected ?? false);
    const [{ open }, { serverMajor }] = await Promise.all([
      (postgresjsModule ??= import("../../adapters/pg/postgresjs.js")),
      (serverRequirementsModule ??= import("./server-requirements.js")),
    ]);
    const pool = open({ url: target.url, max: 1 });
    try {
      return (await serverMajor(pool)) || undefined;
    } finally {
      await pool.close().catch(() => undefined);
    }
  } catch {
    // The config error is the report. Without an answer its fix names both majors.
    return undefined;
  }
}

/**
 * Loads the module named by `spec` and returns the schema it exports.
 *
 * @param cwd - Project directory
 * @param spec - Path from `defineConfig({ schema })`, relative to `cwd`
 * @returns The built schema
 */
export async function loadSchema(cwd: string, spec: string): Promise<Built> {
  const path = projectPath(cwd, spec);
  let imported: unknown;
  try {
    imported = await importProjectFile(path);
  } catch (error) {
    throw loadFailure(error, spec);
  }
  const record = isRecord(imported) ? imported : {};
  for (const value of Object.values(record)) {
    if (!isBuilt(value)) continue;
    void value.catalog;
    settleChecks(value.catalog);
    // A generated expression written with a helper is held until it is printed. Every command that
    // hashes the loaded catalog, apply and export among them, needs the printed text.
    sealGenerated(value.catalog);
    return value;
  }
  throw new OkmError("invalid", `${spec} must export a schema().`);
}

/**
 * The error for a schema file that threw while it loaded.
 *
 * Only an unmapped throw gets the new fix text. An OKM code, a driver error,
 * and a missing `postgres` package keep what they carry.
 */
function loadFailure(error: unknown, spec: string): unknown {
  if (error instanceof OkmError || missingPostgres(error) !== undefined) return error;
  const mapped = OkmError.from(error);
  if (mapped.code !== "driver") return error;
  return new OkmError(mapped.code, mapped.message, {
    kind: mapped.kind,
    cause: error,
    fix: {
      summary: `I could not load ${spec}, so I changed nothing. Fix the error above in that file or in what it imports, then run the command again.`,
    },
  });
}

function readPrevious(directory: string): Previous | undefined {
  if (!existsSync(directory)) return undefined;
  const catalogs = readdirSync(directory)
    .filter((file) => file.endsWith(".catalog.json"))
    .sort();
  const latest = catalogs.at(-1);
  if (latest === undefined) return undefined;
  return { catalog: readSnapshot(directory, latest.slice(0, -".catalog.json".length)) };
}

function referenceAugmentation(source: Built): string {
  const names = source.tables.map((item) => JSON.stringify(item.name));
  const union = names.length === 0 ? "never" : names.join(" | ");
  return [
    'import type { ColumnFlags, ReferenceOptions } from "okmodel/pg";',
    "",
    'declare module "okmodel/pg" {',
    "  interface ColumnBuilder<TValue, TFlags extends ColumnFlags> {",
    "    references(",
    `      table: ${union},`,
    "      options?: ReferenceOptions,",
    "    ): ColumnBuilder<TValue, TFlags>;",
    "  }",
    "}",
    "",
    `export type TableName = ${union};`,
    "",
  ].join("\n");
}

function nextNumber(directory: string): string {
  let max = 0;
  if (existsSync(directory)) {
    for (const file of readdirSync(directory)) {
      const match = /^(\d+)_/.exec(file);
      const value = match?.[1];
      if (value !== undefined) max = Math.max(max, Number(value));
    }
  }
  return String(max + 1).padStart(4, "0");
}

function safeName(name: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw tagOutcome(
      new OkmError("invalid", `Migration name ${name} must be letters, digits, _ or -.`),
      "usage",
    );
  }
  return name;
}

function isBuilt(value: unknown): value is Built {
  if (!isRecord(value) || !Array.isArray(value.tables)) return false;
  return "catalog" in value;
}

function isConfig(value: unknown): value is MigrateConfig {
  return isRecord(value) && typeof value.schema === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
