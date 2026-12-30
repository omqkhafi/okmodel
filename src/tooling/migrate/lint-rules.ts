/**
 * Lint rules for one plan step or one catalog column.
 *
 * A rule reads the statement and the catalogs. It does not connect.
 */

import { isDomain } from "../../contracts/catalog/enum.js";
import type {
  TableObject,
  Catalog,
  ColumnObject,
  ConstraintObject,
  PolicyObject,
  TypeObject,
} from "../../contracts/catalog/types.js";
import { checkRejectsNull, defaultViolatesCheck } from "./check-value.js";
import { escapeRegExp } from "./escape-regexp.js";
import { overlapFinder } from "./exclusion-probe.js";
import { postgresProbeParses } from "./pg-probe.js";
import type { PlanStep, StepKind } from "./plan.js";
import { volatileDefault } from "./safe.js";
import { statementOutsideTransaction } from "./runner.js";
import { sqlStatements, transactionControl } from "./sql-lex.js";
import { dropsColumn } from "../../dialects/ddl.js";
import { policyCreatePlan } from "../../dialects/pg/ddl.js";
import {
  foldSqlWords,
  literalEnd,
  decodeUnicodeNames,
  qualifiedNameAt,
  readAlterTableHead,
  relationAt,
  UNREADABLE_ALTER_TABLE,
} from "../../dialects/sql-scan.js";
import { partitionForeignKeyNames } from "../../dialects/pg/partition-sql.js";
import { typeChangeKeepsStorage } from "../../dialects/pg/type-change.js";
import { canonicalTypeName } from "../../dialects/type-name.js";

/** Destructive, compatibility, data, locking, or a schema type preference. */
export type LintCategory =
  | "destructive"
  | "backward-incompatible"
  | "data-dependent"
  | "locking"
  | "type-preference";

/** An error blocks plan, check, and apply. A warning is printed and does not. */
export type LintSeverity = "error" | "warning";

/** What a step rule can see. Catalogs are the plan's before and after. */
type StepInput = {
  readonly step: PlanStep;
  readonly before: Catalog;
  readonly after: Catalog;
  readonly existingTables: ReadonlySet<string>;
  /** Steps before this one. A safe `SET NOT NULL` is recognised from them. */
  readonly earlier: readonly PlanStep[];
  /** Steps after this one. A unique index built for a constraint is recognised from them. */
  readonly later: readonly PlanStep[];
};

/** One step rule. `check` returns a reason for each hit, or nothing. */
type StepRule = {
  readonly code: string;
  readonly category: Exclude<LintCategory, "type-preference">;
  readonly severity: LintSeverity;
  /** One line for the codes table. */
  readonly doc: string;
  readonly check: (input: StepInput) => readonly string[];
  /**
   * True when the rule would fire but the planner's own statement is exempt.
   *
   * A finding is not reported, yet an `-- okm-allow` of this code still
   * matches, so a file generated before the exemption stays valid.
   */
  readonly waived?: (input: StepInput) => boolean;
};

/** One schema rule. `okm check` runs these on the author catalog. */
type ColumnRule = {
  readonly code: string;
  readonly category: "type-preference";
  readonly severity: "warning";
  /** One line for the codes table. */
  readonly doc: string;
  readonly check: (column: ColumnObject) => string | undefined;
};

const INTEGER_WIDTH: Readonly<Record<string, number>> = {
  smallint: 2,
  integer: 4,
  bigint: 8,
};

const FLOAT_WIDTH: Readonly<Record<string, number>> = {
  real: 4,
  "double precision": 8,
};

/**
 * Step rules, lowest free code in each category.
 *
 * OKM1534 to OKM1537 are errors when the statement is not the safe form.
 * OKM1538 stays a warning, and only when the type change rewrites the table.
 */
export const STEP_RULES: readonly StepRule[] = [
  rule("OKM1511", "destructive", "error", "Dropping a table destroys its rows.", (input) =>
    hit(matches(input.step, "drop-table", /^drop table\b/), "drops a table"),
  ),
  rule(
    "OKM1512",
    "destructive",
    "error",
    "Dropping a column destroys its values.",
    (input) => (generatedComesBack(input) ? [] : dropsAColumn(input)),
    generatedComesBack,
  ),
  rule(
    "OKM1513",
    "destructive",
    "error",
    "Dropping an enum can break columns that use it.",
    (input) => hit(droppedType(input) === "enum", "drops an enum"),
  ),
  rule(
    "OKM1514",
    "destructive",
    "error",
    "Dropping a domain can break columns that use it.",
    (input) => hit(droppedType(input) === "domain", "drops a domain"),
  ),
  rule("OKM1515", "destructive", "error", "Dropping a function can break its callers.", (input) =>
    hit(matches(input.step, "drop-function", /^drop function\b/), "drops a function"),
  ),
  rule(
    "OKM1516",
    "destructive",
    "error",
    "Dropping a view can break queries that read it.",
    (input) => hit(matches(input.step, "drop-view", /^drop view\b/), "drops a view"),
  ),
  rule(
    "OKM1517",
    "destructive",
    "error",
    "Dropping an extension removes it even when the catalog has no dependent.",
    (input) =>
      hit(matches(input.step, "drop-extension", /^drop extension\b/), "drops an extension"),
  ),
  rule(
    "OKM1518",
    "destructive",
    "error",
    "Dropping a materialized view destroys the rows it stores.",
    (input) =>
      hit(
        matches(input.step, "drop-matview", /^drop materialized view\b/),
        "drops a materialized view",
      ),
  ),
  rule(
    "OKM1519",
    "backward-incompatible",
    "error",
    "Renaming a column breaks queries that still use the old name.",
    (input) =>
      hit(
        matches(input.step, "rename-column", (text) => alterMatches(text, /^rename column\b/)),
        "renames a column",
      ),
  ),
  rule(
    "OKM1523",
    "backward-incompatible",
    "error",
    "Renaming a table breaks queries that still use the old name.",
    (input) => hit(renamesTable(input.step) && !conversionRename(input), "renames a table"),
    conversionRename,
  ),
  rule(
    "OKM1524",
    "backward-incompatible",
    "error",
    "Changing a column type can break readers and writers.",
    (input) => typeChange(input, "incompatible"),
  ),
  rule(
    "OKM1525",
    "backward-incompatible",
    "error",
    "Adding NOT NULL without a default fails when the table already has rows.",
    (input) => hit(requiredColumn(input), "adds NOT NULL without a default"),
  ),
  rule(
    "OKM1526",
    "backward-incompatible",
    "error",
    "Removing a default breaks writers that omit the column.",
    (input) =>
      hit(
        matches(input.step, "drop-default", (text) => alterColumnAction(text, /^drop default\b/)) &&
          !setsDefaultAgain(normalizedSql(input.step.sql)),
        "removes a default",
      ),
  ),
  rule(
    "OKM1527",
    "backward-incompatible",
    "error",
    "Shortening a character length rejects values that used to fit.",
    (input) => typeChange(input, "shrink"),
  ),
  rule(
    "OKM1528",
    "data-dependent",
    "error",
    "A new unique or primary key on an existing table fails when rows collide.",
    (input) =>
      hit(
        uniqueConstraint(input),
        overlapFinder(input.step.sql) === undefined
          ? "builds a unique or primary key"
          : "adds a primary key without overlaps, which blocks writes while it builds and fails when rows overlap",
      ),
  ),
  rule(
    "OKM1529",
    "data-dependent",
    "error",
    "A new unique index on an existing table fails when rows collide.",
    (input) => hit(uniqueIndex(input), "creates a unique index"),
  ),
  rule(
    "OKM1531",
    "data-dependent",
    "error",
    "A check that validates existing rows fails when a row does not pass.",
    (input) =>
      hit(
        validatingCheck(input),
        validatesUnvalidatedNotNull(input)
          ? "validates a NOT NULL constraint"
          : "validates a check",
      ),
  ),
  rule(
    "OKM1532",
    "data-dependent",
    "error",
    "A foreign key that validates existing rows fails when a row has no target.",
    (input) =>
      hit(
        validatingForeignKey(input),
        alterMatches(normalizedSql(input.step.sql), /^validate constraint\b/)
          ? "validates a foreign key that was added NOT VALID, and a stored row with no target still fails it"
          : "validates a foreign key",
      ),
    ownColumnForeignKeyValidate,
  ),
  rule(
    "OKM1533",
    "data-dependent",
    "error",
    "Narrowing an integer, float, or numeric type rejects values outside the new range.",
    (input) => typeChange(input, "narrow"),
  ),
  rule(
    "OKM1534",
    "locking",
    "error",
    "Creating an index on an existing table without CONCURRENTLY locks writes.",
    (input) => hit(blockingIndex(input), "creates an index without CONCURRENTLY"),
  ),
  rule(
    "OKM1535",
    "locking",
    "error",
    "Adding a check without NOT VALID locks the table while it scans.",
    (input) => hit(checkWithoutNotValid(input), "adds a check without NOT VALID"),
  ),
  rule(
    "OKM1536",
    "locking",
    "error",
    "Adding a foreign key without NOT VALID locks the table while it scans.",
    (input) => hit(foreignKeyWithoutNotValid(input), "adds a foreign key without NOT VALID"),
  ),
  rule(
    "OKM1537",
    "locking",
    "error",
    "SET NOT NULL locks the table while it scans for nulls.",
    (input) => hit(unsafeSetNotNull(input), "sets NOT NULL"),
  ),
  rule(
    "OKM1538",
    "locking",
    "warning",
    "A type change that rewrites the table locks it for the rewrite.",
    (input) => typeChange(input, "rewrite"),
  ),
  rule(
    "OKM1542",
    "data-dependent",
    "error",
    "A data statement outside backfill(), or DO or CALL, is not a migration step.",
    (input) => dataStatement(input.step),
  ),
  rule(
    "OKM1550",
    "destructive",
    "error",
    "Disabling row-level security, dropping a policy, creating or altering one that is not the emitted tenant predicate, granting BYPASSRLS, or changing the owner of a tenant table removes the rlsTenancy backstop.",
    (input) => (leavesWithTable(input) || policyComesBack(input) ? [] : weakensRls(input)),
    (input) => leavesWithTable(input) || policyComesBack(input),
  ),
  rule(
    "OKM1551",
    "destructive",
    "error",
    "Transaction control inside a step commits or leaves the migration transaction.",
    (input) => {
      const word = transactionControl(input.step.sql);
      return word === undefined ? [] : [`contains ${word}`];
    },
  ),
  rule(
    "OKM1557",
    "locking",
    "error",
    "A committed step with no built-in probe and no declared probe cannot be resumed.",
    (input) =>
      hit(
        needsDeclaredProbe(input.step) && input.step.probe === undefined,
        "committed step has no probe",
      ),
  ),
  rule(
    "OKM1558",
    "locking",
    "error",
    "A probe must be one read-only SELECT on a committed step.",
    (input) => probeFindings(input.step),
  ),
];

/**
 * Type preferences. Warnings, read from the schema catalog by `okm check`.
 */
export const COLUMN_RULES: readonly ColumnRule[] = [
  {
    code: "OKM1539",
    category: "type-preference",
    severity: "warning",
    doc: "timestamp without time zone depends on the session time zone; use timestamptz.",
    check: (column) =>
      /^timestamp(?:\(\d+\))? without time zone$/.test(canonical(column.definition.dataType))
        ? "is timestamp without time zone"
        : undefined,
  },
  {
    code: "OKM1540",
    category: "type-preference",
    severity: "warning",
    doc: "varchar(n) can be text; a length check belongs in the application.",
    check: (column) =>
      /^character varying\(\d+\)$/.test(canonical(column.definition.dataType))
        ? "is varchar(n)"
        : undefined,
  },
  {
    code: "OKM1543",
    category: "type-preference",
    severity: "warning",
    doc: "serial and nextval defaults should be identity generated always.",
    check: (column) => (isSerial(column) ? "uses serial or nextval" : undefined),
  },
  {
    code: "OKM1544",
    category: "type-preference",
    severity: "warning",
    doc: "json should be jsonb, which is available on every supported Postgres.",
    check: (column) => (canonical(column.definition.dataType) === "json" ? "is json" : undefined),
  },
  {
    code: "OKM1545",
    category: "type-preference",
    severity: "warning",
    doc: "An identity that is not generated always differs from the repo default.",
    check: (column) =>
      column.definition.identity?.always === false ? "is generated by default" : undefined,
  },
];

function rule(
  code: string,
  category: StepRule["category"],
  severity: LintSeverity,
  doc: string,
  check: (input: StepInput) => readonly string[],
  waived?: (input: StepInput) => boolean,
): StepRule {
  return { code, category, severity, doc, check, ...(waived !== undefined ? { waived } : {}) };
}

function hit(matched: boolean, reason: string): readonly string[] {
  return matched ? [reason] : [];
}

/**
 * A committed step that the built-in probe cannot read.
 *
 * A backfill keeps its own checkpoint. A transactional step rolls back with
 * its history row. `statementOutsideTransaction` matches apply: a statement
 * Postgres cannot run inside a transaction is committed even when the header
 * still says it can share one.
 *
 * @param step - One plan step, or one statement of a step
 * @returns `true` when the step needs a `-- probe:` line
 */
function needsDeclaredProbe(step: PlanStep): boolean {
  if (step.action === "backfill" || step.backfill !== undefined) return false;
  const committed = !step.transactional || statementOutsideTransaction(step.sql);
  if (!committed) return false;
  return !postgresProbeParses(step.kind ?? "raw-sql", step.sql);
}

/**
 * Problems in a declared probe.
 *
 * An empty probe, a probe that is not one read-only `SELECT`, and a probe
 * on a step that never leaves the migration transaction are each a reason.
 *
 * @param step - One plan step
 * @returns One reason per problem
 */
function probeFindings(step: PlanStep): readonly string[] {
  if (step.probe === undefined) return [];
  const reasons: string[] = [];
  if (step.action === "backfill" || step.backfill !== undefined) {
    reasons.push("probe is on a backfill step");
  } else if (step.transactional && !statementOutsideTransaction(step.sql)) {
    reasons.push("probe is on a transactional step");
  }
  reasons.push(...probeTextProblems(step.probe));
  return reasons;
}

/** A statement that drops a default and sets one again, as the enum swap does, removes nothing. */

const WRITE_WORD = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "into",
  "truncate",
  "copy",
  "call",
]);

function probeTextProblems(probe: string): readonly string[] {
  if (probe.trim().length === 0) return ["probe is empty"];
  const statements = sqlStatements(probe);
  if (statements.length !== 1) return ["probe has more than one statement"];
  const statement = statements[0] ?? "";
  if (!isReadOnlySelect(statement)) return ["probe is not one read-only select"];
  return [];
}

function isReadOnlySelect(sql: string): boolean {
  if (!/^(?:select|with)\b/i.test(sql.trim())) return false;
  const words = sqlWords(sql);
  if (words.length === 0) return false;
  const head = words[0];
  if (head !== "select" && head !== "with") return false;
  if (head === "with" && !words.includes("select")) return false;
  for (const word of words) {
    if (WRITE_WORD.has(word)) return false;
  }
  return !locksRows(words);
}

function locksRows(words: readonly string[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] !== "for") continue;
    const next = words[index + 1];
    if (next === "update" || next === "share") return true;
    if (next === "no" && words[index + 2] === "key" && words[index + 3] === "update") return true;
    if (next === "key" && words[index + 2] === "share") return true;
  }
  return false;
}

function sqlWords(sql: string): readonly string[] {
  const words: string[] = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "-" && sql[index + 1] === "-") {
      const end = sql.indexOf("\n", index);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (char === "'") {
      index = skipQuote(sql, index, "'");
      continue;
    }
    if (char === '"') {
      index = skipQuote(sql, index, '"');
      continue;
    }
    const dollar = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index));
    if (dollar !== null) {
      const tag = dollar[0];
      const close = sql.indexOf(tag, index + tag.length);
      index = close === -1 ? sql.length : close + tag.length;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][\w$]*/.exec(sql.slice(index));
      if (match !== null) {
        words.push(match[0].toLowerCase());
        index += match[0].length;
        continue;
      }
    }
    index += 1;
  }
  return words;
}

function skipQuote(sql: string, index: number, quote: "'" | '"'): number {
  let cursor = index + 1;
  while (cursor < sql.length) {
    if (sql[cursor] === quote) {
      if (sql[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return sql.length;
}

/**
 * Collapses whitespace and folds unquoted words.
 *
 * Leading `--` lines are notes and are dropped first. The fold is
 * {@link foldSqlWords}: a dollar tag, a string, an `E''` body, a quoted
 * identifier, and a comment keep their case. Rules that only look for
 * keywords use {@link keywordSql}, whose literal bodies are masked.
 *
 * @param sql - One statement
 * @returns The comparison form
 */
export function normalizedSql(sql: string): string {
  return cachedSql(sql, false);
}

/**
 * {@link normalizedSql} with each literal body and quoted identifier masked.
 *
 * A `delete` inside a string, a quoted name, or a dollar string is not a
 * keyword. A rule that needs the literal's own text reads {@link normalizedSql}.
 *
 * @param sql - One statement
 * @returns The keyword form
 */
function keywordSql(sql: string): string {
  return cachedSql(sql, true);
}

function cachedSql(sql: string, mask: boolean): string {
  const cache = mask ? keywords : normalized;
  const cached = cache.get(sql);
  if (cached !== undefined) return cached;
  // A leading `--` line is a note for the reader, not part of the statement.
  const stripped = sql.replace(/^(?:\s*--[^\n]*(?:\n|$))+/, "");
  const out = foldSqlWords(decodeUnicodeNames(stripped), mask ? { mask: true } : undefined)
    .trim()
    .replace(/\s+/g, " ");
  // A rule reads the same earlier steps again for every later step.
  if (cache.size >= NORMALIZED_LIMIT) cache.clear();
  cache.set(sql, out);
  return out;
}

const NORMALIZED_LIMIT = 8192;
const normalized = new Map<string, string>();
const keywords = new Map<string, string>();

/**
 * A `drop policy` on a table a later step drops. No row is left for the policy to guard, and
 * OKM1511 already asks about the table.
 */
function leavesWithTable(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const header = /^drop policy\s+(?:if exists\s+)?/.exec(text);
  const policy = header === null ? undefined : qualifiedNameAt(text, header[0].length);
  const on = policy === undefined ? null : /^\s*on\s+/.exec(text.slice(policy.end));
  if (policy === undefined || on === null) return false;
  const table = relationAt(text, policy.end + on[0].length)?.text;
  return input.later.some((later) => {
    const next = normalizedSql(later.sql);
    const drop = /^drop table\s+(?:if exists\s+)?/.exec(next);
    return drop !== null && relationAt(next, drop[0].length)?.text === table;
  });
}

function dropsAColumn(input: StepInput): readonly string[] {
  return hit(
    dropsColumn(input.step.sql, input.step.kind) || input.step.kind === "drop-column",
    "drops a column",
  );
}

/**
 * Whether a step drops or creates a policy that is away for one transaction and comes back the
 * same: the same command, kind, roles, and predicate, in the catalog and in the statement.
 */
function policyComesBack(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const creates = /^create policy\b/.test(text);
  if (!creates && !/^drop policy\b/.test(text)) return false;
  const statement = policyNamed(text);
  if (statement === undefined) return false;
  const { name, table } = statement;
  const was = samePolicy(input.before, table, name);
  const next = samePolicy(input.after, table, name);
  if (was === undefined || next === undefined || was.text !== next.text) return false;
  // The create has to be the one that writes the stored policy, not a hand-edited one.
  const writes = (sql: string): boolean => {
    const written = normalizedSql(sql);
    const relation = policyNamed(written)?.relation;
    if (relation === undefined) return false;
    const schema = relation.slice(0, relation.lastIndexOf(".")).replaceAll('"', "");
    return policyCreatePlan(next.policy, schema || "public").some(
      (step) => normalizedSql(step.sql) === written,
    );
  };
  if (creates && !writes(input.step.sql)) return false;
  const others = creates ? input.earlier.toReversed() : input.later;
  for (const other of others) {
    if (!sharesTransaction(other)) return false;
    const sql = normalizedSql(other.sql);
    if (!(creates ? /^drop policy\b/ : /^create policy\b/).test(sql)) continue;
    const named = policyNamed(sql);
    if (named?.name === name && named.table === table) return creates || writes(other.sql);
  }
  return false;
}

/** The policy a `create policy` or `drop policy` names, and its table. */
function policyNamed(
  text: string,
): { readonly name: string; readonly table: string; readonly relation: string } | undefined {
  const header = /^(?:create|drop) policy\s+(?:if exists\s+)?/.exec(text);
  const policy = header === null ? undefined : qualifiedNameAt(text, header[0].length);
  const on = policy === undefined ? null : /^\s*on\s+/.exec(text.slice(policy.end));
  if (policy === undefined || on === null) return undefined;
  const relation = relationAt(text, policy.end + on[0].length)?.text;
  const table = lastName(relation);
  const name = lastName(policy.text);
  if (relation === undefined || table === undefined || name === undefined) return undefined;
  return { name, table, relation };
}

/** One policy of a catalog, when exactly one has the name, with what decides the rows it passes. */
function samePolicy(
  catalog: Catalog,
  table: string,
  name: string,
): { readonly policy: PolicyObject; readonly text: string } | undefined {
  const found = catalog.objects.filter(
    (object): object is PolicyObject =>
      object.kind === "policy" &&
      object.identity.parent.name === table &&
      object.identity.name === name,
  );
  const [policy] = found;
  if (found.length !== 1 || policy === undefined) return undefined;
  const { command, restrictive, checkOnly, roles, expression, check } = policy.definition;
  return {
    policy,
    text: JSON.stringify([command, restrictive === true, checkOnly, roles, expression, check]),
  };
}

/** Whether apply runs a step in the same transaction as the step beside it. */
function sharesTransaction(step: PlanStep): boolean {
  return (
    step.transactional && step.backfill === undefined && !statementOutsideTransaction(step.sql)
  );
}

/**
 * Whether a step drops a stored generated column that a later step of the same transaction adds
 * again. The server computes its values from the row, so none is lost.
 */
function generatedComesBack(input: StepInput): boolean {
  const column = droppedColumn(input.step.sql);
  if (column === undefined) return false;
  const generated = (catalog: Catalog): boolean =>
    catalog.objects.some(
      (object) =>
        object.kind === "column" &&
        object.identity.parent.name === column.table &&
        object.identity.name === column.name &&
        object.definition.generated?.stored === true,
    );
  if (!generated(input.before) || !generated(input.after)) return false;
  for (const later of input.later) {
    if (!sharesTransaction(later)) return false;
    const added = addColumn(normalizedSql(later.sql));
    if (added === undefined || lastName(added.table) !== column.table) continue;
    if (lastName(added.column) === column.name) {
      return /^.*\bgenerated always as \(.*\) stored\b/.test(added.tail);
    }
  }
  return false;
}

function droppedColumn(sql: string): { readonly table: string; readonly name: string } | undefined {
  const found = /^alter table\s+(.+?)\s+drop column\s+("(?:[^"]|"")+"|[\w$]+)\s*;?$/.exec(
    normalizedSql(sql),
  );
  const table = lastName(found?.[1]);
  const name = lastName(found?.[2]);
  return table === undefined || name === undefined ? undefined : { table, name };
}

function weakensRls(input: StepInput): readonly string[] {
  const text = normalizedSql(input.step.sql);
  const words = keywordSql(input.step.sql);
  if (/\bdisable row level security\b/.test(words)) return ["disables row level security"];
  if (/\bno force row level security\b/.test(words)) return ["stops forcing row level security"];
  if (/^drop policy\b/.test(words)) return ["drops a policy"];
  const drifted = policyDrift(input, text);
  if (drifted !== undefined) return [drifted];
  if (/^(?:alter|create) (?:role|user)\b/.test(words) && /(?<!no)bypassrls\b/.test(words)) {
    return ["grants BYPASSRLS"];
  }
  if (changesTenantOwner(input, text)) return ["changes the owner of a tenant table"];
  return [];
}

/**
 * A create or alter policy on a tenant table that is not the emitted predicate.
 *
 * `USING (true)` and `WITH CHECK (true)` keep their own reasons. Any other
 * expression or an extra policy name is the same rule. A restrictive policy
 * under its own name passes, because it can only narrow what the tenant policy
 * allows. A `create` says `AS RESTRICTIVE`, an `alter` is read from the stored catalog.
 * A known policy may omit `WITH CHECK`. An alter that does not touch the
 * expression is left alone.
 */
function policyDrift(input: StepInput, text: string): string | undefined {
  const target = policyTarget(text);
  if (target === undefined) return undefined;
  const { kind, name, table } = target;
  if (!hasPolicy(input.before, table) && !hasPolicy(input.after, table)) return undefined;
  const using = clause(text, "using");
  const check = clause(text, "with check");
  if (isTrue(using) || isTrue(check)) {
    return kind === "alter"
      ? "widens a policy to match every row"
      : "creates a policy that matches every row";
  }
  if (kind === "alter" && using === undefined && check === undefined) return undefined;
  const tenant = policyExpression(input, table, `${table}_tenant`);
  const unscoped = policyExpression(input, table, `${table}_unscoped_select`);
  const emitted =
    !/\bas restrictive\b/.test(text) &&
    (matchesEmitted(name, `${table}_tenant`, using, check, tenant) ||
      matchesEmitted(name, `${table}_unscoped_select`, using, check, unscoped));
  if (emitted) return undefined;
  if (tenant === undefined) return undefined;
  if (
    name !== `${table}_tenant` &&
    name !== `${table}_unscoped_select` &&
    (kind === "create" ? /\bas restrictive\b/.test(text) : storedRestrictive(input, table, name))
  ) {
    return undefined;
  }
  return kind === "alter"
    ? "widens a policy away from the tenant predicate"
    : "creates a policy that is not the tenant predicate";
}

/** The policy and table a `create policy` or `alter policy` names, and the text after them. */
function policyTarget(text: string):
  | {
      readonly kind: "create" | "alter";
      readonly name: string;
      readonly table: string;
      readonly rest: string;
    }
  | undefined {
  const header = /^(create|alter) policy\s+/.exec(text);
  const policy = header === null ? undefined : qualifiedNameAt(text, header[0].length);
  const on = policy === undefined ? null : /^\s*on\s+/.exec(text.slice(policy.end));
  if (header === null || policy === undefined || on === null) return undefined;
  const relation = relationAt(text, policy.end + on[0].length);
  const table = lastName(relation?.text);
  if (relation === undefined || table === undefined) return undefined;
  return {
    kind: header[1] === "create" ? "create" : "alter",
    name: lastName(policy.text) ?? "",
    table,
    rest: text.slice(relation.end).trim(),
  };
}

/**
 * Whether the policy an `alter policy` names is restrictive in the stored catalog.
 *
 * PostgreSQL has no `ALTER POLICY ... AS`, so the stored kind is still the kind after the
 * statement. An earlier step that gives the name to another policy or table ends that.
 */
function storedRestrictive(input: StepInput, table: string, name: string): boolean {
  const stored = input.before.objects.filter(
    (object): object is PolicyObject =>
      object.kind === "policy" &&
      object.identity.parent.name === table &&
      object.identity.name === name,
  );
  // The rule compares table names without a schema, so every match has to be restrictive.
  if (stored.length === 0 || stored.some((policy) => policy.definition.restrictive !== true)) {
    return false;
  }
  return !input.earlier.some((step) => {
    if (lastName(tableRename(step)?.to) === table) return true;
    const target = policyTarget(normalizedSql(step.sql));
    if (target === undefined || target.table !== table) return false;
    if (target.kind === "create") return target.name === name;
    const rename = /^rename to\s+/.exec(target.rest);
    return (
      rename !== null && lastName(qualifiedNameAt(target.rest, rename[0].length)?.text) === name
    );
  });
}

function matchesEmitted(
  name: string,
  expectedName: string,
  using: string | undefined,
  check: string | undefined,
  expression: string | undefined,
): boolean {
  if (name !== expectedName || expression === undefined || using === undefined) return false;
  if (!sameExpression(using, expression)) return false;
  return check === undefined || sameExpression(check, expression);
}

function sameExpression(found: string, expected: string): boolean {
  return found === expected || bare(found) === bare(expected);
}

/** The expression with every pair of parentheses that encloses all of it removed. */
function bare(expression: string): string {
  let current = expression.trim();
  for (;;) {
    const next = unwrap(current);
    if (next === current) return current;
    current = next;
  }
}

function unwrap(expression: string): string {
  const body = expression.trim();
  if (!body.startsWith("(") || !body.endsWith(")")) return body;
  let depth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index === body.length - 1 ? body.slice(1, -1).trim() : body;
    }
  }
  return body;
}

function isTrue(expression: string | undefined): boolean {
  return expression !== undefined && expression.replaceAll(" ", "") === "(true)";
}

function clause(text: string, keyword: "using" | "with check"): string | undefined {
  const needle = keyword === "using" ? /\busing\s*\(/g : /\bwith check\s*\(/g;
  const found = needle.exec(text);
  if (found === null) return undefined;
  return parenthesized(text, found.index + found[0].length - 1);
}

function parenthesized(text: string, open: number): string | undefined {
  let depth = 0;
  let quoted = false;
  let single = false;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (single) {
      if (char === "'" && text[index + 1] === "'") {
        index += 1;
        continue;
      }
      if (char === "'") single = false;
      continue;
    }
    if (quoted) {
      if (char === '"') quoted = false;
      continue;
    }
    if (char === "'") {
      single = true;
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(open, index + 1);
    }
  }
  return undefined;
}

function policyExpression(input: StepInput, table: string, name: string): string | undefined {
  const expression =
    expressionOf(input.after, table, name) ?? expressionOf(input.before, table, name);
  return expression === undefined ? undefined : normalizedSql(expression);
}

function expressionOf(source: Catalog, table: string, name: string): string | undefined {
  for (const object of source.objects) {
    if (object.kind !== "policy") continue;
    if (object.identity.parent.name !== table || object.identity.name !== name) continue;
    return object.definition.expression;
  }
  return undefined;
}

function changesTenantOwner(input: StepInput, text: string): boolean {
  const head = alterHead(text);
  if (head === undefined || !/^owner to\b/.test(head.rest)) return false;
  const table = lastName(head.name);
  if (table === undefined) return false;
  return hasPolicy(input.before, table) || hasPolicy(input.after, table);
}

function hasPolicy(source: Catalog, table: string): boolean {
  return source.objects.some(
    (object) => object.kind === "policy" && object.identity.parent.name === table,
  );
}

function dataStatement(step: PlanStep): readonly string[] {
  const text = keywordSql(step.sql);
  if (/^(?:do|call)\b/.test(text)) return ["the body is not analysed"];
  if (step.backfill !== undefined) return [];
  if (/^(?:insert|update|delete|merge|truncate)\b/.test(text)) {
    return ["changes rows outside backfill()"];
  }
  if (/^with\b/.test(text) && /\b(?:insert|update|delete|merge)\b/.test(text)) {
    return ["changes rows outside backfill()"];
  }
  return [];
}

function matches(
  step: PlanStep,
  kind: StepKind,
  pattern: RegExp | ((text: string) => boolean),
): boolean {
  const text = normalizedSql(step.sql);
  return (typeof pattern === "function" ? pattern(text) : pattern.test(text)) || step.kind === kind;
}

function renamesTable(step: PlanStep): boolean {
  const text = normalizedSql(step.sql);
  if (alterMatches(text, /^rename to\b/)) return true;
  return step.kind === "rename-table" && !alterMatches(text, /^rename (column|constraint)\b/);
}

/**
 * One of the two renames that end a partition conversion.
 *
 * The plain table becomes the first child and the new parent takes its name, in
 * adjacent steps of one transaction, after an attach. Every reader keeps the name.
 */
function conversionRename(input: StepInput): boolean {
  const before = input.earlier.at(-1);
  const after = input.later[0];
  const pairs = [
    [input.step, after],
    [before, input.step],
  ] as const;
  return pairs.some(([first, second]) => {
    if (first?.transactional !== true || second?.transactional !== true) return false;
    const away = tableRename(first);
    const back = tableRename(second);
    if (away === undefined || back === undefined) return false;
    if (lastName(back.to) !== lastName(away.from)) return false;
    return input.earlier.some((step) => {
      const head = alterHead(normalizedSql(step.sql));
      if (head === undefined || !sameTable(head.name, back.from)) return false;
      const attach = /^attach partition\s+/.exec(head.rest);
      if (attach === null) return false;
      return sameTable(qualifiedNameAt(head.rest, attach[0].length)?.text, away.from);
    });
  });
}

function tableRename(step: PlanStep): { readonly from: string; readonly to: string } | undefined {
  const head = alterHead(normalizedSql(step.sql));
  const at = head === undefined ? null : /^rename to\s+/.exec(head.rest);
  if (head === undefined || at === null) return undefined;
  const to = qualifiedNameAt(head.rest, at[0].length);
  return to === undefined ? undefined : { from: head.name, to: to.text };
}

function droppedType(input: StepInput): "enum" | "domain" | undefined {
  const text = normalizedSql(input.step.sql);
  const dropping = /^drop type\b/.test(text);
  if (!dropping && input.step.kind !== "drop-enum" && input.step.kind !== "drop-domain") {
    return undefined;
  }
  if (input.step.kind === "drop-domain") return "domain";
  if (input.step.kind === "drop-enum") return "enum";
  const name = lastName(nameAfter(text, /^drop type\s+(?:if\s+exists\s+)?/)?.name);
  const found = input.before.objects.find(
    (object): object is TypeObject => object.kind === "type" && object.identity.name === name,
  );
  if (found !== undefined && isDomain(found.definition)) return "domain";
  return "enum";
}

function requiredColumn(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const adding = alterMatches(text, /^add column\b/) || input.step.kind === "add-column-required";
  if (!adding) return false;
  if (input.step.kind === "add-column") return false;
  if (!tableExists(input)) return false;
  if (input.step.kind === "add-column-required") return true;
  const added = addColumn(text);
  if (added === undefined) return false;
  const tail = foldSqlWords(added.tail, { mask: true });
  return /\bnot null\b/.test(tail) && !/\bdefault\b/.test(tail) && !/\bgenerated\b/.test(tail);
}

function uniqueConstraint(input: StepInput): boolean {
  if (!tableExists(input)) return false;
  const text = normalizedSql(input.step.sql);
  const words = keywordSql(input.step.sql);
  if (/\busing index\b/.test(words)) return false;
  if (alterMatches(text, /^add constraint\b/) && /\b(unique|primary key)\b/.test(words)) {
    return !coveredByExistingKey(input);
  }
  if (!/^create unique index\b/.test(words)) return false;
  const name = createdIndexName(text);
  if (name === undefined) return false;
  if (!input.later.some((step) => usesIndex(normalizedSql(step.sql), name))) return false;
  return !coveredByExistingKey(input);
}

/**
 * Whether the new key holds every column of a primary key or `unique` the table has.
 *
 * Rows that collide on the new key would collide on that one, so none do. A new
 * key that is `nulls not distinct` is not covered: two NULLs collide in it and
 * not in the old one.
 */
function coveredByExistingKey(input: StepInput): boolean {
  const table = statementTable(input.step);
  const columns = newKeyColumns(input.step.sql);
  if (table === undefined || columns === undefined) return false;
  return input.before.objects.some(
    (object) =>
      object.kind === "constraint" &&
      object.identity.parent.name === table &&
      (object.definition.constraintKind === "unique" ||
        object.definition.constraintKind === "primaryKey") &&
      object.definition.columns.length > 0 &&
      object.definition.columns.every((column) => columns.includes(column)) &&
      stillHolds(input, table, object),
  );
}

/**
 * The plain columns of the one key a statement builds.
 *
 * `undefined` when it is `nulls not distinct`, builds two keys, or lists
 * anything but column names, such as an expression or a collation.
 */
function newKeyColumns(sql: string): readonly string[] | undefined {
  const words = keywordSql(sql);
  if (/\bnulls not distinct\b/.test(words)) return undefined;
  if ((words.match(/\b(?:unique|primary key)\b/g)?.length ?? 0) !== 1) return undefined;
  const text = normalizedSql(sql);
  const opening = /^create unique index\b/.test(words)
    ? /\son\s+(?:only\s+)?(?:"(?:[^"]|"")*"|[\w$]+)(?:\.(?:"(?:[^"]|"")*"|[\w$]+))?\s*(?=\()/
    : /\b(?:unique|primary key)\s*(?=\()/;
  const found = opening.exec(text);
  const list =
    found === null ? undefined : parenthesized(text, found.index + found[0].length)?.slice(1, -1);
  if (list === undefined) return undefined;
  const columns: string[] = [];
  for (const part of list.split(",")) {
    const item = part.trim();
    if (!/^(?:"(?:[^"]|"")*"|[a-z_][\w$]*)$/.test(item)) return undefined;
    columns.push(lastName(item) ?? "");
  }
  return columns;
}

/**
 * Whether an old key still forbids duplicates when this step runs.
 *
 * Its columns are the ones it was built on, with their type. When an earlier
 * step dropped it, the judged step has to run in that drop's transaction: it and
 * every step from the drop are transactional, so no other session can write, and
 * none of them writes the table itself.
 */
function stillHolds(input: StepInput, table: string, key: ConstraintObject): boolean {
  const touched = (column: string): boolean => key.definition.columns.includes(column);
  const changed = input.earlier.some((step) => {
    const text = normalizedSql(step.sql);
    const head = alterHead(text);
    if (head === undefined || lastName(head.name) !== table) return false;
    const renamed = /^rename column\s+.+?\s+to\s+/.exec(head.rest);
    const column =
      typeChangeNames(text)?.column ??
      addColumn(text)?.column ??
      (renamed === null ? undefined : qualifiedNameAt(head.rest, renamed[0].length)?.text);
    return column !== undefined && touched(lastName(column) ?? "");
  });
  if (changed) return false;
  const name = key.identity.name;
  const dropped = input.earlier.findIndex((step) => droppedEarlier([step], name));
  if (dropped < 0) return true;
  return [...input.earlier.slice(dropped), input.step].every(
    (step) =>
      step.transactional &&
      step.backfill === undefined &&
      !writesTable(normalizedSql(step.sql), statementTableToken(input.step)),
  );
}

function uniqueIndex(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  if (!/^create unique index\b/.test(keywordSql(input.step.sql))) return false;
  if (!tableExists(input)) return false;
  const name = createdIndexName(text);
  if (name !== undefined && input.later.some((step) => usesIndex(normalizedSql(step.sql), name))) {
    return false;
  }
  return !coveredByExistingUnique(input, name);
}

/**
 * Whether a unique index that already stands makes the new one safe.
 *
 * Rows that collide on every column of the new index also collide on any
 * subset of those columns. An existing unique index or key over such a
 * subset, with no narrower predicate, already forbids them. This is the
 * tenant-prefix upgrade: unique `(code)` becomes unique `(tenant_id, code)`.
 * The reverse, `(tenant_id, code)` to `(code)`, is not covered. A step that
 * dropped the existing one earlier in the plan does not count.
 */
function coveredByExistingUnique(input: StepInput, name: string | undefined): boolean {
  const table = statementTable(input.step);
  if (name === undefined || table === undefined) return false;
  const created = input.after.objects.find(
    (object) =>
      object.kind === "index" &&
      object.identity.name === name &&
      object.identity.parent.name === table,
  );
  if (created?.kind !== "index" || created.definition.expression !== undefined) return false;
  const columns = created.definition.columns;
  const covers = (held: readonly string[], predicate: string | undefined): boolean =>
    held.length > 0 &&
    held.every((column) => columns.includes(column)) &&
    (predicate === undefined || predicate === created.definition.predicate);
  for (const object of input.before.objects) {
    if (object.kind === "index") {
      const { unique, expression, columns: held, predicate } = object.definition;
      if (!unique || expression !== undefined || !covers(held, predicate)) continue;
    } else if (
      object.kind === "constraint" &&
      (object.definition.constraintKind === "unique" ||
        object.definition.constraintKind === "primaryKey")
    ) {
      if (!covers(object.definition.columns, undefined)) continue;
    } else {
      continue;
    }
    if (object.identity.parent.name !== table || object.identity.name === name) continue;
    if (droppedEarlier(input.earlier, object.identity.name)) continue;
    return true;
  }
  return false;
}

function droppedEarlier(earlier: readonly PlanStep[], name: string): boolean {
  return earlier.some((step) => {
    const text = normalizedSql(step.sql);
    return (
      /^(?:drop index|alter table .* drop constraint)\b/.test(keywordSql(step.sql)) &&
      text.includes(`"${name}"`)
    );
  });
}

function createdIndexName(text: string): string | undefined {
  const match =
    /^create unique index(?: concurrently)?(?: if not exists)?\s+(?:"([^"]+)"|([a-z_][\w$]*))/.exec(
      text,
    );
  return match?.[1] ?? match?.[2];
}

function usesIndex(text: string, name: string): boolean {
  return text.includes(`using index "${name}"`) || text.includes(`using index ${name}`);
}

function unsafeSetNotNull(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const names = alterColumnNames(text, /^set not null\b/);
  if (names === undefined && input.step.kind !== "set-not-null") return false;
  if (!tableExists(input)) return false;
  if (names !== undefined && validatedNotNullCheck(input.earlier, names.table, names.column)) {
    return false;
  }
  return true;
}

function validatedNotNullCheck(
  earlier: readonly PlanStep[],
  table: string,
  column: string,
): boolean {
  const needle = `check (${column} is not null) not valid`;
  for (const step of earlier) {
    const text = normalizedSql(step.sql);
    if (!sameTable(alterTableTarget(text), table) || !text.includes(needle)) continue;
    const added = addConstraintNamed(text);
    if (added === undefined || !/^check\b/.test(added.rest)) continue;
    const name = added.name;
    const validated = earlier.some((item) => {
      const prior = normalizedSql(item.sql);
      const match = validateConstraint(prior);
      return match !== undefined && sameTable(match.table, table) && match.name === name;
    });
    if (validated) return true;
  }
  return false;
}

function blockingIndex(input: StepInput): boolean {
  const words = keywordSql(input.step.sql);
  if (!/^create(?: unique)? index\b/.test(words) && input.step.kind !== "create-index")
    return false;
  if (/\bconcurrently\b/.test(words)) return false;
  return tableExists(input) && !buildsNothing(input);
}

/**
 * Whether this is `create index ... on only` a partitioned table.
 *
 * It reads no row, and each partition gets its own build. On a table that is not partitioned
 * `only` changes nothing. A conversion partitions the table earlier in the same plan, when it
 * renames the new parent to the table's name.
 */
function buildsNothing(input: StepInput): boolean {
  if (!/\son only\s/.test(normalizedSql(input.step.sql))) return false;
  const name = statementTable(input.step);
  const partitioned = (catalog: Catalog): boolean =>
    catalog.objects.some(
      (object) =>
        object.kind === "table" &&
        object.identity.name === name &&
        object.definition.partition !== undefined,
    );
  if (partitioned(input.before)) return true;
  return (
    partitioned(input.after) &&
    input.earlier.some(
      (step) =>
        lastName(/^rename to (.+)$/.exec(alterHead(normalizedSql(step.sql))?.rest ?? "")?.[1]) ===
        name,
    )
  );
}

function checkWithoutNotValid(input: StepInput): boolean {
  const words = keywordSql(input.step.sql);
  return (
    addedConstraint(input, "check") &&
    !/\bnot valid\b/.test(words) &&
    !/\bnot enforced\b/.test(words)
  );
}

function foreignKeyWithoutNotValid(input: StepInput): boolean {
  return (
    addedConstraint(input, "foreign key") &&
    !/\bnot valid\b/.test(keywordSql(input.step.sql)) &&
    !partitionsValidated(input)
  );
}

/**
 * Whether every partition already has this foreign key validated, so the parent adopts it and
 * reads no row.
 */
function partitionsValidated(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const added = addConstraintNamed(text);
  const target = lastName(alterTableTarget(text));
  if (added === undefined || target === undefined) return false;
  const name = lastName(added.name) ?? "";
  const table = input.after.objects.find(
    (object): object is TableObject => object.kind === "table" && object.identity.name === target,
  );
  if (table === undefined) return false;
  const parts = partitionForeignKeyNames(table, name);
  return (
    parts.length > 0 &&
    parts.every(([partition, own]) =>
      input.earlier.some((step) => {
        const validated = validateConstraint(normalizedSql(step.sql));
        return (
          validated !== undefined &&
          lastName(validated.table) === partition &&
          lastName(validated.name) === own
        );
      }),
    )
  );
}

function validatingCheck(input: StepInput): boolean {
  if (widenValidate(input)) return false;
  if (notNullFloorValidate(input)) return false;
  if (ownColumnCheckValidate(input)) return false;
  if (picklistSwapValidate(input)) return false;
  if (validates(input, "check")) return true;
  return checkWithoutNotValid(input);
}

/**
 * `VALIDATE` of the temporary `col IS NOT NULL` check from the safe rewrite.
 *
 * The documented type-change recipe and the planner both use that form before
 * `SET NOT NULL`. It is not OKM1531: the scan is intentional and paired with
 * the lock-safe sequence (B-36).
 */
function notNullFloorValidate(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const name = validateConstraint(text);
  if (name === undefined) return false;
  const table = name.table;
  const constraint = name.name;
  return input.earlier.some((step) => {
    const prior = normalizedSql(step.sql);
    if (!sameTable(alterTableTarget(prior), table)) return false;
    if (!prior.includes(`add constraint ${constraint} `)) return false;
    const body = notNullCheckColumn(prior);
    if (body === undefined) return false;
    // A column added in this migration is NULL until something fills it. A
    // check that stays is the user's. The planner's floor is the one a later
    // step replaces with SET NOT NULL and then drops.
    const column = lastName(body);
    if (column !== undefined && columnAdded(input.earlier, table, column)) {
      return notNullFloorFollows(input.later, table, column, constraint);
    }
    return true;
  });
}

/**
 * Whether later steps turn this check into `SET NOT NULL` and drop it.
 *
 * That is the lock-safe recipe for a column added in the same migration.
 * A check the migration keeps is not this recipe.
 */
function notNullFloorFollows(
  later: readonly PlanStep[],
  tableSql: string,
  column: string,
  constraint: string,
): boolean {
  const quoted = `"${column.replaceAll('"', '""')}"`;
  const sets = new RegExp(
    `alter column (?:${escapeRegExp(quoted)}|${escapeRegExp(column)}) set not null\\b`,
  );
  let setNotNull = false;
  let dropped = false;
  for (const step of later) {
    const sql = normalizedSql(step.sql);
    if (!sameTable(alterTableTarget(sql), tableSql)) continue;
    if (sets.test(sql)) setNotNull = true;
    if (sql.includes(`drop constraint ${constraint}`)) dropped = true;
  }
  return setNotNull && dropped;
}

function columnAdded(earlier: readonly PlanStep[], tableSql: string, column: string): boolean {
  return addedColumn(earlier, tableSql, column) !== undefined;
}

/**
 * `VALIDATE` of a check whose column was added earlier in this migration.
 *
 * The planner pairs `ADD COLUMN` (constant default, or nullable with no
 * default) with `ADD CONSTRAINT … NOT VALID` then `VALIDATE`. Existing rows
 * only see the new column's default or null, so that scan is not OKM1531
 * when the default passes the check and NULL does not make it false. The
 * default and nullability come from the `ADD COLUMN` statement. A write on
 * that table after the add, a default in the statement that fails the check,
 * a nullable column whose check rejects NULL, a volatile default, or a check
 * on a column that already existed, stays an error (D301). The catalog
 * snapshot is not enough: a hand-written file can disagree with it.
 */
function ownColumnCheckValidate(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const matched = validateConstraint(text);
  if (matched === undefined) return false;
  const tableSql = matched.table;
  const constraintSql = matched.name;
  const tableName = lastName(tableSql);
  const constraintName = lastName(constraintSql);
  if (tableName === undefined || constraintName === undefined) return false;
  const paired = input.earlier.some((step) => {
    const prior = normalizedSql(step.sql);
    if (!sameTable(alterTableTarget(prior), tableSql)) return false;
    if (!prior.includes(`add constraint ${constraintSql} `)) return false;
    const words = keywordSql(step.sql);
    return /\bcheck\b/.test(words) && /\bnot valid\b/.test(words);
  });
  if (!paired) return false;
  const constraint = findConstraint(input.after, constraintName);
  if (constraint === undefined || constraint.definition.constraintKind !== "check") {
    return false;
  }
  const columns = constraint.definition.columns;
  if (columns.length === 0) return false;
  const expression = constraint.definition.expression ?? "";
  return columns.every((column) => ownColumnSafe(input, tableSql, column, expression));
}

/**
 * `VALIDATE` of a foreign key on columns this migration added empty.
 *
 * The planner pairs `ADD COLUMN` (nullable, no default) with `ADD CONSTRAINT …
 * FOREIGN KEY … NOT VALID` then `VALIDATE`. Every existing row holds NULL in
 * those columns, and a NULL reference is not checked, so the scan cannot meet a
 * row that fails. A write on the table after the add, a default, a generated
 * column, or a column that already existed stays an error, the same rule as
 * {@link ownColumnCheckValidate}.
 *
 * @param input - Step context with earlier SQL and the catalogs
 * @returns `true` when this validate ends that pair
 */
function ownColumnForeignKeyValidate(input: StepInput): boolean {
  const matched = validateConstraint(normalizedSql(input.step.sql));
  const tableSql = matched?.table;
  const constraintSql = matched?.name;
  if (tableSql === undefined || constraintSql === undefined) return false;
  const constraint = findConstraint(input.after, lastName(constraintSql) ?? "");
  if (constraint === undefined || constraint.definition.constraintKind !== "foreignKey") {
    return false;
  }
  const paired = input.earlier.some((step) => {
    const prior = normalizedSql(step.sql);
    const words = keywordSql(step.sql);
    return (
      sameTable(alterTableTarget(prior), tableSql) &&
      prior.includes(`add constraint ${constraintSql} `) &&
      /\bforeign key\b/.test(words) &&
      /\bnot valid\b/.test(words)
    );
  });
  if (!paired) return false;
  const columns = constraint.definition.columns;
  if (columns.length === 0) return false;
  return columns.every((column) => {
    const added = addedColumn(input.earlier, tableSql, column);
    if (added === undefined || writesTableAfter(input.earlier, tableSql, added.index)) return false;
    const shape = addedColumnShape(added.sql, column);
    return (
      shape !== undefined &&
      !shape.generated &&
      shape.nullable &&
      shape.defaultExpression === undefined
    );
  });
}

/**
 * `VALIDATE` of a picklist check the planner swapped after its backfill.
 *
 * Removing a value plans `backfill-expand`, `backfill-contract`, then
 * `narrow-check` steps: drop the check, add it `NOT VALID`, validate. The
 * backfill has moved every removed value, so the scan cannot meet a row that
 * fails. It is not OKM1531 when a backfill of that column sits earlier in the
 * same migration, no other write on the table follows it, and the `ADD
 * CONSTRAINT … NOT VALID` of the same name is also earlier (D301, amended).
 * A `VALIDATE` with no such backfill stays an error.
 *
 * @param input - Step context with earlier SQL and the catalogs
 * @returns `true` when this validate ends that swap
 */
function picklistSwapValidate(input: StepInput): boolean {
  if (input.step.kind !== "narrow-check") return false;
  const matched = validateConstraint(normalizedSql(input.step.sql));
  const tableSql = matched?.table;
  const constraintSql = matched?.name;
  if (tableSql === undefined || constraintSql === undefined) return false;
  const constraint = findConstraint(input.after, lastName(constraintSql) ?? "");
  if (constraint === undefined || constraint.definition.constraintKind !== "check") return false;
  const [column] = constraint.definition.columns;
  if (column === undefined || constraint.definition.columns.length !== 1) return false;
  const swapped = input.earlier.some((step) => {
    if (step.kind !== "narrow-check") return false;
    const prior = normalizedSql(step.sql);
    return (
      sameTable(alterTableTarget(prior), tableSql) &&
      prior.includes(`add constraint ${constraintSql} `) &&
      /\bnot valid\b/.test(keywordSql(step.sql))
    );
  });
  if (!swapped) return false;
  let last = -1;
  input.earlier.forEach((step, index) => {
    if (step.kind !== "backfill-expand" && step.kind !== "backfill-contract") return;
    const update = updateTarget(normalizedSql(step.sql));
    if (update === undefined || !setsColumn(update.rest, column)) return;
    if (sameTable(update.name, tableSql)) last = index;
  });
  return last >= 0 && !writesTableAfter(input.earlier, tableSql, last);
}

/**
 * Whether one check column was added in this migration with a safe default.
 *
 * @param input - Step context with earlier SQL and the catalogs
 * @param tableSql - Qualified table token from the validate statement
 * @param column - Column the check names
 * @param expression - Check expression, without the `CHECK` keyword
 * @returns `true` when the add statement is a constant default or nullable and the check accepts that value
 */
function ownColumnSafe(
  input: StepInput,
  tableSql: string,
  column: string,
  expression: string,
): boolean {
  const added = addedColumn(input.earlier, tableSql, column);
  if (added === undefined) return false;
  if (writesTableAfter(input.earlier, tableSql, added.index)) return false;
  const shape = addedColumnShape(added.sql, column);
  if (shape === undefined || shape.generated) return false;
  if (volatileDefault(shape.defaultExpression, [input.before, input.after])) return false;
  if (shape.defaultExpression !== undefined) {
    return !defaultViolatesCheck(column, shape.defaultExpression, expression);
  }
  if (!shape.nullable) return false;
  return !checkRejectsNull(column, expression);
}

/**
 * The `ADD COLUMN` for `column` on `tableSql`, using the statement text.
 *
 * @param earlier - Steps before `VALIDATE`
 * @param tableSql - Table token from that statement
 * @param column - Column the check names
 * @returns The last matching add, or `undefined` when this migration did not add it
 */
function addedColumn(
  earlier: readonly PlanStep[],
  tableSql: string,
  column: string,
): { readonly index: number; readonly sql: string } | undefined {
  let found: { readonly index: number; readonly sql: string } | undefined;
  earlier.forEach((step, index) => {
    const prior = normalizedSql(step.sql);
    const match = addColumn(prior);
    if (match === undefined || !sameTable(match.table, tableSql)) return;
    if (lastName(match.column) !== column) return;
    found = { index, sql: prior };
  });
  return found;
}

/**
 * Whether a later statement can store a value other than the column default.
 *
 * `INSERT`, `UPDATE`, and `DELETE` on the same table token count. A write
 * before the add does not: the column is not there yet.
 *
 * @param earlier - Steps before `VALIDATE`
 * @param tableSql - Table token from the add
 * @param addedAt - Index of that add in `earlier`
 * @returns `true` when a row written in the gap can fail the check
 */
function writesTableAfter(
  earlier: readonly PlanStep[],
  tableSql: string,
  addedAt: number,
): boolean {
  return earlier.slice(addedAt + 1).some((step) => writesTable(normalizedSql(step.sql), tableSql));
}

function writesTable(sql: string, tableSql: string): boolean {
  const update = updateTarget(sql);
  if (update !== undefined && sameTable(update.name, tableSql)) return true;
  const insert = nameAfter(sql, /^insert\s+into\s+/);
  if (insert !== undefined && sameTable(insert.name, tableSql)) return true;
  const removed = relationAfter(sql, /^delete\s+from\s+/);
  return removed !== undefined && sameTable(removed.name, tableSql);
}

function alterTableTarget(sql: string): string | undefined {
  return alterHead(sql)?.name;
}

/**
 * Whether two table tokens are the same table.
 *
 * A missing schema is `public`. Quoted case stays. `app.tasks` is not
 * `public.tasks`.
 *
 * @param left - Token from one statement
 * @param right - Token from another statement
 * @returns `true` when both name the same schema and table
 */
function sameTable(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  return tableKey(left) === tableKey(right);
}

function tableKey(token: string): string {
  const parts = [...token.matchAll(/"(?:[^"]|"")*"|[A-Za-z_][\w$]*/g)].map((part) => {
    const text = part[0] ?? "";
    if (text.startsWith('"')) return text.slice(1, -1).replaceAll('""', '"');
    return text;
  });
  const name = parts.at(-1);
  if (name === undefined) return token;
  const schema = parts.length >= 2 ? (parts.at(-2) ?? "public") : "public";
  return `${schema}.${name}`;
}

type AddedShape = {
  readonly nullable: boolean;
  readonly defaultExpression: string | undefined;
  readonly generated: boolean;
};

/**
 * Nullability and default from an `ADD COLUMN` statement.
 *
 * Postgres's column grammar allows the constraints in any order. A generated
 * column is not a constant default. Unparsed text is `undefined`, and the
 * caller then keeps OKM1531.
 *
 * @param sql - Normalised `ADD COLUMN` statement
 * @param column - Column name the check uses
 * @returns The shape, or `undefined` when the statement does not parse
 */
function addedColumnShape(sql: string, column: string): AddedShape | undefined {
  const match = addColumn(sql);
  if (match === undefined || lastName(match.column) !== column) return undefined;
  const tail = match.tail.replace(/;$/, "").trim();
  if (tail.length === 0) return undefined;
  return columnShape(tail);
}

function columnShape(tail: string): AddedShape | undefined {
  let nullable = true;
  let defaultExpression: string | undefined;
  let generated = false;
  let index = 0;
  let depth = 0;
  while (index < tail.length) {
    const char = tail[index] ?? "";
    if (char === "'") {
      const next = closeQuote(tail, index, "'");
      if (next === undefined) return undefined;
      index = next;
      continue;
    }
    if (char === '"') {
      const next = closeQuote(tail, index, '"');
      if (next === undefined) return undefined;
      index = next;
      continue;
    }
    if (char === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      if (depth === 0) return undefined;
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && isWordStart(char)) {
      const word = readWord(tail, index);
      const after = index + word.length;
      if (word === "not" && peekWord(tail, after) === "null") {
        nullable = false;
        index = afterWord(tail, after);
        continue;
      }
      if (word === "null") {
        nullable = true;
        index = after;
        continue;
      }
      if (word === "default") {
        const expression = readDefaultExpression(tail, after);
        if (expression === undefined) return undefined;
        defaultExpression = expression.expression;
        index = expression.next;
        continue;
      }
      if (word === "generated") {
        generated = true;
        index = after;
        continue;
      }
      if (word === "primary") {
        nullable = false;
        index = after;
        continue;
      }
      if (word === "collate" || word === "constraint") {
        const name = skipName(tail, after);
        if (name === undefined) return undefined;
        index = name;
        continue;
      }
      index = after;
      continue;
    }
    index += 1;
  }
  if (depth !== 0) return undefined;
  if (generated) return { nullable: false, defaultExpression: undefined, generated: true };
  return { nullable, defaultExpression, generated: false };
}

function readDefaultExpression(
  sql: string,
  start: number,
): { readonly expression: string; readonly next: number } | undefined {
  let index = start;
  while (sql[index] === " ") index += 1;
  const begin = index;
  let depth = 0;
  let consumed = false;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "'") {
      const next = closeQuote(sql, index, "'");
      if (next === undefined) return undefined;
      index = next;
      consumed = true;
      continue;
    }
    if (char === '"') {
      const next = closeQuote(sql, index, '"');
      if (next === undefined) return undefined;
      index = next;
      consumed = true;
      continue;
    }
    if (char === "(") {
      depth += 1;
      index += 1;
      consumed = true;
      continue;
    }
    if (char === ")") {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (char === "$") {
      const next = closeDollar(sql, index);
      if (next !== undefined) {
        index = next;
        consumed = true;
        continue;
      }
    }
    if (depth === 0 && isWordStart(char)) {
      const word = readWord(sql, index);
      const after = index + word.length;
      if (word === "not" && peekWord(sql, after) === "null") {
        if (!consumed) return undefined;
        break;
      }
      if (!consumed && word === "null") {
        index = after;
        break;
      }
      if (consumed && constraintWord(word, sql, after)) break;
      index = after;
      consumed = true;
      continue;
    }
    index += 1;
    if (char !== " ") consumed = true;
  }
  const expression = sql.slice(begin, index).trim();
  if (expression.length === 0) return undefined;
  return { expression, next: index };
}

function constraintWord(word: string, sql: string, after: number): boolean {
  if (word === "not") return peekWord(sql, after) === "null";
  return (
    word === "null" ||
    word === "default" ||
    word === "generated" ||
    word === "check" ||
    word === "unique" ||
    word === "primary" ||
    word === "references" ||
    word === "collate" ||
    word === "constraint"
  );
}

function closeQuote(sql: string, index: number, quote: "'" | '"'): number | undefined {
  let cursor = index + 1;
  while (cursor < sql.length) {
    if (sql[cursor] === quote) {
      if (sql[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return undefined;
}

function closeDollar(sql: string, index: number): number | undefined {
  const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index));
  const token = tag?.[0];
  if (token === undefined) return undefined;
  const close = sql.indexOf(token, index + token.length);
  if (close < 0) return undefined;
  return close + token.length;
}

function skipName(sql: string, start: number): number | undefined {
  let index = start;
  while (sql[index] === " ") index += 1;
  const char = sql[index];
  if (char === '"') return closeQuote(sql, index, '"');
  if (char !== undefined && isWordStart(char)) return index + readWord(sql, index).length;
  return undefined;
}

function peekWord(sql: string, start: number): string | undefined {
  let index = start;
  while (sql[index] === " ") index += 1;
  const char = sql[index];
  if (char === undefined || !isWordStart(char)) return undefined;
  return readWord(sql, index);
}

function afterWord(sql: string, start: number): number {
  let index = start;
  while (sql[index] === " ") index += 1;
  const char = sql[index];
  if (char === undefined || !isWordStart(char)) return index;
  return index + readWord(sql, index).length;
}

function readWord(sql: string, index: number): string {
  let cursor = index + 1;
  while (cursor < sql.length && /[\w$]/.test(sql[cursor] ?? "")) cursor += 1;
  return sql.slice(index, cursor);
}

function isWordStart(char: string): boolean {
  return /[A-Za-z_]/.test(char);
}

/**
 * `VALIDATE CONSTRAINT` of a NOT NULL constraint the before-catalog holds
 * unvalidated (PostgreSQL 18 `NOT NULL … NOT VALID`).
 *
 * The planner emits it when the schema says NOT NULL. Stored NULLs make it
 * fail, so it stays OKM1531 with its own reason.
 */
function validatesUnvalidatedNotNull(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const name = lastName(validateConstraint(text)?.name);
  if (name === undefined) return false;
  return input.before.objects.some(
    (object) => object.kind === "column" && object.definition.unvalidatedNotNull === name,
  );
}

function widenValidate(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const validated = validateConstraint(text);
  if (validated === undefined) return false;
  if (input.step.kind === "widen-check") return true;
  const name = validated.name;
  if (name === undefined) return false;
  return input.earlier.some((step) => {
    if (step.kind !== "widen-check") return false;
    const prior = normalizedSql(step.sql);
    return prior.includes(`add constraint ${name} `);
  });
}

function validatingForeignKey(input: StepInput): boolean {
  if (ownColumnForeignKeyValidate(input)) return false;
  if (validates(input, "foreignKey")) return true;
  return foreignKeyWithoutNotValid(input);
}

/** What the earlier step that added the constraint `name` added. A check when no step says. */
function addedKind(earlier: readonly PlanStep[], name: string): "check" | "foreignKey" {
  const added = earlier.some((step) => {
    const text = normalizedSql(step.sql);
    return (
      /\bforeign key\b/.test(text) &&
      [`add constraint "${name}" `, `add constraint ${name} `].some((head) => text.includes(head))
    );
  });
  return added ? "foreignKey" : "check";
}

function addedConstraint(input: StepInput, kind: "check" | "foreign key"): boolean {
  if (!tableExists(input)) return false;
  const text = normalizedSql(input.step.sql);
  if (!alterMatches(text, /^add constraint\b/)) return false;
  return new RegExp(`\\b${kind}\\b`).test(text);
}

function validates(input: StepInput, kind: "check" | "foreignKey"): boolean {
  if (newTableValidate(input)) return false;
  const text = normalizedSql(input.step.sql);
  const table = validateConstraint(text);
  if (table !== undefined) {
    const token = table.name;
    const name = lastName(token);
    if (name === undefined) return kind === "check";
    const constraint = findConstraint(input.after, name);
    // A partition's foreign key has a name of its own, which only the step that adds it says.
    if (constraint === undefined) return kind === addedKind(input.earlier, name);
    return constraint.definition.constraintKind === kind;
  }
  if (kind === "check" && domainValidates(text)) return true;
  return false;
}

/**
 * `VALIDATE` of a constraint on a table an earlier step of this migration created.
 *
 * A table made in this migration holds no rows when the validate runs, so
 * the scan costs nothing and cannot find a row that fails. That holds for a
 * table made empty (`CREATE TABLE`, `LIKE`, `PARTITION OF`). It does not hold
 * for `CREATE TABLE … AS SELECT`, or when an `INSERT`, `UPDATE`, or `DELETE`
 * on the table sits between the create and the validate.
 *
 * @param input - Step context with earlier SQL
 * @returns `true` when the validate runs on a table that is empty by construction
 */
function newTableValidate(input: StepInput): boolean {
  const table = validateConstraint(normalizedSql(input.step.sql))?.table;
  if (table === undefined) return false;
  const created = input.earlier.findIndex((step) => {
    const prior = normalizedSql(step.sql);
    const made = nameAfter(prior, /^create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?/);
    return (
      made !== undefined &&
      sameTable(made.name, table) &&
      !/\bas\s+(?:select|with|values|table|execute)\b/.test(keywordSql(step.sql))
    );
  });
  return created >= 0 && !writesTableAfter(input.earlier, table, created);
}

function typeChange(
  input: StepInput,
  mode: "incompatible" | "shrink" | "narrow" | "rewrite",
): readonly string[] {
  const text = normalizedSql(input.step.sql);
  const changing = typeChangeNames(text) !== undefined || input.step.kind === "set-column-type";
  if (!changing) return [];
  const compared = columnTypes(input);
  if (compared === undefined) {
    if (mode === "incompatible" || mode === "rewrite") return ["changes a column type"];
    return [];
  }
  const { before, after } = compared;
  if (before === after) return [];
  const shrink = lengthShrink(before, after);
  if (mode === "shrink") return shrink ? ["shortens a character length"] : [];
  if (shrink) {
    return mode === "rewrite" && tableRewrites(before, after, input) ? ["rewrites the table"] : [];
  }
  if (mode === "narrow") return narrows(before, after) ? ["narrows a type"] : [];
  if (lengthGrow(before, after) && mode !== "rewrite") return [];
  if (mode === "incompatible") {
    return typeChangeKeepsStorage(before, after) && !usingRewrites(input)
      ? []
      : ["changes a column type"];
  }
  return tableRewrites(before, after, input) ? ["rewrites the table"] : [];
}

function columnTypes(
  input: StepInput,
): { readonly before: string; readonly after: string } | undefined {
  const text = normalizedSql(input.step.sql);
  const match = typeChangeNames(text);
  const table = lastName(match?.table);
  const column = lastName(match?.column);
  if (table === undefined || column === undefined) return undefined;
  const previous = findColumn(input.before, table, column);
  const next = findColumn(input.after, table, column);
  if (previous === undefined || next === undefined) return undefined;
  return {
    before: canonical(previous.definition.dataType),
    after: canonical(next.definition.dataType),
  };
}

function lengthShrink(before: string, after: string): boolean {
  const left = charLength(before);
  const right = charLength(after);
  return (
    left !== undefined &&
    right !== undefined &&
    left.family === right.family &&
    right.length < left.length
  );
}

function lengthGrow(before: string, after: string): boolean {
  const left = charLength(before);
  const right = charLength(after);
  return (
    left !== undefined &&
    right !== undefined &&
    left.family === right.family &&
    right.length > left.length
  );
}

/**
 * Whether Postgres rewrites the heap for this type change (D276).
 *
 * A `USING` expression that is not a plain cast always rewrites. The other
 * exceptions are the ones `ATColumnChangeRequiresRewrite` skips: a
 * binary-coercible change, `varchar(n)` widening, `varchar` to `text`, a
 * numeric precision increase at the same scale, and an unconstrained domain
 * over the old type. `timestamp` to `timestamptz` rewrites unless `TimeZone`
 * is UTC, and this function does not connect, so that pair stays a rewrite.
 *
 * @param before - Canonical type before the statement
 * @param after - Canonical type after the statement
 * @param input - The step and the catalogs
 * @returns `true` when `pg_class.relfilenode` changes
 */
function tableRewrites(before: string, after: string, input: StepInput): boolean {
  if (usingRewrites(input)) return true;
  if (typeChangeKeepsStorage(before, after)) return false;
  if (before === "text" && unconstrainedVarying(after)) return false;
  if ((before === "text" || isVarying(before)) && unconstrainedCharacter(after)) return false;
  if (binaryPair(before, after)) return false;
  if (domainSkipsRewrite(before, after, input)) return false;
  return true;
}

/**
 * A create or alter of a domain, or a `LANGUAGE sql` function.
 *
 * Offline lint cannot see the reprint. The allow is still for that statement.
 * `okm migrate verify` decides whether the text actually differs.
 *
 * @param sql - One statement
 * @returns `true` when OKM1552 can fire for this statement
 */
export function statementMayReprint(sql: string): boolean {
  const text = keywordSql(sql);
  if (/^(?:create|alter) domain\b/.test(text)) return true;
  return /^create(?: or replace)? function\b/.test(text) && /\blanguage sql\b/.test(text);
}

function usingRewrites(input: StepInput): boolean {
  const text = normalizedSql(input.step.sql);
  const at = text.search(/\busing\b/);
  if (at < 0) return false;
  const column = lastName(typeChangeNames(text)?.column);
  if (column === undefined) return true;
  const expression = text
    .slice(at + "using".length)
    .trim()
    .replace(/;$/, "");
  return !plainCast(expression, column);
}

function plainCast(expression: string, column: string): boolean {
  const bare = column.toLowerCase();
  const quoted = `"${column}"`;
  return (
    expression.startsWith(`${bare}::`) ||
    expression.startsWith(`${quoted}::`) ||
    expression.startsWith(`cast(${bare} as `) ||
    expression.startsWith(`cast(${quoted} as `)
  );
}

function isVarying(type: string): boolean {
  return (
    type === "character varying" ||
    type === "varchar" ||
    type.startsWith("character varying(") ||
    type.startsWith("varchar(")
  );
}

function unconstrainedVarying(type: string): boolean {
  return type === "character varying" || type === "varchar";
}

function unconstrainedCharacter(type: string): boolean {
  return type === "bpchar" || type === "character";
}

function binaryPair(before: string, after: string): boolean {
  if (before === "integer" && after === "oid") return true;
  if (before === "oid" && after === "integer") return true;
  if (before === "cidr" && after === "inet") return true;
  return before === "xml" && after === "text";
}

function domainSkipsRewrite(before: string, after: string, input: StepInput): boolean {
  const next = domainNamed(input, after);
  if (next !== undefined && next.check.trim().length === 0 && canonical(next.base) === before) {
    return true;
  }
  const previous = domainNamed(input, before);
  return previous !== undefined && canonical(previous.base) === after;
}

function domainNamed(
  input: StepInput,
  name: string,
): { readonly base: string; readonly check: string } | undefined {
  for (const source of [input.after, input.before]) {
    for (const object of source.objects) {
      if (object.kind !== "type" || object.identity.name !== name) continue;
      if (!isDomain(object.definition)) continue;
      return object.definition;
    }
  }
  return undefined;
}

function narrows(before: string, after: string): boolean {
  const leftInt = INTEGER_WIDTH[before];
  const rightInt = INTEGER_WIDTH[after];
  if (leftInt !== undefined && rightInt !== undefined) return rightInt < leftInt;
  const leftFloat = FLOAT_WIDTH[before];
  const rightFloat = FLOAT_WIDTH[after];
  if (leftFloat !== undefined && rightFloat !== undefined) return rightFloat < leftFloat;
  // An unconstrained numeric keeps every digit, so it never narrows.
  if (after === "numeric") return false;
  const left = numericSpec(before);
  const right = numericSpec(after);
  if (left === undefined || right === undefined) return false;
  return right.precision < left.precision || right.scale < left.scale;
}

function charLength(
  type: string,
): { readonly family: "varying" | "fixed"; readonly length: number } | undefined {
  const varying = /^character varying\((\d+)\)$/.exec(type);
  if (varying?.[1] !== undefined) return { family: "varying", length: Number(varying[1]) };
  const fixed = /^character\((\d+)\)$/.exec(type);
  if (fixed?.[1] !== undefined) return { family: "fixed", length: Number(fixed[1]) };
  return undefined;
}

function numericSpec(
  type: string,
): { readonly precision: number; readonly scale: number } | undefined {
  const match = /^numeric(?:\((\d+)(?:,(\d+))?\))?$/.exec(type);
  if (match === null) return undefined;
  if (match[1] === undefined) return { precision: 1000, scale: 0 };
  return {
    precision: Number(match[1]),
    scale: match[2] === undefined ? 0 : Number(match[2]),
  };
}

function tableExists(input: StepInput): boolean {
  const name = statementTable(input.step);
  return name !== undefined && input.existingTables.has(name);
}

function statementTable(step: PlanStep): string | undefined {
  const text = normalizedSql(step.sql);
  const altered =
    alterHead(text)?.name ?? relationAfter(text, /^drop\s+table\s+(?:if\s+exists\s+)?/)?.name;
  if (altered !== undefined) return lastName(altered);
  return lastName(indexTable(text));
}

function statementTableToken(step: PlanStep): string {
  const text = normalizedSql(step.sql);
  return alterHead(text)?.name ?? indexTable(text) ?? "";
}

function alterHead(text: string): { readonly name: string; readonly rest: string } | undefined {
  const head = readAlterTableHead(text);
  if (head === undefined || head === UNREADABLE_ALTER_TABLE) return undefined;
  return { name: head.text, rest: text.slice(head.end).trim() };
}

function alterMatches(text: string, action: RegExp): boolean {
  const head = alterHead(text);
  return head !== undefined && action.test(head.rest);
}

function alterColumnNames(
  text: string,
  action: RegExp,
): { readonly table: string; readonly column: string } | undefined {
  const head = alterHead(text);
  if (head === undefined) return undefined;
  const at = /^alter column\s+/.exec(head.rest);
  if (at === null) return undefined;
  const column = qualifiedNameAt(head.rest, at[0].length);
  if (column === undefined || !action.test(head.rest.slice(column.end).trim())) return undefined;
  return { table: head.name, column: column.text };
}

function alterColumnAction(text: string, action: RegExp): boolean {
  return alterColumnNames(text, action) !== undefined;
}

function addColumn(
  text: string,
): { readonly table: string; readonly column: string; readonly tail: string } | undefined {
  const head = alterHead(text);
  if (head === undefined) return undefined;
  const at = /^add column(?:\s+if not exists)?\s+/.exec(head.rest);
  if (at === null) return undefined;
  const column = qualifiedNameAt(head.rest, at[0].length);
  if (column === undefined) return undefined;
  return { table: head.name, column: column.text, tail: head.rest.slice(column.end).trim() };
}

function addConstraintNamed(
  text: string,
): { readonly name: string; readonly rest: string } | undefined {
  const head = alterHead(text);
  if (head === undefined) return undefined;
  const at = /^add constraint\s+/.exec(head.rest);
  if (at === null) return undefined;
  const name = qualifiedNameAt(head.rest, at[0].length);
  if (name === undefined) return undefined;
  return { name: name.text, rest: head.rest.slice(name.end).trim() };
}

function validateConstraint(
  text: string,
): { readonly table: string; readonly name: string } | undefined {
  const head = alterHead(text);
  if (head === undefined) return undefined;
  const at = /^validate constraint\s+/.exec(head.rest);
  if (at === null) return undefined;
  const name = qualifiedNameAt(head.rest, at[0].length);
  if (name === undefined) return undefined;
  return { table: head.name, name: name.text };
}

function nameAfter(
  text: string,
  pattern: RegExp,
): { readonly name: string; readonly end: number } | undefined {
  const found = pattern.exec(text);
  if (found === null || found.index !== 0) return undefined;
  const name = qualifiedNameAt(text, found[0].length);
  if (name === undefined) return undefined;
  return { name: name.text, end: name.end };
}

function relationAfter(
  text: string,
  pattern: RegExp,
): { readonly name: string; readonly end: number } | undefined {
  const found = pattern.exec(text);
  if (found === null || found.index !== 0) return undefined;
  const name = relationAt(text, found[0].length);
  if (name === undefined) return undefined;
  return { name: name.text, end: name.end };
}

function updateTarget(text: string): { readonly name: string; readonly rest: string } | undefined {
  const found = relationAfter(text, /^update\s+/);
  if (found === undefined) return undefined;
  return { name: found.name, rest: text.slice(found.end).trim() };
}

function setsColumn(rest: string, column: string): boolean {
  const at = /^set\s+/.exec(rest);
  if (at === null) return false;
  const name = qualifiedNameAt(rest, at[0].length);
  if (name === undefined || lastName(name.text) !== column) return false;
  return /^\s*=/.test(rest.slice(name.end));
}

function setsDefaultAgain(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const skip = literalEnd(text, index);
    if (skip > index) {
      index = skip;
      continue;
    }
    if (text[index] === ",") {
      const at = /^,\s*alter column\s+/.exec(text.slice(index));
      if (at !== null) {
        const column = qualifiedNameAt(text, index + at[0].length);
        if (column !== undefined && /^\s*set default\b/.test(text.slice(column.end))) return true;
      }
    }
    index += 1;
  }
  return false;
}

function notNullCheckColumn(text: string): string | undefined {
  const at = /check\s*\(\s*/.exec(text);
  if (at === null) return undefined;
  const column = qualifiedNameAt(text, at.index + at[0].length);
  if (column === undefined) return undefined;
  if (!/^\s*is not null\s*\)\s*not valid\b/.test(text.slice(column.end))) return undefined;
  return column.text;
}

function domainValidates(text: string): boolean {
  const found = nameAfter(text, /^alter domain\s+/);
  return found !== undefined && /^\s*validate constraint\b/.test(text.slice(found.end));
}

function indexTable(text: string): string | undefined {
  const at = /^create(?:\s+unique)?\s+index(?:\s+concurrently)?(?:\s+if\s+not\s+exists)?\s+/.exec(
    text,
  );
  if (at === null) return undefined;
  const name = qualifiedNameAt(text, at[0].length);
  if (name === undefined) return undefined;
  const on = /^\s*on\s+/.exec(text.slice(name.end));
  if (on === null) return undefined;
  return relationAt(text, name.end + on[0].length)?.text;
}

function typeChangeNames(
  text: string,
): { readonly table: string; readonly column: string } | undefined {
  return alterColumnNames(text, /^(?:set data type|type)\b/);
}

function lastName(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  const parts = [...token.matchAll(/"(?:[^"]|"")*"|[A-Za-z_][\w$]*/g)];
  const last = parts.at(-1)?.[0];
  if (last === undefined) return undefined;
  if (last.startsWith('"')) return last.slice(1, -1).replaceAll('""', '"');
  return last;
}

function findColumn(source: Catalog, table: string, name: string): ColumnObject | undefined {
  return source.objects.find(
    (object): object is ColumnObject =>
      object.kind === "column" &&
      object.identity.parent.name === table &&
      object.identity.name === name,
  );
}

function findConstraint(source: Catalog, name: string): ConstraintObject | undefined {
  return source.objects.find(
    (object): object is ConstraintObject =>
      object.kind === "constraint" && object.identity.name === name,
  );
}

function canonical(typeName: string): string {
  return canonicalTypeName(typeName);
}

function isSerial(column: ColumnObject): boolean {
  const typeName = column.definition.dataType.toLowerCase();
  if (typeName === "serial" || typeName === "smallserial" || typeName === "bigserial") return true;
  if (column.definition.identity !== undefined) return false;
  return /nextval\s*\(/i.test(column.definition.defaultExpression ?? "");
}
