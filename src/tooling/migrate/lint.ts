/**
 * Runs the migration linter.
 *
 * The linter reads a plan and the two catalogs. It does not connect.
 * An override is a `-- okm-allow` line on the step. It silences that code
 * on every statement of the step, and only with a reason.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { catalog } from "../../contracts/catalog/build.js";
import { parseCatalog } from "../../contracts/catalog/document.js";
import type { Catalog, ColumnObject } from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { attachCliDetail } from "../errors/shape.js";
import { errorDoc } from "../errors/registry.js";
import { COLUMN_RULES, STEP_RULES, statementMayReprint, type LintSeverity } from "./lint-rules.js";
import { overlapFinder } from "./exclusion-probe.js";
import { REPRINT_CODE, reprintHits } from "./reprint.js";
import { readMigrationPlan } from "./files.js";
import type { MigrationPlan, PlanStep } from "./plan.js";
import { sqlStatements } from "./sql-lex.js";

/** One finding. `place` is `step N`, `step N statement M`, or `table.column`. */
export type Finding = {
  readonly severity: LintSeverity;
  readonly code: string;
  readonly place: string;
  readonly reason: string;
  readonly fix: string;
};

/**
 * Lints every step. Type preferences are {@link lintCatalog}, not here.
 *
 * @param plan - Parsed or planned steps, including `-- okm-allow` lines
 * @param before - Catalog the statements start from
 * @param after - Catalog the statements end on
 * @returns Findings in step order, then code order
 */
export function lintPlan(plan: MigrationPlan, before: Catalog, after: Catalog): readonly Finding[] {
  const existingTables = tableNames(before);
  const findings: Finding[] = [];
  plan.steps.forEach((step, index) => {
    findings.push(
      ...lintStep(
        step,
        index + 1,
        before,
        after,
        existingTables,
        plan.steps.slice(0, index),
        plan.steps.slice(index + 1),
      ),
    );
  });
  return findings;
}

/**
 * Warns when a replayed domain check or `LANGUAGE sql` body reprints.
 *
 * Called from `okm migrate verify` after introspection. A warning does not
 * fail the command. An allow with an empty reason, or a code the replay did
 * not trigger, is OKM1510.
 *
 * @param declared - Catalog stored with the migration
 * @param stored - Catalog read back from the scratch schema
 * @param steps - Statements of that migration, including `-- okm-allow`
 * @returns Findings in catalog order
 */
export function lintReprints(
  declared: Catalog,
  stored: Catalog,
  steps: readonly PlanStep[],
): readonly Finding[] {
  return reprintHits(declared, stored, steps).map((hit) =>
    finding(hit.severity, hit.code, hit.place, hit.reason),
  );
}

/**
 * Lints type preferences on the author catalog.
 *
 * @param source - Schema catalog `okm check` loaded
 * @returns One warning per column that prefers another type
 */
export function lintCatalog(source: Catalog): readonly Finding[] {
  const findings: Finding[] = [];
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    for (const rule of COLUMN_RULES) {
      const reason = rule.check(object);
      if (reason === undefined) continue;
      findings.push(finding(rule.severity, rule.code, columnPlace(object), reason));
    }
  }
  return findings;
}

/**
 * Lints each SQL file against the previous file's catalog.
 *
 * The walk starts at the first file, against an empty catalog, so a later
 * file sees the catalog the file before it left. The sibling `.catalog.json`
 * is the catalog after that file. When `pending` is passed, only those
 * migration ids contribute findings. The earlier files are still read.
 *
 * @param directory - Migrations directory. Missing means there are none
 * @param pending - Migration ids still to run. Omit to lint every file
 * @returns Findings, each place prefixed with the migration id
 */
export function lintMigrationDirectory(
  directory: string,
  pending?: ReadonlySet<string>,
): readonly Finding[] {
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  let before = catalog([]);
  const findings: Finding[] = [];
  for (const file of names) {
    const id = file.slice(0, -".sql".length);
    const plan = readMigrationPlan(join(directory, file));
    const after = parseCatalog(readFileSync(join(directory, `${id}.catalog.json`), "utf8"));
    if (pending === undefined || pending.has(id)) {
      for (const item of lintPlan(plan, before, after)) {
        findings.push({ ...item, place: `${id} ${item.place}` });
      }
    }
    before = after;
  }
  return findings;
}

/**
 * Prints findings one per line, in a form CI can grep.
 *
 * @param findings - Findings from {@link lintPlan} or {@link lintCatalog}
 * @returns The text, or `""` when there are none. A non-empty result ends in a newline
 */
export function formatFindings(findings: readonly Finding[]): string {
  if (findings.length === 0) return "";
  return `${findings.map(formatFinding).join("\n")}\n`;
}

/**
 * Reports whether any finding is an error.
 *
 * @param findings - Findings to scan
 * @returns `true` when generate, plan, check, or apply must fail
 */
export function hasError(findings: readonly Finding[]): boolean {
  return findings.some((item) => item.severity === "error");
}

/**
 * OKM1510 for an unresolved error finding.
 *
 * The message is the finding lines, so the failure text stays greppable.
 *
 * @param findings - Findings that include at least one error
 * @param fix - Fix text that replaces the registry text, when the caller has a better one
 * @returns The error apply, plan, and check throw before continuing
 */
export function lintRefusal(findings: readonly Finding[], fix?: string): OkmError {
  const doc = errorDoc("OKM1510");
  const error = new OkmError("OKM1510", formatFindings(findings).trim(), {
    fix: { summary: fix ?? doc?.fix ?? "Change the statement so the finding is gone." },
  });
  const step = findings.find((item) => item.place.startsWith("step "))?.place;
  if (step === undefined) return error;
  return attachCliDetail(error, { location: { step } });
}

/**
 * Fix text for the OKM1510 that `okm generate` throws for a pending migration that still has an error.
 *
 * It names each code that fired and its safe form, and says how an override
 * is acknowledged. A person does not hand-edit a migration.
 *
 * @param findings - Error findings of the pending migration
 * @returns One paragraph for `fix.summary`
 */
export function generateRefusalFix(findings: readonly Finding[]): string {
  const codes = [
    ...new Set(findings.filter((item) => item.severity === "error").map((item) => item.code)),
  ];
  const safe = codes.map(
    (code) =>
      `${code}: ${findings.find((item) => item.code === code)?.fix ?? errorDoc(code)?.fix ?? "change the statement."}`,
  );
  // A new required column is answered by --fill or a default, not by an override.
  const allowable = codes.filter((code) => code !== "OKM1525");
  const acknowledge =
    allowable.length === 0
      ? []
      : [
          `To acknowledge a step, delete the migration file and run okm generate again: answer its question in a terminal, or pass --ack ${allowable[0] ?? "CODE"}="<reason>".`,
        ];
  return [...safe, "okm migrate apply will refuse until it is fixed.", ...acknowledge].join(" ");
}

type Hit = {
  readonly code: string;
  readonly severity: LintSeverity;
  readonly reason: string;
};

function lintStep(
  step: PlanStep,
  number: number,
  before: Catalog,
  after: Catalog,
  existingTables: ReadonlySet<string>,
  earlier: readonly PlanStep[],
  later: readonly PlanStep[],
): readonly Finding[] {
  const texts = statementTexts(step);
  const multi = texts.length > 1;
  const earlierStatements = earlier.flatMap(contextSteps);
  const laterStatements = later.flatMap(contextSteps);
  const perStatement: {
    readonly place: string;
    readonly hits: readonly Hit[];
    readonly sql: string;
  }[] = [];
  const triggered = new Set<string>();
  texts.forEach((sql, index) => {
    const statement = multi ? withoutKind(step, sql) : withSql(step, sql);
    const hits: Hit[] = [];
    // Statements earlier in this step sit between the previous step and this
    // one. A write there is still between ADD COLUMN and VALIDATE.
    const earlierForStatement = [
      ...earlierStatements,
      ...texts.slice(0, index).map((prior) => withoutKind(step, prior)),
    ];
    for (const rule of STEP_RULES) {
      const input = {
        step: statement,
        before,
        after,
        existingTables,
        earlier: earlierForStatement,
        later: laterStatements,
      };
      if (rule.waived?.(input) === true) triggered.add(rule.code);
      for (const reason of rule.check(input)) {
        const hit = { code: rule.code, severity: rule.severity, reason };
        hits.push(hit);
        triggered.add(hit.code);
      }
    }
    if (statementMayReprint(statement.sql)) triggered.add(REPRINT_CODE);
    const place = multi
      ? `step ${String(number)} statement ${String(index + 1)}`
      : `step ${String(number)}`;
    perStatement.push({ place, hits, sql: statement.sql });
  });
  const silenced = new Set<string>();
  const findings: Finding[] = [];
  const stepPlace = `step ${String(number)}`;
  for (const allow of step.allows ?? []) {
    if (allow.reason.trim().length === 0 || allow.code.length === 0) {
      findings.push(finding("error", "OKM1510", stepPlace, "override needs a reason"));
      continue;
    }
    if (!triggered.has(allow.code)) {
      findings.push(
        finding(
          "error",
          "OKM1510",
          stepPlace,
          `override ${allow.code} does not match this statement`,
        ),
      );
      continue;
    }
    silenced.add(allow.code);
  }
  for (const item of perStatement) {
    for (const hit of item.hits) {
      if (silenced.has(hit.code)) continue;
      findings.push(
        finding(
          hit.severity,
          hit.code,
          item.place,
          hit.reason,
          replacedEnumFix(hit.code, earlier) ?? overlapFix(hit.code, item.sql),
        ),
      );
    }
  }
  return findings;
}

/** OKM1528 text for a `without overlaps` key: overlapping rows are not duplicates. */
function overlapFix(code: string, sql: string): string | undefined {
  if (code !== "OKM1528") return undefined;
  const query = overlapFinder(sql);
  return query === undefined
    ? undefined
    : `Find the overlapping rows with "${query.replace(/;$/, "")}", then move or delete them.`;
}

/**
 * OKM1513 text for the `drop type` that ends an enum swap.
 *
 * The plan renames the type, creates the new one, moves every column onto it
 * and only then drops the old one. "Move every column first" is already done,
 * so the way out is the override.
 */
function replacedEnumFix(code: string, earlier: readonly PlanStep[]): string | undefined {
  if (code !== "OKM1513") return undefined;
  const swapped = earlier.some(
    (step) =>
      step.kind === "recreate-enum" ||
      /^alter type\s+\S+\s+rename to\s+\S+_old\b/i.test(step.sql.trim()),
  );
  return swapped
    ? "This plan already moves every column onto the new type before it drops the old one, so no column is left on it. Confirm that each row with a removed label should take the label --replace gave it, then acknowledge the drop with --ack OKM1513=<reason>."
    : undefined;
}

/**
 * The statements of one step, lexed once.
 *
 * Every step is context for each step after it, so lexing on each use costs
 * the square of the step count. The cache is keyed by the step object, which
 * the lint run does not change.
 */
const lexed = new WeakMap<PlanStep, readonly string[]>();
const contexts = new WeakMap<PlanStep, readonly PlanStep[]>();

function statementsOf(step: PlanStep): readonly string[] {
  let statements = lexed.get(step);
  if (statements === undefined) {
    statements = sqlStatements(step.sql);
    lexed.set(step, statements);
  }
  return statements;
}

function statementTexts(step: PlanStep): readonly string[] {
  const statements = statementsOf(step);
  return statements.length === 0 ? [step.sql] : statements;
}

function contextSteps(step: PlanStep): readonly PlanStep[] {
  let steps = contexts.get(step);
  if (steps === undefined) {
    const statements = statementsOf(step);
    steps =
      statements.length === 0 || (statements.length === 1 && statements[0] === step.sql)
        ? [step]
        : statements.map((sql) => withSql(step, sql));
    contexts.set(step, steps);
  }
  return steps;
}

function withSql(step: PlanStep, sql: string): PlanStep {
  if (sql === step.sql) return step;
  return { ...step, sql };
}

function withoutKind(step: PlanStep, sql: string): PlanStep {
  const { kind: _kind, ...rest } = step;
  return { ...rest, sql };
}

function finding(
  severity: LintSeverity,
  code: string,
  place: string,
  reason: string,
  fix?: string,
): Finding {
  const doc = errorDoc(code);
  if (doc === undefined) throw new Error(`${code} missing from the error registry.`);
  return { severity, code, place, reason, fix: fix ?? doc.fix };
}

function formatFinding(item: Finding): string {
  return `${item.severity} ${item.code} ${item.place}: ${item.reason} -- fix: ${item.fix}`;
}

function tableNames(source: Catalog): ReadonlySet<string> {
  const names = new Set<string>();
  for (const object of source.objects) {
    if (object.kind === "table") names.add(object.identity.name);
  }
  return names;
}

function columnPlace(column: ColumnObject): string {
  return `${column.identity.parent.name}.${column.identity.name}`;
}
