/**
 * Read-only sequence and counter checks for `okm doctor`.
 *
 * A sequence behind its column prints the exact `setval`. Nothing here writes.
 */

import type { ProductionFinding } from "./doctor-production.js";
import type { StatementRunner } from "./server-requirements.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { periodSql, seriesMarker } from "../../dialects/pg/seq/engine.js";

/**
 * Reads a user object the login role may not be allowed to read.
 *
 * The read runs under a savepoint, so a refusal (SQLSTATE 42501) leaves the transaction usable.
 * Any other error is the caller's.
 *
 * @param runner - Read-only connection
 * @param read - The statement run
 * @returns The rows, or `undefined` when the role may not run it
 */
async function permitted<T>(
  runner: StatementRunner,
  read: () => Promise<T>,
): Promise<T | undefined> {
  await runner.execute("savepoint okm_probe");
  try {
    const value = await read();
    await runner.execute("release savepoint okm_probe");
    return value;
  } catch (error) {
    if (!denied(error)) throw error;
    await runner.execute("rollback to savepoint okm_probe");
    return undefined;
  }
}

/** Whether Postgres refused the statement for lack of a privilege. */
function denied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; sqlstate?: unknown; cause?: unknown };
  return (
    record.code === "42501" ||
    record.sqlstate === "42501" ||
    (record.cause !== undefined && denied(record.cause))
  );
}

/**
 * Sequences and counters that have fallen behind the rows, and ranges half used.
 *
 * A read the login role may not run is not an error: the object is named in one `skip` finding,
 * so a role with select on a view only gets a report.
 *
 * @param runner - Connection inside a read-only transaction, which the savepoints need
 * @param schema - Schema to read
 * @returns Findings. Empty when every series matches its rows
 */
export async function sequenceFindings(
  runner: StatementRunner,
  schema: string,
): Promise<readonly ProductionFinding[]> {
  const findings: ProductionFinding[] = [];
  const unread: string[] = [];
  const sequences = await runner.execute(
    `select c.relname as seq_name, s.seqmin::text as seq_min, s.seqmax::text as seq_max,
            c.oid::text as seq_oid,
            coalesce(owned.relname, '') as owned_table, coalesce(a.attname, '') as owned_column,
            has_sequence_privilege(c.oid, 'SELECT, USAGE')::text as seq_readable
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     join pg_sequence s on s.seqrelid = c.oid
     left join pg_depend d on d.objid = c.oid and d.deptype in ('a', 'i') and d.classid = 'pg_class'::regclass
     left join pg_class owned on owned.oid = d.refobjid
     left join pg_attribute a on a.attrelid = owned.oid and a.attnum = d.refobjsubid
     where n.nspname = $1 and c.relkind = 'S'
     order by c.relname`,
    [schema],
  );
  for (const row of sequences.rows) {
    const name = text(row[0]);
    const min = text(row[1]);
    const max = text(row[2]);
    const table = text(row[4]);
    const column = text(row[5]);
    // PostgreSQL 19 answers NULL where earlier majors refuse, and NULL would read as an empty sequence.
    const lastValue =
      text(row[6]) === "true"
        ? await permitted(runner, () =>
            runner.execute(`select pg_sequence_last_value(${text(row[3])})::text`),
          )
        : undefined;
    if (lastValue === undefined) unread.push(`sequence ${name}`);
    const last = text(lastValue?.rows[0]?.[0]);
    if (table.length > 0 && column.length > 0 && lastValue !== undefined) {
      const highest = await permitted(runner, () =>
        runner.execute(`select max(${quoteIdent(column)})::text from ${qualify(schema, table)}`),
      );
      if (highest === undefined) unread.push(`table ${table}`);
      const peak = text(highest?.rows[0]?.[0]);
      if (peak.length > 0 && (last.length === 0 || compare(peak, last) > 0)) {
        findings.push({
          id: `sequence-behind-${name}`,
          severity: "warn",
          code: "OKM2205",
          summary: `Sequence ${name} is behind ${table}.${column}. select setval('${schema}.${name}', ${peak}, true);`,
          fix: "Run that setval, then the next value follows the highest stored id.",
        });
      }
    }
    if (last.length > 0 && min.length > 0 && max.length > 0 && max !== min) {
      const used = rangePercent(last, min, max);
      if (used >= 50) {
        findings.push({
          id: `sequence-range-${name}`,
          severity: "warn",
          code: "OKM2206",
          summary: `Sequence ${name} has used ${String(used)}% of its range.`,
          fix: "Widen the sequence type or max before it reaches the end.",
        });
      }
    }
  }
  const functions = await runner.execute(
    `select p.prosrc from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = $1 and p.prosrc like '%okm-series%'
     order by p.proname`,
    [schema],
  );
  const seen = new Set<string>();
  for (const row of functions.rows) {
    const marker = seriesMarker(text(row[0]));
    if (marker?.column === undefined || seen.has(marker.counter)) continue;
    seen.add(marker.counter);
    const counterColumn = marker.column;
    const scope = marker.series.scope ?? [];
    const names = scope.map((item) => quoteIdent(item.name));
    const period = marker.series.reset === undefined ? "''::text" : periodSql(marker.series, "");
    const groupKeys = marker.series.reset === undefined ? names : [...names, period];
    const selected = [
      ...names,
      `${period} as period_key`,
      `max(${quoteIdent(counterColumn)})::text`,
    ];
    const grouped = groupKeys.length === 0 ? "" : ` group by ${groupKeys.join(", ")}`;
    const peak = await permitted(runner, () =>
      runner.execute(
        `select ${selected.join(", ")} from ${qualify(schema, marker.table)} where ${quoteIdent(counterColumn)} is not null${grouped}`,
      ),
    );
    if (peak === undefined) {
      unread.push(`table ${marker.table}`);
      continue;
    }
    for (const data of peak.rows) {
      const high = text(data[data.length - 1]);
      const periodValue = text(data[data.length - 2]);
      if (high.length === 0) continue;
      const where = [
        ...names.map((key, index) => `${key} = ${sqlLiteral(text(data[index]))}`),
        `${quoteIdent("period")} = ${sqlLiteral(periodValue)}`,
      ].join(" and ");
      const current = await permitted(runner, () =>
        runner.execute(
          `select ${quoteIdent("n")}::text from ${qualify(schema, marker.counter)} where ${where}`,
        ),
      );
      if (current === undefined) {
        unread.push(`table ${marker.counter}`);
        break;
      }
      const held = text(current.rows[0]?.[0]);
      if (held.length === 0 || compare(high, held) > 0) {
        findings.push({
          id: `counter-behind-${marker.series.name}`,
          severity: "warn",
          code: "OKM2207",
          summary: `Counter ${marker.series.name} is behind ${marker.table}.${marker.column} (${high}).`,
          fix: "Insert is assigned by the trigger. A value written by hand can leave the counter behind.",
        });
      }
    }
  }
  if (unread.length > 0) findings.push(unreadFinding([...new Set(unread)]));
  return findings;
}

/** The one finding for reads the login role may not run. */
function unreadFinding(objects: readonly string[]): ProductionFinding {
  return {
    id: "sequence-read",
    severity: "skip",
    summary: `Sequences and counters were not compared with the stored rows: this role cannot select from ${objects.join(", ")}.`,
    fix: "Run okm doctor --production as a role that can select from them to compare the numbers.",
  };
}

function text(value: string | null | undefined): string {
  return value ?? "";
}

function compare(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function rangePercent(last: string, min: string, max: string): number {
  const span = BigInt(max) - BigInt(min);
  if (span <= 0n) return 0;
  const used = ((BigInt(last) - BigInt(min)) * 10000n) / span;
  return Number(used) / 100;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
