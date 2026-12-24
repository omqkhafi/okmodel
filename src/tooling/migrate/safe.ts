/**
 * Safe DDL for a table that already exists (D193).
 *
 * A new table keeps the plain statements from `ddl.ts`. These shapes are only
 * for a table in the before-catalog: `NOT VALID` plus `VALIDATE`, a volatile
 * default split from column creation, and a unique or primary key built from
 * a concurrent unique index. Index create and drop are lowered by the dialect.
 *
 * The volatile-default fill is a backfill: one idempotent `UPDATE` per batch,
 * limited to rows where the new column is still null (D195).
 */

import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  ConstraintObject,
} from "../../contracts/catalog/types.js";
import { ddlStep } from "../../dialects/ddl-step.js";
import type { TypeHome } from "../../dialects/ddl.js";
import { columnType, createObjectSql, qualify } from "../../dialects/pg/ddl.js";
import { addKeyAction, keyIndexSql } from "../../dialects/pg/key-swap.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { notNullSteps } from "../../dialects/pg/table-safe.js";
import { nullFillUpdate, primaryKeyColumns, type BackfillSpec } from "./backfill.js";
import type { StepKind } from "./classify.js";

/** One statement the planner emits instead of the plain form. */
export type SafeStep = {
  readonly sql: string;
  readonly kind: StepKind;
  readonly action: "ddl" | "backfill";
  readonly lock: string;
  readonly transactional: boolean;
  /** Set on the volatile-default fill. The statement is one batch. */
  readonly backfill?: BackfillSpec;
};

const ACCESS = "ACCESS EXCLUSIVE";
const SHARE_ROW = "SHARE ROW EXCLUSIVE";
const SHARE_UPDATE = "SHARE UPDATE EXCLUSIVE";
const ROW = "ROW EXCLUSIVE";

/**
 * Built-in functions Postgres marks volatile.
 *
 * `gen_random_uuid()` and `uuidv7()` are not rows in the author catalog.
 * A function the catalog stores is read from that row instead.
 */
const VOLATILE_BUILTIN: ReadonlySet<string> = new Set([
  "clock_timestamp",
  "gen_random_uuid",
  "nextval",
  "random",
  "random_normal",
  "setval",
  "timeofday",
  "uuidv7",
]);

/**
 * Built-in functions Postgres marks stable.
 *
 * `now()` is `transaction_timestamp()`. A stable or constant default stays a
 * plain `ADD COLUMN`.
 */
const STABLE_BUILTIN: ReadonlySet<string> = new Set([
  "current_catalog",
  "current_date",
  "current_role",
  "current_schema",
  "current_time",
  "current_timestamp",
  "current_user",
  "localtime",
  "localtimestamp",
  "now",
  "session_user",
  "statement_timestamp",
  "transaction_timestamp",
]);

/**
 * The schema a table's statements name, by table name.
 *
 * A step for a table that exists takes this and no plain schema, so it cannot
 * write a table that declares a `namespace` into the plan's schema.
 */
export type SchemaOf = (table: string) => string;

/**
 * Safe steps for one object on a table that already exists.
 *
 * Returns `undefined` when the plain statement is already safe: a stable or
 * constant column default, an exclusion constraint, a `without overlaps` key,
 * or an object this rewrite does not cover.
 *
 * @param object - Object the plan is creating
 * @param schemaOf - Schema of each table
 * @param types - Where the plan's types are
 * @param catalogs - Before and after catalogs, for volatility and name clashes
 * @param batchSize - Rows per batch written on a volatile-default fill
 * @returns The replacement steps, or `undefined` to keep the plain statement
 */
export function stepsForExistingTable(
  object: CatalogObject,
  schemaOf: SchemaOf,
  types: TypeHome,
  catalogs: readonly Catalog[],
  batchSize: number,
): readonly SafeStep[] | undefined {
  if (object.kind === "constraint") return constraintSteps(object, schemaOf);
  if (object.kind === "column" && volatileDefault(object.definition.defaultExpression, catalogs)) {
    return volatileColumnSteps(object, schemaOf, types, catalogs, batchSize);
  }
  return undefined;
}

/**
 * Reports whether a default expression is volatile.
 *
 * A constant has no call. `now()` and the other stable builtins stay plain.
 * `gen_random_uuid()`, `uuidv7()`, and any other call the catalog marks
 * volatile are split. A call the catalog does not know is left plain.
 *
 * @param expression - Column `defaultExpression`, when the column has one
 * @param catalogs - Catalogs that may hold the called function
 * @returns `true` when adding the column with this default would rewrite existing rows
 */
export function volatileDefault(
  expression: string | undefined,
  catalogs: readonly Catalog[],
): boolean {
  if (expression === undefined) return false;
  const known = catalogVolatility(catalogs);
  for (const name of functionCalls(expression)) {
    const lower = name.toLowerCase();
    if (VOLATILE_BUILTIN.has(lower)) return true;
    if (STABLE_BUILTIN.has(lower)) continue;
    if (known.get(lower) === "volatile") return true;
  }
  return false;
}

/**
 * An exclusion has no `NOT VALID` form, and PostgreSQL has no `using index` for a
 * `without overlaps` key. Both keep the plain blocking statement from the dialect,
 * behind the overlap pre-check.
 */
function constraintSteps(
  object: ConstraintObject,
  schemaOf: SchemaOf,
): readonly SafeStep[] | undefined {
  const { constraintKind: kind, withoutOverlaps } = object.definition;
  if (kind === "exclusion" || withoutOverlaps === true) return undefined;
  if (kind === "unique" || kind === "primaryKey") return usingIndexSteps(object, schemaOf);
  return notValidSteps(object, schemaOf);
}

function notValidSteps(object: ConstraintObject, schemaOf: SchemaOf): readonly SafeStep[] {
  const schema = schemaOf(object.identity.parent.name);
  const plain = createObjectSql(object, schema);
  if (plain === undefined) return [];
  if (object.definition.enforced === false) {
    return [
      { sql: plain, kind: "add-constraint", action: "ddl", lock: ACCESS, transactional: true },
    ];
  }
  const table = qualify(schema, object.identity.parent.name);
  const name = quoteIdent(object.identity.name);
  const referenced = object.definition.references;
  const referencedTable =
    referenced === undefined
      ? undefined
      : qualify(schemaOf(referenced.parent.name), referenced.parent.name);
  // A check takes ACCESS EXCLUSIVE until the step commits. A foreign key takes
  // SHARE ROW EXCLUSIVE on both tables, which blocks writes but not reads.
  const addLock =
    referencedTable === undefined
      ? ACCESS
      : `${SHARE_ROW} on ${table}; ${SHARE_ROW} on ${referencedTable}`;
  const validateLock =
    referencedTable === undefined
      ? SHARE_UPDATE
      : `${SHARE_UPDATE}; ROW SHARE on ${referencedTable}`;
  // VALIDATE is its own committed step. In the same transaction as the add, the
  // lock the add took would stay until the whole scan finished.
  return [
    {
      sql: `${plain} not valid`,
      kind: "add-constraint",
      action: "ddl",
      lock: addLock,
      transactional: true,
    },
    {
      sql: `alter table ${table} validate constraint ${name}`,
      kind: "validate-constraint",
      action: "ddl",
      lock: validateLock,
      transactional: false,
    },
  ];
}

function usingIndexSteps(object: ConstraintObject, schemaOf: SchemaOf): readonly SafeStep[] {
  const schema = schemaOf(object.identity.parent.name);
  const table = qualify(schema, object.identity.parent.name);
  const { name } = object.identity;
  return [
    keyBuildStep(object, schema, name),
    {
      sql: `alter table ${table} ${addKeyAction(object, name, name)}`,
      kind: "add-constraint",
      action: "ddl",
      lock: ACCESS,
      transactional: true,
    },
  ];
}

/**
 * The concurrent build of the index a unique or primary key takes over.
 *
 * @param object - Declared key
 * @param schema - Schema of its table
 * @param indexName - Name the index is built under
 */
export function keyBuildStep(
  object: ConstraintObject,
  schema: string,
  indexName: string,
): SafeStep {
  return {
    sql: keyIndexSql(object, schema, indexName),
    kind: "create-index",
    action: "ddl",
    lock: SHARE_UPDATE,
    transactional: false,
  };
}

function volatileColumnSteps(
  column: ColumnObject,
  schemaOf: SchemaOf,
  types: TypeHome,
  catalogs: readonly Catalog[],
  batchSize: number,
): readonly SafeStep[] {
  const tableName = column.identity.parent.name;
  const schema = schemaOf(tableName);
  const table = qualify(schema, tableName);
  const name = quoteIdent(column.identity.name);
  const collate =
    column.definition.collation === undefined
      ? ""
      : ` collate ${quoteIdent(column.definition.collation)}`;
  const expression = column.definition.defaultExpression ?? "";
  const key = primaryKeyColumns(catalogs, tableName);
  const filled = nullFillUpdate(table, name, expression, key, batchSize);
  const backfill: BackfillSpec = filled.backfill;
  const steps: SafeStep[] = [
    {
      sql: `alter table ${table} add column ${name} ${columnType(column, types)}${collate}`,
      kind: "add-column",
      action: "ddl",
      lock: ACCESS,
      transactional: true,
    },
    {
      sql: `alter table ${table} alter column ${name} set default ${expression}`,
      kind: "set-default",
      action: "ddl",
      lock: ACCESS,
      transactional: true,
    },
    {
      sql: filled.sql,
      kind: "backfill-expand",
      action: "backfill",
      lock: ROW,
      transactional: false,
      backfill,
    },
  ];
  if (!column.definition.nullable) {
    steps.push(...notNullSteps(column, schema, catalogs));
  }
  return steps;
}

function catalogVolatility(
  catalogs: readonly Catalog[],
): ReadonlyMap<string, "volatile" | "stable" | "immutable"> {
  const map = new Map<string, "volatile" | "stable" | "immutable">();
  for (const source of catalogs) {
    for (const object of source.objects) {
      if (object.kind !== "function") continue;
      const name = object.identity.name.toLowerCase();
      const next = object.definition.volatility;
      const current = map.get(name);
      if (current === "volatile" || next === "volatile") map.set(name, "volatile");
      else if (current === undefined) map.set(name, next);
    }
  }
  return map;
}

/**
 * Function names called in an expression.
 *
 * Text inside single quotes is not a call. `schema.name(` keeps `name`.
 *
 * @param expression - SQL expression
 * @returns Names in call order, with their original spelling
 */
function functionCalls(expression: string): readonly string[] {
  const names: string[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression[index];
    if (char === "'") {
      index += 1;
      while (index < expression.length) {
        if (expression[index] === "'" && expression[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (expression[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char !== undefined && /[A-Za-z_]/.test(char)) {
      const start = index;
      index += 1;
      while (index < expression.length && /[\w$]/.test(expression[index] ?? "")) index += 1;
      let name = expression.slice(start, index);
      if (expression[index] === ".") {
        index += 1;
        const qualifier = index;
        while (index < expression.length && /[\w$]/.test(expression[index] ?? "")) index += 1;
        name = expression.slice(qualifier, index);
      }
      while (expression[index] === " ") index += 1;
      if (expression[index] === "(") names.push(name);
      continue;
    }
    index += 1;
  }
  return names;
}

/** Drops a trailing ` NOT VALID` marker the introspector appends. */
export function bareCheck(expression: string | undefined): string {
  if (expression === undefined) return "";
  const marker = " NOT VALID";
  return expression.endsWith(marker) ? expression.slice(0, -marker.length) : expression;
}
/**
 * Changes only deferrability, or only when the constraint is checked.
 *
 * One `ALTER CONSTRAINT` statement. No drop and no revalidation.
 *
 * @param changes - Constraints whose other fields already match
 * @param schemaOf - Schema of each table
 * @returns One step per constraint
 */
export function deferrableSteps(changes: readonly ConstraintObject[], schemaOf: SchemaOf) {
  const steps: ReturnType<typeof ddlStep>[] = [];
  for (const object of changes) {
    const tableName = object.identity.parent.name;
    const table = qualify(schemaOf(tableName), tableName);
    const name = quoteIdent(object.identity.name);
    const clause = object.definition.deferrable
      ? `deferrable initially ${object.definition.initially}`
      : "not deferrable";
    steps.push(
      ddlStep(
        `alter table ${table} alter constraint ${name} ${clause}`,
        "alter-constraint",
        "ddl",
        ACCESS,
      ),
    );
  }
  return steps;
}

/** `ALTER CONSTRAINT` on 19. Older servers drop the check and add it again. */
export function enforcementSteps(
  changes: readonly { readonly after: ConstraintObject }[],
  schemaOf: SchemaOf,
  postgres: number | undefined,
) {
  const steps: ReturnType<typeof ddlStep>[] = [];
  const major = postgres ?? 0;
  for (const change of changes) {
    const tableName = change.after.identity.parent.name;
    const table = qualify(schemaOf(tableName), tableName);
    const name = quoteIdent(change.after.identity.name);
    const off = change.after.definition.enforced === false;
    if (major >= 19) {
      steps.push(
        ddlStep(
          `alter table ${table} alter constraint ${name} ${off ? "not enforced" : "enforced"}`,
          "add-constraint",
          "ddl",
          ACCESS,
          true,
        ),
      );
      continue;
    }
    const expression = bareCheck(change.after.definition.expression);
    const note =
      "-- PostgreSQL 18 cannot ALTER CONSTRAINT enforcement, so this drops the check and adds it again.\n";
    steps.push(
      ddlStep(
        `${note}alter table ${table} drop constraint ${name}`,
        "drop-constraint",
        "ddl",
        ACCESS,
        true,
      ),
    );
    steps.push(
      ddlStep(
        `alter table ${table} add constraint ${name} check (${expression})${off ? " not enforced" : " not valid"}`,
        "add-constraint",
        "ddl",
        ACCESS,
        true,
      ),
    );
    if (!off) {
      steps.push(
        ddlStep(
          `alter table ${table} validate constraint ${name}`,
          "validate-constraint",
          "ddl",
          SHARE_UPDATE,
          false,
        ),
      );
    }
  }
  return steps;
}
