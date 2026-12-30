/**
 * `okm partitions` and the creation half of `okm migrate apply`.
 *
 * Reads bounds in UTC. Creates a missing child with a validated check and
 * `attach partition`. `detach concurrently` runs outside a transaction, and a
 * pending detach is finalized first. This module loads only from those commands.
 */

import postgres, { type Sql } from "postgres";
import { OkmError } from "../../contracts/error.js";
import type {
  Catalog,
  PartitionChild,
  PartitionEndpoint,
  TableObject,
  TablePartition,
} from "../../contracts/catalog/types.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { qualify } from "../../dialects/pg/ddl.js";
import {
  childName,
  daysLeft,
  expiredSuffixes,
  parseBound,
  partitionChange,
  sameBound,
} from "../../dialects/pg/partition-compile.js";
import { readLivePartitions } from "../../dialects/pg/introspect.js";
import {
  partitionedIndexStatements,
  unfinishedIndexes,
} from "../../dialects/pg/partition-index.js";
import { liveAttachStatements } from "../../dialects/pg/partition-sql.js";
import { LOCK_COMMAND, lockDatabase, unlockDatabase, type LockRunner } from "./database-lock.js";
import { driverUrl } from "./driver-url.js";
import { lockWaiter, type LockTally } from "./lock-wait.js";
import { refusePooler } from "./pooler.js";
import { catalogNamespaces, tableSchema } from "./namespaces.js";
import { asMigrationRole } from "./as-role.js";
import {
  expectedChildren,
  readRetired,
  readUnrecorded,
  retireStatement,
  unrecordedNotes,
  withChildren,
  type RetiredChild,
} from "./retired.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let poolerProbeModule: Promise<typeof import("./pooler-probe.js")> | undefined;

/** Statements of `okm partitions maintain` that commit together. Most are one statement. */
type StatementGroup = readonly string[];

/** One child as `okm partitions` reports it. */
export type PartitionReportChild = {
  readonly name: string;
  readonly suffix: string;
  readonly bound: string;
  readonly rows: number;
  readonly bytes: number;
};

/** The read-only report. */
export type PartitionReport = {
  readonly table: string;
  readonly managed: boolean;
  readonly daysLeft: number | null;
  readonly defaultRows: number;
  readonly gaps: readonly string[];
  readonly overlaps: readonly string[];
  readonly children: readonly PartitionReportChild[];
};

function client(url: string, application?: string): Sql {
  return postgres(driverUrl(url, application), { max: 1, idle_timeout: 1 });
}

function sqlLock(sql: Sql): LockRunner {
  return (text, params) => sql.unsafe(text, params as string[]);
}

/**
 * Reads one partitioned table.
 *
 * @param url - Target URL
 * @param schema - Concrete schema
 * @param table - Declared table
 * @returns Bounds, estimates, gaps, and days left
 */
export async function describePartitions(
  url: string,
  schema: string,
  table: TableObject,
): Promise<PartitionReport> {
  const sql = client(url);
  try {
    return await describeOn(sql, schema, table);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Creates missing partitions for every managed rule, and the indexes they lack. Does not detach.
 *
 * @param input - Target, catalog, and lock budget
 */
export async function ensurePartitionWindow(input: {
  readonly url: string;
  readonly catalog: Catalog;
  readonly schema: string;
  readonly lockTimeoutMs: number;
  readonly lockWaitMs: number;
  /** Migration role, for a login that reaches the ledger and the tables only as that role. */
  readonly migrationRole?: string;
}): Promise<void> {
  const tables = managedTables(input.catalog);
  if (tables.length === 0) return;
  const sql = client(input.url);
  try {
    for (const table of tables) {
      await asMigrationRole(
        (text) => sql.unsafe(text),
        input.migrationRole,
        () =>
          createMissing(
            sql,
            catalogNamespaces(input.catalog, input.schema),
            tableSchema(input.catalog, table, input.schema),
            table,
            input.catalog,
            input.lockTimeoutMs,
            input.lockWaitMs,
          ),
      );
    }
    await asMigrationRole(
      (text) => sql.unsafe(text),
      input.migrationRole,
      () => finishIndexes(sql, input),
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Builds an index on the partitions that no migration names.
 *
 * `okm partitions maintain` can add a partition between `okm generate` and `okm migrate apply`, and
 * the parent index stays invalid until that partition has its own.
 */
async function finishIndexes(
  sql: Sql,
  input: Parameters<typeof ensurePartitionWindow>[0],
): Promise<void> {
  const { catalog, schema } = input;
  const live = await readLivePartitions(
    { query: (text, params) => sql.unsafe(text, [...(params ?? [])] as string[]) },
    catalogNamespaces(catalog, schema),
  );
  const homeOf = (table: TableObject): string => tableSchema(catalog, table, schema);
  const groups = unfinishedIndexes(catalog, live, homeOf).flatMap((item) =>
    partitionedIndexStatements(item.table, item.index, item.schema, item.live, true),
  );
  await runStatements(
    sql,
    groups.map((statement) => [statement.sql]),
    input.lockTimeoutMs,
    input.lockWaitMs,
  );
}

/**
 * Creates the window and applies `keep`.
 *
 * `recordDropped` first records each child that is past `keep`, that the database does not have,
 * and that has no record, as removed. The window then leaves it out.
 *
 * @param input - Target, table, and flags
 * @returns The statements, and whether they ran
 */
export async function maintainPartitions(input: {
  readonly url: string;
  readonly schema: string;
  readonly catalog: Catalog;
  readonly table: TableObject;
  readonly dryRun: boolean;
  readonly allowProtected: boolean;
  readonly recordDropped?: boolean;
  readonly lockTimeoutMs: number;
  readonly lockWaitMs: number;
  /** Migration role, for a login that reaches the ledger and the tables only as that role. */
  readonly migrationRole?: string;
}): Promise<{ readonly statements: readonly string[]; readonly ran: boolean }> {
  const { resolvePooler } = await (poolerProbeModule ??= import("./pooler-probe.js"));
  refusePooler(await resolvePooler(input.url), false);
  const partition = input.table.definition.partition;
  if (partition === undefined || partition.ownership === "external") {
    throw new OkmError(
      "OKM1932",
      `Table ${input.table.identity.name} has no OKM-managed partition rule.`,
      { fix: { summary: 'Declare a rule, or leave children: "external" to another tool.' } },
    );
  }
  const sql = client(input.url, LOCK_COMMAND.partitions);
  let locked = false;
  try {
    await lockDatabase(sqlLock(sql));
    locked = true;
    const run = (text: string) => sql.unsafe(text);
    const home = tableSchema(input.catalog, input.table, input.schema);
    const groups = await asMigrationRole(run, input.migrationRole, async () => {
      await assertPartitioned(sql, home, input.table);
      const namespaces = catalogNamespaces(input.catalog, input.schema);
      const retired = await readRetired(run, namespaces);
      const missing = await missingChildren(sql, namespaces, home, input.table);
      const parent = input.table.identity.name;
      const absent = new Set(missing.map((child) => childName(parent, child.suffix)));
      const recorded =
        input.recordDropped === true
          ? (await readUnrecorded(run, input.catalog, input.schema, retired)).filter(
              (child) => child.parent === parent && absent.has(child.name),
            )
          : [];
      const names = new Set(recorded.map((child) => child.name));
      return [
        ...recorded.map((child) => [retireStatement(input.schema, child)]),
        ...attachStatements(
          input.table,
          input.catalog,
          home,
          missing.filter((child) => !names.has(childName(parent, child.suffix))),
        ),
        ...(await keepStatements(
          sql,
          input.schema,
          home,
          input.table,
          partition,
          retired,
          input.allowProtected,
        )),
      ] satisfies StatementGroup[];
    });
    if (!input.dryRun) {
      // Each group is one transaction, so a refused one leaves nothing to run again over.
      for (const group of groups) {
        await asMigrationRole(run, input.migrationRole, () =>
          runStatements(sql, [group], input.lockTimeoutMs, input.lockWaitMs),
        );
      }
    }
    return { statements: groups.flat(), ran: !input.dryRun };
  } finally {
    if (locked) await unlockDatabase(sqlLock(sql)).catch(() => undefined);
    await sql.end({ timeout: 5 });
  }
}

/**
 * Doctor lines for a managed rule whose window is short.
 *
 * @param url - Target URL
 * @param catalog - Declared catalog
 * @param schema - Concrete schema
 * @returns Lines to print. Empty when nothing is due
 */
export async function partitionDoctorLines(
  url: string,
  catalog: Catalog,
  schema: string,
  role?: string,
): Promise<readonly string[]> {
  const tables = managedTables(catalog);
  if (tables.length === 0) return [];
  const sql = client(url);
  const run = (text: string) => sql.unsafe(text);
  // `retired:` rows are read from `okm_meta`, which the migration role owns.
  const read = async (): Promise<readonly string[]> => {
    const lines: string[] = [];
    const unrecordable: string[] = [];
    const namespaces = catalogNamespaces(catalog, schema);
    for (const table of tables) {
      const home = tableSchema(catalog, table, schema);
      const report = await describeOn(sql, home, table);
      // A key or hash count that no longer matches is a refusal of `maintain`, and drift reports it.
      const missing = await missingChildren(sql, namespaces, home, table).catch(
        (error: unknown) => {
          if (error instanceof OkmError) return [];
          throw error;
        },
      );
      if (missing.length > 0) {
        const count = String(missing.length);
        // `ahead` belongs to a rule. A list or an explicit range map has only declared children.
        const what =
          table.definition.partition?.rule === undefined
            ? `${count} declared ${missing.length === 1 ? "partition is" : "partitions are"} missing`
            : `ahead is not satisfied (${count} missing)`;
        lines.push(`OKM2130 ${table.identity.name}: ${what}. Run okm partitions maintain.`);
      }
      if (missing.length > 0) unrecordable.push(table.identity.name);
      const live = await liveOf(sql, home, table.identity.name);
      if (report.defaultRows > 0) {
        lines.push(
          `OKM2130 ${table.identity.name}: default partition has about ${String(report.defaultRows)} rows. Move them before adding a partition for that range.`,
        );
      }
      lines.push(...(await childGrantLines(sql, home, table.identity.name, live)));
    }
    if (unrecordable.length > 0) {
      const retired = await readRetired(run, namespaces);
      const gone = (await readUnrecorded(run, catalog, schema, retired)).filter((child) =>
        unrecordable.includes(child.parent),
      );
      lines.push(...unrecordedNotes(gone).map((note) => `OKM2130 ${note}`));
    }
    return lines;
  };
  try {
    return await asMigrationRole(run, role, read);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Counts the children a database already has as part of the catalog `generate` starts from.
 *
 * `okm partitions maintain` creates children the declared rule describes. A
 * migration generated afterwards must not create them again. A declared child
 * counts as present when the table has a child with that bound, or when `keep`
 * detached or dropped it and OKM recorded that.
 *
 * @param url - Target URL
 * @param schema - Concrete schema
 * @param before - Previous migration snapshot
 * @param after - Declared catalog
 * @returns `before`, with those children added. The same object when none is added
 */
export async function adoptExistingChildren(
  url: string,
  schema: string,
  before: Catalog,
  after: Catalog,
  role?: string,
): Promise<Catalog> {
  const tables = managedTables(after);
  if (tables.length === 0) return before;
  const sql = client(url);
  try {
    const retired = await asMigrationRole(
      (text) => sql.unsafe(text),
      role,
      () => readRetired((text) => sql.unsafe(text), catalogNamespaces(after, schema)),
    );
    const adopted = new Map<string, readonly PartitionChild[]>();
    for (const table of tables) {
      const key = identityKey(table.identity);
      const previous = before.objects.find(
        (object): object is TableObject =>
          object.kind === "table" && identityKey(object.identity) === key,
      );
      const known = previous?.definition.partition?.children;
      if (known === undefined) continue;
      const live = await liveOf(sql, tableSchema(after, table, schema), table.identity.name);
      const more = (table.definition.partition?.children ?? []).filter(
        (child) =>
          !known.some((item) => sameBound(item.bound, child.bound)) &&
          (live.some((item) => sameBound(item.bound, child.bound)) ||
            retired.some((item) => item.name === childName(table.identity.name, child.suffix))),
      );
      if (more.length > 0) adopted.set(key, [...known, ...more]);
    }
    if (adopted.size === 0) return before;
    return {
      ...before,
      objects: before.objects.map((object) => {
        const children =
          object.kind === "table" ? adopted.get(identityKey(object.identity)) : undefined;
        return object.kind === "table" && children !== undefined
          ? withChildren(object, children)
          : object;
      }),
    };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Fails when pg_partman and an OKM rule both own a table.
 *
 * A missing `partman.part_config` passes. The only column read is
 * `parent_table`, the primary key of pg_partman's `part_config`. That table
 * also requires `control`, `partition_interval`, and `partition_type`. Those
 * columns are not part of this check. This is not a proof the extension is
 * installed.
 *
 * @param url - Target URL
 * @param catalog - Declared catalog
 * @param schema - Concrete schema
 */
export async function assertPartitionManager(
  url: string,
  catalog: Catalog,
  _schema: string,
): Promise<void> {
  const managed = new Set(managedTables(catalog).map((table) => table.identity.name));
  if (managed.size === 0) return;
  const sql = client(url);
  try {
    const present = await sql<{ rel: string | null }[]>`
      select to_regclass('partman.part_config')::text as rel
    `;
    if (present[0]?.rel == null) return;
    let rows: { parent_table: string }[];
    try {
      rows = await sql.unsafe<{ parent_table: string }[]>(
        "select parent_table from partman.part_config",
      );
    } catch {
      return;
    }
    const hit = rows.filter((row) => {
      const name = row.parent_table.split(".").pop() ?? row.parent_table;
      return managed.has(name);
    });
    if (hit.length === 0) return;
    throw new OkmError(
      "OKM2210",
      `partman.part_config lists ${hit.map((row) => row.parent_table).join(", ")}, and that table has an OKM partition rule. pg_partman stops pre-making after a partition OKM created.`,
      {
        fix: {
          summary:
            'Remove the partman row, or set children: "external" and let pg_partman own the children.',
        },
      },
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function describeOn(sql: Sql, schema: string, table: TableObject): Promise<PartitionReport> {
  const live = await liveOf(sql, schema, table.identity.name);
  const ranges = live.filter((child) => child.bound.kind === "range");
  const gaps: string[] = [];
  const overlaps: string[] = [];
  // Gaps and overlaps compare one plain value. A tuple or a keyword is the server's to order.
  const flat = (end: PartitionEndpoint): string => (typeof end === "string" ? end : "");
  const ordered = [...ranges].sort((left, right) =>
    left.bound.kind === "range" && right.bound.kind === "range"
      ? flat(left.bound.from).localeCompare(flat(right.bound.from))
      : 0,
  );
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const next = ordered[index];
    if (previous?.bound.kind !== "range" || next?.bound.kind !== "range") continue;
    const [nextFrom, previousTo] = [flat(next.bound.from), flat(previous.bound.to)];
    if (nextFrom > previousTo) gaps.push(`${previous.suffix} .. ${next.suffix}`);
    if (nextFrom < previousTo) overlaps.push(`${previous.suffix} overlaps ${next.suffix}`);
  }
  const fallback = table.definition.partition?.children ?? [];
  const left = daysLeft(ranges.length > 0 ? ranges : fallback, Date.now());
  const defaultChild = live.find((child) => child.bound.kind === "default");
  return {
    table: table.identity.name,
    managed: table.definition.partition?.ownership !== "external",
    daysLeft: left ?? null,
    defaultRows: defaultChild?.rows ?? 0,
    gaps,
    overlaps,
    children: live.map((child) => ({
      name: child.name,
      suffix: child.suffix,
      bound: child.text,
      rows: child.rows,
      bytes: child.bytes,
    })),
  };
}

type LiveChild = PartitionChild & {
  readonly name: string;
  readonly text: string;
  readonly rows: number;
  readonly bytes: number;
};

async function liveOf(sql: Sql, schema: string, table: string): Promise<readonly LiveChild[]> {
  const saved = await sql<{ tz: string }[]>`select current_setting('TimeZone') as tz`;
  const zone = saved[0]?.tz ?? "UTC";
  await sql`select set_config('TimeZone', 'UTC', false)`;
  try {
    const rows = await sql.unsafe<{ name: string; bound: string; rows: string; bytes: string }[]>(
      `select child.relname as name,
         pg_get_expr(child.relpartbound, child.oid) as bound,
         child.reltuples::text as rows,
         pg_total_relation_size(child.oid)::text as bytes
       from pg_inherits i
       join pg_class parent on parent.oid = i.inhparent
       join pg_class child on child.oid = i.inhrelid
       join pg_namespace n on n.oid = parent.relnamespace
       where n.nspname = $1 and parent.relname = $2
         and child.relispartition and child.relkind in ('r', 'p', 'f')
       order by child.relname`,
      [schema, table],
    );
    const found: LiveChild[] = [];
    for (const row of rows) {
      const bound = parseBound(row.bound);
      if (bound === undefined) continue;
      const prefix = `${table}_`;
      found.push({
        name: row.name,
        suffix: row.name.startsWith(prefix) ? row.name.slice(prefix.length) : row.name,
        bound,
        text: row.bound,
        rows: Math.max(0, Math.round(Number(row.rows))),
        bytes: Number(row.bytes),
      });
    }
    return found;
  } finally {
    await sql.unsafe("select set_config('TimeZone', $1, false)", [zone]);
  }
}

/**
 * Stops when the table exists and is not partitioned.
 *
 * The window pass and `maintain` create children of a partitioned parent. A
 * plain table whose schema now declares a rule needs the conversion from
 * `okm generate`. Running `CREATE TABLE ... LIKE` and `ATTACH PARTITION` on it
 * would leave a standalone child and fail with a driver error.
 *
 * @param sql - Target connection
 * @param schema - Concrete schema
 * @param table - Declared table with a rule
 * @throws OkmError OKM1520 when the table is in the database and is not partitioned
 */
async function assertPartitioned(sql: Sql, schema: string, table: TableObject): Promise<void> {
  const found = await sql.unsafe<{ partitioned: boolean }[]>(
    `select c.relkind = 'p' as partitioned
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p')`,
    [schema, table.identity.name],
  );
  if (found.length === 0 || found[0]?.partitioned === true) return;
  throw new OkmError(
    "OKM1520",
    `Table ${table.identity.name} is not partitioned in the database, and the schema declares a ${table.definition.partition?.method ?? ""} partition. Nothing was created.`,
    {
      fix: {
        summary: "Run okm generate to write the conversion, review it, then run okm migrate apply.",
      },
    },
  );
}

async function createMissing(
  sql: Sql,
  namespaces: readonly string[],
  schema: string,
  table: TableObject,
  catalog: Catalog,
  lockTimeoutMs: number,
  lockWaitMs: number,
): Promise<void> {
  await assertPartitioned(sql, schema, table);
  const missing = await missingChildren(sql, namespaces, schema, table);
  const groups = attachStatements(table, catalog, schema, missing);
  await runStatements(sql, groups, lockTimeoutMs, lockWaitMs);
}

/**
 * The declared children the table does not have. `maintain` creates them and `check` warns about them,
 * so the warning and the work are one predicate.
 *
 * @param sql - Target connection
 * @param namespaces - Schemas from {@link catalogNamespaces}, where retired rows are read
 * @param schema - Concrete schema the table is in
 * @param table - Declared table with a rule
 * @returns The children to attach. Empty when the window is whole
 */
async function missingChildren(
  sql: Sql,
  namespaces: readonly string[],
  schema: string,
  table: TableObject,
): Promise<readonly PartitionChild[]> {
  const partition = table.definition.partition;
  if (partition === undefined) return [];
  const live = await liveOf(sql, schema, table.identity.name);
  // The live list is one level. A sub-partition keeps the declared grandchildren here, because a
  // grandchild is `okm migrate`'s to create and this window only adds children.
  const declared = partition.children ?? [];
  const before: TablePartition = {
    ...partition,
    children: live.map((child) => {
      const sub = declared.find((item) => sameBound(item.bound, child.bound))?.sub;
      return sub === undefined ? child : { ...child, sub };
    }),
  };
  const retired = await readRetired((text) => sql.unsafe(text), namespaces);
  const change = partitionChange(before, {
    ...partition,
    children: expectedChildren(table, retired),
  });
  return change.kind === "attach" ? change.missing : [];
}

function attachStatements(
  table: TableObject,
  catalog: Catalog,
  schema: string,
  missing: readonly PartitionChild[],
): readonly StatementGroup[] {
  if (missing.length === 0) return [];
  return liveAttachStatements(table, catalog, schema, missing).map((statement) => [statement.sql]);
}

/**
 * Records, detaches, and for `then: "drop"` drops each child past `keep`.
 *
 * The record comes first, so a run that stops at any statement leaves one of three states the
 * next run goes on from: recorded and attached, recorded with a pending detach, or recorded as
 * `dropping` with its table still there.
 */
async function keepStatements(
  sql: Sql,
  ledger: string,
  schema: string,
  table: TableObject,
  partition: TablePartition,
  retired: readonly RetiredChild[],
  allowProtected: boolean,
): Promise<readonly StatementGroup[]> {
  const live = await liveOf(sql, schema, table.identity.name);
  const parent = qualify(schema, table.identity.name);
  const pending = new Set(await pendingDetaches(sql, schema, table.identity.name));
  const finalize = (name: string): StatementGroup => [
    `alter table ${parent} detach partition ${qualify(schema, name)} finalize`,
  ];
  const suffixes = new Set(expiredSuffixes(live, partition.rule, Date.now()));
  const expired = live.filter((child) => suffixes.has(child.suffix));
  const leaving = new Set(expired.map((child) => child.name));
  const groups: StatementGroup[] = [...pending].filter((name) => !leaving.has(name)).map(finalize);
  // Detached by a run that stopped before the drop.
  const detached = await standaloneTables(
    sql,
    schema,
    retired
      .filter((child) => child.dropping === true && child.parent === table.identity.name)
      .map((child) => child.name),
  );
  const undropped = retired.filter((child) => detached.has(child.name));
  if (expired.length === 0 && undropped.length === 0) return groups;
  const then = partition.rule?.keepThen ?? "detach";
  if (then === "drop" && !allowProtected) {
    throw new OkmError(
      "OKM1932",
      `Table ${table.identity.name} retain.then is drop. That removes the detached table.`,
      { fix: { summary: "Pass --allow-protected, or use retain.then detach." } },
    );
  }
  /** The drop and the row that no longer asks for it. With `detach` now, the table is kept. */
  const finish = ({ name, bound }: RetiredChild): StatementGroup => [
    ...(then === "drop" ? [`drop table ${qualify(schema, name)}`] : []),
    retireStatement(ledger, { name, parent: table.identity.name, bound }),
  ];
  groups.push(...undropped.map(finish));
  for (const { name, text } of expired) {
    const child = { name, parent: table.identity.name, bound: text };
    groups.push([retireStatement(ledger, { ...child, dropping: then === "drop" })]);
    groups.push(
      pending.has(name)
        ? finalize(name)
        : [`alter table ${parent} detach partition ${qualify(schema, name)} concurrently`],
    );
    if (then === "drop") groups.push(finish(child));
  }
  return groups;
}

/** The names that are a table of the schema and a partition of nothing. */
async function standaloneTables(
  sql: Sql,
  schema: string,
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  if (names.length === 0) return new Set();
  const rows = await sql.unsafe<{ name: string }[]>(
    `select c.relname as name
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind in ('r', 'p', 'f') and not c.relispartition
       and c.relname in (select json_array_elements_text($2::text::json))`,
    [schema, JSON.stringify(names)],
  );
  return new Set(rows.map((row) => row.name));
}

async function pendingDetaches(
  sql: Sql,
  schema: string,
  table: string,
): Promise<readonly string[]> {
  const rows = await sql.unsafe<{ name: string }[]>(
    `select child.relname as name
     from pg_inherits i
     join pg_class parent on parent.oid = i.inhparent
     join pg_class child on child.oid = i.inhrelid
     join pg_namespace n on n.oid = parent.relnamespace
     where n.nspname = $1 and parent.relname = $2 and i.inhdetachpending`,
    [schema, table],
  );
  return rows.map((row) => row.name);
}

async function childGrantLines(
  sql: Sql,
  schema: string,
  table: string,
  live: readonly LiveChild[],
): Promise<readonly string[]> {
  const lines: string[] = [];
  for (const child of live) {
    const grants = await sql.unsafe<{ grantee: string }[]>(
      `select distinct grantee
       from information_schema.role_table_grants
       where table_schema = $1 and table_name = $2 and grantee <> current_user`,
      [schema, child.name],
    );
    if (grants.length === 0) continue;
    lines.push(
      `OKM2130 ${table}.${child.name}: direct grant to ${grants.map((row) => row.grantee).join(", ")}. Policies on the parent do not apply to a child grant.`,
    );
  }
  return lines;
}

async function runStatements(
  sql: Sql,
  groups: readonly StatementGroup[],
  lockTimeoutMs: number,
  lockWaitMs: number,
): Promise<void> {
  const tally: LockTally = { attempts: 0, waitedMs: 0 };
  const waiter = lockWaiter(
    { waitMs: lockWaitMs, lockTimeoutMs, earlier: () => false, tally },
    "partitions",
  );
  for (const group of groups) {
    const [first = ""] = group;
    await waiter.run(async () => {
      if (/ concurrently$|^(?:create (?:unique )?|drop )index concurrently /i.test(first)) {
        await sql.unsafe(`set lock_timeout = '${String(lockTimeoutMs)}ms'`);
        await sql.unsafe(first);
        return;
      }
      await sql.unsafe("begin");
      try {
        await sql.unsafe(`select set_config('lock_timeout', $1, true)`, [
          `${String(lockTimeoutMs)}ms`,
        ]);
        for (const statement of group) await sql.unsafe(statement);
        await sql.unsafe("commit");
      } catch (error) {
        await sql.unsafe("rollback").catch(() => undefined);
        throw error;
      }
    });
  }
}

/**
 * The partitioned tables whose children okm creates.
 *
 * @param catalog - Declared catalog
 */
export function managedTables(catalog: Catalog): readonly TableObject[] {
  return catalog.objects.filter(
    (object): object is TableObject =>
      object.kind === "table" &&
      object.definition.partition !== undefined &&
      object.definition.partition.ownership !== "external",
  );
}
