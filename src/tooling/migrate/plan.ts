/**
 * Diffs two catalogs into an ordered, classified plan.
 *
 * Renames are applied to a copy of the previous catalog before the diff, so
 * a declared rename is not a drop and an add. An unexplained drop-and-add is
 * OKM1530. The planner never prompts.
 *
 * Picklist and enum removals are expand `UPDATE`s plus a contract swap
 * (D131). Each data step is a backfill: one idempotent `UPDATE` per batch,
 * with `-- backfill` naming the primary key (D195).
 */

import {
  rebuildSearchReaders,
  refuseReadDrops,
  sameSearchMapping,
  searchLanguageNotes,
  type SearchLanguageChange,
} from "./search-language-plan.js";
import { escapeRegExp } from "./escape-regexp.js";
import { OkmError } from "../../contracts/error.js";
import { prepareMigrationText } from "./text.js";
import {
  creationOrder,
  renameColumn,
  renameTable,
  settleChecks,
} from "../../contracts/catalog/document.js";
import { catalog } from "../../contracts/catalog/build.js";
import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain, sameEnumLabels } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import { fitIdentifier, identitySequenceName } from "../../contracts/catalog/identifier.js";
import { identityKey, identityLabel, sameNamespace } from "../../contracts/catalog/identity.js";
import { compareText } from "../../contracts/catalog/object.js";
import { isGeneratedPolicy } from "../../contracts/catalog/policy.js";
import { ddlStep } from "../../dialects/ddl-step.js";
import {
  alterSequence,
  assertSeries,
  counterSteps,
  foldSeries,
  moveSequenceStep,
  ownSequenceStep,
  releaseSequenceStep,
  sequenceUsers,
} from "./series-plan.js";
import { firstReader, sequenceDrops } from "./sequence-owners.js";
import { createsRowSecurity } from "../../dialects/pg/ddl.js";
import { keepTogether, rlsToggleSteps } from "./policy-plan.js";
import {
  outsideHomes,
  placedDialect,
  planMoves,
  schemaHomes,
  schemasToCreate,
  type Moved,
} from "./namespaces.js";
import { assertForeignKeyTargets } from "./foreign-target.js";
import { assertIndexRules } from "./index-rules.js";
import {
  identitySequence,
  ownedByView,
  uniqueBeforeForeignKey,
} from "../../contracts/catalog/plan-order.js";
import type { DeclaredRename } from "../../contracts/catalog/rename.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  DependencyEdge,
  ConstraintObject,
  EventTriggerObject,
  TriggerObject,
  FunctionObject,
  IndexObject,
  MaterializedViewObject,
  Namespace,
  PartitionChild,
  PolicyObject,
  TableObject,
  ViewColumn,
  ViewObject,
  SearchLanguageObject,
  SequenceObject,
} from "../../contracts/catalog/types.js";
import {
  formatBackfillHeader,
  keyRangePredicate,
  parseBackfillHeader,
  primaryKeyColumns,
  resolveBatchSize,
  type BackfillSpec,
} from "./backfill.js";
import {
  isStepKind,
  readWeight,
  strictestClass,
  type MigrationClass,
  type StepKind,
  type StepWeight,
} from "./classify.js";
import { extensionAlterSteps } from "./extensions.js";
import { omitManagedObjects } from "./managed.js";
import {
  bareCheck,
  deferrableSteps,
  enforcementSteps,
  keyBuildStep,
  stepsForExistingTable,
  type SafeStep,
} from "./safe.js";
import { planKeySwaps } from "./key-swap.js";
import { columnReaders } from "./column-readers.js";
import { rebuildDependents, rebuildsGenerated } from "./generated-rebuild.js";
import {
  assertGeneratedSwap,
  generatedColumnChange,
  ungenerateSteps,
  type ColumnFill,
} from "./generated-swap.js";
import { sqlQuoteOpen } from "./sql-lex.js";
import { compositeChanges } from "./composite-plan.js";
import { rangeChanges } from "./range-plan.js";
import { canonicalTypeName, routineTypeName } from "../../dialects/type-name.js";
import { withDeclaredRoutines } from "./routine-names.js";
import { functionsFor, namesCreated, needs, neededFirst, stillUsed } from "./type-order.js";
import {
  createsAfterUses,
  defaultOnly,
  dropsAfterUses,
  hasUses,
  withoutDefault,
  type StepOwner,
} from "./use-order.js";
import {
  livePartitionKey,
  requireLowered,
  type DdlDialect,
  type DdlEmulatedNote,
  type DdlStep,
  type LivePartition,
  type LivePartitions,
  type TypeHome,
  type LogicalChange,
} from "../../dialects/ddl.js";
import { ddlStep as step } from "../../dialects/ddl-step.js";
import { visibleExtensionType } from "../../dialects/extension-type.js";
import { canonicalIndexDefinition } from "./index-form.js";
import { postgresDialect } from "./postgres-dialect.js";
import { assertNoChains, type Replacement } from "./values.js";
import { alignUnchanged, withAuthoredText } from "./authored-text.js";
import { stable } from "./stable.js";

export type { MigrationClass, StepKind };

/**
 * One statement in a plan.
 *
 * `backfill` is data. A step with {@link PlanStep.backfill} is one idempotent
 * `UPDATE` per batch, outside the migration transaction. `transactional: false`
 * also marks a step that cannot share a transaction (`ALTER TYPE … ADD VALUE`,
 * a concurrent index).
 */
export type PlanStep = {
  readonly sql: string;
  readonly class: MigrationClass;
  /**
   * Planner operation. Absent on a step built by hand.
   *
   * The class comes from this kind. A statement with no kind and no class
   * comment is `raw-sql`.
   */
  readonly kind?: StepKind;
  readonly action: "ddl" | "backfill";
  readonly lock: string;
  /**
   * Tables the statement names.
   *
   * Used to look up `pg_class.reltuples` when a plan is printed against a
   * reachable target. {@link formatPlan} does not write this into a file.
   */
  readonly tables?: readonly string[];
  /**
   * Set when the step was emitted by a safe rewrite (D193).
   *
   * Display only. A migration file does not record it.
   */
  readonly safeRewrite?: true;
  /** `blocking` or `rewrite`. Written to the file as `-- weight:`. Absent when neither. */
  readonly weight?: StepWeight;
  readonly transactional: boolean;
  /**
   * Set when the statement is a batched backfill.
   *
   * The header is `table`, `key`, and `batch`. The statement receives `$1`
   * and `$2`. Absent on a data step written without that header.
   */
  readonly backfill?: BackfillSpec;
  /**
   * Set on an extension upgrade the planner could not check.
   *
   * Apply reads `pg_extension_update_paths` before any statement and refuses
   * a missing path. Offline `okm migrate plan` leaves this unverified.
   */
  readonly path?: "unverified";
  /**
   * Set on `CREATE OR REPLACE` of a function whose signature did not change.
   *
   * The statement is expand. The flag says the body or the settings changed.
   */
  readonly behavior?: "change";
  /**
   * `-- probe:` text on a committed step.
   *
   * One read-only `SELECT`. True means the step is already applied. Absent
   * when the step has no probe line. An empty string is a probe line with
   * no statement. The text is not part of the statement hash.
   */
  readonly probe?: string;
  /**
   * `-- okm-allow` lines on the step.
   *
   * A reason silences that code on every statement of the step. An empty
   * reason, or a code no statement triggered, is OKM1510 and silences nothing.
   */
  readonly allows?: readonly StepAllow[];
};

/** One `-- okm-allow CODE: reason` line above a statement. */
type StepAllow = {
  readonly code: string;
  readonly reason: string;
};

/** One line the plan prints and does not apply. A registry warning carries its code. */
export type PlanWarning = { readonly code?: string; readonly summary: string };

/** A named plan and the class of its strictest step. */
export type MigrationPlan = {
  readonly name: string;
  readonly class: MigrationClass;
  readonly steps: readonly PlanStep[];
  /**
   * Emulation notes the dialect returned.
   *
   * Absent when the dialect returned none. A migration file does not record it.
   */
  readonly emulation?: readonly DdlEmulatedNote[];
  /**
   * Notes that do not change the database.
   *
   * A changed sequence start is one. A migration file prints them as comments.
   */
  readonly warnings?: readonly PlanWarning[];
};

/** What the planner needs besides the two catalogs. */
export type PlanRequest = {
  readonly before: Catalog;
  readonly after: Catalog;
  readonly renames?: readonly DeclaredRename[];
  readonly replacements?: readonly Replacement[];
  readonly schema?: string;
  /**
   * Write each table, and what hangs on it, in the schema its identity names.
   *
   * Set when `placeCatalog` made both catalogs, so a table that declares a `namespace` is in its
   * own schema. A table that changed schema is moved, not dropped. Omitted keeps one `schema` for
   * every change.
   */
  readonly placed?: true;
  /**
   * The namespace the catalog schema lives in, when `schema` is a scratch name.
   *
   * A replay writes into a scratch schema and aims the text back at the namespace afterwards. A
   * table in this namespace needs no `create schema`. Omitted means `schema`.
   */
  readonly catalogNamespace?: string;
  /** Concrete schema written into the SQL. Identities stay logical. */
  readonly name?: string;
  /**
   * Rows per backfill batch written into the step header.
   *
   * Omitted uses the built-in default of 1000. A later apply reads `batch=`
   * from the file, which overrides `defineConfig({ backfill })`.
   */
  readonly batchSize?: number;
  /**
   * Server major, when the plan was sealed on a live connection.
   *
   * 19 changes check enforcement with `ALTER CONSTRAINT`. Older servers, and
   * a plan with no connection, drop the check and add it again.
   */
  readonly postgres?: number;
  /**
   * The two catalogs as authored, when `before` and `after` were sealed.
   *
   * `before` and `after` then decide only what changed. The statements are
   * printed from these definitions, so a plan against a live target writes the
   * text the offline plan writes. A table and every dependency stay as sealed.
   */
  readonly authored?: { readonly before: Catalog; readonly after: Catalog };
  /**
   * Drop-and-add pairs the caller accepted.
   *
   * `assertUnambiguous` skips a group that is exactly one of these column
   * pairs. A declared rename is not one of these: it is applied first.
   */
  readonly acceptSwaps?: readonly ColumnSwap[];
  /**
   * SQL that fills a new non-null composite field before its check.
   *
   * The statement is `UPDATE ... SET column.field = expression`.
   */
  readonly attributeFills?: readonly {
    readonly type: string;
    readonly field: string;
    readonly expression: string;
  }[];
  /**
   * Accept a composite field type change that rewrites plain columns.
   *
   * The rewrite takes an AccessExclusive lock, about 1.3 s per million rows
   * (an estimate). Arrays, nested composites, and functions are still refused.
   */
  readonly confirmTypeChanges?: boolean;
  /**
   * SQL that fills a virtual column when it becomes a plain column.
   *
   * The statement is `UPDATE ... SET column = expression`. A stored column
   * keeps its values and does not need one.
   */
  readonly columnFills?: readonly ColumnFill[];
  /**
   * Foreign keys the database holds on a relation that no parent's key covers. `okm push` reads
   * them, and the plan drops the ones a partition's new foreign key would collide with.
   */
  readonly heldForeignKeys?: ReadonlySet<string>;
  /**
   * The partitioned tables of the one database this plan is for. `okm push` and `okm check` read
   * them, so an index an interrupted build left invalid goes on from what is there.
   */
  readonly livePartitions?: LivePartitions;
};

/** One column removed and one column added on the same table. */
export type ColumnSwap = {
  readonly table: string;
  readonly from: string;
  readonly to: string;
};

type Indexed = {
  readonly key: string;
  readonly object: CatalogObject;
};

type PicklistChange = {
  readonly before: ConstraintObject;
  readonly after: ConstraintObject;
  readonly column: string;
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly nullable: boolean;
};

type EnumColumn = {
  readonly table: string;
  readonly column: string;
  readonly nullable: boolean;
  /** False when the column is new in this plan and holds no previous rows. */
  readonly existed: boolean;
  /** The default the schema declares. It is set again after the type swap. */
  readonly defaultExpression?: string;
  /** The column has a default in the database now, so the swap has to drop it first. */
  readonly hadDefault: boolean;
};

type EnumEdit =
  | {
      readonly kind: "add";
      readonly name: string;
      readonly before: readonly string[];
      readonly after: readonly string[];
    }
  | {
      readonly kind: "replace";
      readonly name: string;
      /** Labels the type has now. */
      readonly before: readonly string[];
      readonly labels: readonly string[];
      readonly removed: readonly string[];
      readonly columns: readonly EnumColumn[];
    }
  | {
      /** One label out, one in, at the same place: `alter type ... rename value`. */
      readonly kind: "rename";
      readonly name: string;
      readonly from: string;
      readonly to: string;
    };

/**
 * Builds a plan from catalog `before` to catalog `after`.
 *
 * `dialect` lowers logical changes and answers feature questions.
 * The default is Postgres. Callers that omit it keep the Postgres plan.
 * A missing method, a null dialect, or a feature `support` does not accept
 * is OKM1559 or OKM1860. Notes from `refuseUnsupported` stay on the plan.
 *
 * @param input - Catalogs, declared renames, and `--replace` flags
 * @param dialect - DDL lowering. Defaults to Postgres
 * @returns Steps in apply order, with one class for the plan
 * @throws OkmError OKM1559 when `dialect` cannot be called, OKM1860 when it refuses a feature of either catalog
 */
export function planMigration(
  input: PlanRequest,
  dialect: DdlDialect = postgresDialect,
): MigrationPlan {
  requireDialect(dialect);
  dialect.prepare?.(input.before);
  dialect.prepare?.(input.after);
  assertForeignKeyTargets(input.after);
  assertIndexRules(input.after);
  const { moved, renamed, ...sides } = planSides(input);
  const request: PlanRequest = { ...input, ...sides };
  assertSeries(request.after);
  const emulation = askDialect(dialect, [request.before, request.after]);
  const schema = request.schema ?? "public";
  if (input.placed === true) {
    // Each table's statements name the table's own schema.
    dialect = placedDialect(dialect, [request.before, request.after]);
  }
  // Types stay in the plan's schema whichever schema their table is in.
  const types = dialect.typeHome?.([request.before, request.after], schema) ?? {
    schema,
    names: new Set<string>(),
  };
  dialect = typedDialect(dialect, types);
  const batchSize = resolveBatchSize(request.batchSize);
  const renames = request.renames ?? [];
  const replacements = request.replacements ?? [];
  assertNoChains(replacements);
  assertSeriesKeepNames(request.before, renamed);
  const extensionSchemas = extensionSchemaIndex(renamed, request.after);
  const beforeList = index(renamed);
  const afterList = index(request.after);
  const beforeBy = new Map(beforeList.map((item) => [item.key, item.object]));
  const afterBy = new Map(afterList.map((item) => [item.key, item.object]));
  assertUnambiguous(beforeBy, afterBy, dialect, request.acceptSwaps ?? []);

  const dropKeys = new Set<string>();
  const createKeys = new Set<string>();
  const changedOnConverts = new Set<string>();
  // Indexes the plan drops before it converts a table.
  const indexesGone = new Set<string>();
  const replaces: (
    | {
        readonly kind: "trigger";
        readonly before: TriggerObject;
        readonly after: TriggerObject;
      }
    | { readonly kind: "function"; readonly before: FunctionObject; readonly after: FunctionObject }
    | { readonly kind: "view"; readonly before: ViewObject; readonly after: ViewObject }
  )[] = [];
  const viewRenames: {
    readonly object: ViewObject;
    readonly columns: readonly { readonly from: string; readonly to: string }[];
  }[] = [];
  const alters: { readonly before: ColumnObject; readonly after: ColumnObject }[] = [];
  const eventEnables: EventTriggerObject[] = [];
  const policyAlters: PolicyObject[] = [];
  // Altered policies whose role list alone moved with the reporting role.
  const roleAlters = new Set<PolicyObject>();
  const deferrable: ConstraintObject[] = [];
  const ungenerate: { readonly before: ColumnObject; readonly after: ColumnObject }[] = [];
  const rebuilds: { readonly before: ColumnObject; readonly after: ColumnObject }[] = [];
  const enforcement: { readonly before: ConstraintObject; readonly after: ConstraintObject }[] = [];
  const storageReplaces: { readonly before: IndexObject; readonly after: IndexObject }[] = [];
  const attaches: {
    readonly table: TableObject;
    readonly missing: readonly PartitionChild[];
    readonly inside: readonly {
      readonly child: PartitionChild;
      readonly missing: readonly PartitionChild[];
    }[];
  }[] = [];
  const converts: {
    readonly table: TableObject;
    readonly attach: PartitionChild;
    readonly others: readonly PartitionChild[];
  }[] = [];
  const sequenceAlters: {
    readonly before: Extract<CatalogObject, { kind: "sequence" }>;
    readonly after: Extract<CatalogObject, { kind: "sequence" }>;
  }[] = [];
  const storageAlters: { readonly before: TableObject; readonly after: TableObject }[] = [];
  const languageAlters: SearchLanguageChange[] = [];
  for (const item of beforeList) {
    if (!afterBy.has(item.key)) {
      if (item.object.kind === "role") continue;
      if (handsOff(item.object) || childOfHandsOff(item.object, afterBy)) continue;
      dropKeys.add(item.key);
    }
  }
  for (const item of afterList) {
    if (!beforeBy.has(item.key)) {
      if (handsOff(item.object) || childOfHandsOff(item.object, afterBy)) continue;
      createKeys.add(item.key);
    }
  }
  for (const item of afterList) {
    const previous = beforeBy.get(item.key);
    if (previous === undefined || sameDefinition(previous, item.object, extensionSchemas)) continue;
    if (handsOff(item.object) || childOfHandsOff(item.object, afterBy)) continue;
    if (parentIsConverting(item.object, request.before, request.after, dialect)) {
      if (item.object.kind === "constraint")
        changedOnConverts.add(identityKey(item.object.identity));
      // The conversion copies the old index, so a changed one is dropped before it and built after.
      if (item.object.kind === "index") {
        dropKeys.add(item.key);
        createKeys.add(item.key);
      }
      continue;
    }
    if (
      previous.kind === "table" &&
      item.object.kind === "table" &&
      dialect.partitionChange !== undefined
    ) {
      const change = dialect.partitionChange(
        previous.definition.partition,
        item.object.definition.partition,
      );
      if (change.kind === "convert") {
        const blockers =
          dialect.partitionBlockers?.(item.object.identity.name, request.before) ?? [];
        if (blockers.length > 0) {
          throw new OkmError(
            "OKM1932",
            `Table ${item.object.identity.name} cannot become partitioned while ${blockers.join("; ")} still depends on it.`,
            {
              fix: {
                summary:
                  "Drop those foreign keys and views, convert the table, then add them again.",
              },
            },
          );
        }
        converts.push({ table: item.object, attach: change.attach, others: change.others });
        continue;
      }
      if (change.kind === "attach") {
        attaches.push({ table: item.object, missing: change.missing, inside: change.inside });
        if (tableStorageDiffers(previous, item.object)) {
          storageAlters.push({ before: previous, after: item.object });
        }
        continue;
      }
      if (change.kind === "same") {
        if (tableStorageDiffers(previous, item.object)) {
          storageAlters.push({ before: previous, after: item.object });
        }
        continue;
      }
    }
    if (
      previous.kind === "column" &&
      item.object.kind === "column" &&
      partitionKeyTypeChanged(previous, item.object, request.before, request.after)
    ) {
      throw new OkmError(
        "OKM1932",
        `Partition key ${item.object.identity.parent.name}.${item.object.identity.name} changed type.`,
        { fix: { summary: "Create a new partitioned table and copy the rows." } },
      );
    }
    if (previous.kind === "extension" && item.object.kind === "extension") continue;
    if (previous.kind === "searchLanguage" && item.object.kind === "searchLanguage") {
      if (!sameSearchMapping(previous, item.object)) {
        languageAlters.push({ before: previous, after: item.object });
      }
      continue;
    }
    if (previous.kind === "eventTrigger" && item.object.kind === "eventTrigger") {
      if (eventBodySame(previous, item.object)) {
        if (previous.definition.enabled !== item.object.definition.enabled) {
          eventEnables.push(item.object);
        }
        continue;
      }
    }
    if (previous.kind === "role" && item.object.kind === "role") continue;
    if (
      previous.kind === "function" &&
      item.object.kind === "function" &&
      sameRoutineShape(previous, item.object)
    ) {
      replaces.push({ kind: "function", before: previous, after: item.object });
      continue;
    }
    if (previous.kind === "trigger" && item.object.kind === "trigger") {
      replaces.push({ kind: "trigger", before: previous, after: item.object });
      continue;
    }
    if (previous.kind === "view" && item.object.kind === "view") {
      if (columnsAppended(previous.definition.columns, item.object.definition.columns)) {
        replaces.push({ kind: "view", before: previous, after: item.object });
        continue;
      }
      const renamed = renamedViewColumns(previous, item.object);
      if (renamed !== undefined) {
        viewRenames.push({ object: item.object, columns: renamed });
        continue;
      }
    }
    if (previous.kind === "type" && item.object.kind === "type") {
      refuseDomainBaseChange(previous, item.object);
      continue;
    }
    if (
      previous.kind === "column" &&
      item.object.kind === "column" &&
      columnAlterable(previous, item.object, request.postgres)
    ) {
      alters.push({ before: previous, after: item.object });
      continue;
    }
    if (
      previous.kind === "constraint" &&
      item.object.kind === "constraint" &&
      enforcementOnly(previous, item.object)
    ) {
      enforcement.push({ before: previous, after: item.object });
      continue;
    }
    if (
      previous.kind === "index" &&
      item.object.kind === "index" &&
      indexStorageOnly(previous, item.object) &&
      partitionedParent(request.after, item.object) === undefined
    ) {
      storageReplaces.push({ before: previous, after: item.object });
      continue;
    }
    if (previous.kind === "sequence" && item.object.kind === "sequence") {
      sequenceAlters.push({ before: previous, after: item.object });
      continue;
    }
    if (previous.kind === "policy" && item.object.kind === "policy") {
      if (policyShapeSame(previous, item.object)) {
        if (!policyBodySame(previous, item.object)) policyAlters.push(item.object);
        if (readerMoved(previous, item.object)) roleAlters.add(item.object);
        continue;
      }
    }
    if (
      previous.kind === "constraint" &&
      item.object.kind === "constraint" &&
      deferrableOnly(previous, item.object, extensionSchemas)
    ) {
      deferrable.push(item.object);
      continue;
    }
    if (previous.kind === "column" && item.object.kind === "column") {
      if (rebuildsGenerated(previous, item.object)) {
        rebuilds.push({ before: previous, after: item.object });
      }
      const change = generatedColumnChange(previous, item.object);
      if (change === "ungenerate") {
        ungenerate.push({ before: previous, after: item.object });
        continue;
      }
      if (change === "swap") {
        assertGeneratedSwap(
          previous,
          item.object,
          request.after.objects,
          request.confirmTypeChanges === true,
        );
      }
    }
    dropKeys.add(item.key);
    createKeys.add(item.key);
  }

  const searchReaders = rebuildSearchReaders(languageAlters, {
    beforeBy,
    afterBy,
    dropKeys,
    createKeys,
    rebuilds,
    storageReplaces,
    postgres: request.postgres,
  });
  const readers = columnReaders({
    alters,
    rebuilds,
    beforeBy,
    afterBy,
    dropKeys,
    createKeys,
    renames,
    unmanaged: (object) => handsOff(object) || childOfHandsOff(object, afterBy),
  });
  // Generated columns that are dropped and added in their own statements.
  const remade = [...createKeys].flatMap((key) => {
    const object = dropKeys.has(key) ? afterBy.get(key) : undefined;
    return object?.kind === "column" && object.definition.generated !== undefined ? [object] : [];
  });
  // Before names are paired: an index that leaves with its column cannot be renamed.
  const rebuilt = rebuildDependents(
    [...rebuilds.map((change) => change.after), ...remade],
    beforeBy,
    afterBy,
    dropKeys,
    createKeys,
  );
  const keptNames = pairSameShape(beforeBy, afterBy, dropKeys, createKeys, rebuilt.replaced);
  const rebuiltKeys = new Set(rebuilds.map((change) => identityKey(change.after.identity)));
  // A change in place would name an object the plan creates again.
  const replaced = (object: CatalogObject): boolean =>
    rebuilt.replaced.has(identityKey(object.identity));
  const picklists = picklistChanges(beforeBy, afterBy, request.after);
  const enumPlans = enumEdits(beforeBy, afterBy);
  requireReplacements(picklists, enumPlans, replacements);
  const enums = foldEnumRenames(enumPlans, replacements);
  recreateDependents(beforeList, afterList, alters, dropKeys, createKeys, picklists, dialect);
  recreateRoutineDependents(afterList, dropKeys, createKeys);
  recreatePolicyDependents(afterList, dropKeys, createKeys);
  recreateViewDependents(afterList, dropKeys, createKeys);
  const defaults = readers.defaults.filter((column) =>
    column.uses?.some((edge) => dropKeys.has(identityKey(edge.target))),
  );
  refuseRoutineDrops(
    beforeBy,
    afterBy,
    dropKeys,
    new Set(defaults.map((column) => identityKey(column.identity))),
  );
  omitOwnedSequences(createKeys, afterBy, request.after);
  omitOwnedSequences(dropKeys, beforeBy, request.before);
  releaseHandsOff(dropKeys, beforeBy, afterBy);
  releaseHandsOff(createKeys, afterBy, afterBy);
  // Known only now: what the plan drops and alters decides which triggers change in place.
  const altered = new Set(
    [...alters, ...ungenerate].map((change) => identityKey(change.after.identity)),
  );
  for (const change of replaces) {
    if (change.kind !== "trigger" || replaceableTrigger(change, dropKeys, altered, afterBy))
      continue;
    const key = identityKey(change.after.identity);
    dropKeys.add(key);
    createKeys.add(key);
  }

  const homes =
    input.placed === true ? schemaHomes(renamed, request.after, schema) : new Map<string, string>();
  const homeOf = (name: string): string => homes.get(name) ?? schema;
  // A moved table's stored series are still where the table was, under its name after renames.
  const movedFrom = new Map(
    (moved?.moves ?? []).map((move) => [
      renames.find((item) => item.kind === "table" && item.from === move.name)?.to ?? move.name,
      move.from,
    ]),
  );
  const recreated = new Set<string>();
  for (const key of createKeys) {
    if (dropKeys.has(key)) recreated.add(key);
  }
  const recreatedIds = [...recreated];
  const eventRenames = pairEventRenames(beforeBy, afterBy, dropKeys, createKeys);
  const swaps = planKeySwaps({
    beforeBy,
    afterBy,
    dropKeys,
    createKeys,
    alters,
    converting: converts.map((change) => change.table),
  });
  // What waits for the new indexes, in the order it runs after them.
  const keyForeignDrops: PlanStep[] = [];
  const keyLoosens: PlanStep[] = [];
  const keyColumnDrops: PlanStep[] = [];
  let steps: PlanStep[] = [];
  // Whose statement a step is, for the objects whose order the links between them can change.
  const owners = new Map<PlanStep, StepOwner>();
  const owned = (owner: StepOwner, lowered: readonly PlanStep[]): readonly PlanStep[] => {
    for (const item of lowered) owners.set(item, owner);
    return lowered;
  };
  /** Marks what `run` appends to the plan. */
  const owning = (owner: StepOwner, run: () => void): void => {
    const from = steps.length;
    run();
    owned(owner, steps.slice(from));
  };
  if (moved !== undefined) {
    const created = [...createKeys].flatMap((key) => afterBy.get(key) ?? []);
    for (const name of schemasToCreate(created, moved.moves, request.catalogNamespace ?? schema)) {
      steps.push(...take(dialect.lower({ op: "create-schema", name, schema })));
    }
    steps.push(
      ...takeOptional(moved.releases.map((item) => releaseSequenceStep(item.name, item.from))),
    );
    for (const move of moved.moves) {
      steps.push(
        ...take(
          dialect.lower({
            op: "set-table-schema",
            from: move.from,
            name: move.name,
            schema: move.to,
          }),
        ),
      );
    }
    steps.push(
      ...takeOptional(
        moved.sequences.map((item) => moveSequenceStep(item.name, item.from, item.to)),
      ),
    );
  }
  steps.push(...renameSteps(request.before, renames, schema, dialect));
  for (const rename of eventRenames) {
    steps.push(
      ...take(
        dialect.lower({ op: "rename-event-trigger", from: rename.from, to: rename.to, schema }),
      ),
    );
  }
  // A new default that calls a function this plan creates is set after the function exists.
  const lateDefaults: { readonly before: ColumnObject; readonly after: ColumnObject }[] = [];
  const alterColumn = (whole: (typeof alters)[number]): void => {
    const change = splitDefault(whole, dropKeys, createKeys);
    if (change !== whole) lateDefaults.push({ before: change.after, after: whole.after });
    const aligned = alignedColumnType(change.before, change.after);
    // Nothing may be left to alter once the new default is set later.
    const lowered = (change === whole ? take : takeOptional)(
      dialect.lower({
        op: "alter-column",
        before: aligned,
        after: change.after,
        schema,
        catalogs: [renamed, request.after],
      }),
    );
    // PostgreSQL refuses `drop not null` on a column of the primary key that still stands.
    const keyed = swaps.keyColumns.has(identityKey(change.after.identity));
    owned({ before: change.before, after: change.after }, lowered);
    for (const item of lowered) {
      (keyed && item.kind === "drop-not-null" ? keyLoosens : steps).push(item);
    }
  };
  // The auditDdl trigger writes a row for every GRANT and REVOKE, and Postgres gives that row no
  // object identity. An audit table that still refuses the null loosens before the first of them.
  const loosened = alters.filter(loosensAudit);
  for (const change of loosened) alterColumn(change);
  steps.push(
    ...takeOptional(
      dialect.lower({
        op: "privileges",
        phase: "revoke",
        before: renamed.objects,
        after: request.after.objects,
        schema,
        recreated: recreatedIds,
      }),
    ),
  );
  steps.push(
    ...keptNames.flatMap((item) =>
      renameShapeSteps(item, schema, dialect, partitionedParent(renamed, item.from)),
    ),
  );
  steps.push(...enumAddSteps(enums, schema, dialect));
  steps.push(...domainCheckSteps(beforeBy, afterBy, schema, dialect));
  steps.push(
    ...enforcementSteps(
      enforcement.filter((change) => !replaced(change.after)),
      homeOf,
      request.postgres,
    ),
  );
  steps.push(
    ...expandBackfills(
      picklists,
      enums,
      replacements,
      schema,
      [renamed, request.after],
      batchSize,
      dialect,
    ),
  );

  const droppedTables = new Set(
    [...dropKeys]
      .map((key) => beforeBy.get(key))
      .filter((object): object is TableObject => object?.kind === "table")
      .map((object) => object.identity.name),
  );
  const deferred = new Set(picklists.map((change) => identityKey(change.before.identity)));
  const sequences = sequenceDrops({
    before: renamed,
    after: request.after,
    dropKeys,
    droppedTables,
    released: new Set(moved?.releases.map((item) => item.name)),
  });
  if (sequences.stranded !== undefined) {
    const { sequence, column } = sequences.stranded;
    throw new OkmError(
      "OKM1821",
      `column ${column.identity.parent.name}.${column.identity.name} depends on ${identityLabel(sequence.identity)}, which this plan drops with its owner. CASCADE is never used.`,
      { fix: { summary: "Declare the sequence in the schema, or change the column's default." } },
    );
  }
  steps.push(
    ...takeOptional(
      sequences.release.map((object) =>
        releaseSequenceStep(object.identity.name, homeOf(object.identity.name)),
      ),
    ),
  );
  const lateSequenceDrops: PlanStep[] = [];
  const typeDrops: CatalogObject[] = [];
  const extensionDrops: CatalogObject[] = [];
  const qualify = (sql: string, home: TypeHome): string => dialect.qualifyCasts?.(sql, home) ?? sql;
  // A function that a removed or changed type calls leaves with the types, after it.
  const calledByTypes = functionsFor(
    renamed.objects.filter((object) => object.kind === "type"),
    renamed.objects.filter(
      (object) => object.kind === "function" && dropKeys.has(identityKey(object.identity)),
    ),
    schema,
    qualify,
  );
  const functionDrops: CatalogObject[] = [];
  const languageDrops: SearchLanguageObject[] = [];
  // Columns whose drop runs after the types would.
  const columnsDroppedLate: CatalogObject[] = [];
  const replacementDrops: PlanStep[] = [];
  const reverse = [...uniqueBeforeForeignKey(creationOrder(renamed))].reverse();
  // `SET EXPRESSION` waits for the columns the new expression reads, and the columns only the
  // old one reads wait for it.
  const rewrites = alters.filter(rewritesExpression);
  const rewritten = new Set(
    [...[...rewrites, ...rebuilds].map((change) => change.after), ...searchReaders.recomputes].map(
      (column) => column.identity.parent.name,
    ),
  );
  const lateColumnDrops: PlanStep[] = [];
  // A policy that is altered still calls its old functions until the alter runs. Then the
  // functions, what they read, and their types leave after the policies are replaced.
  const held = releasesFunctions(policyAlters, beforeBy, dropKeys, createKeys);
  const heldDrops: PlanStep[] = [];
  const dropsInto = (object: CatalogObject): PlanStep[] =>
    held &&
    !createKeys.has(identityKey(object.identity)) &&
    !readers.keys.has(identityKey(object.identity))
      ? heldDrops
      : steps;
  const emitDrop = (object: CatalogObject): void => {
    const key = identityKey(object.identity);
    if (!dropKeys.has(key) || deferred.has(key) || covered(object, droppedTables)) return;
    if (object.owner === "ignored" || dropKind(object) === undefined) return;
    if (rebuilt.removed.has(key)) return;
    // The column leaves in the statement that adds it again, after every drop here. What the
    // old expression reads stays until then.
    if (rebuiltKeys.has(key)) {
      columnsDroppedLate.push(object);
      return;
    }
    if (object.kind === "table") {
      dropsInto(object).push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-table", object, schema }))),
      );
      return;
    }
    if (object.kind === "column") {
      const late =
        rewritten.has(object.identity.parent.name) &&
        !createKeys.has(key) &&
        !readers.keys.has(key);
      if (late || swaps.columns.has(key)) columnsDroppedLate.push(object);
      (swaps.columns.has(key) ? keyColumnDrops : late ? lateColumnDrops : steps).push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-column", object, schema }))),
      );
      return;
    }
    if (object.kind === "constraint") {
      if (swaps.held.has(key)) return;
      (swaps.foreignKeys.has(key) ? keyForeignDrops : steps).push(
        ...owned(
          { before: object },
          take(dialect.lower({ op: "drop-constraint", object, schema })),
        ),
      );
      return;
    }
    if (object.kind === "index") {
      const onExistingTable = hasTable(renamed, object.identity.parent.name);
      // A different name can be built first. The old index stays until that
      // build finishes, so the swap is not a blocking rebuild. A same-name
      // change still drops first: Postgres will not create the name twice.
      // An index that reads a rebuilt column goes before the statement that drops the column.
      const late =
        onExistingTable &&
        !rebuilt.replaced.has(key) &&
        !readsDroppedColumn(object, dropKeys, beforeBy) &&
        deferIndexDrop(object, createKeys, afterBy);
      if (!late) indexesGone.add(key);
      // A plain table that this plan partitions is partitioned when a late drop runs.
      const partitioned = partitionedParent(late ? request.after : renamed, object) !== undefined;
      (late ? replacementDrops : steps).push(
        ...owned(
          { before: object },
          take(
            dialect.lower({
              op: "drop-index",
              index: object,
              schema,
              onExistingTable,
              ...(partitioned ? { partitioned } : {}),
            }),
          ),
        ),
      );
      return;
    }
    if (object.kind === "function") {
      if (calledByTypes.has(object)) {
        functionDrops.push(object);
        return;
      }
      dropsInto(object).push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-function", object, schema }))),
      );
      return;
    }
    if (object.kind === "trigger") {
      steps.push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-trigger", object, schema }))),
      );
      return;
    }
    if (object.kind === "view") {
      steps.push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-view", object, schema }))),
      );
      return;
    }
    if (object.kind === "materializedView") {
      steps.push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-matview", object, schema }))),
      );
      return;
    }
    if (object.kind === "sequence" && !sequences.taken.has(key)) {
      (sequences.late.has(key) ? lateSequenceDrops : steps).push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-sequence", object, schema }))),
      );
    }
  };
  // The statements that take a policy away for a while, and the ones that bring it back.
  const away: PlanStep[] = [];
  const back: PlanStep[] = [];
  const createPolicy = (object: PolicyObject): void => {
    const added = take(dialect.lower({ op: "create-policy", object, schema }));
    if (dropKeys.has(identityKey(object.identity))) back.push(...added);
    steps.push(...added);
  };
  // A policy drops before anything it reads. Row security is not turned off on a table that
  // goes too: the statement would name a table that is gone.
  const dropPolicy = (object: PolicyObject): void => {
    const lowered = take(dialect.lower({ op: "drop-policy", object, schema }));
    const key = identityKey(object.identity);
    // A policy that comes back leaves row security on.
    const next = createKeys.has(key) ? afterBy.get(key) : undefined;
    const only =
      droppedTables.has(object.identity.parent.name) ||
      (next !== undefined && createsRowSecurity(next));
    const added = only ? lowered.filter((step) => step.kind === "drop-policy") : lowered;
    if (createKeys.has(key)) away.push(...added);
    steps.push(...added);
  };
  for (const object of reverse) {
    if (object.kind !== "policy" || plainGenerated(object)) continue;
    const key = identityKey(object.identity);
    if (!dropKeys.has(key) || deferred.has(key)) continue;
    dropPolicy(object);
  }
  // A default that calls a routine which is dropped leaves first, and is set again after it.
  for (const column of defaults) {
    const bare = withoutDefault(column);
    steps.push(
      ...take(
        dialect.lower({
          op: "alter-column",
          before: column,
          after: bare,
          schema,
          catalogs: [renamed, request.after],
        }),
      ),
    );
    const after = afterBy.get(identityKey(column.identity));
    if (after?.kind === "column") lateDefaults.push({ before: bare, after });
  }
  // Event triggers drop first. The function they call cannot go while they exist.
  for (const object of reverse) {
    if (object.kind !== "eventTrigger") continue;
    const key = identityKey(object.identity);
    if (!dropKeys.has(key) || deferred.has(key)) continue;
    steps.push(...take(dialect.lower({ op: "drop-event-trigger", object, schema })));
  }
  // Triggers drop before functions even when the table drop would remove them.
  // View indexes, then views, drop before the tables they read. Never CASCADE.
  for (const object of reverse) if (object.kind === "trigger") emitDrop(object);
  for (const object of reverse) if (object.kind === "function") emitDrop(object);
  for (const object of reverse) if (ownedByView(object)) emitDrop(object);
  for (const object of reverse) {
    if (object.kind === "view" || object.kind === "materializedView") emitDrop(object);
  }
  for (const object of reverse) {
    if (object.kind !== "policy" || !plainGenerated(object)) continue;
    const key = identityKey(object.identity);
    if (!dropKeys.has(key) || deferred.has(key)) continue;
    dropPolicy(object);
  }
  for (const object of reverse) {
    if (
      object.kind === "trigger" ||
      object.kind === "eventTrigger" ||
      object.kind === "function" ||
      object.kind === "view" ||
      object.kind === "materializedView" ||
      object.kind === "policy" ||
      ownedByView(object)
    ) {
      continue;
    }
    const key = identityKey(object.identity);
    if (!dropKeys.has(key) || deferred.has(key) || covered(object, droppedTables)) continue;
    if (object.kind === "type") {
      typeDrops.push(object);
      continue;
    }
    if (object.kind === "extension") {
      extensionDrops.push(object);
      continue;
    }
    if (object.kind === "searchLanguage") {
      if (object.owner !== "ignored") languageDrops.push(object);
      continue;
    }
    emitDrop(object);
  }
  // What needs another goes first, and what a later statement still uses waits for the end.
  const removals = neededFirst([...functionDrops, ...typeDrops, ...extensionDrops], (item, other) =>
    needs(other, item, schema, qualify),
  );
  const stays = renamed.objects.filter((object) => {
    const key = identityKey(object.identity);
    return afterBy.has(key) && !dropKeys.has(key);
  });
  const usedLate = stillUsed(removals, [...stays, ...columnsDroppedLate], schema, qualify);
  const lastDrops: PlanStep[] = [];
  for (const object of removals) {
    const key = identityKey(object.identity);
    const into = usedLate.has(key) && !readers.keys.has(key) ? lastDrops : dropsInto(object);
    if (object.kind === "function") {
      into.push(
        ...owned({ before: object }, take(dialect.lower({ op: "drop-function", object, schema }))),
      );
    } else if (object.kind === "type") {
      into.push(...take(dialect.lower({ op: "drop-type", object, schema })));
    } else if (object.kind === "extension") {
      into.push(...take(dialect.lower({ op: "drop-extension", object, schema })));
    }
  }
  steps.push(...extensionAlterSteps(beforeBy, afterBy, dropKeys, dialect));

  steps.push(
    ...deferrableSteps(
      deferrable.filter((object) => !replaced(object)),
      homeOf,
    ),
  );
  steps.push(
    ...ungenerate.flatMap((change) =>
      ungenerateSteps(change.before, change.after, homeOf, request.columnFills ?? [], types),
    ),
  );
  for (const change of alters) {
    if (!rewrites.includes(change) && !loosened.includes(change)) alterColumn(change);
  }
  steps.push(...lateSequenceDrops);

  const emitted = new Set<string>();
  const beforeConverts: Catalog = {
    ...request.before,
    objects: request.before.objects.filter(
      (object) => !indexesGone.has(identityKey(object.identity)),
    ),
  };
  for (const change of converts) {
    const table = change.table.identity.name;
    const changed = changedConstraints(change.table, request.after, changedOnConverts);
    steps.push(
      ...take(
        dialect.lower({
          op: "convert-partition",
          schema,
          table: change.table,
          catalog: request.after,
          before: beforeConverts,
          attach: change.attach,
          others: change.others,
          changed,
        }),
      ),
    );
    // The conversion put these on the parent. A changed one it left out is added again after it.
    const covered = new Set(
      dialect.partitionCovers?.(table, request.after, request.before, changed),
    );
    for (const object of request.after.objects) {
      if (object.kind !== "constraint" || object.identity.parent.name !== table) continue;
      const key = identityKey(object.identity);
      if (covered.has(object.identity.name)) emitted.add(key);
      else if (object.definition.constraintKind === "foreignKey") {
        // PostgreSQL 15 to 17 cannot add it `not valid` to the partitioned table afterwards.
        throw new OkmError(
          "OKM1932",
          `Table ${table} cannot become partitioned while its foreign key ${object.identity.name} needs a column, table, or key that the same migration creates.`,
          {
            fix: {
              summary:
                "Add those first and run okm generate and okm migrate apply. Then add partition.",
            },
          },
        );
      } else if (changedOnConverts.has(key)) createKeys.add(key);
    }
  }
  for (const change of attaches) {
    steps.push(
      ...take(
        dialect.lower({
          op: "attach-partition",
          schema,
          table: change.table,
          catalog: request.after,
          children: change.missing,
          inside: change.inside,
        }),
      ),
    );
  }

  const createdTables = new Set(
    [...createKeys]
      .map((key) => afterBy.get(key))
      .filter((object): object is TableObject => object?.kind === "table")
      .map((object) => object.identity.name),
  );
  steps.push(
    ...takeOptional(
      dialect.lower({
        op: "privileges",
        phase: "prepare",
        before: renamed.objects,
        after: request.after.objects,
        schema,
        recreated: recreatedIds,
      }),
    ),
  );
  steps.push(
    ...compositeChanges(beforeBy, afterBy, schema, {
      ...(request.attributeFills !== undefined ? { attributeFills: request.attributeFills } : {}),
      ...(request.confirmTypeChanges !== undefined
        ? { confirmTypeChanges: request.confirmTypeChanges }
        : {}),
    }).flatMap((change) => take(dialect.lower(change))),
    ...rangeChanges(beforeBy, afterBy, schema, request.confirmTypeChanges === true).flatMap(
      (change) => take(dialect.lower(change)),
    ),
  );
  // Extensions, types, and the functions a new type calls, each after what it needs.
  const fresh = creationOrder(request.after).filter((object) =>
    createKeys.has(identityKey(object.identity)),
  );
  const freshTypes = fresh.filter((object) => object.kind === "type");
  const calledByFresh = functionsFor(
    freshTypes,
    fresh.filter((object) => object.kind === "function"),
    schema,
    qualify,
  );
  const altersByKey = new Map(
    languageAlters.map((change) => [identityKey(change.after.identity), change]),
  );
  const prelude = neededFirst(
    [
      ...fresh.filter((object) => object.kind === "extension"),
      // A new configuration, then a changed mapping: both may read a new extension's dictionary.
      ...fresh.filter((object) => object.kind === "searchLanguage"),
      ...languageAlters.map((change) => change.after),
      ...freshTypes,
      ...calledByFresh,
    ],
    (item, other) => needs(item, other, schema, qualify),
  );
  const preludeSteps = prelude.flatMap((object) => {
    emitted.add(identityKey(object.identity));
    if (object.kind === "extension") {
      return take(dialect.lower({ op: "create-extension", object, schema }));
    }
    if (object.kind === "searchLanguage") {
      const change = altersByKey.get(identityKey(object.identity));
      return take(
        dialect.lower(
          change === undefined
            ? { op: "create-search-language", object, schema }
            : { op: "alter-search-language", ...change, schema },
        ),
      );
    }
    if (object.kind === "type") return take(dialect.lower({ op: "create-type", object, schema }));
    if (object.kind !== "function") return [];
    return take(dialect.lower({ op: "create-function", object, schema }));
  });
  // Here, unless a statement above already names one of them. A drop or a rename names an
  // old object, which may have the same name.
  const named = steps.findIndex((step) => {
    if (step.kind?.startsWith("drop-") === true || step.kind?.startsWith("rename-") === true) {
      return false;
    }
    const sql = castStep(step, types, dialect).sql;
    return prelude.some((object) => namesCreated(sql, object, request.after.objects, schema));
  });
  steps.splice(named === -1 ? steps.length : named, 0, ...preludeSteps);
  const converted = new Set(converts.map((change) => change.table.identity.name));
  // The declared table, when a key or foreign key is for a table that is already partitioned.
  const partitionedTable = (object: ConstraintObject): TableObject | undefined => {
    const name = object.identity.parent.name;
    const { constraintKind, withoutOverlaps } = object.definition;
    if (constraintKind === "check" || constraintKind === "exclusion") return undefined;
    if (withoutOverlaps === true || converted.has(name)) return undefined;
    const live = findTable(renamed, name);
    const next = findTable(request.after, name);
    if (live === undefined || next === undefined) return undefined;
    return (live.definition.partition ?? next.definition.partition) === undefined
      ? undefined
      : next;
  };
  const partitionPart = (
    table: TableObject,
    constraint: ConstraintObject,
    stage: "build" | "adopt",
    swap: boolean,
  ): readonly PlanStep[] =>
    takeOptional(
      dialect.lower({
        op: "partition-constraint",
        schema,
        table,
        constraint,
        stage,
        swap,
        ...(request.heldForeignKeys !== undefined ? { held: request.heldForeignKeys } : {}),
      }),
    ).map((item) => (item.weight === undefined ? { ...item, safeRewrite: true as const } : item));
  const addPart = (
    object: ColumnObject | ConstraintObject,
    parent: string | undefined,
    tableIsNew: boolean,
  ): void => {
    // A table this plan converts is partitioned by now, and takes no key on a concurrent index.
    const partitionedKey =
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      converted.has(object.identity.parent.name);
    const partitioned =
      !tableIsNew && object.kind === "constraint" ? partitionedTable(object) : undefined;
    if (partitioned !== undefined && object.kind === "constraint") {
      // A swapped key adopts in the swap's transaction, after every build.
      const swap = swaps.built.has(identityKey(object.identity));
      steps.push(...partitionPart(partitioned, object, "build", swap));
      if (!swap) steps.push(...partitionPart(partitioned, object, "adopt", swap));
      return;
    }
    if (!tableIsNew && !partitionedKey && parent !== undefined && hasTable(renamed, parent)) {
      const temp = swaps.built.get(identityKey(object.identity));
      const safe =
        temp !== undefined && object.kind === "constraint"
          ? [keyBuildStep(object, homeOf(parent), temp)]
          : stepsForExistingTable(object, homeOf, types, [renamed, request.after], batchSize);
      if (safe !== undefined) {
        pushSafe(steps, safe);
        return;
      }
    }
    steps.push(
      ...take(
        object.kind === "column"
          ? dialect.lower({ op: "add-column", column: object, schema, tableIsNew })
          : dialect.lower({ op: "add-constraint", constraint: object, schema, tableIsNew }),
      ),
    );
  };
  if (rewritten.size > 0) {
    for (const object of creationOrder(request.after)) {
      if (object.kind !== "column" || object.definition.generated !== undefined) continue;
      const key = identityKey(object.identity);
      const parent = object.identity.parent.name;
      if (!rewritten.has(parent) || !createKeys.has(key) || deferred.has(key)) continue;
      emitted.add(key);
      owning({ after: object }, () => addPart(object, parent, false));
    }
    for (const change of rewrites) alterColumn(change);
    for (const change of rebuilds) {
      emitted.add(identityKey(change.after.identity));
      steps.push(
        ...owned(
          change,
          take(dialect.lower({ op: "rebuild-generated", column: change.after, schema })),
        ),
      );
    }
    for (const column of searchReaders.recomputes) {
      steps.push(...take(dialect.lower({ op: "recompute-generated", column, schema })));
    }
    steps.push(...lateColumnDrops);
  }
  const livePartition = (table: TableObject): LivePartition | undefined =>
    request.livePartitions?.get(livePartitionKey(homeOf(table.identity.name), table.identity.name));
  // An index whose build stopped is in both catalogs. What is left of the build is not.
  for (const object of request.after.objects) {
    if (object.kind !== "index") continue;
    const key = identityKey(object.identity);
    const partitioned = partitionedParent(request.after, object);
    const live = partitioned === undefined ? undefined : livePartition(partitioned);
    const held = live?.indexes.find((item) => item.name === object.identity.name);
    if (partitioned === undefined || live === undefined || held?.valid !== false) continue;
    if (createKeys.has(key) || dropKeys.has(key)) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "create-index",
          index: object,
          schema,
          onExistingTable: true,
          partitioned,
          live,
          resume: true,
        }),
      ),
    );
  }
  const waiting: (ColumnObject | ConstraintObject)[] = [];
  for (const object of uniqueBeforeForeignKey(creationOrder(request.after))) {
    if (
      object.kind === "type" ||
      object.kind === "extension" ||
      object.kind === "searchLanguage" ||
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
    const key = identityKey(object.identity);
    if (deferred.has(key)) continue;
    const parent = anchoredParent(object);
    const tableIsNew = parent !== undefined && createdTables.has(parent);
    if (tableIsNew && folded(object, request.after)) continue;
    const wanted = createKeys.has(key) || (tableIsNew && !folded(object, request.after));
    if (!wanted || emitted.has(key)) continue;
    emitted.add(key);
    if (object.kind === "table") {
      steps.push(
        ...owned(
          { after: object },
          take(
            dialect.lower({ op: "create-table", table: object, catalog: request.after, schema }),
          ),
        ),
      );
      continue;
    }
    if (object.kind === "index") {
      const onExistingTable = !tableIsNew && parent !== undefined && hasTable(renamed, parent);
      const partitioned = onExistingTable ? partitionedParent(request.after, object) : undefined;
      const live = partitioned === undefined ? undefined : livePartition(partitioned);
      steps.push(
        ...owned(
          { after: object },
          take(
            dialect.lower({
              op: "create-index",
              index: object,
              schema,
              onExistingTable,
              ...(partitioned !== undefined ? { partitioned } : {}),
              ...(live !== undefined ? { live } : {}),
            }),
          ),
        ),
      );
      continue;
    }
    if (object.kind === "column" || object.kind === "constraint") {
      if (swaps.waits(object)) waiting.push(object);
      else owning({ after: object }, () => addPart(object, parent, tableIsNew));
      continue;
    }
    if (object.kind === "sequence") {
      steps.push(
        ...owned({ after: object }, take(dialect.lower({ op: "create-sequence", object, schema }))),
      );
    }
  }
  steps.push(
    ...keyForeignDrops,
    ...takeOptional(
      swaps.statements(homeOf, (next) => {
        const table = partitionedTable(next);
        return table === undefined ? undefined : partitionPart(table, next, "adopt", true);
      }),
    ),
    ...keyLoosens,
    ...keyColumnDrops,
  );
  for (const object of waiting) {
    const parent = anchoredParent(object);
    owning({ after: object }, () =>
      addPart(object, parent, parent !== undefined && createdTables.has(parent)),
    );
  }
  for (const change of lateDefaults) {
    steps.push(
      ...owned(
        change,
        take(
          dialect.lower({
            op: "alter-column",
            ...change,
            schema,
            catalogs: [renamed, request.after],
          }),
        ),
      ),
    );
  }
  const warnings: PlanWarning[] = [...searchLanguageNotes(languageAlters, request.after)];
  for (const change of storageAlters) {
    steps.push(
      ...take(
        dialect.lower({
          op: "set-table-storage",
          schema,
          before: change.before,
          after: change.after,
        }),
      ),
    );
  }
  for (const change of sequenceAlters) {
    const altered = alterSequence(
      { name: change.before.identity.name, definition: change.before.definition },
      { name: change.after.identity.name, definition: change.after.definition },
      homeOf(change.after.identity.name),
    );
    steps.push(...takeOptional(altered.steps));
    if (altered.warning !== undefined) warnings.push(altered.warning);
  }
  const counters = counterSteps(renamed, request.after, schema, createdTables, {
    before: (table) => movedFrom.get(table) ?? homeOf(table),
    after: homeOf,
  });
  steps.push(...takeOptional(counters.steps));
  warnings.push(...counters.warnings);
  const moveOwned = new Set(moved?.sequences.map((item) => item.name));
  steps.push(...takeOptional(ownedSequenceSteps(request.after, createKeys, moveOwned, homeOf)));
  steps.push(...replacementDrops);
  steps.push(
    ...rlsToggleSteps(
      renamed.objects,
      request.after,
      beforeBy,
      afterBy,
      createKeys,
      dropKeys,
      droppedTables,
      schema,
      moved === undefined
        ? undefined
        : outsideHomes(renamed, request.after, request.catalogNamespace ?? schema),
    ),
  );
  const alterPolicy = (object: PolicyObject): Extract<LogicalChange, { op: "alter-policy" }> => ({
    op: "alter-policy",
    object,
    schema,
    ...(roleAlters.has(object) ? { toOnly: true as const } : {}),
  });
  // One that is dropped and created again takes no alter between them.
  const alteredInPlace = policyAlters.filter(
    (object) => !dropKeys.has(identityKey(object.identity)),
  );
  for (const object of alteredInPlace) {
    // A policy that now calls a function waits for it, with the authored ones.
    if (callsFunction(object)) continue;
    steps.push(...take(dialect.lower(alterPolicy(object))));
  }
  for (const object of creationOrder(request.after)) {
    if (object.kind !== "policy" || !plainGenerated(object)) continue;
    const key = identityKey(object.identity);
    if (!createKeys.has(key) || emitted.has(key)) continue;
    emitted.add(key);
    createPolicy(object);
  }
  for (const change of replaces) {
    if (sameDefinition(change.before, change.after, extensionSchemas)) continue;
    const key = identityKey(change.after.identity);
    if (dropKeys.has(key) && createKeys.has(key)) continue;
    if (change.kind === "function" && change.after.kind === "function") {
      steps.push(
        ...owned(
          change,
          take(dialect.lower({ op: "replace-function", object: change.after, schema })),
        ),
      );
      continue;
    }
    if (change.kind === "view" && change.after.kind === "view") {
      steps.push(
        ...owned(change, take(dialect.lower({ op: "replace-view", object: change.after, schema }))),
      );
    }
  }
  for (const rename of viewRenames) {
    for (const column of rename.columns) {
      steps.push(
        ...take(
          dialect.lower({
            op: "rename-view-column",
            object: rename.object,
            schema,
            from: column.from,
            to: column.to,
          }),
        ),
      );
    }
  }
  for (const kind of ["function", "trigger"] as const) {
    for (const object of creationOrder(request.after)) {
      if (object.kind !== kind) continue;
      const key = identityKey(object.identity);
      if (!createKeys.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      steps.push(
        ...owned(
          { after: object },
          take(
            object.kind === "function"
              ? dialect.lower({ op: "create-function", object, schema })
              : dialect.lower({ op: "create-trigger", object, schema, planSchema: schema }),
          ),
        ),
      );
    }
  }
  // After the functions and columns a new definition may name exist.
  for (const change of replaces) {
    if (change.kind !== "trigger") continue;
    const key = identityKey(change.after.identity);
    if (dropKeys.has(key)) continue;
    steps.push(
      ...take(
        dialect.lower({ op: "replace-trigger", object: change.after, schema, planSchema: schema }),
      ),
    );
  }
  for (const object of viewsInCreationOrder(request.after, createKeys, emitted)) {
    steps.push(
      ...owned(
        { after: object },
        take(
          object.kind === "view"
            ? dialect.lower({ op: "create-view", object, schema })
            : dialect.lower({ op: "create-matview", object, schema }),
        ),
      ),
    );
  }
  for (const object of alteredInPlace) {
    if (!callsFunction(object)) continue;
    steps.push(...take(dialect.lower(alterPolicy(object))));
  }
  for (const object of creationOrder(request.after)) {
    if (object.kind !== "policy" || plainGenerated(object)) continue;
    const key = identityKey(object.identity);
    if (!createKeys.has(key) || emitted.has(key)) continue;
    emitted.add(key);
    createPolicy(object);
  }
  steps.push(...heldDrops);
  for (const object of eventEnables) {
    steps.push(
      ...take(
        dialect.lower({
          op: "alter-event-trigger",
          name: object.identity.name,
          enabled: object.definition.enabled,
          schema,
        }),
      ),
    );
  }
  for (const object of creationOrder(request.after)) {
    if (object.kind !== "eventTrigger") continue;
    const key = identityKey(object.identity);
    if (!createKeys.has(key) || emitted.has(key)) continue;
    emitted.add(key);
    steps.push(...take(dialect.lower({ op: "create-event-trigger", object, schema })));
  }
  for (const object of creationOrder(request.after)) {
    if (object.kind !== "index" || !ownedByView(object)) continue;
    const key = identityKey(object.identity);
    if (!createKeys.has(key) || emitted.has(key)) continue;
    emitted.add(key);
    steps.push(
      ...take(dialect.lower({ op: "create-index", index: object, schema, onExistingTable: false })),
    );
  }
  for (const object of creationOrder(request.after)) {
    if (object.kind !== "materializedView") continue;
    const key = identityKey(object.identity);
    if (!createKeys.has(key) && !searchReaders.refreshes.has(key)) continue;
    if (object.definition.populate === "later") continue;
    assertConcurrentRefresh(object, request.after);
    steps.push(...take(dialect.lower({ op: "refresh-matview", object, schema })));
  }

  steps.push(
    ...takeOptional(
      dialect.lower({
        op: "privileges",
        phase: "grant",
        before: renamed.objects,
        after: request.after.objects,
        schema,
        recreated: recreatedIds,
      }),
    ),
  );
  for (const replace of storageReplaces.filter((item) => !replaced(item.after))) {
    const home = homeOf(replace.after.identity.parent.name);
    steps.push(...storageReplaceSteps(replace.before, replace.after, home, dialect));
  }
  steps.push(...commentDiffSteps(beforeBy, afterBy, keptNames, createKeys, schema, dialect));
  steps.push(
    ...contractSwaps(
      picklists,
      enums,
      replacements,
      schema,
      [renamed, request.after],
      batchSize,
      dialect,
    ),
    ...lastDrops,
  );
  // Last of all: Postgres refuses the drop while anything still reads the configuration.
  refuseReadDrops(languageDrops, request.after);
  for (const object of languageDrops) {
    steps.push(...take(dialect.lower({ op: "drop-search-language", object, schema })));
  }
  if (request.after.objects.some(hasUses) || renamed.objects.some(hasUses)) {
    steps = orderByUses(steps, owners, { before: renamed, after: request.after, schema, dialect });
  }
  steps = keepTogether(steps, away, back);
  return {
    name: request.name ?? "migration",
    class: overall(steps),
    // A default, a check, a view, or a fill may cast to a managed type by name.
    steps: steps.map((step) => castStep(step, types, dialect)),
    ...(emulation.length > 0 ? { emulation } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** The two catalogs of a plan, ready to compare. */
type PlanSides = {
  /** The stored catalog, with its moved tables in their new schema and its old names. */
  readonly before: Catalog;
  readonly after: Catalog;
  readonly moved: Moved | undefined;
  /** `before` with the declared renames applied. This is what is compared with `after`. */
  readonly renamed: Catalog;
};

/**
 * Leaves out what the planner does not manage, then applies the moves and the renames.
 *
 * With `authored`, the sealed catalogs go through the same steps first, because they can only be
 * compared once an object has the name and the schema it is declared with.
 */
function planSides(input: PlanRequest): PlanSides {
  const renames = input.renames ?? [];
  const sides = (stored: Catalog, declared: Catalog): PlanSides => {
    settleChecks(stored);
    settleChecks(declared);
    const after = foldSeries(omitManagedObjects(declared));
    const from = withDeclaredRoutines(foldSeries(omitManagedObjects(stored)), after);
    const moved = input.placed === true ? planMoves(from, after, renames) : undefined;
    const before = moved?.before ?? from;
    return { before, after, moved, renamed: applyRenames(before, renames) };
  };
  const sealed = sides(input.before, input.after);
  if (input.authored === undefined) return sealed;
  const written = sides(
    withAuthoredText(input.before, input.authored.before),
    withAuthoredText(input.after, input.authored.after),
  );
  const compared = { before: sealed.renamed, after: sealed.after };
  return { ...written, renamed: alignUnchanged(written.renamed, compared, written.after) };
}

/**
 * A column change without its new default, when the default calls a function the plan creates.
 *
 * The old default stays until the new one is set, unless the type changes under it or the
 * function it calls is dropped to be created again.
 */
function splitDefault(
  change: { readonly before: ColumnObject; readonly after: ColumnObject },
  dropKeys: ReadonlySet<string>,
  createKeys: ReadonlySet<string>,
): { readonly before: ColumnObject; readonly after: ColumnObject } {
  const { before, after } = change;
  const creates = (edge: DependencyEdge): boolean => createKeys.has(identityKey(edge.target));
  if (!defaultOnly(after) || after.uses?.some(creates) !== true) return change;
  const bare = withoutDefault(after);
  const { defaultExpression } = before.definition;
  const released = before.uses?.some(
    (edge) => creates(edge) && dropKeys.has(identityKey(edge.target)),
  );
  if (
    defaultExpression === undefined ||
    released === true ||
    before.definition.dataType !== after.definition.dataType
  ) {
    return { before, after: bare };
  }
  return {
    before,
    after: {
      ...bare,
      definition: { ...bare.definition, defaultExpression },
      ...(before.uses !== undefined ? { uses: before.uses } : {}),
    },
  };
}

/** The plan with each statement after what it uses, and each drop after its last user. */
function orderByUses(
  steps: readonly PlanStep[],
  owners: Map<PlanStep, StepOwner>,
  plan: {
    readonly before: Catalog;
    readonly after: Catalog;
    readonly schema: string;
    readonly dialect: DdlDialect;
  },
): PlanStep[] {
  const { schema, dialect } = plan;
  const inside = (source: Catalog, table: CatalogObject): readonly CatalogObject[] =>
    table.kind !== "table"
      ? []
      : source.objects.filter(
          (object) =>
            "parent" in object.identity &&
            object.identity.parent.name === table.identity.name &&
            sameNamespace(object.identity.parent.namespace, table.identity.namespace),
        );
  const alterDefault = (before: ColumnObject, after: ColumnObject): readonly PlanStep[] =>
    take(
      dialect.lower({
        op: "alter-column",
        before,
        after,
        schema,
        catalogs: [plan.before, plan.after],
      }),
    );
  const created = createsAfterUses(
    steps,
    owners,
    (table) => inside(plan.after, table).filter((object) => folded(object, plan.after)),
    (table, parts) => {
      if (table.kind !== "table") return undefined;
      const columns = parts.filter((part): part is ColumnObject => part.kind === "column");
      const moved = new Set(
        columns.filter((column) => !defaultOnly(column)).map((column) => column.identity.name),
      );
      // A key on a column that leaves the statement leaves with it.
      const key = inside(plan.after, table).find(
        (object): object is ConstraintObject =>
          object.kind === "constraint" &&
          object.definition.constraintKind === "primaryKey" &&
          (object.definition.columns ?? []).some((name) => moved.has(name)),
      );
      const source: Catalog = {
        version: plan.after.version,
        objects: plan.after.objects.flatMap((object): readonly CatalogObject[] => {
          if (object === key) return [];
          const column = columns.find((item) => item === object);
          if (column === undefined) return [object];
          return defaultOnly(column) ? [withoutDefault(column)] : [];
        }),
      };
      const rest = take(dialect.lower({ op: "create-table", table, catalog: source, schema }));
      return {
        rest,
        parts: [
          ...columns.flatMap((column) =>
            defaultOnly(column)
              ? alterDefault(withoutDefault(column), column)
              : take(dialect.lower({ op: "add-column", column, schema, tableIsNew: true })),
          ),
          ...(key === undefined
            ? []
            : take(
                dialect.lower({ op: "add-constraint", constraint: key, schema, tableIsNew: true }),
              )),
        ],
      };
    },
  );
  return [
    ...dropsAfterUses(
      created,
      owners,
      (table) => inside(plan.before, table),
      (owner, parts) => {
        const rest = created.filter((item) => owners.get(item)?.before === owner);
        return {
          rest,
          parts: parts.flatMap((part): readonly PlanStep[] => {
            if (part.kind === "column") {
              return defaultOnly(part)
                ? alterDefault(part, withoutDefault(part))
                : take(dialect.lower({ op: "drop-column", object: part, schema }));
            }
            if (part.kind === "constraint") {
              return take(dialect.lower({ op: "drop-constraint", object: part, schema }));
            }
            if (part.kind !== "index") return [];
            return take(
              dialect.lower({ op: "drop-index", index: part, schema, onExistingTable: false }),
            );
          }),
        };
      },
    ),
  ];
}

/** The same dialect, with every change given the plan's type home. */
function typedDialect(dialect: DdlDialect, types: TypeHome): DdlDialect {
  const lower = (change: LogicalChange) => dialect.lower({ ...change, types });
  return Object.create(dialect, { lower: { value: lower } }) as DdlDialect;
}

function castStep(step: PlanStep, types: TypeHome, dialect: DdlDialect): PlanStep {
  const sql = dialect.qualifyCasts?.(step.sql, types) ?? step.sql;
  return sql === step.sql ? step : { ...step, sql };
}

/** A column of an `auditDdl` table that now accepts null. */
function loosensAudit(change: {
  readonly before: ColumnObject;
  readonly after: ColumnObject;
}): boolean {
  const { before, after } = change;
  return (
    after.provenance.origin === "trait" &&
    after.provenance.name === "auditDdl" &&
    !before.definition.nullable &&
    after.definition.nullable
  );
}

/**
 * Plans a new statement after the dialect has accepted the catalog.
 *
 * {@link planMigration} asks the dialect about both catalogs, so this is the
 * same plan. `okm generate`, `okm migrate plan`, and `okm push` call it.
 *
 * @param input - Catalogs, declared renames, and `--replace` flags
 * @param dialect - DDL lowering. Defaults to Postgres
 * @returns Steps in apply order, with one class for the plan
 */
export function planStatements(
  input: PlanRequest,
  dialect: DdlDialect = postgresDialect,
): MigrationPlan {
  return planMigration(input, dialect);
}

/**
 * Refuses a dialect the planner cannot call.
 *
 * @param dialect - Value passed as the lowering object
 * @throws OkmError OKM1559 when a required method is missing
 */
function requireDialect(dialect: DdlDialect): void {
  if (
    dialect === null ||
    typeof dialect !== "object" ||
    typeof dialect.name !== "string" ||
    typeof dialect.support !== "function" ||
    typeof dialect.featuresUsed !== "function" ||
    typeof dialect.refuseUnsupported !== "function" ||
    typeof dialect.lower !== "function"
  ) {
    throw new OkmError("OKM1559", "The planner was given a dialect it cannot call.", {
      fix: {
        summary: "Pass a dialect with name, support, featuresUsed, refuseUnsupported, and lower.",
      },
    });
  }
}

/**
 * Asks the dialect which features the catalogs use.
 *
 * `refuseUnsupported` runs first, so a refusal code it throws is kept.
 * `support` is then the same question: a key it does not call native or
 * emulated is OKM1860 even when `refuseUnsupported` stayed quiet. Notes it
 * returns are kept. The planner does not import the feature registry; the
 * dialect object does.
 *
 * @param dialect - Lowering object for this plan
 * @param catalogs - Catalogs after managed tables are omitted
 * @returns Emulation notes, empty when the dialect returned none
 * @throws OkmError OKM1559 when the feature list is not an array, OKM1860 when a feature is refused
 */
function askDialect(dialect: DdlDialect, catalogs: readonly Catalog[]): readonly DdlEmulatedNote[] {
  const seen = new Set<string>();
  const features: string[] = [];
  for (const catalog of catalogs) {
    const used = dialect.featuresUsed(catalog);
    if (!Array.isArray(used)) {
      throw new OkmError("OKM1559", "The dialect returned features the planner cannot read.", {
        fix: { summary: "featuresUsed has to return an array of feature keys." },
      });
    }
    for (const feature of used) {
      if (typeof feature !== "string" || seen.has(feature)) continue;
      seen.add(feature);
      features.push(feature);
    }
  }
  const notes = dialect.refuseUnsupported(features);
  for (const feature of features) {
    const support = dialect.support(feature);
    if (support !== "native" && support !== "emulated") {
      throw new OkmError("OKM1860", `${dialect.name} refuses ${feature}.`, {
        fix: { summary: "Use a feature this dialect provides." },
      });
    }
  }
  return Array.isArray(notes) ? notes : [];
}

/**
 * Accepts a dialect result only when it is statements the planner can trust.
 *
 * An empty result would drop the change. A class that does not match the
 * kind would be stored as the dialect wrote it.
 *
 * @param lowered - Physical steps from {@link DdlDialect.lower}
 * @returns Those steps
 * @throws OkmError OKM1559 when the result is empty, has no SQL, or the class disagrees with the kind
 */
function take(lowered: readonly DdlStep[]): readonly PlanStep[] {
  return requireLowered(lowered);
}

/**
 * Accepts a dialect result that may be empty.
 *
 * Privilege phases have no statement when the catalogs grant nothing. Every
 * statement that is present still has to match its kind.
 *
 * @param lowered - Physical steps from {@link DdlDialect.lower}
 * @returns Those steps, or none
 */
function takeOptional(lowered: readonly DdlStep[]): readonly PlanStep[] {
  if (Array.isArray(lowered) && lowered.length === 0) return [];
  return take(lowered);
}

/**
 * Prints a plan. The header is the strictest class. Each step prints its
 * class and lock. The text is SQL plus those comments, never TypeScript.
 *
 * `okm generate` calls this with no `lockText`, so a file stays free of row
 * estimates. `okm migrate plan` passes `lockText` only after a reachable
 * target has answered.
 *
 * @param plan - Plan from {@link planMigration}
 * @param lockText - Replaces the lock comment when a target supplied estimates
 * @returns The text `okm generate` writes. `okm migrate plan` uses the same text offline
 */
export function formatPlan(plan: MigrationPlan, lockText?: (step: PlanStep) => string): string {
  const lines = [`-- class: ${plan.class}`, `-- name: ${plan.name}`, ""];
  for (const warning of plan.warnings ?? []) {
    const code = warning.code === undefined ? "" : `${warning.code}: `;
    lines.push(`-- ${code}${warning.summary}`);
  }
  if (plan.steps.length === 0) {
    lines.push("-- no steps");
    lines.push("");
    return lines.join("\n");
  }
  for (const item of plan.steps) {
    lines.push(`-- class: ${item.class}`);
    if (item.kind !== undefined) lines.push(`-- kind: ${item.kind}`);
    lines.push(`-- action: ${item.action}`);
    lines.push(`-- lock: ${lockText === undefined ? item.lock : lockText(item)}`);
    if (item.weight !== undefined) lines.push(`-- weight: ${item.weight}`);
    if (item.backfill !== undefined) lines.push(formatBackfillHeader(item.backfill));
    if (!item.transactional) lines.push("-- transactional: false");
    if (item.path !== undefined) lines.push(`-- path: ${item.path}`);
    if (item.behavior === "change") lines.push("-- behavior: change");
    if (item.probe !== undefined) {
      lines.push(item.probe.length === 0 ? "-- probe:" : `-- probe: ${item.probe}`);
    }
    for (const allow of item.allows ?? []) {
      lines.push(`-- okm-allow ${allow.code}: ${allow.reason}`);
    }
    lines.push(`${item.sql};`);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Reads a plan written by {@link formatPlan}.
 *
 * A blank line ends a step. A blank line inside a quote, a dollar quote, a
 * block comment, or a `BEGIN ATOMIC` routine body stays in that step, and so
 * does a `--` line while that quote or body is still open.
 *
 * `\r\n` and a lone `\r` are read as `\n`. A leading UTF-8 BOM is stripped.
 * UTF-16 is refused.
 *
 * An unknown `-- class:` value is OKM1953 and names the file, the line, and
 * `expand`, `contract`, and `unclassified`. A step line is a claim, and that
 * claim is the class stored on the step, so verify can still see a
 * hand-edited `expand`. A step with no `-- class:` line stays `unclassified`.
 * The file header is the plan class only when the file has no steps.
 *
 * @param text - SQL file text
 * @param file - Path or name named by OKM1953. Callers that have a path pass it
 * @returns The plan. The header class is kept when the file has no steps
 */
export function parsePlan(text: string, file = "migration"): MigrationPlan {
  const lines = prepareMigrationText(text).split("\n");
  let name = "migration";
  let planClass: MigrationClass = "expand";
  let index = 0;
  while (index < lines.length && lines[index] !== "") {
    const line = lines[index] ?? "";
    if (line.startsWith("-- name: ")) name = line.slice("-- name: ".length);
    if (line.startsWith("-- class: ")) {
      planClass = readClass(line.slice("-- class: ".length), file, index + 1);
    }
    index += 1;
  }
  const steps: PlanStep[] = [];
  while (index < lines.length) {
    if ((lines[index] ?? "").trim() === "") {
      index += 1;
      continue;
    }
    if (lines[index] === "-- no steps") break;
    let stepClass: MigrationClass = "expand";
    let sawClass = false;
    let stepKind: StepKind | undefined;
    let action: PlanStep["action"] = "ddl";
    let lock = "";
    let weight: StepWeight | undefined;
    let transactional = true;
    let backfill: BackfillSpec | undefined;
    let path: PlanStep["path"];
    let behavior: PlanStep["behavior"];
    let probe: string | undefined;
    const allows: StepAllow[] = [];
    const sql: string[] = [];
    let quoteOpen = false;
    while (index < lines.length && (quoteOpen || (lines[index] ?? "") !== "")) {
      const line = lines[index] ?? "";
      index += 1;
      if (quoteOpen) {
        sql.push(line);
        quoteOpen = sqlQuoteOpen(sql.join("\n"));
        continue;
      }
      if (line.startsWith("-- class: ")) {
        stepClass = readClass(line.slice("-- class: ".length), file, index);
        sawClass = true;
      } else if (line.startsWith("-- kind: ")) {
        const kind = line.slice("-- kind: ".length);
        if (isStepKind(kind)) stepKind = kind;
      } else if (line.startsWith("-- action: "))
        action = line.endsWith("backfill") ? "backfill" : "ddl";
      else if (line.startsWith("-- lock: ")) lock = line.slice("-- lock: ".length);
      else if (line.startsWith("-- weight: "))
        weight = readWeight(line.slice("-- weight: ".length));
      else if (line.startsWith("-- backfill ")) backfill = parseBackfillHeader(line);
      else if (line === "-- transactional: false") transactional = false;
      else if (line === "-- path: unverified") path = "unverified";
      else if (line === "-- behavior: change") behavior = "change";
      else if (line === "-- probe:" || line.startsWith("-- probe: ")) {
        probe = line.startsWith("-- probe: ") ? line.slice("-- probe: ".length).trim() : "";
      } else if (line.startsWith("-- okm-allow")) allows.push(readAllow(line));
      else if (!line.startsWith("--")) {
        sql.push(line);
        quoteOpen = sqlQuoteOpen(sql.join("\n"));
      }
    }
    const statement = sql.join("\n").replace(/;\s*$/, "");
    if (statement.length > 0) {
      const kind = sawClass ? stepKind : "raw-sql";
      const claimed = sawClass ? stepClass : "unclassified";
      steps.push({
        sql: statement,
        class: claimed,
        ...(kind !== undefined ? { kind } : {}),
        action,
        lock,
        ...(weight !== undefined ? { weight } : {}),
        transactional,
        ...(backfill !== undefined ? { backfill } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(behavior !== undefined ? { behavior } : {}),
        ...(probe !== undefined ? { probe } : {}),
        ...(allows.length > 0 ? { allows } : {}),
      });
    }
  }
  return { name, class: steps.length === 0 ? planClass : overall(steps), steps };
}

const ALLOW = /^-- okm-allow\s+(OKM\d+)\s*(?::\s*(.*))?$/;

function readAllow(line: string): StepAllow {
  const match = ALLOW.exec(line);
  if (match === null) return { code: "", reason: "" };
  return { code: match[1] ?? "", reason: (match[2] ?? "").trim() };
}

const CLASS_VALUES = "expand, contract, or unclassified";

function readClass(value: string, file: string, line: number): MigrationClass {
  const token = value.trim();
  if (token === "expand" || token === "contract" || token === "unclassified") return token;
  const shown = token.length === 0 ? "empty" : token.length > 40 ? `${token.slice(0, 40)}…` : token;
  throw new OkmError(
    "OKM1953",
    `Migration ${file} line ${line} has class "${shown}". The class is ${CLASS_VALUES}.`,
    { fix: { summary: `Write ${CLASS_VALUES} on that line.` } },
  );
}

/**
 * Renames whose previous name is absent from the last snapshot.
 *
 * No snapshot means nothing is stale: there is no history to disagree with.
 *
 * @param previous - Last migration catalog, or `undefined` when there is none
 * @param renames - Declarations on the current schema
 * @returns Messages, empty when every rename still matches
 */
export function staleRenames(
  previous: Catalog | undefined,
  renames: readonly DeclaredRename[],
): readonly string[] {
  if (previous === undefined) return [];
  const messages: string[] = [];
  for (const rename of renames) {
    if (rename.kind === "table") {
      if (!hasTable(previous, rename.from)) {
        messages.push(`Table renamedFrom ${rename.from} is not in the previous snapshot.`);
      }
      continue;
    }
    if (rename.kind === "range") {
      const type = previous.objects.find(
        (object) => object.kind === "type" && object.identity.name === rename.from,
      );
      if (type === undefined) {
        messages.push(`Range renamedFrom ${rename.from} is not in the previous snapshot.`);
      }
      continue;
    }
    if (rename.kind === "attribute") {
      const type = previous.objects.find(
        (object) => object.kind === "type" && object.identity.name === rename.type,
      );
      const fields =
        type !== undefined && "fields" in type.definition ? type.definition.fields : undefined;
      if (fields?.some((field) => field.name === rename.from) !== true) {
        messages.push(
          `Attribute ${rename.type}.${rename.from} renamedFrom is not in the previous snapshot.`,
        );
      }
      continue;
    }
    const tableRename = renames.find((item) => item.kind === "table" && item.to === rename.table);
    const previousTable = tableRename?.kind === "table" ? tableRename.from : rename.table;
    if (!hasColumn(previous, previousTable, rename.from)) {
      messages.push(
        `Column ${rename.table}.${rename.from} renamedFrom is not in the previous snapshot.`,
      );
    }
  }
  return messages;
}

/**
 * Refuses a rename that changes a name a counter series holds.
 *
 * The counter table, its functions, and its trigger are written with the table and column
 * names, and the plan does not rewrite them: inserts would fail after the rename.
 *
 * @throws OkmError OKM2122 when the rename reaches a series
 */
function assertSeriesKeepNames(before: Catalog, renamed: Catalog): void {
  if (before === renamed) return;
  const held = (object: ColumnObject): string =>
    stable([object.identity.parent.name, object.identity.name, object.definition.series]);
  const kept = new Set<string>();
  for (const object of renamed.objects) {
    if (object.kind === "column" && object.definition.series !== undefined) kept.add(held(object));
  }
  for (const object of before.objects) {
    if (object.kind !== "column" || object.definition.series === undefined) continue;
    if (kept.has(held(object))) continue;
    throw new OkmError(
      "OKM2122",
      `Series ${object.definition.series.name} is written with the names of ${object.identity.parent.name}.${object.identity.name}, so a rename cannot change them.`,
      { fix: { summary: "Keep the table and column names, or add a new series instead." } },
    );
  }
}

function applyRenames(source: Catalog, renames: readonly DeclaredRename[]): Catalog {
  let current = source;
  for (const rename of renames) {
    if (rename.kind !== "table") continue;
    const namespace = tableNamespace(current, rename.from);
    if (namespace === undefined) continue;
    current = renameTable(current, { namespace, from: rename.from, to: rename.to });
  }
  for (const rename of renames) {
    if (rename.kind === "range") {
      current = renameRangeType(current, rename);
      continue;
    }
    if (rename.kind === "attribute") {
      current = renameAttribute(current, rename);
      continue;
    }
    if (rename.kind !== "column") continue;
    const namespace = tableNamespace(current, rename.table);
    if (namespace === undefined) continue;
    const parent = { namespace, name: rename.table };
    if (!hasColumn(current, rename.table, rename.from)) continue;
    current = renameColumn(current, { parent, from: rename.from, to: rename.to });
  }
  return current;
}

function renameRangeType(
  source: Catalog,
  rename: {
    readonly from: string;
    readonly to: string;
    readonly multirangeFrom: string;
    readonly multirangeTo: string;
  },
): Catalog {
  const objects = source.objects.map((object) => {
    if (
      object.kind === "type" &&
      object.identity.name === rename.from &&
      isRange(object.definition)
    ) {
      return {
        ...object,
        identity: { ...object.identity, name: rename.to },
        definition: { ...object.definition, multirange: rename.multirangeTo },
      };
    }
    // A column, a composite that holds the range, and a domain over it each name it in an edge.
    const dependencies = object.dependencies.map((edge) =>
      edge.target.kind === "type" && edge.target.name === rename.from
        ? { ...edge, target: { ...edge.target, name: rename.to } }
        : edge,
    );
    if (object.kind === "column") {
      const dataType =
        object.definition.dataType === rename.from
          ? rename.to
          : object.definition.dataType === `${rename.from}[]`
            ? `${rename.to}[]`
            : object.definition.dataType === rename.multirangeFrom
              ? rename.multirangeTo
              : object.definition.dataType;
      if (dataType === object.definition.dataType && dependencies === object.dependencies)
        return object;
      return { ...object, dependencies, definition: { ...object.definition, dataType } };
    }
    return { ...object, dependencies };
  });
  return catalog(objects);
}

function renameAttribute(
  source: Catalog,
  rename: { readonly type: string; readonly from: string; readonly to: string },
): Catalog {
  const pattern = new RegExp(`\\)\\.${rename.from}(?![A-Za-z0-9_])`, "g");
  const objects = source.objects.map((object) => {
    if (
      object.kind === "type" &&
      object.identity.name === rename.type &&
      isComposite(object.definition)
    ) {
      return {
        ...object,
        definition: {
          ...object.definition,
          fields: object.definition.fields.map((field) =>
            field.name === rename.from ? { ...field, name: rename.to } : field,
          ),
        },
      };
    }
    if (object.kind === "constraint" && object.definition.expression !== undefined) {
      const expression = object.definition.expression.replace(pattern, `).${rename.to}`);
      return expression === object.definition.expression
        ? object
        : { ...object, definition: { ...object.definition, expression } };
    }
    if (object.kind === "index") {
      const expression = object.definition.expression?.replace(pattern, `).${rename.to}`);
      const predicate = object.definition.predicate?.replace(pattern, `).${rename.to}`);
      if (
        expression === object.definition.expression &&
        predicate === object.definition.predicate
      ) {
        return object;
      }
      return {
        ...object,
        definition: {
          ...object.definition,
          ...(expression !== undefined ? { expression } : {}),
          ...(predicate !== undefined ? { predicate } : {}),
        },
      };
    }
    return object;
  });
  return catalog(objects);
}

function renameSteps(
  source: Catalog,
  renames: readonly DeclaredRename[],
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  const steps: PlanStep[] = [];
  const tables = new Map<string, string>();
  for (const rename of renames) {
    if (rename.kind !== "table" || !hasTable(source, rename.from)) continue;
    tables.set(rename.to, rename.from);
    steps.push(
      ...take(dialect.lower({ op: "rename-table", schema, from: rename.from, to: rename.to })),
    );
    steps.push(...sequenceRenames(source, rename, schema, dialect));
  }
  for (const rename of renames) {
    if (rename.kind !== "range") continue;
    const exists = source.objects.some(
      (object) => object.kind === "type" && object.identity.name === rename.from,
    );
    if (!exists) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "rename-type",
          schema,
          from: rename.from,
          to: rename.to,
          multirangeFrom: rename.multirangeFrom,
          multirangeTo: rename.multirangeTo,
        }),
      ),
    );
  }
  for (const rename of renames) {
    if (rename.kind !== "column") continue;
    const previousTable = tables.get(rename.table) ?? rename.table;
    if (!hasColumn(source, previousTable, rename.from)) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "rename-column",
          schema,
          table: rename.table,
          from: rename.from,
          to: rename.to,
        }),
      ),
    );
    steps.push(...columnSequenceRenames(source, previousTable, rename, schema, dialect));
  }
  for (const rename of renames) {
    if (rename.kind !== "attribute") continue;
    const type = source.objects.find(
      (object) => object.kind === "type" && object.identity.name === rename.type,
    );
    const fields = type !== undefined && "fields" in type.definition ? type.definition.fields : [];
    if (!fields.some((field) => field.name === rename.from)) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "rename-attribute",
          schema,
          type: rename.type,
          from: rename.from,
          to: rename.to,
        }),
      ),
    );
  }
  return steps;
}

/**
 * Renames the identity sequence when the column that owns it is renamed.
 *
 * The sequence is `{table}_{column}_seq`. A table rename in the same plan
 * has already moved it to the new table name, so this step starts from that
 * name and finishes at the new column name. A column with no identity
 * sequence is left alone.
 */
function columnSequenceRenames(
  source: Catalog,
  previousTable: string,
  rename: { readonly table: string; readonly from: string; readonly to: string },
  schema: string,
  dialect: DdlDialect,
): readonly PlanStep[] {
  const owned = source.objects.some(
    (object) =>
      object.kind === "column" &&
      object.definition.identity !== undefined &&
      object.identity.parent.name === previousTable &&
      object.identity.name === rename.from &&
      source.objects.some(
        (item) =>
          item.kind === "sequence" &&
          item.identity.name === identitySequenceName(previousTable, rename.from),
      ),
  );
  if (!owned) return [];
  const fromName = identitySequenceName(rename.table, rename.from);
  const toName = identitySequenceName(rename.table, rename.to);
  if (fromName === toName) return [];
  return take(dialect.lower({ op: "rename-sequence", schema, from: fromName, to: toName }));
}

function sequenceRenames(
  source: Catalog,
  rename: { readonly from: string; readonly to: string },
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const object of source.objects) {
    if (object.kind !== "column" || object.definition.identity === undefined) continue;
    if (object.identity.parent.name !== rename.from) continue;
    const fromName = identitySequenceName(rename.from, object.identity.name);
    const toName = identitySequenceName(rename.to, object.identity.name);
    if (fromName === toName) continue;
    const owned = source.objects.some(
      (item) => item.kind === "sequence" && item.identity.name === fromName,
    );
    if (!owned) continue;
    steps.push(
      ...take(dialect.lower({ op: "rename-sequence", schema, from: fromName, to: toName })),
    );
  }
  return steps;
}

function pairSameShape(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  dropKeys: Set<string>,
  createKeys: Set<string>,
  held: ReadonlySet<string>,
): { readonly from: CatalogObject; readonly to: CatalogObject }[] {
  const dropped = [...dropKeys]
    .map((key) => beforeBy.get(key))
    .filter((object): object is CatalogObject => object !== undefined);
  const created = [...createKeys]
    .map((key) => afterBy.get(key))
    .filter((object): object is CatalogObject => object !== undefined);
  const pairs: { from: CatalogObject; to: CatalogObject }[] = [];
  const used = new Set<string>();
  for (const left of dropped) {
    if (left.kind !== "index" && left.kind !== "constraint") continue;
    const leftKey = identityKey(left.identity);
    if (held.has(leftKey)) continue;
    const hits = created.filter((right) => {
      const key = identityKey(right.identity);
      return key !== leftKey && !used.has(key) && sameShape(left, right);
    });
    const right = hits.length === 1 ? hits[0] : undefined;
    if (right === undefined) continue;
    const rivals = dropped.filter((item) => sameShape(item, right));
    if (rivals.length !== 1) continue;
    const rightKey = identityKey(right.identity);
    used.add(rightKey);
    dropKeys.delete(identityKey(left.identity));
    createKeys.delete(rightKey);
    if (anchoredName(left) !== anchoredName(right)) pairs.push({ from: left, to: right });
  }
  return pairs;
}

function sameShape(left: CatalogObject, right: CatalogObject): boolean {
  if (left.kind !== right.kind) return false;
  if (
    (left.kind !== "index" && left.kind !== "constraint") ||
    (right.kind !== "index" && right.kind !== "constraint")
  ) {
    return false;
  }
  if (left.identity.parent.name !== right.identity.parent.name) return false;
  return stable(withoutNameKey(left.definition)) === stable(withoutNameKey(right.definition));
}

function withoutNameKey(value: object): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete copy.nameKey;
  return copy;
}

function renameShapeSteps(
  pair: { readonly from: CatalogObject; readonly to: CatalogObject },
  schema: string,
  dialect: DdlDialect,
  partitioned: TableObject | undefined,
): readonly PlanStep[] {
  if (pair.from.kind === "index" && pair.to.kind === "index") {
    const planned = take(
      dialect.lower({
        op: "rename-index",
        schema,
        from: pair.from.identity.name,
        to: pair.to.identity.name,
        ...(partitioned === undefined ? {} : { partitioned }),
      }),
    );
    if (planned.length === 0) {
      throw new OkmError("invalid", "An index rename did not lower to a statement.", {
        fix: { summary: "The dialect returns one rename statement for an index." },
      });
    }
    return planned;
  }
  if (pair.from.kind !== "constraint" || pair.to.kind !== "constraint") {
    throw new OkmError("invalid", "A same-shape rename is an index or a constraint.", {
      fix: { summary: "The planner only renames an index or a constraint in place." },
    });
  }
  const [planned] = take(
    dialect.lower({
      op: "rename-constraint",
      schema,
      table: pair.from.identity.parent.name,
      from: pair.from.identity.name,
      to: pair.to.identity.name,
    }),
  );
  if (planned === undefined) {
    throw new OkmError("invalid", "A constraint rename did not lower to a statement.", {
      fix: { summary: "The dialect returns one rename statement for a constraint." },
    });
  }
  return [planned];
}

/**
 * Column drop-and-add pairs that are one name each and not a casing change.
 *
 * Any other drop beside an add (a table, two columns, or a casing pair) sets
 * `blocked`. The caller then lets {@link planMigration} throw OKM1530.
 *
 * @param before - Previous catalog
 * @param after - Schema catalog
 * @param renames - Declared renames, applied before the diff
 * @param dialect - Answers whether two names are one casing
 * @returns Clear pairs, and whether an unexplained group still has to be refused
 */
export function columnSwaps(
  before: Catalog,
  after: Catalog,
  renames: readonly DeclaredRename[] = [],
  dialect: DdlDialect = postgresDialect,
): { readonly clear: readonly ColumnSwap[]; readonly blocked: boolean } {
  const groups = nameGroups(keyed(applyRenames(before, renames)), keyed(after));
  const clear: ColumnSwap[] = [];
  let blocked = false;
  for (const [group, names] of groups.added) {
    const gone = groups.dropped.get(group);
    if (gone === undefined || gone.length === 0 || names.length === 0) continue;
    const from = gone[0] ?? "";
    const to = names[0] ?? "";
    const table = group.startsWith("column:") ? group.slice("column:".length) : undefined;
    if (
      table !== undefined &&
      gone.length === 1 &&
      names.length === 1 &&
      !casingPair(from, to, dialect)
    ) {
      clear.push({ table, from, to });
      continue;
    }
    blocked = true;
  }
  return { clear, blocked };
}

/** A nullable column made required, or a new required column with no default. */
export type RequiredChange = {
  readonly table: string;
  readonly column: string;
  /** `add` when the column is new. `set` when it was nullable. */
  readonly kind: "add" | "set";
  readonly dataType: string;
  readonly defaultExpression?: string;
};

/**
 * Columns that become required on a table that already exists.
 *
 * A table created in this plan is exempt. A new column with a default is the
 * volatile-default fill, not this case.
 *
 * @param before - Previous catalog
 * @param after - Schema catalog
 * @returns One entry per column, in catalog order
 */
export function requiredChanges(
  before: Catalog,
  after: Catalog,
  renames: readonly DeclaredRename[] = [],
): readonly RequiredChange[] {
  const source = applyRenames(before, renames);
  const tables = new Set(
    source.objects
      .filter((object) => object.kind === "table")
      .map((object) => object.identity.name),
  );
  const previous = new Map<string, ColumnObject>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    previous.set(`${object.identity.parent.name}.${object.identity.name}`, object);
  }
  const changes: RequiredChange[] = [];
  for (const object of after.objects) {
    if (object.kind !== "column" || object.definition.nullable) continue;
    if (object.definition.identity !== undefined || object.definition.generated !== undefined)
      continue;
    const table = object.identity.parent.name;
    if (!tables.has(table)) continue;
    const prior = previous.get(`${table}.${object.identity.name}`);
    if (prior === undefined) {
      if (object.definition.defaultExpression !== undefined) continue;
      changes.push(requiredOf(object, "add"));
      continue;
    }
    if (prior.definition.nullable) changes.push(requiredOf(object, "set"));
  }
  return changes;
}

function requiredOf(column: ColumnObject, kind: "add" | "set"): RequiredChange {
  return {
    table: column.identity.parent.name,
    column: column.identity.name,
    kind,
    dataType: column.definition.dataType,
    ...(column.definition.defaultExpression === undefined
      ? {}
      : { defaultExpression: column.definition.defaultExpression }),
  };
}

function assertUnambiguous(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  dialect: DdlDialect,
  accepted: readonly ColumnSwap[],
): void {
  const groups = nameGroups(beforeBy, afterBy);
  for (const [group, names] of groups.added) {
    const gone = groups.dropped.get(group);
    if (gone === undefined || gone.length === 0 || names.length === 0) continue;
    const from = gone[0] ?? "";
    const to = names[0] ?? "";
    if (gone.length === 1 && names.length === 1 && acceptedSwap(group, from, to, accepted)) {
      continue;
    }
    const guard = renameGuard(group, from, to, dialect);
    throw new OkmError("OKM1530", guard.message, { fix: { summary: guard.summary } });
  }
}

function acceptedSwap(
  group: string,
  from: string,
  to: string,
  accepted: readonly ColumnSwap[],
): boolean {
  if (!group.startsWith("column:")) return false;
  const table = group.slice("column:".length);
  return accepted.some((item) => item.table === table && item.from === from && item.to === to);
}

function nameGroups(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
): {
  readonly dropped: ReadonlyMap<string, string[]>;
  readonly added: ReadonlyMap<string, string[]>;
} {
  const dropped = new Map<string, string[]>();
  const added = new Map<string, string[]>();
  for (const [key, object] of beforeBy) {
    if (afterBy.has(key)) continue;
    const group = groupOf(object);
    if (group === undefined) continue;
    const name = anchoredName(object);
    if (name === undefined) continue;
    const list = dropped.get(group) ?? [];
    list.push(name);
    dropped.set(group, list);
  }
  for (const [key, object] of afterBy) {
    if (beforeBy.has(key)) continue;
    const group = groupOf(object);
    if (group === undefined) continue;
    const name = anchoredName(object);
    if (name === undefined) continue;
    const list = added.get(group) ?? [];
    list.push(name);
    added.set(group, list);
  }
  return { dropped, added };
}

/**
 * A drop and an add whose names are one casing of each other.
 *
 * The catalog does not store the casing that produced a name. The dialect
 * answers: `publishedAt` and `published_at` are the snake pair, and
 * `user_notes` and `userNotes` are the camel pair.
 */
function casingPair(from: string, to: string, dialect: DdlDialect): boolean {
  return dialect.sameCasing?.(from, to) === true;
}

function renameGuard(
  group: string,
  from: string,
  to: string,
  dialect: DdlDialect,
): { readonly message: string; readonly summary: string } {
  const table = group.startsWith("table:");
  if (casingPair(from, to, dialect)) {
    const summary = table
      ? `Keep the stored name with .sqlName("${from}") (or sqlName: "${from}" on the table), or declare the rename with .renamedFrom("${from}") (or renamedFrom: "${from}" on the table).`
      : `Keep the stored name with .sqlName("${from}"), or declare the rename with .renamedFrom("${from}").`;
    return {
      message: `Drop ${from} and add ${to} could be a rename caused by casing. ${summary}`,
      summary,
    };
  }
  const summary = table
    ? `Add renamedFrom: "${from}" on ${to}.`
    : `Add .renamedFrom("${from}") on ${to}.`;
  return { message: `Drop ${from} and add ${to} could be a rename. ${summary}`, summary };
}

function anchoredName(object: CatalogObject): string | undefined {
  switch (object.kind) {
    case "grant":
    case "defaultPrivilege":
      return undefined;
    default:
      return object.identity.name;
  }
}

function groupOf(object: CatalogObject): string | undefined {
  if (object.kind === "table") return "table:public";
  if (object.kind === "column") return `column:${object.identity.parent.name}`;
  return undefined;
}

function recreateDependents(
  beforeList: readonly Indexed[],
  afterList: readonly Indexed[],
  alters: readonly { readonly before: ColumnObject; readonly after: ColumnObject }[],
  dropKeys: Set<string>,
  createKeys: Set<string>,
  picklists: readonly PicklistChange[],
  dialect: DdlDialect,
): void {
  const typed = alters.filter(
    (item) =>
      canonicalTypeName(item.before.definition.dataType) !==
      canonicalTypeName(item.after.definition.dataType),
  );
  const changed = new Set(typed.map((item) => identityKey(item.after.identity)));
  // PostgreSQL changes these without a rewrite and reuses a plain index or a
  // unique key as it is. The planner leaves those in place.
  const kept = new Set(
    typed
      .filter((item) =>
        dialect.keepsStorage?.(item.before.definition.dataType, item.after.definition.dataType),
      )
      .map((item) => identityKey(item.after.identity)),
  );
  const tables = new Set(
    typed.map((item) =>
      identityKey({
        kind: "table",
        namespace: item.after.identity.parent.namespace,
        name: item.after.identity.parent.name,
      }),
    ),
  );
  if (changed.size === 0) return;
  const deferred = new Set(picklists.map((change) => identityKey(change.before.identity)));
  const afterBy = new Map(afterList.map((item) => [item.key, item.object]));
  for (const item of beforeList) {
    const key = identityKey(item.object.identity);
    if (deferred.has(key) || !afterBy.has(key)) continue;
    if (!dependsOnChanged(item.object, changed, tables, kept)) continue;
    dropKeys.add(key);
    createKeys.add(key);
  }
}

function policyShapeSame(before: PolicyObject, after: PolicyObject): boolean {
  return (
    before.definition.command === after.definition.command &&
    (before.definition.restrictive === true) === (after.definition.restrictive === true) &&
    (before.definition.checkOnly === true) === (after.definition.checkOnly === true)
  );
}

/**
 * Whether the reporting role came or went and the predicate did not change.
 *
 * The statement then names `TO` alone, so it does not rewrite a predicate on a tenant table.
 */
function readerMoved(before: PolicyObject, after: PolicyObject): boolean {
  return (
    (before.definition.reader !== undefined || after.definition.reader !== undefined) &&
    before.definition.expression === after.definition.expression &&
    (before.definition.check ?? "") === (after.definition.check ?? "")
  );
}

/**
 * Whether an altered policy calls a function the plan drops for good.
 *
 * A catalog read from the database records no calls, so the text is searched too.
 */
function releasesFunctions(
  altered: readonly PolicyObject[],
  beforeBy: ReadonlyMap<string, CatalogObject>,
  dropKeys: ReadonlySet<string>,
  createKeys: ReadonlySet<string>,
): boolean {
  if (altered.length === 0) return false;
  const dropped: string[] = [];
  for (const key of dropKeys) {
    const object = beforeBy.get(key);
    if (object?.kind === "function" && !createKeys.has(key)) dropped.push(object.identity.name);
  }
  return altered.some((after) => {
    const before = beforeBy.get(identityKey(after.identity));
    if (before?.kind !== "policy") return false;
    const { calls, expression, check } = before.definition;
    const text = `${expression} ${check ?? ""}`;
    return dropped.some(
      (name) =>
        calls?.some((call) => call.name === name) === true ||
        new RegExp(`\\b${escapeRegExp(name)}"?\\s*\\(`).test(text),
    );
  });
}

/** A policy whose text calls a function. */
function callsFunction(object: PolicyObject): boolean {
  return (object.definition.calls?.length ?? 0) > 0;
}

/**
 * A tenancy policy that reads no function.
 *
 * It is created before functions and dropped after them, as it always was. A signed tenancy
 * policy calls the getters of the session context, so it is ordered like an authored policy that
 * calls a function: created after the function, dropped before it.
 */
function plainGenerated(object: CatalogObject): boolean {
  return object.kind === "policy" && isGeneratedPolicy(object) && !callsFunction(object);
}

function policyBodySame(before: PolicyObject, after: PolicyObject): boolean {
  return (
    before.definition.expression === after.definition.expression &&
    (before.definition.check ?? "") === (after.definition.check ?? "") &&
    stable(before.definition.roles ?? []) === stable(after.definition.roles ?? [])
  );
}

/**
 * Recreates the policies that read an object this plan drops and creates.
 *
 * A body-only function change is `create or replace function`. That keeps the
 * OID, so a policy that calls the function stays as it is. Only a function that
 * is dropped and created again, or a column that is, takes its policies with it.
 */
function recreatePolicyDependents(
  afterList: readonly Indexed[],
  dropKeys: Set<string>,
  createKeys: Set<string>,
): void {
  const changed = new Set<string>();
  for (const item of afterList) {
    if (!dropKeys.has(item.key) || !createKeys.has(item.key)) continue;
    if (item.object.kind === "function" || item.object.kind === "column") changed.add(item.key);
  }
  if (changed.size === 0) return;
  for (const item of afterList) {
    if (item.object.kind !== "policy") continue;
    const hit = item.object.dependencies.some((edge) => changed.has(identityKey(edge.target)));
    if (!hit) continue;
    dropKeys.add(item.key);
    createKeys.add(item.key);
  }
}

/**
 * Whether `create or replace trigger` can turn one trigger into the other.
 *
 * It cannot when the old trigger holds something this plan must drop or alter
 * first: its function, or an `update of` or `when` column. A row trigger on a
 * partitioned table also cannot become a statement trigger in place: PostgreSQL
 * keeps the row trigger it cloned onto each partition. A constraint trigger
 * cannot be replaced either, and the catalog cannot declare one.
 */
function replaceableTrigger(
  change: { readonly before: TriggerObject; readonly after: TriggerObject },
  dropKeys: ReadonlySet<string>,
  altered: ReadonlySet<string>,
  afterBy: ReadonlyMap<string, CatalogObject>,
): boolean {
  const held = change.before.dependencies.some((edge) => {
    const key = identityKey(edge.target);
    return dropKeys.has(key) || (edge.target.kind === "column" && altered.has(key));
  });
  if (held) return false;
  if (change.before.definition.level !== "row" || change.after.definition.level !== "statement") {
    return true;
  }
  const { namespace, name } = change.after.identity.parent;
  const table = afterBy.get(identityKey({ kind: "table", namespace, name }));
  return table?.kind !== "table" || table.definition.partition === undefined;
}

function recreateRoutineDependents(
  afterList: readonly Indexed[],
  dropKeys: Set<string>,
  createKeys: Set<string>,
): void {
  const recreated = new Set<string>();
  for (const item of afterList) {
    if (!dropKeys.has(item.key) || !createKeys.has(item.key)) continue;
    if (
      item.object.kind === "function" ||
      item.object.kind === "column" ||
      item.object.kind === "table" ||
      isView(item.object)
    ) {
      recreated.add(item.key);
    }
  }
  if (recreated.size === 0) return;
  for (const item of afterList) {
    if (
      item.object.kind !== "trigger" &&
      item.object.kind !== "eventTrigger" &&
      item.object.kind !== "function"
    ) {
      continue;
    }
    const hit = heldEdges(item.object).some((edge) => recreated.has(identityKey(edge.target)));
    if (!hit) continue;
    dropKeys.add(item.key);
    createKeys.add(item.key);
  }
}

function isView(object: CatalogObject): object is ViewObject | MaterializedViewObject {
  return object.kind === "view" || object.kind === "materializedView";
}

/**
 * The links PostgreSQL records for an object, so what they name cannot be dropped under it.
 *
 * It parses a view, a default, a check, an index, and a `begin atomic` body. Any other body is
 * text to it, and only what `dependsOn` names counts.
 */
function heldEdges(object: CatalogObject): readonly DependencyEdge[] {
  if (object.uses === undefined) return object.dependencies;
  if (object.kind === "function" && object.definition.atomic !== true) return object.dependencies;
  return [...object.dependencies, ...object.uses];
}

function refuseRoutineDrops(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  dropKeys: ReadonlySet<string>,
  released: ReadonlySet<string>,
): void {
  for (const after of afterBy.values()) {
    const key = identityKey(after.identity);
    if (dropKeys.has(key) || released.has(key)) continue;
    if (
      after.kind !== "trigger" &&
      after.kind !== "eventTrigger" &&
      after.kind !== "function" &&
      after.kind !== "view" &&
      after.kind !== "materializedView" &&
      after.uses === undefined
    ) {
      continue;
    }
    // A part of a table is held by what it already used. A new default waits for its function.
    const part = after.kind === "column" || after.kind === "constraint" || after.kind === "index";
    const previous = part ? beforeBy.get(key) : undefined;
    if (part && previous === undefined) continue;
    const was = new Set(previous?.uses?.map((edge) => identityKey(edge.target)));
    for (const edge of part ? (after.uses ?? []) : heldEdges(after)) {
      const targetKey = identityKey(edge.target);
      if (!dropKeys.has(targetKey) || (part && !was.has(targetKey))) continue;
      const target = beforeBy.get(targetKey);
      if (target === undefined) continue;
      if (
        target.kind !== "function" &&
        target.kind !== "table" &&
        target.kind !== "column" &&
        target.kind !== "view" &&
        target.kind !== "materializedView"
      ) {
        continue;
      }
      throw new OkmError(
        "OKM1821",
        `${identityLabel(after.identity)} depends on ${identityLabel(target.identity)}, which this plan drops. CASCADE is never used.`,
        { fix: { summary: "Review the dependents the plan lists and recreate them explicitly." } },
      );
    }
  }
}

function dependsOnChanged(
  object: CatalogObject,
  columns: ReadonlySet<string>,
  tables: ReadonlySet<string>,
  kept: ReadonlySet<string>,
): boolean {
  if (
    object.kind !== "index" &&
    object.kind !== "constraint" &&
    object.kind !== "view" &&
    object.kind !== "materializedView" &&
    object.kind !== "policy"
  ) {
    return false;
  }
  const reused = storageReused(object);
  return object.dependencies.some((edge) => {
    const key = identityKey(edge.target);
    if (reused && kept.has(key)) return false;
    if (columns.has(key)) return true;
    return (
      (object.kind === "view" || object.kind === "materializedView") &&
      edge.target.kind === "table" &&
      tables.has(identityKey(edge.target))
    );
  });
}

/**
 * Whether an object keeps its storage when a column it reads changes type
 * without a rewrite: a plain btree index, or a unique or primary key.
 */
function storageReused(object: CatalogObject): boolean {
  if (object.kind === "constraint") {
    const kind = object.definition.constraintKind;
    return kind === "unique" || kind === "primaryKey";
  }
  if (object.kind !== "index") return false;
  const definition = object.definition;
  return (
    definition.expression === undefined &&
    definition.predicate === undefined &&
    definition.elements === undefined &&
    (definition.method === undefined || definition.method === "btree")
  );
}

/**
 * The views and materialized views to create, each after the views it reads.
 *
 * A view reads tables, views, and materialized views, so the two kinds share one order. Each round
 * creates the plain views that are ready, then the materialized views that are ready, so two that
 * read only tables keep views first and a view that reads a materialized view comes after it.
 *
 * @param source - Catalog the plan reaches
 * @param createKeys - Objects this plan creates
 * @param emitted - Objects already planned. The ones returned are added to it
 * @returns Views and materialized views in creation order
 */
function viewsInCreationOrder(
  source: Catalog,
  createKeys: ReadonlySet<string>,
  emitted: Set<string>,
): (ViewObject | MaterializedViewObject)[] {
  const pending = creationOrder(source).filter(
    (object): object is ViewObject | MaterializedViewObject =>
      (object.kind === "view" || object.kind === "materializedView") &&
      createKeys.has(identityKey(object.identity)) &&
      !emitted.has(identityKey(object.identity)),
  );
  const waiting = new Set(pending.map((object) => identityKey(object.identity)));
  const ordered: (ViewObject | MaterializedViewObject)[] = [];
  while (waiting.size > 0) {
    const before = ordered.length;
    for (const kind of ["view", "materializedView"] as const) {
      for (const object of pending) {
        const key = identityKey(object.identity);
        if (object.kind !== kind || !waiting.has(key)) continue;
        const ready = object.dependencies.every((edge) => !waiting.has(identityKey(edge.target)));
        if (!ready) continue;
        waiting.delete(key);
        emitted.add(key);
        ordered.push(object);
      }
    }
    // A cycle cannot be created in any order. The server reports it when the statement runs.
    if (ordered.length === before) {
      for (const object of pending) {
        const key = identityKey(object.identity);
        if (!waiting.delete(key)) continue;
        emitted.add(key);
        ordered.push(object);
      }
    }
  }
  return ordered;
}

function recreateViewDependents(
  afterList: readonly Indexed[],
  dropKeys: Set<string>,
  createKeys: Set<string>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of afterList) {
      if (dropKeys.has(item.key) && createKeys.has(item.key)) continue;
      const kind = item.object.kind;
      if (kind !== "view" && kind !== "materializedView" && kind !== "index") continue;
      const hit = heldEdges(item.object).some((edge) => {
        const key = identityKey(edge.target);
        return dropKeys.has(key) && createKeys.has(key);
      });
      if (!hit) continue;
      dropKeys.add(item.key);
      createKeys.add(item.key);
      changed = true;
    }
  }
}

function columnsAppended(before: readonly ViewColumn[], after: readonly ViewColumn[]): boolean {
  if (after.length < before.length) return false;
  for (let index = 0; index < before.length; index += 1) {
    const left = before[index];
    const right = after[index];
    if (left === undefined || right === undefined) return false;
    if (
      left.name !== right.name ||
      canonicalTypeName(left.dataType) !== canonicalTypeName(right.dataType)
    ) {
      return false;
    }
  }
  return true;
}

function assertConcurrentRefresh(object: MaterializedViewObject, source: Catalog): void {
  if (object.definition.refresh !== "concurrently") return;
  const unique = source.objects.some(
    (item) =>
      item.kind === "index" &&
      item.definition.unique &&
      item.definition.expression === undefined &&
      item.definition.predicate === undefined &&
      item.definition.columns.length > 0 &&
      item.identity.parent.name === object.identity.name,
  );
  if (unique) return;
  // The same sentence as the view builder's refusal (view/index.ts). Importing that builder would add it to the migrate entry.
  throw new OkmError(
    "OKM1822",
    `Materialized view ${object.identity.name} refreshes concurrently and has no unique index on plain columns.`,
    {
      fix: {
        summary:
          "Add a unique index with no expression and no predicate, or refresh without CONCURRENTLY.",
      },
    },
  );
}

/**
 * A pure output-column rename: same types, same query, same options, names moved.
 *
 * A new name that is still another column's name needs two steps that can
 * collide, so that case is a drop and create instead.
 *
 * @param before - View in the database
 * @param after - View in the schema
 * @returns The renames, or `undefined` when this is not a pure rename
 */
function renamedViewColumns(
  before: ViewObject,
  after: ViewObject,
): readonly { readonly from: string; readonly to: string }[] | undefined {
  const left = before.definition.columns;
  const right = after.definition.columns;
  if (left.length !== right.length || left.length === 0) return undefined;
  if (before.definition.query !== after.definition.query) return undefined;
  if (!sameViewOptions(before, after)) return undefined;
  const renames: { from: string; to: string }[] = [];
  const oldNames = new Set(left.map((column) => column.name));
  for (let index = 0; index < left.length; index += 1) {
    const from = left[index];
    const to = right[index];
    if (from === undefined || to === undefined) return undefined;
    if (canonicalTypeName(from.dataType) !== canonicalTypeName(to.dataType)) return undefined;
    if (from.name === to.name) continue;
    if (oldNames.has(to.name)) return undefined;
    renames.push({ from: from.name, to: to.name });
  }
  return renames.length > 0 ? renames : undefined;
}

function sameViewOptions(before: ViewObject, after: ViewObject): boolean {
  return (
    before.definition.securityInvoker === after.definition.securityInvoker &&
    before.definition.securityBarrier === after.definition.securityBarrier &&
    before.definition.checkOption === after.definition.checkOption
  );
}

function enumAddSteps(enums: readonly EnumEdit[], schema: string, dialect: DdlDialect): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const change of enums) {
    if (change.kind !== "add") continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "add-enum-values",
          schema,
          name: change.name,
          before: change.before,
          after: change.after,
        }),
      ),
    );
  }
  return steps;
}

function expandBackfills(
  picklists: readonly PicklistChange[],
  enums: readonly EnumEdit[],
  replacements: readonly Replacement[],
  schema: string,
  catalogs: readonly Catalog[],
  batchSize: number,
  dialect: DdlDialect,
): PlanStep[] {
  return dataSteps(picklists, enums, replacements, schema, catalogs, batchSize, "expand", dialect);
}

function contractSwaps(
  picklists: readonly PicklistChange[],
  enums: readonly EnumEdit[],
  replacements: readonly Replacement[],
  schema: string,
  catalogs: readonly Catalog[],
  batchSize: number,
  dialect: DdlDialect,
): PlanStep[] {
  const steps: PlanStep[] = [];
  steps.push(
    ...dataSteps(picklists, enums, replacements, schema, catalogs, batchSize, "contract", dialect),
  );
  for (const change of picklists) {
    steps.push(
      ...take(
        dialect.lower({
          op: "swap-check",
          schema,
          table: change.after.identity.parent.name,
          name: change.after.identity.name,
          expression: change.after.definition.expression ?? "true",
          kind: change.removed.length > 0 ? "narrow-check" : "widen-check",
        }),
      ),
    );
  }
  for (const change of enums) {
    if (change.kind === "rename") {
      steps.push(
        ...take(
          dialect.lower({
            op: "rename-enum-value",
            schema,
            name: change.name,
            from: change.from,
            to: change.to,
          }),
        ),
      );
      continue;
    }
    if (change.kind !== "replace") continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "replace-enum",
          schema,
          name: change.name,
          labels: change.labels,
          columns: change.columns.map((column) => ({
            table: column.table,
            column: column.column,
            moves: enumMoves(change, column, replacements),
            ...(column.defaultExpression === undefined
              ? {}
              : { defaultExpression: column.defaultExpression }),
            hadDefault: column.hadDefault,
          })),
        }),
      ),
    );
  }
  return steps;
}

function dataSteps(
  picklists: readonly PicklistChange[],
  enums: readonly EnumEdit[],
  replacements: readonly Replacement[],
  schema: string,
  catalogs: readonly Catalog[],
  batchSize: number,
  phase: "expand" | "contract",
  dialect: DdlDialect,
): PlanStep[] {
  const steps: PlanStep[] = [];
  const kind = phase === "expand" ? "backfill-expand" : "backfill-contract";
  const rewrite = (
    table: string,
    column: string,
    from: string,
    to: string | null,
    cast: boolean,
  ): void => {
    const key = primaryKeyColumns(catalogs, table);
    steps.push(
      ...take(
        dialect.lower({
          op: "rewrite-values",
          schema,
          table,
          column,
          from,
          to,
          cast,
          predicate: keyRangePredicate(key),
          key: key.map((item) => item.quoted),
          batch: batchSize,
          kind,
        }),
      ),
    );
  };
  for (const change of picklists) {
    if (change.removed.length === 0) continue;
    const table = change.after.identity.parent.name;
    for (const value of change.removed) {
      const replacement = findReplacement(replacements, table, change.column, value);
      if (replacement === undefined) continue;
      rewrite(table, change.column, value, replacement.to, false);
    }
  }
  for (const change of enums) {
    if (change.kind !== "replace" || change.removed.length === 0) continue;
    for (const column of change.columns) {
      if (!column.existed) continue;
      for (const value of change.removed) {
        const replacement = findReplacement(replacements, column.table, column.column, value);
        if (replacement === undefined) continue;
        // The old type has no such label. The column cast of the swap moves these rows.
        if (replacement.to !== null && !change.before.includes(replacement.to)) continue;
        rewrite(column.table, column.column, value, replacement.to, true);
      }
    }
  }
  return steps;
}

/**
 * Turns a replace into a label rename when that is all it does.
 *
 * One label is removed, one is added in the same place, and every column
 * that holds the type replaces the old label with the new one. The label then
 * keeps its rows: `alter type ... rename value` changes the catalog only.
 */
function foldEnumRenames(
  enums: readonly EnumEdit[],
  replacements: readonly Replacement[],
): readonly EnumEdit[] {
  return enums.map((change) => {
    if (change.kind !== "replace" || change.removed.length !== 1) return change;
    const from = change.removed[0];
    if (from === undefined || change.before.length !== change.labels.length) return change;
    const at = change.before.indexOf(from);
    const to = change.labels[at];
    if (to === undefined || change.before.includes(to)) return change;
    const same = change.before.every(
      (label, index) => index === at || label === change.labels[index],
    );
    if (!same) return change;
    const columns = change.columns.filter((column) => column.existed);
    const all = columns.every(
      (column) => findReplacement(replacements, column.table, column.column, from)?.to === to,
    );
    return all ? { kind: "rename", name: change.name, from, to } : change;
  });
}

/** Removed labels this column replaces with a label the old type does not have. */
function enumMoves(
  change: Extract<EnumEdit, { readonly kind: "replace" }>,
  column: EnumColumn,
  replacements: readonly Replacement[],
): readonly { readonly from: string; readonly to: string }[] {
  const moves: { from: string; to: string }[] = [];
  if (!column.existed) return moves;
  for (const from of change.removed) {
    const to = findReplacement(replacements, column.table, column.column, from)?.to;
    if (to == null || change.before.includes(to)) continue;
    moves.push({ from, to });
  }
  return moves;
}

function requireReplacements(
  picklists: readonly PicklistChange[],
  enums: readonly EnumEdit[],
  replacements: readonly Replacement[],
): void {
  const missing: string[] = [];
  for (const change of picklists) {
    for (const value of change.removed) {
      const table = change.after.identity.parent.name;
      const found = findReplacement(replacements, table, change.column, value);
      if (found === undefined) {
        missing.push(`--replace ${table}.${change.column}.${value}=<new>`);
        continue;
      }
      assertReplacement(
        found,
        change.after.definition.expression,
        change.nullable,
        parseValues(change.after.definition.expression),
      );
    }
  }
  for (const change of enums) {
    if (change.kind !== "replace") continue;
    for (const column of change.columns) {
      if (!column.existed) continue;
      for (const value of change.removed) {
        const found = findReplacement(replacements, column.table, column.column, value);
        if (found === undefined) {
          missing.push(`--replace ${column.table}.${column.column}.${value}=<new>`);
          continue;
        }
        assertReplacement(found, undefined, column.nullable, change.labels);
      }
    }
  }
  if (missing.length > 0) {
    throw new OkmError("OKM1541", `Removed values need a replacement: ${missing.join(", ")}.`, {
      fix: { summary: missing.join(" ") },
    });
  }
}

function assertReplacement(
  replacement: Replacement,
  expression: string | undefined,
  nullable: boolean,
  allowed: readonly string[] | undefined,
): void {
  if (replacement.to === null) {
    if (!nullable) {
      throw new OkmError(
        "OKM1541",
        `--replace ${replacement.table}.${replacement.column}.${replacement.from}=null needs a nullable column.`,
        { fix: { summary: "Pass a value that is in the new list, or make the column nullable." } },
      );
    }
    return;
  }
  const list = allowed ?? (expression === undefined ? [] : (parseValues(expression) ?? []));
  if (!list.includes(replacement.to)) {
    const flag = `--replace ${replacement.table}.${replacement.column}.${replacement.from}=${replacement.to}`;
    throw new OkmError("OKM1541", `${flag} is not in the new list.`, {
      fix: { summary: "The replacement must be in the new list. No chains." },
    });
  }
}

function parseValues(expression: string | undefined): readonly string[] | undefined {
  if (expression === undefined) return undefined;
  return parseInList(expression)?.values;
}

function findReplacement(
  replacements: readonly Replacement[],
  table: string,
  column: string,
  from: string,
): Replacement | undefined {
  return replacements.find(
    (item) => item.table === table && item.column === column && item.from === from,
  );
}

function keyed(source: Catalog): ReadonlyMap<string, CatalogObject> {
  return new Map(index(source).map((item) => [item.key, item.object]));
}

function picklistChanges(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  after: Catalog,
): PicklistChange[] {
  const changes: PicklistChange[] = [];
  for (const [key, object] of beforeBy) {
    if (object.kind !== "constraint" || object.definition.constraintKind !== "check") continue;
    const next = afterBy.get(key);
    if (next === undefined || next.kind !== "constraint") continue;
    const left = parseInList(object.definition.expression ?? "");
    const right = parseInList(next.definition.expression ?? "");
    if (left === undefined || right === undefined || left.column !== right.column) continue;
    const removed = left.values.filter((value) => !right.values.includes(value));
    const added = right.values.filter((value) => !left.values.includes(value));
    if (removed.length === 0 && added.length === 0) continue;
    changes.push({
      before: object,
      after: next,
      column: right.column,
      removed,
      added,
      nullable: columnNullable(after, next.identity.parent.name, right.column),
    });
  }
  return changes;
}

function refuseDomainBaseChange(before: CatalogObject, after: CatalogObject): void {
  if (before.kind !== "type" || after.kind !== "type") return;
  if (!isDomain(before.definition) || !isDomain(after.definition)) return;
  if (before.definition.base === after.definition.base) return;
  throw new OkmError(
    "OKM1020",
    `Domain ${after.identity.name} cannot change its base type from ${before.definition.base} to ${after.definition.base}. The base type of a domain stays as it was created.`,
    {
      fix: {
        summary: "Keep the base type. Add a new domain when the column needs another type.",
      },
    },
  );
}

function domainCheckSteps(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const [key, next] of afterBy) {
    if (next.kind !== "type" || !isDomain(next.definition)) continue;
    const previous = beforeBy.get(key);
    if (previous === undefined || previous.kind !== "type" || !isDomain(previous.definition)) {
      continue;
    }
    if (previous.definition.check === next.definition.check) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "alter-domain-check",
          schema,
          name: next.identity.name,
          expression: next.definition.check,
        }),
      ),
    );
  }
  return steps;
}

function enumEdits(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
): EnumEdit[] {
  const edits: EnumEdit[] = [];
  for (const [key, next] of afterBy) {
    if (next.kind !== "type" || !("labels" in next.definition)) continue;
    const previous = beforeBy.get(key);
    if (previous === undefined || previous.kind !== "type" || !("labels" in previous.definition)) {
      continue;
    }
    const beforeLabels = previous.definition.labels;
    const afterLabels = next.definition.labels;
    if (sameEnumLabels(beforeLabels, afterLabels)) continue;
    const removed = beforeLabels.filter((label) => !afterLabels.includes(label));
    const columns = enumColumns(previous.identity.name, beforeBy, afterBy);
    if (removed.length === 0 && labelSubsequence(beforeLabels, afterLabels)) {
      edits.push({
        kind: "add",
        name: next.identity.name,
        before: beforeLabels,
        after: afterLabels,
      });
      continue;
    }
    edits.push({
      kind: "replace",
      name: next.identity.name,
      before: beforeLabels,
      labels: afterLabels,
      removed,
      columns,
    });
  }
  return edits;
}

function enumColumns(
  typeName: string,
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
): EnumColumn[] {
  const columns: EnumColumn[] = [];
  for (const object of afterBy.values()) {
    if (object.kind !== "column") continue;
    if (!usesType(object, typeName)) continue;
    columns.push({
      table: object.identity.parent.name,
      column: object.identity.name,
      nullable: object.definition.nullable,
      existed: beforeBy.has(identityKey(object.identity)),
      ...(object.definition.defaultExpression === undefined
        ? {}
        : { defaultExpression: object.definition.defaultExpression }),
      hadDefault: hasDefault(beforeBy.get(identityKey(object.identity))),
    });
  }
  columns.sort((left, right) => {
    const table = compareText(left.table, right.table);
    return table === 0 ? compareText(left.column, right.column) : table;
  });
  return columns;
}

function hasDefault(object: CatalogObject | undefined): boolean {
  return object?.kind === "column" && object.definition.defaultExpression !== undefined;
}

function usesType(object: CatalogObject, typeName: string): boolean {
  return object.dependencies.some(
    (edge) => edge.target.kind === "type" && edge.target.name === typeName,
  );
}

function labelSubsequence(before: readonly string[], after: readonly string[]): boolean {
  let index = 0;
  for (const label of after) {
    if (before[index] === label) index += 1;
  }
  return index === before.length;
}

function parseInList(expression: string): { column: string; values: string[] } | undefined {
  const match = /^\(\s*([A-Za-z_][A-Za-z0-9_]*)\s+IN\s*\((.*)\)\s*\)$/i.exec(expression.trim());
  const column = match?.[1];
  const body = match?.[2];
  if (column === undefined || body === undefined) return undefined;
  const values: string[] = [];
  let index = 0;
  while (index < body.length) {
    const char = body[index] ?? "";
    if (char === " " || char === ",") {
      index += 1;
      continue;
    }
    if (char !== "'") return undefined;
    let end = index + 1;
    let value = "";
    while (end < body.length) {
      const next = body[end] ?? "";
      if (next === "'" && body[end + 1] === "'") {
        value += "'";
        end += 2;
        continue;
      }
      if (next === "'") {
        end += 1;
        break;
      }
      value += next;
      end += 1;
    }
    values.push(value);
    index = end;
  }
  return { column, values };
}

function columnNullable(source: Catalog, table: string, column: string): boolean {
  for (const object of source.objects) {
    if (
      object.kind === "column" &&
      object.identity.parent.name === table &&
      object.identity.name === column
    ) {
      return object.definition.nullable;
    }
  }
  return false;
}

/** A column alter that changes a generated expression in place. */
function rewritesExpression(change: {
  readonly before: ColumnObject;
  readonly after: ColumnObject;
}): boolean {
  const left = change.before.definition.generated;
  const right = change.after.definition.generated;
  return left !== undefined && right !== undefined && left.expression !== right.expression;
}

function columnAlterable(
  before: ColumnObject,
  after: ColumnObject,
  postgres: number | undefined,
): boolean {
  const left = before.definition.generated;
  const right = after.definition.generated;
  if ((left === undefined) !== (right === undefined)) return false;
  if (left !== undefined && right !== undefined && left.stored !== right.stored) return false;
  if (left !== undefined && right !== undefined && left.expression !== right.expression) {
    if (!right.stored) return true;
    return (postgres ?? 0) >= 17;
  }
  return true;
}

function omitOwnedSequences(
  keys: Set<string>,
  by: ReadonlyMap<string, CatalogObject>,
  source: Catalog,
): void {
  for (const key of keys) {
    const object = by.get(key);
    if (object?.kind === "sequence" && folded(object, source)) keys.delete(key);
  }
}

/**
 * One trailing `::type` on a default expression.
 *
 * The type may be several words (`timestamp without time zone`,
 * `character varying`) and may carry a parenthetical modifier.
 */
const TRAILING_CAST =
  /^(.*)::((?:timestamp|time)(?:\(\d+\))? (?:with|without) time zone|character varying(?:\(\d+\))?|[A-Za-z_][\w$]*(?:\([^)]*\))?)$/;

/**
 * Default text compared without a no-op cast to the column's own base type.
 *
 * Postgres 15.19 and 18.6 reprint `'x'` on text as `'x'::text`, on
 * `varchar(10)` as `'x'::character varying` (no length), and on `char(3)` as
 * `'x'::bpchar`. `timestamp(3)`, `timestamptz(3)`, and `time(3)` keep the
 * precision on the column and drop it from the cast. `numeric(10,2)` reprints
 * the literal with no cast, so `1.50` stays `1.50`. One trailing cast is
 * removed only when that base type is the column's. A cast to a different
 * type stays, and so does a different value.
 *
 * @param expression - Stored or introspected default. Absent when the column has none
 * @param dataType - Column type, in either spelling
 * @returns The expression to compare, or an empty object when there is no default
 */
function canonicalDefault(
  expression: string | undefined,
  dataType: string,
): { readonly defaultExpression?: string } {
  // `default NULL` stores no default. A snapshot written when `.default(null)` printed it still has it.
  if (expression === undefined || expression.trim().toUpperCase() === "NULL") return {};
  const match = TRAILING_CAST.exec(expression.trim());
  const body = match?.[1]?.trim();
  const cast = match?.[2];
  if (body === undefined || body.length === 0 || cast === undefined)
    return { defaultExpression: expression };
  if (!defaultCastMatches(cast, dataType)) return { defaultExpression: expression };
  return { defaultExpression: body };
}

/**
 * Whether a default cast is the column type, ignoring length and precision
 * Postgres omits when it reprints the default.
 *
 * @param cast - Type text after the trailing `::`
 * @param dataType - Column type
 * @returns True when the cast is that column's own base type
 */
function defaultCastMatches(cast: string, dataType: string): boolean {
  if (canonicalTypeName(cast) === canonicalTypeName(dataType)) return true;
  const castBase = reprintedDefaultBase(cast);
  const columnBase = reprintedDefaultBase(dataType);
  return castBase !== undefined && castBase === columnBase;
}

/**
 * Base spelling of a type whose default cast drops length or precision.
 *
 * `character varying(10)` and `character varying` are one base. `bpchar` and
 * `character(3)` are one base. `timestamp(3) without time zone` and
 * `timestamp without time zone` are one base. `numeric` is not here: Postgres
 * reprints that default as a literal, with no cast.
 *
 * @param typeName - A cast or a column type
 * @returns The base, or absent when this family keeps its modifiers
 */
function reprintedDefaultBase(typeName: string): string | undefined {
  const raw = typeName.trim();
  if (/^(?:bpchar|character|char)(?:\(\d+\))?$/.test(raw)) return "character";
  const canonical = canonicalTypeName(raw);
  if (/^character varying(?:\(\d+\))?$/.test(canonical)) return "character varying";
  if (/^character(?:\(\d+\))?$/.test(canonical)) return "character";
  const time = /^(timestamp|time)(?:\(\d+\))? (with time zone|without time zone)$/.exec(canonical);
  if (time !== null) return `${time[1] ?? ""} ${time[2] ?? ""}`;
  return undefined;
}

function handsOff(object: CatalogObject): boolean {
  return object.owner === "external" || object.owner === "ignored";
}

function childOfHandsOff(
  object: CatalogObject,
  catalog: ReadonlyMap<string, CatalogObject>,
): boolean {
  if (
    object.kind !== "column" &&
    object.kind !== "index" &&
    object.kind !== "constraint" &&
    object.kind !== "trigger" &&
    object.kind !== "policy"
  ) {
    return false;
  }
  const parent = object.identity.parent;
  const table = catalog.get(
    identityKey({ kind: "table", namespace: parent.namespace, name: parent.name }),
  );
  return table !== undefined && handsOff(table);
}

function releaseHandsOff(
  keys: Set<string>,
  objects: ReadonlyMap<string, CatalogObject>,
  parents: ReadonlyMap<string, CatalogObject>,
): void {
  for (const key of keys) {
    const object = objects.get(key);
    if (object !== undefined && (handsOff(object) || childOfHandsOff(object, parents))) {
      keys.delete(key);
    }
  }
}

/**
 * Install schema of every extension in either catalog.
 *
 * A move keeps both names so `extensions.ltree` and `public.ltree` compare
 * as `ltree`. The extension alter is a separate step.
 *
 * @param before - Catalog already applied
 * @param after - Catalog the plan must reach
 * @returns Extension name to the schemas it is installed in
 */
function extensionSchemaIndex(
  before: Catalog,
  after: Catalog,
): ReadonlyMap<string, readonly string[]> {
  const schemas = new Map<string, string[]>();
  for (const catalog of [before, after]) {
    for (const object of catalog.objects) {
      if (object.kind !== "extension") continue;
      const known = schemas.get(object.identity.name);
      const home = object.definition.schema;
      if (known === undefined) schemas.set(object.identity.name, [home]);
      else if (!known.includes(home)) known.push(home);
    }
  }
  return schemas;
}

/**
 * Column type with the extension's install schema removed.
 *
 * `t.ltree()` stores `ltree`. Introspection of an extension installed in
 * `extensions` stores `extensions.ltree` until the qualifier is dropped.
 * A custom type written as `extensions.hstore` compares as `hstore`.
 *
 * @param column - Column that may depend on an extension
 * @param schemas - Install schemas from {@link extensionSchemaIndex}
 * @returns The type name used for equality
 */
function comparedExtensionType(
  column: ColumnObject,
  schemas: ReadonlyMap<string, readonly string[]>,
): string {
  let typeName = column.definition.dataType;
  for (const edge of column.dependencies) {
    if (edge.target.kind !== "extension") continue;
    const homes = schemas.get(edge.target.name);
    if (homes === undefined) continue;
    for (const home of homes) typeName = visibleExtensionType(typeName, home);
  }
  return typeName;
}

function quotedName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function indexStorageOnly(before: IndexObject, after: IndexObject): boolean {
  const { storage: leftStorage, ...left } = canonicalIndexDefinition(before.definition);
  const { storage: rightStorage, ...right } = canonicalIndexDefinition(after.definition);
  return (
    stable(left) === stable(right) && stable(leftStorage ?? null) !== stable(rightStorage ?? null)
  );
}

function storageReplaceSteps(
  before: IndexObject,
  after: IndexObject,
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  const temp = fitIdentifier(`${after.identity.name}_okmnew`);
  const created: IndexObject = { ...after, identity: { ...after.identity, name: temp } };
  return [
    ...take([
      ddlStep(
        `drop index concurrently if exists ${quotedName(schema)}.${quotedName(temp)}`,
        "drop-index",
        "ddl",
        "SHARE UPDATE EXCLUSIVE",
        false,
      ),
    ]),
    ...take(dialect.lower({ op: "create-index", index: created, schema, onExistingTable: true })),
    ...take(dialect.lower({ op: "drop-index", index: before, schema, onExistingTable: true })),
    ...take(dialect.lower({ op: "rename-index", schema, from: temp, to: after.identity.name })),
  ];
}

/**
 * Comments on the output columns of a view that is kept, not replaced.
 *
 * A comment that was declared and is gone becomes `IS NULL`.
 */
function viewColumnCommentSteps(
  before: ViewObject | MaterializedViewObject,
  after: ViewObject | MaterializedViewObject,
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  const had = new Map(before.definition.columns.map((column) => [column.name, column.comment]));
  const steps: PlanStep[] = [];
  for (const column of after.definition.columns) {
    const old = had.get(column.name);
    if ((old ?? undefined) === (column.comment ?? undefined)) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "comment-view-column",
          schema,
          view: after.identity.name,
          column: column.name,
          text: column.comment ?? null,
        }),
      ),
    );
  }
  return steps;
}

function commentDiffSteps(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  keptNames: readonly { readonly from: CatalogObject; readonly to: CatalogObject }[],
  createKeys: ReadonlySet<string>,
  schema: string,
  dialect: DdlDialect,
): PlanStep[] {
  // Postgres keeps the comment on an index or constraint the plan renames, under the new name.
  const renamedFrom = new Map(keptNames.map((pair) => [identityKey(pair.to.identity), pair.from]));
  const createdTables = new Set<string>();
  for (const [key, object] of afterBy) {
    if (object.kind === "table" && createKeys.has(key)) createdTables.add(object.identity.name);
  }
  const steps: PlanStep[] = [];
  for (const [key, after] of afterBy) {
    const before = renamedFrom.get(key) ?? beforeBy.get(key);
    if (before === undefined) continue;
    const covered =
      createKeys.has(key) ||
      ((after.kind === "column" || after.kind === "constraint" || after.kind === "index") &&
        createdTables.has(after.identity.parent.name)) ||
      (after.kind === "sequence" &&
        after.dependencies.some(
          (edge) => edge.target.kind === "table" && createdTables.has(edge.target.name),
        ));
    if (covered) continue;
    if (
      (before.kind === "view" || before.kind === "materializedView") &&
      (after.kind === "view" || after.kind === "materializedView")
    ) {
      steps.push(...viewColumnCommentSteps(before, after, schema, dialect));
    }
    if ((before.comment ?? undefined) === (after.comment ?? undefined)) continue;
    steps.push(
      ...take(
        dialect.lower({
          op: "comment",
          object: after,
          schema,
          text: after.comment ?? null,
        }),
      ),
    );
  }
  return steps;
}

function deferrableOnly(
  left: ConstraintObject,
  right: ConstraintObject,
  schemas: ReadonlyMap<string, readonly string[]>,
): boolean {
  const kind = right.definition.constraintKind;
  if (kind !== "foreignKey" && kind !== "unique" && kind !== "primaryKey") {
    return false;
  }
  if (sameDefinition(left, right, schemas)) return false;
  const aligned: ConstraintObject = {
    ...left,
    definition: {
      ...left.definition,
      deferrable: right.definition.deferrable,
      initially: right.definition.initially,
    },
  };
  return sameDefinition(aligned, right, schemas);
}

function sameRoutineShape(
  before: Extract<CatalogObject, { kind: "function" }>,
  after: Extract<CatalogObject, { kind: "function" }>,
): boolean {
  const beforeKind = before.definition.routine ?? "function";
  const afterKind = after.definition.routine ?? "function";
  if (beforeKind !== afterKind) return false;
  if (routineTypeName(before.definition.returns) !== routineTypeName(after.definition.returns)) {
    return false;
  }
  const signature = (object: typeof before): string =>
    object.definition.arguments
      .map((argument) => `${argument.mode ?? "in"} ${routineTypeName(argument.type)}`)
      .join(",");
  return signature(before) === signature(after);
}

function sameDefinition(
  left: CatalogObject,
  right: CatalogObject,
  schemas: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (left.kind === "searchLanguage" && right.kind === "searchLanguage") {
    return sameSearchMapping(left, right);
  }
  if (left.kind === "materializedView" && right.kind === "materializedView") {
    return (
      stable(canonicalColumns(left.definition.columns)) ===
        stable(canonicalColumns(right.definition.columns)) &&
      left.definition.query === right.definition.query &&
      left.definition.using === right.definition.using &&
      left.definition.tablespace === right.definition.tablespace &&
      stable(left.definition.storage ?? []) === stable(right.definition.storage ?? [])
    );
  }
  return stable(forComparison(left, schemas)) === stable(forComparison(right, schemas));
}

/**
 * Definition compared by type spelling.
 *
 * `dataType`, view columns, and a domain base go through {@link canonicalTypeName}.
 * Function returns and arguments, and trigger argument types, go through
 * {@link routineTypeName}, which drops the modifier Postgres does not store. A column
 * default drops one trailing cast to that column's base type, so `'x'` matches
 * `'x'::text`, `'x'::character varying` on `varchar(n)`, and `'x'::bpchar` on
 * `char(n)`. The catalog stores the text
 * that was written. Everything else is compared as stored. A constraint or
 * index `nameKey` is not here: Postgres does not store it, and introspection
 * reprints the SQL column list. A check constraint's `columns` is not here:
 * an author check may omit column handles while `pg_constraint.conkey` lists
 * them, and comparison uses the sealed expression instead (D128). A
 * materialized view's `refresh` is not here: Postgres does not store it, so
 * {@link sameDefinition} ignores it. A foreign key's `no action` is not here
 * either: it is the default, `pg_get_constraintdef` omits it, and
 * introspection cannot tell it from an absent action.
 *
 * @param object - One side of the diff
 * @param schemas - Install schemas of each extension, from both catalogs
 * @returns The definition, with type names in the long spelling
 */
function eventBodySame(before: EventTriggerObject, after: EventTriggerObject): boolean {
  const left = forComparison(before, new Map());
  const right = forComparison(after, new Map());
  const { enabled: _left, ...leftBody } = left as { enabled: string };
  const { enabled: _right, ...rightBody } = right as { enabled: string };
  return JSON.stringify(leftBody) === JSON.stringify(rightBody);
}

function pairEventRenames(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  dropKeys: Set<string>,
  createKeys: Set<string>,
): readonly { readonly from: string; readonly to: string }[] {
  const drops: EventTriggerObject[] = [];
  const creates: EventTriggerObject[] = [];
  for (const [key, object] of beforeBy) {
    if (object.kind !== "eventTrigger" || !dropKeys.has(key) || createKeys.has(key)) continue;
    drops.push(object);
  }
  for (const [key, object] of afterBy) {
    if (object.kind !== "eventTrigger" || !createKeys.has(key) || dropKeys.has(key)) continue;
    creates.push(object);
  }
  if (drops.length !== 1 || creates.length !== 1) return [];
  const from = drops[0];
  const to = creates[0];
  if (from === undefined || to === undefined || !eventBodySame(from, to)) return [];
  if (from.definition.enabled !== to.definition.enabled) return [];
  dropKeys.delete(identityKey(from.identity));
  createKeys.delete(identityKey(to.identity));
  return [{ from: from.identity.name, to: to.identity.name }];
}

function forComparison(
  object: CatalogObject,
  schemas: ReadonlyMap<string, readonly string[]>,
): unknown {
  switch (object.kind) {
    case "column": {
      const { series: _series, identity, defaultExpression: _default, ...rest } = object.definition;
      return {
        ...rest,
        ...(identity !== undefined ? { identity: { always: identity.always } } : {}),
        dataType: canonicalTypeName(comparedExtensionType(object, schemas)),
        ...canonicalDefault(object.definition.defaultExpression, object.definition.dataType),
      };
    }
    case "table": {
      // `rlsToggleSteps` plans row security, so a change in it is not a change of the table.
      const { rowSecurity: _rowSecurity, ...definition } = object.definition;
      return definition;
    }
    case "sequence":
      return { ...object.definition, dataType: canonicalTypeName(object.definition.dataType) };
    case "view":
      return { ...object.definition, columns: canonicalColumns(object.definition.columns) };
    case "policy": {
      // Recorded for the startup hash. A database read back has none.
      const { roleKeys: _roleKeys, ...definition } = object.definition;
      return definition;
    }
    case "function": {
      const {
        raises: _raises,
        ownedBy: _ownedBy,
        bodyKeys: _bodyKeys,
        fromRoles: _fromRoles,
        ...definition
      } = object.definition;
      return {
        ...definition,
        returns: routineTypeName(definition.returns),
        arguments: definition.arguments.map((argument) => ({
          ...argument,
          type: routineTypeName(argument.type),
        })),
      };
    }
    case "trigger":
      return {
        ...object.definition,
        calls: {
          ...object.definition.calls,
          argTypes: object.definition.calls.argTypes.map((typeName) => routineTypeName(typeName)),
        },
      };
    case "eventTrigger": {
      const { ownedBy: _ownedBy, tags, ...definition } = object.definition;
      return {
        ...definition,
        ...(tags !== undefined ? { tags: [...tags].sort() } : {}),
      };
    }
    case "type":
      if (isDomain(object.definition)) {
        return { ...object.definition, base: canonicalTypeName(object.definition.base) };
      }
      if (isRange(object.definition)) {
        return {
          ...object.definition,
          subtype: canonicalTypeName(object.definition.subtype),
        };
      }
      if (isComposite(object.definition)) {
        const fields = object.definition.fields
          .map((field) => ({
            dataType: canonicalTypeName(field.dataType),
            name: field.name,
            nullable: field.nullable,
            ...(field.comment !== undefined ? { comment: field.comment } : {}),
          }))
          .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
        return { fields };
      }
      return object.definition;
    case "constraint": {
      const definition = withoutNameKey(object.definition);
      if (object.definition.constraintKind === "check") delete definition.columns;
      const references = object.definition.references;
      if (references !== undefined) {
        const { onDelete, onUpdate, ...rest } = references;
        definition.references = {
          ...rest,
          ...(onDelete !== undefined && onDelete !== "no action" ? { onDelete } : {}),
          ...(onUpdate !== undefined && onUpdate !== "no action" ? { onUpdate } : {}),
        };
      }
      return definition;
    }
    case "index":
      return withoutNameKey(canonicalIndexDefinition(object.definition));
    default:
      return object.definition;
  }
}

function canonicalColumns(columns: readonly ViewColumn[]): ViewColumn[] {
  return columns.map((column) => ({
    name: column.name,
    dataType: canonicalTypeName(column.dataType),
  }));
}

/**
 * Makes an alias spelling look like the target spelling before `ALTER`.
 *
 * A nullability change must not also emit `SET DATA TYPE` when the two
 * spellings are one type. A real type change keeps both spellings, so the
 * statement uses the schema's type name.
 *
 * @param before - Column already applied
 * @param after - Column the plan must reach
 * @returns `before`, or a copy whose `dataType` matches `after`
 */
function alignedColumnType(before: ColumnObject, after: ColumnObject): ColumnObject {
  if (
    canonicalTypeName(before.definition.dataType) !== canonicalTypeName(after.definition.dataType)
  ) {
    return before;
  }
  if (before.definition.dataType === after.definition.dataType) return before;
  return { ...before, definition: { ...before.definition, dataType: after.definition.dataType } };
}

function covered(object: CatalogObject, tables: ReadonlySet<string>): boolean {
  if (object.kind === "column" || object.kind === "index" || object.kind === "constraint") {
    return tables.has(object.identity.parent.name);
  }
  return false;
}

/**
 * `owned by` for each sequence this plan creates or moves and a column of its schema uses.
 */
function ownedSequenceSteps(
  after: Catalog,
  createKeys: ReadonlySet<string>,
  moved: ReadonlySet<string>,
  homeOf: (name: string) => string,
): ReturnType<typeof ownSequenceStep>[] {
  const wanted = new Set(moved);
  for (const object of after.objects) {
    if (object.kind !== "sequence") continue;
    if (createKeys.has(identityKey(object.identity))) wanted.add(object.identity.name);
  }
  const steps: ReturnType<typeof ownSequenceStep>[] = [];
  const users = sequenceUsers(after.objects);
  const records = new Map<string, SequenceObject["definition"]["ownedBy"]>();
  for (const object of after.objects) {
    if (object.kind === "sequence") records.set(object.identity.name, object.definition.ownedBy);
  }
  // In the order of their readers, then those no default reads any more.
  for (const name of new Set([...users.keys(), ...records.keys()])) {
    if (!wanted.has(name)) continue;
    // A stored catalog records its owner, so a database made from it has the same link.
    const recorded = records.get(name);
    if (recorded === "none") continue;
    const owner = recorded ?? firstReader(users.get(name), homeOf, name);
    if (owner === undefined) continue;
    steps.push(ownSequenceStep(name, owner.table, owner.column, homeOf(name)));
  }
  return steps;
}

function folded(object: CatalogObject, source: Catalog): boolean {
  if (object.kind === "column") return true;
  if (object.kind === "constraint" && object.definition.constraintKind === "primaryKey")
    return true;
  if (object.kind !== "sequence") return false;
  if (identitySequence(object, source)) return true;
  // Introspection stores the identity flag and the sequence, but not the
  // dependency: Postgres records it as an internal dependency. The default
  // name is still table_column_seq, which is what the column creates.
  const name = object.identity.name;
  return source.objects.some((column) => {
    if (column.kind !== "column" || column.definition.identity === undefined) return false;
    return name === `${column.identity.parent.name}_${column.identity.name}_seq`;
  });
}

function anchoredParent(object: CatalogObject): string | undefined {
  if (object.kind === "column" || object.kind === "index" || object.kind === "constraint") {
    return object.identity.parent.name;
  }
  return undefined;
}

function overall(steps: readonly PlanStep[]): MigrationClass {
  return strictestClass(steps.map((item) => item.class));
}

/**
 * An index drop waits until the new index on that table has been built.
 *
 * The names differ, so `CREATE INDEX CONCURRENTLY` can run while the old
 * index still exists. A recreate of the same name returns false and drops
 * first.
 *
 * @param object - Index the plan is dropping
 * @param createKeys - Objects the plan is creating
 * @param afterBy - Catalog after the plan
 * @returns Whether the drop belongs after those creates
 */
function deferIndexDrop(
  object: CatalogObject & { readonly kind: "index" },
  createKeys: ReadonlySet<string>,
  afterBy: ReadonlyMap<string, CatalogObject>,
): boolean {
  const parent = object.identity.parent.name;
  const name = object.identity.name;
  let replacement = false;
  for (const key of createKeys) {
    const created = afterBy.get(key);
    if (created === undefined || created.kind !== "index") continue;
    if (created.identity.parent.name !== parent) continue;
    if (created.identity.name === name) return false;
    replacement = true;
  }
  return replacement;
}

/**
 * Whether the plan drops a column this index covers.
 *
 * Such an index cannot wait for the new indexes: the column drop runs first
 * and the deferred drop would then name an index Postgres already removed.
 *
 * @param object - Index the plan is dropping
 * @param dropKeys - Objects the plan is dropping
 * @param beforeBy - Catalog before the plan
 * @returns Whether the drop must stay ahead of the column drop
 */
function readsDroppedColumn(
  object: CatalogObject & { readonly kind: "index" },
  dropKeys: ReadonlySet<string>,
  beforeBy: ReadonlyMap<string, CatalogObject>,
): boolean {
  const parent = object.identity.parent.name;
  for (const key of dropKeys) {
    const dropped = beforeBy.get(key);
    if (dropped === undefined || dropped.kind !== "column") continue;
    if (dropped.identity.parent.name !== parent) continue;
    if (object.definition.columns.includes(dropped.identity.name)) return true;
  }
  return false;
}

/** The namespace the table `name` is declared in, or `undefined` when the catalog has no such table. */
function tableNamespace(source: Catalog, name: string): Namespace | undefined {
  for (const object of source.objects) {
    if (object.kind === "table" && object.identity.name === name) return object.identity.namespace;
  }
  return undefined;
}

function hasTable(source: Catalog, name: string): boolean {
  return source.objects.some((object) => object.kind === "table" && object.identity.name === name);
}

function hasColumn(source: Catalog, table: string, name: string): boolean {
  return source.objects.some(
    (object) =>
      object.kind === "column" &&
      object.identity.parent.name === table &&
      object.identity.name === name,
  );
}

function index(source: Catalog): Indexed[] {
  return source.objects.map((object) => ({ key: identityKey(object.identity), object }));
}

function enforcementOnly(before: CatalogObject, after: CatalogObject): boolean {
  if (before.kind !== "constraint" || after.kind !== "constraint") return false;
  if (before.definition.constraintKind !== "check" || after.definition.constraintKind !== "check") {
    return false;
  }
  if ((before.definition.enforced === false) === (after.definition.enforced === false))
    return false;
  const left = {
    ...before.definition,
    columns: undefined,
    enforced: undefined,
    expression: bareCheck(before.definition.expression),
  };
  const right = {
    ...after.definition,
    columns: undefined,
    enforced: undefined,
    expression: bareCheck(after.definition.expression),
  };
  return stable(left) === stable(right);
}

function pushSafe(steps: PlanStep[], safe: readonly SafeStep[]): void {
  for (const item of safe) {
    steps.push({
      ...step(item.sql, item.kind, item.action, item.lock, item.transactional),
      safeRewrite: true,
      ...(item.backfill !== undefined ? { backfill: item.backfill } : {}),
    });
  }
}

function dropKind(object: CatalogObject): StepKind | undefined {
  switch (object.kind) {
    case "table":
      return "drop-table";
    case "column":
      return "drop-column";
    case "index":
      return "drop-index";
    case "constraint":
      return "drop-constraint";
    case "sequence":
      return "drop-sequence";
    case "type":
      return isDomain(object.definition) ? "drop-domain" : "drop-enum";
    case "extension":
      return "drop-extension";
    case "function":
      return "drop-function";
    case "trigger":
      return "drop-trigger";
    case "eventTrigger":
      return "drop-event-trigger";
    case "view":
      return "drop-view";
    case "materializedView":
      return "drop-matview";
    default:
      return undefined;
  }
}

/** Names of the constraints of `table` whose identity is in `keys`. */
function changedConstraints(
  table: TableObject,
  catalog: Catalog,
  keys: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    catalog.objects.flatMap((object) =>
      object.kind === "constraint" &&
      object.identity.parent.name === table.identity.name &&
      keys.has(identityKey(object.identity))
        ? [object.identity.name]
        : [],
    ),
  );
}

function parentIsConverting(
  object: CatalogObject,
  before: Catalog,
  after: Catalog,
  dialect: DdlDialect,
): boolean {
  const table = parentTableName(object);
  if (table === undefined || dialect.partitionChange === undefined) return false;
  const previous = findTable(before, table);
  const next = findTable(after, table);
  if (previous === undefined || next === undefined) return false;
  return (
    dialect.partitionChange(previous.definition.partition, next.definition.partition).kind ===
    "convert"
  );
}

function parentTableName(object: CatalogObject): string | undefined {
  switch (object.kind) {
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return object.identity.parent.name;
    default:
      return undefined;
  }
}

function tableStorageDiffers(before: TableObject, after: TableObject): boolean {
  return storageKey(before.definition.storage) !== storageKey(after.definition.storage);
}

function storageKey(storage: TableObject["definition"]["storage"]): string {
  if (storage === undefined) return "";
  const autovacuum = storage.autovacuum;
  const pairs =
    autovacuum === undefined
      ? ""
      : Object.keys(autovacuum)
          .sort()
          .map((key) => `${key}=${autovacuum[key] ?? ""}`)
          .join(",");
  return `${storage.unlogged === true ? "u" : ""}|${storage.fillfactor ?? ""}|${pairs}`;
}

function findTable(catalog: Catalog, name: string): TableObject | undefined {
  return catalog.objects.find(
    (object): object is TableObject => object.kind === "table" && object.identity.name === name,
  );
}

function partitionKeyTypeChanged(
  before: ColumnObject,
  after: ColumnObject,
  previous: Catalog,
  next: Catalog,
): boolean {
  if (before.definition.dataType === after.definition.dataType) return false;
  return [previous, next].some((catalog) =>
    catalog.objects.some(
      (object) =>
        object.kind === "table" &&
        object.identity.name === after.identity.parent.name &&
        object.definition.partition?.columns.includes(after.identity.name) === true,
    ),
  );
}

/** The parent table of an index, when the catalog has it partitioned. */
function partitionedParent(catalog: Catalog, object: CatalogObject): TableObject | undefined {
  if (object.kind !== "index") return undefined;
  const parent = findTable(catalog, object.identity.parent.name);
  return parent?.definition.partition === undefined ? undefined : parent;
}
