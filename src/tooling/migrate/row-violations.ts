/**
 * Counts the stored rows a new foreign key or check would reject, before any step runs.
 *
 * A foreign key counts rows whose key has no row in the parent. A check
 * counts rows for which the expression is false. Both read one bounded count
 * and at most {@link KEY_LIMIT} sample keys, in one `READ ONLY` transaction
 * with `statement_timeout` 2s. The keys are the foreign key's own columns, or
 * the primary key of the table for a check. No other column is read or printed.
 *
 * A count that does not finish is `unknown`. Nothing here refuses on `unknown`:
 * the caller falls back to the acknowledgement (OKM1531, OKM1532).
 */

import { OkmError } from "../../contracts/error.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { closingParen, splitTop } from "../../dialects/sql-scan.js";
import {
  PROBE_LIMIT,
  countPhrase,
  isTimeout,
  parseCount,
  readOnlyConnection,
  readOnlyTarget,
  type ProbeCount,
  type Query,
} from "./data-probe.js";
import { splitTable, unquote } from "./generated-probe.js";
import { conversionRowsFix } from "./partition-probe.js";
import type { PlanStep } from "./plan.js";
import { readUnattached, wireRun } from "./retired.js";

/** Sample keys read for one constraint. */
export const KEY_LIMIT = 20;

/** The part of a step this module reads. */
export type ProbeStep = Pick<PlanStep, "sql" | "action" | "backfill">;

/** One key that fails, and how many rows hold it. `rows` is absent for a check. */
export type FailingKey = { readonly text: string; readonly rows?: number };

/** What one foreign key or check does to the rows already stored. */
export type RowViolation = {
  /** {@link violationText} of this answer. */
  readonly text: string;
  /** {@link hasFailingRows} of this answer. */
  readonly failing: boolean;
  /** One-based position in the steps that were probed. */
  readonly step: number;
  /** The lint code the step raises. */
  readonly code: "OKM1531" | "OKM1532";
  readonly kind: "foreign key" | "check";
  readonly table: string;
  readonly name: string;
  /** Parent table of a foreign key. */
  readonly parent?: string;
  readonly count: ProbeCount;
  readonly keys: readonly FailingKey[];
  /** More failing keys exist than are listed. */
  readonly more: boolean;
  /** Set for the bound check of a partition conversion, whose rows are not repaired. */
  readonly fix?: string;
};

type Body =
  | {
      readonly kind: "foreignKey";
      readonly columns: readonly string[];
      readonly parent: string;
      readonly parentColumns: readonly string[];
    }
  | { readonly kind: "check"; readonly expression: string };

type Candidate = {
  readonly step: number;
  readonly table: string;
  readonly name: string;
  /** Absent when the constraint is already in the database and is read from there. */
  readonly body?: Body;
};

const NAME = '(?:"(?:[^"]|"")+"|[A-Za-z_][\\w$]*)';
const QNAME = `${NAME}(?:\\s*\\.\\s*${NAME})?`;
const ADD = new RegExp(
  `^alter\\s+table\\s+(?:only\\s+)?(${QNAME})\\s+(?:drop\\s+constraint\\s+if\\s+exists\\s+${NAME}\\s*,\\s*)?add\\s+constraint\\s+(${NAME})\\s+`,
  "i",
);
const VALIDATE = new RegExp(
  `^alter\\s+table\\s+(?:only\\s+)?(${QNAME})\\s+validate\\s+constraint\\s+(${NAME})\\s*;?\\s*$`,
  "i",
);
const REFERENCES = new RegExp(`^references\\s+(${QNAME})\\s*\\(`, "i");
const NOT_NULL_FLOOR = /^\(?\s*(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)\s+is\s+not\s+null\s*\)?$/i;
const DATA_STEP =
  /^\s*(?:insert\s+into|update|delete\s+from|truncate|merge\s+into|with|do|call)\b/i;

/**
 * The foreign keys and checks the steps would validate against stored rows.
 *
 * A constraint added without `NOT VALID`, and a `VALIDATE CONSTRAINT`, are
 * validated. The temporary `col IS NOT NULL` check is not: OKM1525 counts it.
 * A constraint whose table an earlier step writes is left out, because the
 * rows are not the ones stored now.
 *
 * @param steps - Statements in run order
 * @param schema - Schema the tables live in
 * @returns One candidate per validated constraint
 */
function candidates(steps: readonly ProbeStep[], schema: string): readonly Candidate[] {
  const found: Candidate[] = [];
  const added = new Map<string, { readonly body: Body | undefined; readonly validated: boolean }>();
  for (const [index, step] of steps.entries()) {
    const text = step.sql.trim();
    const validate = VALIDATE.exec(text);
    if (validate !== null) {
      const table = splitTable(validate[1] ?? "", schema).table;
      const name = unquote(validate[2] ?? "");
      const earlier = added.get(`${table}\u0000${name}`);
      if (earlier?.validated === true) continue;
      if (writesBefore(steps, index, namedTables(table, earlier?.body))) continue;
      if (earlier !== undefined && earlier.body === undefined) continue;
      if (earlier?.body !== undefined && isNotNullFloor(earlier.body)) continue;
      found.push({
        step: index + 1,
        table,
        name,
        ...(earlier?.body === undefined ? {} : { body: earlier.body }),
      });
      continue;
    }
    const add = ADD.exec(text);
    if (add === null) continue;
    const table = splitTable(add[1] ?? "", schema).table;
    const name = unquote(add[2] ?? "");
    const rest = text.slice(add[0].length);
    const body = parseBody(rest, schema);
    const validating = !/\bnot\s+valid\s*;?\s*$/i.test(rest);
    added.set(`${table}\u0000${name}`, { body, validated: validating });
    if (!validating || body === undefined) continue;
    if (isNotNullFloor(body)) continue;
    if (writesBefore(steps, index, namedTables(table, body))) continue;
    found.push({ step: index + 1, table, name, body });
  }
  return found;
}

function parseBody(rest: string, schema: string): Body | undefined {
  const check = /^check\s*\(/i.exec(rest);
  if (check !== null) {
    const open = check[0].length - 1;
    const close = closingParen(rest, open);
    if (/\bnot\s+enforced\b/i.test(rest.slice(close + 1))) return undefined;
    return { kind: "check", expression: rest.slice(open + 1, close) };
  }
  const key = /^foreign\s+key\s*\(/i.exec(rest);
  if (key === null) return undefined;
  const open = key[0].length - 1;
  const close = closingParen(rest, open);
  const tail = rest.slice(close + 1).trim();
  const references = REFERENCES.exec(tail);
  if (references === null) return undefined;
  const parentOpen = references[0].length - 1;
  const parentClose = closingParen(tail, parentOpen);
  const columns = splitTop(rest.slice(open + 1, close));
  const parentColumns = splitTop(tail.slice(parentOpen + 1, parentClose));
  const after = tail.slice(parentClose + 1);
  // MATCH FULL and temporal (PERIOD) keys fail on rows this count does not model.
  if (/\bmatch\s+full\b/i.test(after)) return undefined;
  if ([...columns, ...parentColumns].some((column) => /^period\s/i.test(column))) return undefined;
  if (columns.length === 0 || columns.length !== parentColumns.length) return undefined;
  return {
    kind: "foreignKey",
    columns: columns.map(unquote),
    parent: splitTable(references[1] ?? "", schema).table,
    parentColumns: parentColumns.map(unquote),
  };
}

/** The planner's temporary `col IS NOT NULL` check. OKM1525 counts those rows. */
function isNotNullFloor(body: Body): boolean {
  return body.kind === "check" && NOT_NULL_FLOOR.test(body.expression.trim());
}

function namedTables(table: string, body: Body | undefined): readonly string[] {
  return body?.kind === "foreignKey" ? [table, body.parent] : [table];
}

function writesBefore(
  steps: readonly ProbeStep[],
  index: number,
  tables: readonly string[],
): boolean {
  return steps.slice(0, index).some((step) => {
    if (step.action !== "backfill" && !DATA_STEP.test(step.sql)) return false;
    const target = step.backfill?.table ?? "";
    return tables.some((table) => step.sql.includes(table) || target.includes(table));
  });
}

/**
 * Counts, on a reachable target, the rows the steps' constraints would reject.
 *
 * @param url - Target URL
 * @param schema - Schema the tables live in
 * @param steps - Statements in run order
 * @returns One entry per constraint that could be probed, or `"unreachable"`
 */
export async function probeRowViolations(
  url: string,
  schema: string,
  steps: readonly ProbeStep[],
): Promise<readonly RowViolation[] | "unreachable"> {
  const found = candidates(steps, schema);
  if (found.length === 0) return [];
  return readOnlyTarget(url, schema, tablesOf(found), (query) => run(query, schema, found));
}

/**
 * The same counts on the connection apply holds.
 *
 * @param query - One statement
 * @param schema - Schema the tables live in
 * @param steps - Statements that have not run, in run order
 * @returns One entry per constraint that could be probed
 */
export async function probeRowViolationsOn(
  query: Query,
  schema: string,
  steps: readonly ProbeStep[],
): Promise<readonly RowViolation[]> {
  const found = candidates(steps, schema);
  if (found.length === 0) return [];
  return readOnlyConnection(query, schema, tablesOf(found), () => run(query, schema, found));
}

/**
 * Stops apply before the first step when a pending constraint would reject stored rows.
 *
 * A count that did not finish does not stop apply.
 *
 * @param query - One statement
 * @param schema - Schema the tables live in
 * @param steps - Statements that have not run, in run order
 * @throws OkmError OKM1560 listing every failing constraint and its keys
 */
export async function refuseRowViolations(
  query: Query,
  schema: string,
  steps: readonly ProbeStep[],
): Promise<void> {
  const failing = (await probeRowViolationsOn(query, schema, steps)).filter((item) => item.failing);
  if (failing.length > 0) throw rowViolationError(failing, "apply");
}

function tablesOf(found: readonly Candidate[]): readonly string[] {
  return [
    ...new Set(
      found.flatMap((item) => [
        item.table,
        ...(item.body?.kind === "foreignKey" ? [item.body.parent] : []),
      ]),
    ),
  ];
}

async function run(
  query: Query,
  schema: string,
  found: readonly Candidate[],
): Promise<readonly RowViolation[]> {
  const hits: RowViolation[] = [];
  const retired = await retiredTables(query, schema);
  for (const item of found) {
    await query("savepoint okm_rows");
    try {
      const hit = await probeOne(query, schema, item);
      await query("release savepoint okm_rows");
      // Apply skips the constraint on a partition `retain` detached, so its rows stop nothing.
      if (hit !== undefined && !(hit.failing && retired.has(hit.table))) hits.push(hit);
    } catch (error) {
      await query("rollback to savepoint okm_rows");
      if (isTimeout(error)) {
        if (item.body !== undefined) hits.push(unknown(item, item.body));
        continue;
      }
      if (undefinedObject(error)) continue;
      throw error;
    }
  }
  return hits;
}

/** Partitions `retain` detached. None when the login cannot read `okm_meta`. */
async function retiredTables(query: Query, schema: string): Promise<ReadonlySet<string>> {
  await query("savepoint okm_retired");
  try {
    const found = await readUnattached(wireRun(query), [schema]);
    await query("release savepoint okm_retired");
    return new Set(found.map((child) => child.name));
  } catch {
    await query("rollback to savepoint okm_retired");
    return new Set();
  }
}

function unknown(item: Candidate, body: Body): RowViolation {
  return counted({
    step: item.step,
    code: body.kind === "check" ? "OKM1531" : "OKM1532",
    kind: body.kind === "check" ? "check" : "foreign key",
    table: item.table,
    name: item.name,
    ...(body.kind === "foreignKey" ? { parent: body.parent } : {}),
    count: { kind: "unknown" },
    keys: [],
    more: false,
  });
}

async function probeOne(
  query: Query,
  schema: string,
  item: Candidate,
): Promise<RowViolation | undefined> {
  const table = qualify(schema, item.table);
  if (!(await exists(query, table))) return undefined;
  const body = item.body ?? (await live(query, table, item.name, schema));
  if (body === undefined) return undefined;
  if (body.kind === "foreignKey" && !(await exists(query, qualify(schema, body.parent)))) {
    return undefined;
  }
  const base = {
    step: item.step,
    table: item.table,
    name: item.name,
  };
  if (body.kind === "foreignKey") {
    const failing = foreignKeyWhere(schema, body);
    const columns = body.columns.map((column) => `okm_c.${quoteIdent(column)}`);
    const count = await boundedCount(query, `${table} okm_c`, failing);
    const rows = await query(
      `select ${columns.map((column) => `${column}::text`).join(", ")}, count(*)::text
       from ${table} okm_c where ${failing}
       group by ${columns.join(", ")} order by ${columns.join(", ")} limit ${String(KEY_LIMIT + 1)}`,
    );
    return counted({
      ...base,
      code: "OKM1532",
      kind: "foreign key",
      parent: body.parent,
      count,
      keys: rows.slice(0, KEY_LIMIT).map((row) => ({
        text: keyText(body.columns, row),
        rows: Number(row[body.columns.length] ?? 0),
      })),
      more: rows.length > KEY_LIMIT,
    });
  }
  const failing = `not (${body.expression})`;
  const count = await boundedCount(query, `${table} okm_c`, failing);
  const key = await primaryKey(query, table);
  const rows =
    key.length === 0 || (count.kind === "exact" && count.n === 0)
      ? []
      : await keyRows(query, table, key, failing);
  return counted({
    ...base,
    ...(item.name === "okm_partition_bound" ? { fix: conversionRowsFix(body.expression) } : {}),
    code: "OKM1531",
    kind: "check",
    count,
    keys: rows.slice(0, KEY_LIMIT).map((row) => ({ text: keyText(key, row) })),
    more: rows.length > KEY_LIMIT,
  });
}

function counted(answer: Omit<RowViolation, "text" | "failing">): RowViolation {
  const partial = { ...answer, text: "", failing: false };
  return { ...partial, text: violationText(partial), failing: hasFailingRows(partial) };
}

async function keyRows(
  query: Query,
  table: string,
  key: readonly string[],
  failing: string,
): Promise<readonly (string | null)[][]> {
  // Qualified: a bare name in ORDER BY would sort by the text cast of the same name.
  const columns = key.map((column) => `okm_c.${quoteIdent(column)}`);
  return query(
    `select ${columns.map((column) => `${column}::text`).join(", ")}
     from ${table} okm_c where ${failing}
     order by ${columns.join(", ")} limit ${String(KEY_LIMIT + 1)}`,
  );
}

function foreignKeyWhere(schema: string, body: Extract<Body, { kind: "foreignKey" }>): string {
  const present = body.columns.map((column) => `okm_c.${quoteIdent(column)} is not null`);
  const same = body.columns.map(
    (column, index) =>
      `okm_p.${quoteIdent(body.parentColumns[index] ?? "")} = okm_c.${quoteIdent(column)}`,
  );
  return `${present.join(" and ")} and not exists (select 1 from ${qualify(schema, body.parent)} okm_p where ${same.join(" and ")})`;
}

async function boundedCount(query: Query, from: string, where: string): Promise<ProbeCount> {
  const rows = await query(
    `select count(*)::text from (select 1 from ${from} where ${where} limit ${String(PROBE_LIMIT + 1)}) okm_n`,
  );
  return parseCount(rows[0]?.[0] ?? null);
}

async function exists(query: Query, qualified: string): Promise<boolean> {
  const rows = await query("select to_regclass($1)::text", [qualified]);
  return rows[0]?.[0] != null;
}

async function primaryKey(query: Query, qualified: string): Promise<readonly string[]> {
  const rows = await query(
    `select a.attname::text
     from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
     where i.indrelid = to_regclass($1) and i.indisprimary
     order by array_position(i.indkey::int2[], a.attnum)`,
    [qualified],
  );
  return rows.flatMap((row) => (row[0] === null || row[0] === undefined ? [] : [row[0]]));
}

/** A constraint added `NOT VALID` by an earlier migration, read from the database. */
async function live(
  query: Query,
  qualified: string,
  name: string,
  schema: string,
): Promise<Body | undefined> {
  const rows = await query(
    "select pg_get_constraintdef(oid) from pg_constraint where conrelid = to_regclass($1) and conname = $2 and not convalidated",
    [qualified, name],
  );
  const definition = rows[0]?.[0];
  if (definition == null) return undefined;
  return parseBody(definition.replace(/\s+NOT VALID\s*$/i, ""), schema);
}

function keyText(columns: readonly string[], row: readonly (string | null)[]): string {
  const pairs = columns.map((column, index) => `${column}=${shown(row[index] ?? "")}`);
  return pairs.length === 1 ? (pairs[0] ?? "") : `(${pairs.join(", ")})`;
}

/** A value for a message: one line, at most 60 characters. */
function shown(value: string): string {
  const line = value.replace(/[\r\n\t]+/g, " ");
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function undefinedObject(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? String(error.code) : "";
  if (code.startsWith("42")) return true;
  return "cause" in error && undefinedObject(error.cause);
}

/**
 * Whether the constraint would reject a stored row.
 *
 * @param violation - One probe answer
 * @returns `true` for a count above zero or past the probe bound; `false` for zero and for a count that did not finish
 */
export function hasFailingRows(violation: RowViolation): boolean {
  return (
    violation.count.kind === "least" || (violation.count.kind === "exact" && violation.count.n > 0)
  );
}

/**
 * One sentence for a constraint: the count, then the keys.
 *
 * @param violation - One probe answer
 * @returns Text for a lock line, a question, or an error
 */
export function violationText(violation: RowViolation): string {
  const { count } = violation;
  const what =
    violation.kind === "foreign key"
      ? `point at no ${violation.parent ?? "parent"} row`
      : `fail check ${quoteIdent(violation.name)}`;
  if (count.kind === "unknown") {
    return `I could not count rows in ${violation.table} that ${what} in 2 s`;
  }
  const rows =
    count.kind === "exact" && count.n === 1
      ? `1 row in ${violation.table} ${what.replace(/^point\b/, "points").replace(/^fail\b/, "fails")}`
      : `${countPhrase(count)} rows in ${violation.table} ${what}`;
  if (violation.keys.length === 0) return rows;
  const keys = violation.keys
    .map((key) =>
      key.rows === undefined
        ? key.text
        : `${key.text} (${String(key.rows)} ${key.rows === 1 ? "row" : "rows"})`,
    )
    .join(", ");
  return `${rows}: ${keys}${violation.more ? ", and more keys not listed" : ""}`;
}

/**
 * OKM1560: constraints that stored rows would fail.
 *
 * @param found - Violations with rows, in step order
 * @param when - `generate` writes nothing; `apply` changes nothing
 * @returns The error, naming every constraint and key
 */
export function rowViolationError(
  found: readonly RowViolation[],
  when: "generate" | "apply",
): OkmError {
  const lines = found.map(
    (item) => `${item.kind} ${quoteIdent(item.name)} on ${item.table}: ${item.text}`,
  );
  const moving = found.find((item) => item.fix !== undefined)?.fix;
  const repairs = found.filter((item) => item.fix === undefined);
  const codes = [...new Set(repairs.map((item) => item.code))];
  const ack = codes.map((code) => `--ack ${code}="<reason>"`).join(" ");
  const tail = when === "apply" ? "Nothing was changed." : "Nothing was written.";
  const repair =
    when === "apply"
      ? "Repair or delete the rows named above, then run okm migrate apply again."
      : `Repair or delete the rows named above, then run okm generate again. If you will clean them before apply, pass ${ack}, with the reason in place of <reason>.`;
  return new OkmError(
    "OKM1560",
    `Stored rows would fail ${found.length === 1 ? "this constraint" : "these constraints"}.\n${lines.join("\n")}\n${tail}`,
    {
      fix: {
        summary:
          moving === undefined
            ? repair
            : [moving, ...(repairs.length === 0 ? [] : [repair])].join(" "),
      },
    },
  );
}
