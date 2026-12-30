/**
 * Indexes a concurrent build left INVALID, and the steps that repair them.
 *
 * `okm check` and `okm push` refuse a database that has one. What rebuilds the
 * index after the drop depends on who was building it, so the text is written
 * here once for both.
 */

import {
  invalidIndexes,
  type CatalogQuery,
  type InvalidIndex,
} from "../../dialects/pg/introspect.js";
import type { Catalog, TableObject } from "../../contracts/catalog/types.js";
import { livePartitionKey, type LivePartition, type LivePartitions } from "../../dialects/ddl.js";
import { partName } from "../../dialects/pg/partition-index.js";
import { quoteIdent, quoteLiteral } from "../../dialects/pg/quote.js";
import { ledgerTables } from "./ledger.js";
import { parseCreateIndex } from "./pg-probe.js";

/** One `okm_steps` row: a committed step that did not reach `okm_history`. */
type UnfinishedStep = {
  readonly migrationId: string;
  readonly stepIndex: string;
  readonly kind: string;
  readonly state: string;
};

/** The INVALID indexes of the declared schemas, and the steps still in flight. */
export type InvalidIndexReport = {
  readonly indexes: readonly InvalidIndex[];
  readonly steps: readonly UnfinishedStep[];
};

/** `okm push` numbers its own runs. They have no migration file, so apply cannot finish one. */
const PUSH_ID = /^push-\d+$/;

const NOT_DECLARED = "The schema declares no such index, so there is nothing to rebuild.";

/**
 * Reads the INVALID indexes, and the `okm_steps` rows when there is one.
 *
 * An invalid index is omitted from the catalog, so a plan would otherwise
 * try to create it again.
 *
 * @param runner - Database connection
 * @param namespaces - Concrete schemas the live catalog was read from. The first holds the ledger
 * @returns No index and no step when every index is valid
 */
export async function invalidIndexReport(
  runner: CatalogQuery,
  namespaces: readonly [string, ...string[]],
): Promise<InvalidIndexReport> {
  const indexes = await invalidIndexes(runner, namespaces);
  if (indexes.length === 0) return { indexes, steps: [] };
  const table = ledgerTables(namespaces[0]).steps;
  const present = await runner.query(`select to_regclass(${quoteLiteral(table)})::text as reg`);
  if (present[0]?.["reg"] == null) return { indexes, steps: [] };
  const rows = await runner.query(
    `select migration_id, step_index::text as step_index, kind, state
     from ${table}
     order by migration_id, okm_steps.step_index`,
  );
  return {
    indexes,
    steps: rows.map((row) => ({
      migrationId: String(row["migration_id"]),
      stepIndex: String(row["step_index"]),
      kind: String(row["kind"]),
      state: String(row["state"]),
    })),
  };
}

/**
 * Takes out the INVALID indexes that a plan with `livePartitions` finishes, replaces, or drops.
 *
 * The index of a declared partitioned table is INVALID until every partition has its own attached,
 * so a build that stopped is not one to drop: the plan goes on with it.
 *
 * @param report - From {@link invalidIndexReport}
 * @param author - Declared catalog
 * @param live - Partitioned tables of the database
 * @param homeOf - Concrete schema of a table
 * @returns The rest, for {@link invalidIndexRepair}, and the parent indexes and partition indexes taken out
 */
export function splitUnfinished(
  report: InvalidIndexReport,
  author: Catalog,
  live: LivePartitions,
  homeOf: (table: TableObject) => string,
): { readonly rest: InvalidIndexReport; readonly unfinished: InvalidIndexReport } {
  const planned = new Set<string>();
  for (const table of author.objects) {
    if (table.kind !== "table" || table.definition.partition === undefined) continue;
    const schema = homeOf(table);
    const root = live.get(livePartitionKey(schema, table.identity.name));
    if (root === undefined) continue;
    const names = [
      ...root.indexes.flatMap((item) => (item.valid ? [] : [item.name])),
      ...author.objects.flatMap((item) =>
        item.kind === "index" && item.identity.parent.name === table.identity.name
          ? [item.identity.name]
          : [],
      ),
    ];
    const add = (relation: LivePartition, name: string, held: string): void => {
      planned.add(livePartitionKey(schema, held));
      for (const part of relation.parts) {
        const attached = part.indexes.find((item) => item.parent === held);
        add(part, name, attached?.name ?? partName(part.name, name));
      }
    };
    for (const name of names) add(root, name, name);
  }
  const taken = (index: InvalidIndex): boolean =>
    planned.has(livePartitionKey(index.schema, index.name));
  return {
    rest: { ...report, indexes: report.indexes.filter((index) => !taken(index)) },
    unfinished: { ...report, indexes: report.indexes.filter(taken) },
  };
}

/**
 * What `okm check` says about an index of a partitioned table whose build stopped.
 *
 * @param unfinished - From {@link splitUnfinished}, with at least one index
 * @returns The message lines, and the command that goes on with the build
 */
export function unfinishedRepair(unfinished: InvalidIndexReport): {
  readonly lines: readonly string[];
  readonly fix: string;
} {
  const duplicates = unfinished.indexes.some((index) => index.unique)
    ? "Duplicate rows are the usual cause for a unique index. Remove them first. "
    : "";
  return {
    lines: invalidIndexLines(unfinished),
    fix: `${duplicates}${
      buildsInMigration(unfinished)
        ? "Run okm migrate apply, which goes on with the build."
        : "Run okm migrate apply when a migration has steps left, else okm push. Each goes on with the build."
    }`,
  };
}

/**
 * Whether a step of a migration, not of a push, is in flight on an index.
 *
 * @param report - From {@link invalidIndexReport}
 */
export function buildsInMigration(report: InvalidIndexReport): boolean {
  return indexSteps(report).some((step) => !PUSH_ID.test(step.migrationId));
}

function indexSteps(report: InvalidIndexReport): readonly UnfinishedStep[] {
  return report.steps.filter((step) => step.kind === "create-index" || step.kind === "raw-sql");
}

/**
 * One line per INVALID index, then one per step in flight.
 *
 * @param report - From {@link invalidIndexReport}
 * @returns Empty when every index is valid
 */
export function invalidIndexLines(report: InvalidIndexReport): readonly string[] {
  return [
    ...report.indexes.map(
      (index) => `Index ${label(index)} is INVALID (pg_index.indisvalid is false).`,
    ),
    ...report.steps.map(
      (step) => `okm_steps ${step.migrationId} step ${step.stepIndex} is ${step.state}.`,
    ),
  ];
}

/**
 * What `okm check` and `okm push` say about INVALID indexes.
 *
 * The `drop index` statements are lines of the message, because a terminal
 * wraps the fix and a wrapped name does not run. The fix names the next step:
 * the command that finishes the build in flight, `okm push`, or the statements
 * `okm check` printed.
 *
 * @param report - From {@link invalidIndexReport}, with at least one index
 * @param from - `push`, or the statements `okm check` prints below the lines
 * @returns The message lines and the fix
 */
export function invalidIndexRepair(
  report: InvalidIndexReport,
  from: "push" | readonly string[],
): { readonly lines: readonly string[]; readonly fix: string } {
  const { indexes } = report;
  const drops = indexes.map(
    // Postgres refuses `concurrently` for the index of a partitioned table.
    (index) => `drop index ${index.partitioned ? "" : "concurrently "}${label(index)}`,
  );
  // The plan of `okm check` can hold other drops and builds, so each step names its index.
  const drop = `Run the drop index statement above for ${indexes.map(label).join(", ")}.`;
  const next = rebuild(report, from);
  const duplicates =
    next !== NOT_DECLARED && indexes.some((index) => index.unique)
      ? "Duplicate rows are the usual cause for a unique index. Remove them first, because the rebuild fails on them again. "
      : "";
  return {
    lines: [...invalidIndexLines(report), ...drops],
    fix: `${duplicates}${drop} ${next}`,
  };
}

function rebuild(report: InvalidIndexReport, from: "push" | readonly string[]): string {
  const { indexes } = report;
  const building = indexSteps(report);
  const migration = building.filter((step) => !PUSH_ID.test(step.migrationId));
  if (migration.length > 0) {
    const apply = "Then run okm migrate apply, which finishes the step.";
    const known = migration.filter((step) => step.kind === "create-index").length;
    if (known >= indexes.length) return apply;
    return from === "push"
      ? `${apply} Then run okm push again.`
      : `${apply} If okm check still reports a missing index, run the statements it prints for it.`;
  }
  if (from === "push") return "Then run okm push again, which rebuilds what the schema declares.";
  if (building.length > 0) return "Then run okm push, which finishes the step.";
  return byHand(indexes, from);
}

/** The steps of a rebuild that no command owns: the statements `okm check` printed. */
function byHand(indexes: readonly InvalidIndex[], statements: readonly string[]): string {
  const runs = indexes.flatMap((index) => {
    const start = statements.findIndex((sql) => creates(sql, index));
    if (start === -1) return [];
    const name = quoteIdent(index.name);
    const end = statements.findLastIndex((sql) => sql.includes(name));
    return [{ name, length: end - start + 1 }];
  });
  if (runs.length === 0) return NOT_DECLARED;
  const more = runs.filter((run) => run.length > 1);
  const create = `Then run the create index statement above for ${runs.map((run) => run.name).join(", ")}`;
  if (more.length === 0) return `${create}.`;
  // A constraint is attached to its index, and a replacement is renamed, by the statements after it.
  const names = more.map((run) => run.name).join(", ");
  return `${create}, and the statements after it up to the last one that names ${names}.`;
}

function creates(sql: string, index: InvalidIndex): boolean {
  const parsed = parseCreateIndex(sql);
  return (
    parsed?.name === index.name && (parsed.schema === undefined || parsed.schema === index.schema)
  );
}

function label(index: InvalidIndex): string {
  return `${quoteIdent(index.schema)}.${quoteIdent(index.name)}`;
}
