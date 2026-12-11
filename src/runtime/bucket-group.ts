/**
 * Time buckets inside `aggregate` `groupBy` (spec §10, §13 tool 4).
 *
 * This module loads on the first `aggregate()` whose `groupBy` contains a
 * `bucket()`. A plain aggregate does not import it. A NULL timestamp is one
 * group: the `as` key is present and the value is null.
 */

import { throwNamed } from "../contracts/error.js";
import type { ColumnModel } from "../dialects/pg/model.js";
import { isBucket, type BucketUnit } from "../dialects/pg/ops/bucket.js";
import { decodeDate } from "../dialects/pg/temporal.js";
import { fail, list, projectExpr, quote, type Built, type Indexed, type Sink } from "./plan.js";
import { refusePrototypeKey } from "./result-name.js";

/** One bucket in a group list. */
export type BucketGroup = {
  readonly kind: "bucket";
  readonly column: ColumnModel;
  readonly unit: BucketUnit;
  readonly timeZone: string | undefined;
  readonly as: string;
  readonly shift: 0 | 1 | 2;
  readonly clock: boolean;
};

/**
 * What the aggregate chunk calls after this module loads.
 *
 * The aggregate chunk does not import this file. It receives the functions
 * from `import()`.
 */
export type BucketChunk = {
  readBucket(
    table: Indexed,
    value: unknown,
    fields: ReadonlySet<string>,
    aliases: Set<string>,
  ): BucketGroup;
  writeBucket(
    sink: Sink,
    outputs: Built | undefined,
    wrote: { at: number },
    group: BucketGroup,
  ): void;
  writeGrouped(sink: Sink, names: readonly string[]): void;
};

/**
 * Reads one `bucket()` group.
 *
 * Refuses a bad unit, zone, week start, or result name before any SQL.
 * `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are refused.
 * `timestamptz` needs an IANA `timeZone`. `date` refuses `timeZone`. `timestamp` without
 * a zone is refused.
 *
 * @param table - The grouped table
 * @param value - One `groupBy` entry
 * @param fields - Plain group fields already seen
 * @param aliases - Bucket result names already seen
 * @returns The group the statement writes
 */
export function readBucket(
  table: Indexed,
  value: unknown,
  fields: ReadonlySet<string>,
  aliases: Set<string>,
): BucketGroup {
  if (!isBucket(value)) {
    fail(
      "OKM1120",
      "groupBy holds an object that bucket() did not make.",
      'Pass bucket("createdAt", "day", { timeZone: "UTC", as: "day" }), or a field name, in groupBy.',
    );
  }
  const column = typeof value.column === "string" ? table.columns.get(value.column) : undefined;
  if (typeof value.column !== "string" || column === undefined) {
    throwNamed(
      "OKM1120",
      String(value.column),
      table.names,
      `Field ${String(value.column)} is not on ${table.model.name}. Accepted names: ${list(table.names)}.`,
      `Name a field of ${table.model.name}.`,
    );
  }
  if (column.hidden) {
    fail(
      "OKM1120",
      `Field ${column.field} is hidden, so groupBy cannot read it.`,
      `Leave ${column.field} out of groupBy. A hidden field is never grouped or aggregated.`,
    );
  }
  const unit = unitOf(value.unit);
  if (unit === undefined) {
    fail(
      "OKM1120",
      `bucket() unit ${String(value.unit)} is not a time unit. Accepted units: second, minute, hour, day, week, month, quarter, year.`,
      `Pass one of those units, such as bucket("${column.field}", "day", { ... }).`,
    );
  }
  const shift = weekShift(value.weekStart, unit);
  const kind = temporalKind(column.dataType);
  if (kind !== "timestamptz" && kind !== "date") {
    fail(
      "OKM1120",
      `bucket() does not apply to ${kind === "timestamp" ? "timestamp" : column.dataType} column ${column.field}. Use timestamptz or date.`,
      `Bucket a timestamptz or date column. Declare ${column.field} as t.timestamptz() or t.date(), or group by another field.`,
    );
  }
  if (kind === "date" && clockUnit(unit)) {
    fail(
      "OKM1120",
      `bucket() unit ${unit} does not apply to date column ${column.field}. Accepted units: day, week, month, quarter, year.`,
      `Pass "day" or a longer unit for ${column.field}, or bucket a timestamptz column by ${unit}.`,
    );
  }
  let tz: string | undefined;
  if (kind === "timestamptz") {
    if (typeof value.timeZone !== "string") {
      fail(
        "OKM1120",
        `bucket() on timestamptz column ${column.field} needs timeZone, an IANA time zone.`,
        'Pass { timeZone: "UTC", as: "..." }, or an IANA name such as "Europe/Paris".',
      );
    }
    if (!iana(value.timeZone)) {
      fail(
        "OKM1120",
        `bucket() timeZone ${value.timeZone} is not an IANA time zone.`,
        'Pass an IANA name such as "UTC" or "America/New_York", not an offset such as "+02:00".',
      );
    }
    tz = value.timeZone;
  } else if (value.timeZone !== undefined) {
    fail(
      "OKM1120",
      `bucket() on date column ${column.field} does not take timeZone.`,
      `Leave timeZone out. A date column has no clock to shift: bucket("${column.field}", "month", { as: "month" }).`,
    );
  }
  if (typeof value.as !== "string" || value.as.length === 0) {
    fail(
      "OKM1120",
      "bucket() needs as, the name of the result key.",
      `Pass { as: "${unit}" } or another name for the result key.`,
    );
  }
  refusePrototypeKey(value.as, "bucket as");
  if (
    value.as === "count" ||
    value.as === "sum" ||
    value.as === "avg" ||
    value.as === "min" ||
    value.as === "max"
  ) {
    fail(
      "OKM1120",
      `bucket as ${value.as} clashes with an aggregate key.`,
      `Pass another as, such as "${value.as}Bucket". count, sum, avg, min, and max are taken.`,
    );
  }
  if (fields.has(value.as) || aliases.has(value.as)) {
    fail(
      "OKM1120",
      `bucket as ${value.as} clashes with another group.`,
      `Pass another as, such as "${value.as}Bucket". Each group field and bucket as is one result key.`,
    );
  }
  aliases.add(value.as);
  return {
    kind: "bucket",
    column,
    unit,
    timeZone: tz,
    as: value.as,
    shift,
    clock: clockUnit(unit),
  };
}

/**
 * Writes one bucket expression into the select list.
 *
 * @param sink - Statement buffer
 * @param outputs - Decode plan, absent while only marking
 * @param wrote - How many select items are already written
 * @param group - The bucket
 */
export function writeBucket(
  sink: Sink,
  outputs: Built | undefined,
  wrote: { at: number },
  group: BucketGroup,
): void {
  if (wrote.at > 0) sink.text(", ");
  if (group.clock) emitClock(sink, group);
  else emitCalendar(sink, group);
  outputs?.fields.push({
    key: `g:${group.as}`,
    at: wrote.at,
    decode: bucketDecode(group),
  });
  wrote.at += 1;
}

/**
 * Groups by select-list ordinals.
 *
 * The bucket expression is written once, in the select list. A second copy
 * would bind a new `$n`, and Postgres treats that as a different expression.
 *
 * @param sink - Statement buffer
 * @param names - Group names, in select order
 */
export function writeGrouped(sink: Sink, names: readonly string[]): void {
  sink.text(ordinals(names.length));
}

function unitOf(value: unknown): BucketUnit | undefined {
  if (
    value === "second" ||
    value === "minute" ||
    value === "hour" ||
    value === "day" ||
    value === "week" ||
    value === "month" ||
    value === "quarter" ||
    value === "year"
  ) {
    return value;
  }
  return undefined;
}

function clockUnit(unit: BucketUnit): boolean {
  return unit === "second" || unit === "minute" || unit === "hour";
}

function weekShift(value: unknown, unit: BucketUnit): 0 | 1 | 2 {
  if (value === undefined) return 0;
  if (unit !== "week") {
    fail(
      "OKM1120",
      "bucket() weekStart applies to unit week.",
      'Leave weekStart out, or pass unit "week" with weekStart: "sunday".',
    );
  }
  if (value === "monday") return 0;
  if (value === "sunday") return 1;
  if (value === "saturday") return 2;
  return fail(
    "OKM1120",
    "bucket() weekStart must be monday, sunday, or saturday.",
    'Pass weekStart: "monday", "sunday", or "saturday", or leave it out for Monday.',
  );
}

function temporalKind(dataType: string): "timestamptz" | "timestamp" | "date" | undefined {
  if (dataType === "date") return "date";
  if (dataType === "timestamptz" || dataType.startsWith("timestamptz(")) return "timestamptz";
  if (dataType === "timestamp" || dataType.startsWith("timestamp(")) return "timestamp";
  return undefined;
}

/** `Intl` accepts an IANA name and rejects an offset or a made-up zone. */
function iana(tz: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Decodes a bucket cell in the column's mode.
 *
 * A clock bucket and a `date` column already carry the right codec. A
 * `timestamptz` calendar bucket comes back as `::date`: `YYYY-MM-DD` text in
 * `iso` mode, a `Date` at midnight UTC in `date` mode, and a
 * `Temporal.PlainDate` in `temporal` mode.
 */
function bucketDecode(group: BucketGroup): ((wire: string) => unknown) | undefined {
  if (group.clock || !group.column.dataType.startsWith("timestamptz")) return group.column.decode;
  const mode = group.column.time;
  if (mode === "temporal") return decodeDate;
  return mode === "date" ? (wire) => new Date(wire) : undefined;
}

/** Placeholder split out of the select expression so `tz` is bound as a parameter. */
const ZONE = "\u0000";

function emitClock(sink: Sink, group: BucketGroup): void {
  const column = `t.${quote(group.column.sql)}`;
  const wrapped = projectExpr(`date_trunc('${group.unit}', ${column}, ${ZONE})`, "timestamptz");
  // The read form may repeat the expression, so every placeholder binds `tz`.
  const [first = "", ...rest] = wrapped.split(ZONE);
  sink.text(first);
  for (const text of rest) {
    sink.param(group.timeZone ?? "");
    sink.text(text);
  }
}

function emitCalendar(sink: Sink, group: BucketGroup): void {
  const column = `t.${quote(group.column.sql)}`;
  sink.text("(date_trunc('");
  sink.text(group.unit);
  sink.text("', ");
  emitLocal(sink, column, group.timeZone);
  if (group.shift === 0) {
    sink.text("))::date");
    return;
  }
  const days = group.shift === 1 ? "1 day" : "2 days";
  sink.text(" + interval '");
  sink.text(days);
  sink.text("') - interval '");
  sink.text(days);
  sink.text("')::date");
}

function emitLocal(sink: Sink, column: string, tz: string | undefined): void {
  if (tz === undefined) {
    sink.text(column);
    return;
  }
  sink.text("(");
  sink.text(column);
  sink.text(" AT TIME ZONE ");
  sink.param(tz);
  sink.text(")");
}

function ordinals(count: number): string {
  const parts: string[] = [];
  for (let index = 1; index <= count; index += 1) parts.push(String(index));
  return parts.join(", ");
}
