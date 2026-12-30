/**
 * DDL lowering seam.
 *
 * The planner decides which logical changes happen and in what order.
 * A dialect turns one logical change into the physical steps that apply it.
 * Postgres is the first implementation, in `src/dialects/pg/lower.ts`.
 *
 * This module is not a package export. SQLite and MySQL can implement
 * {@link DdlDialect} later without a planner edit.
 */

import {
  alterTableActions,
  foldSqlWords,
  hasWord,
  stripComments,
  UNREADABLE_ALTER_TABLE,
} from "./sql-scan.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  EventTriggerObject,
  ExtensionObject,
  FunctionObject,
  IndexObject,
  MaterializedViewObject,
  PolicyObject,
  PartitionChild,
  SearchLanguageObject,
  SequenceObject,
  TablePartition,
  TableObject,
  TriggerObject,
  TypeObject,
  ViewObject,
} from "../contracts/catalog/types.js";
import { OkmError } from "../contracts/error.js";
import {
  classOf,
  STEP_CLASS,
  STEP_KINDS,
  strictestClass,
  type MigrationClass,
  type StepKind,
  type StepWeight,
} from "./step-class.js";

/** How a dialect provides a feature. Matches the feature registry. */
export type DdlSupport = "native" | "emulated" | "refused";

/**
 * One emulated feature.
 *
 * `cost` is the registry's one-line note. The planner does not print it.
 */
export type DdlEmulatedNote = {
  readonly feature: string;
  /** What the emulation costs or changes, one line. */
  readonly cost: string;
};

/**
 * What `-- backfill` records on a physical step.
 *
 * Same shape as the migration header: quoted table, quoted key columns, batch size.
 */
type DdlBackfill = {
  /** Quoted schema-qualified table, as in the statement. */
  readonly table: string;
  /** Quoted key columns. */
  readonly key: readonly string[];
  /** Rows per batch. */
  readonly batch: number;
};

/** One `-- okm-allow CODE: reason` line above a statement. */
type DdlAllow = {
  readonly code: string;
  readonly reason: string;
};

/**
 * One physical statement a dialect returns for a logical change.
 *
 * The planner stores this as a plan step. It does not concatenate `sql`.
 */
export type DdlStep = {
  readonly sql: string;
  readonly class: MigrationClass;
  /**
   * Planner operation. Absent on a step built by hand.
   *
   * The class comes from this kind.
   */
  readonly kind?: StepKind;
  readonly action: "ddl" | "backfill";
  readonly lock: string;
  /**
   * Tables the statement names.
   *
   * Used to look up `pg_class.reltuples` when a plan is printed against a
   * reachable target. The plan text does not write this into a file.
   */
  readonly tables?: readonly string[];
  /**
   * Set when the step was emitted by a safe rewrite.
   *
   * Display only. A migration file does not record it.
   */
  readonly safeRewrite?: true;
  /**
   * `blocking` or `rewrite` when the step means downtime on a large table.
   *
   * A migration file records it as `-- weight:`. Apply stops over 100,000
   * rows unless `--allow-blocking` is passed.
   */
  readonly weight?: StepWeight;
  readonly transactional: boolean;
  /**
   * Set when the statement is a batched backfill.
   *
   * Absent on a data step written without that header.
   */
  readonly backfill?: DdlBackfill;
  /**
   * Set on an extension upgrade the planner could not check.
   *
   * Apply reads `pg_extension_update_paths` before any statement.
   */
  readonly path?: "unverified";
  /**
   * Set on `CREATE OR REPLACE` of a function whose signature did not change.
   *
   * The statement is expand. The flag says the body or the settings changed.
   */
  readonly behavior?: "change";
  /**
   * `-- okm-allow` lines on the step.
   *
   * A reason silences that code on every statement of the step.
   */
  readonly allows?: readonly DdlAllow[];
};

/**
 * One physical step {@link DdlDialect.lower} may return.
 *
 * `kind` is required. The class is {@link classOf} of that kind, and `sql`
 * is non-empty. {@link sealLowered} checks the class and the text.
 */
export type LoweredStep = Omit<DdlStep, "kind"> & {
  readonly kind: StepKind;
};

/**
 * Refuses a lowering the planner cannot trust.
 *
 * An empty list is a change with no statement. Every step that is present
 * needs SQL, a kind, the class of that kind, and SQL that matches the kind.
 *
 * @param steps - Steps from {@link DdlDialect.lower}
 * @returns The same steps
 * @throws OkmError OKM1559 when SQL is blank, the kind is missing, the class disagrees, or the SQL does not match the kind
 */
export function sealLowered(steps: readonly DdlStep[]): readonly LoweredStep[] {
  for (const step of steps) {
    if (
      typeof step !== "object" ||
      step === null ||
      typeof step.sql !== "string" ||
      step.sql.trim().length === 0
    ) {
      throw new OkmError("OKM1559", "The dialect returned a statement with no SQL.", {
        fix: { summary: "Each lowered statement has to contain SQL." },
      });
    }
    if (step.kind === undefined) {
      throw new OkmError(
        "OKM1559",
        `A lowered statement has no kind and was classed ${step.class}.`,
        { fix: { summary: "The statement class has to match its kind." } },
      );
    }
    if (classOf(step.kind) !== step.class) {
      throw new OkmError(
        "OKM1559",
        `Step kind ${step.kind} is ${classOf(step.kind)}, and the statement was classed ${step.class}.`,
        { fix: { summary: "The statement class has to match its kind." } },
      );
    }
    if (!statementMatchesKind(step.kind, step.sql)) {
      throw new OkmError("OKM1559", `Step kind ${step.kind} does not match its statement.`, {
        fix: { summary: "The statement has to match its kind." },
      });
    }
  }
  return steps as readonly LoweredStep[];
}

/**
 * Whether `sql` is a statement of `kind`.
 *
 * The text is compared after comments are removed and whitespace is collapsed.
 * `raw-sql` matches any statement. A safe rewrite is not sealed here.
 *
 * @param kind - Planner operation on the step
 * @param sql - Statement text
 * @returns `true` when the statement is that kind
 */
function statementMatchesKind(kind: StepKind, sql: string): boolean {
  if (!Object.hasOwn(STEP_CLASS, kind)) return false;
  const matcher = KIND_SQL[kind];
  const text = normalizedStatement(sql);
  return typeof matcher === "function" ? matcher(text) : matcher.test(text);
}

/**
 * One pattern per kind, matched against {@link normalizedStatement}.
 *
 * A kind that emits more than one statement shape (a check swap, row-level
 * security, default privileges) accepts each of those shapes. `drop-column`
 * is a function: it reads the actions of the statement
 * ({@link alterTableActions}), because `drop "note"` and `add column x, drop
 * column y` are column drops that a pattern over the whole text misses.
 */
const KIND_SQL: Readonly<Record<StepKind, RegExp | ((text: string) => boolean)>> = {
  "create-table": /^create (?:unlogged )?table\b/,
  "set-reloptions": /^alter table\b.*\b(?:set|reset)\s*\(/,
  "set-persistence": /^alter table\b.*\bset (?:unlogged|logged)\b/,
  "attach-partition": /^alter (?:table|index)\b.*\battach partition\b/,
  "drop-table": /^drop table\b/,
  "add-column": /^alter table\b.*\badd column\b/,
  "add-column-required": /^alter table\b.*\badd column\b/,
  "drop-column": (text) => {
    const actions = alterTableActions(text);
    return (
      actions !== undefined && actions !== UNREADABLE_ALTER_TABLE && actions.some(dropsColumnAction)
    );
  },
  "set-column-type": /^alter table\b.*\bset data type\b/,
  "set-generated": (text) =>
    /^alter table\b.*\bset expression\b/.test(text) || rebuildsGeneratedColumn(text),
  "drop-expression": /^alter table\b.*\bdrop expression\b/,
  "alter-constraint": /^alter table\b.*\balter constraint\b/,
  "set-not-null": /^alter table\b.*\bset not null\b/,
  "drop-not-null": /^alter table\b.*\bdrop not null\b/,
  "set-default": /^alter table\b.*\bset default\b/,
  "drop-default": /^alter table\b.*\bdrop default\b/,
  "add-identity": /^alter table\b.*\badd generated (?:always|by default) as identity\b/,
  "drop-identity": /^alter table\b.*\bdrop identity\b/,
  "set-identity-always": /^alter table\b.*\bset generated always\b/,
  "set-identity-by-default": /^alter table\b.*\bset generated by default\b/,
  "add-constraint": /^alter table\b.*\badd constraint\b/,
  "add-not-null-check": /^alter table\b.*\badd constraint\b/,
  "validate-constraint": /^alter table\b.*\bvalidate constraint\b/,
  "drop-constraint": /^alter table\b.*\bdrop constraint\b/,
  "drop-not-null-check": /^alter table\b.*\bdrop constraint\b/,
  "rename-constraint": /^alter table\b.*\brename constraint\b/,
  "widen-check": /^alter table\b.*\b(?:drop constraint|add constraint|validate constraint)\b/,
  "narrow-check": /^alter table\b.*\b(?:drop constraint|add constraint|validate constraint)\b/,
  "create-index": /^create (?:unique )?index\b/,
  comment: /^comment on\b/,
  "drop-index": /^drop index\b/,
  "rename-index": /^alter index\b.*\brename to\b/,
  "create-sequence": /^create sequence\b/,
  "alter-sequence": /^(?:alter sequence\b|select setval\()/,
  "seed-counter": /^insert into\b.*\bokm_ctr_/,
  "drop-sequence": /^drop sequence\b/,
  "create-enum": /^create type\b.*\bas enum\b/,
  "recreate-enum": /^create type\b.*\bas enum\b/,
  "add-enum-value": /^alter type\b.*\badd value\b/,
  "rename-enum": /^alter type\b.*\brename (?:value\b.*)?to\b/,
  "drop-enum": /^drop type\b/,
  "set-enum-column": /^alter table\b.*\balter column\b.*\btype\b/,
  "create-domain": /^create domain\b/,
  "drop-domain": /^drop (?:domain|type)\b/,
  "add-domain-check": /^alter domain\b.*\badd constraint\b/,
  "validate-domain-check": /^alter domain\b.*\bvalidate constraint\b/,
  "drop-domain-check": /^alter domain\b.*\bdrop constraint\b/,
  "rename-domain-check": /^alter domain\b.*\brename constraint\b/,
  "create-composite": /^create type\b.*\bas\s*\(/,
  "create-range": /^create type\b.*\bas range\b/,
  "drop-composite": /^drop type\b/,
  "add-attribute": /^alter type\b.*\badd attribute\b/,
  "drop-attribute": /^alter type\b.*\bdrop attribute\b/,
  "rename-attribute": /^alter type\b.*\brename attribute\b/,
  "alter-attribute": /^alter type\b.*\balter attribute\b/,
  "set-composite-column": /^alter table\b.*\balter column\b.*\btype\b/,
  // A configuration is created, then mapped by one statement per list of dictionaries.
  "create-search-language":
    /^(?:create text search configuration\b|alter text search configuration\b.*\badd mapping\b)/,
  "alter-search-language": /^alter text search configuration\b/,
  "drop-search-language": /^drop text search configuration\b/,
  "create-extension": /^create extension\b/,
  "drop-extension": /^drop extension\b/,
  "update-extension": /^alter extension\b.*\bupdate\b/,
  "move-extension": /^alter extension\b.*\bset schema\b/,
  "create-function": /^create (?:function|procedure)\b/,
  "drop-function": /^drop (?:function|procedure)\b/,
  "replace-function": /^create or replace (?:function|procedure)\b/,
  "create-trigger": /^create trigger\b/,
  "drop-trigger": /^drop trigger\b/,
  "replace-trigger": /^create or replace trigger\b/,
  "create-event-trigger": /^create event trigger\b/,
  "drop-event-trigger": /^drop event trigger\b/,
  "alter-event-trigger": /^alter event trigger\b.*\b(?:enable|disable)\b/,
  "rename-event-trigger": /^alter event trigger\b.*\brename to\b/,
  "alter-owner": /^alter (?:function|event trigger|table|schema)\b.*\bowner to\b/,
  "create-schema": /^create schema\b/,
  "create-view": /^create view\b/,
  "drop-view": /^drop view\b/,
  "replace-view": /^create or replace view\b/,
  "rename-view-column": /^alter view\b.*\brename column\b/,
  "create-matview": /^create materialized view\b/,
  "drop-matview": /^drop materialized view\b/,
  "refresh-matview": /^refresh materialized view\b/,
  "create-role": /^create role\b/,
  "alter-role": /^alter role\b/,
  grant: /^grant\b/,
  revoke: /^revoke\b/,
  "grant-default": /^alter default privileges\b/,
  "revoke-default": /^alter default privileges\b.*\brevoke\b/,
  "rename-table": /^alter table\b.*\brename to\b/,
  // A counter's functions move with its table.
  "set-table-schema": /^alter (?:table|function)\b.*\bset schema\b/,
  "rename-column": /^alter table\b.*\brename column\b/,
  "rename-sequence": /^alter sequence\b.*\brename to\b/,
  "backfill-expand": /^update\b/,
  "backfill-contract": /^update\b/,
  "enable-rls":
    /^alter table\b.*\b(?:enable row level security|(?<!no )force row level security)\b/,
  "create-policy": /^create policy\b/,
  "alter-policy": /^alter policy\b/,
  "policy-public": /^(?:create|alter) policy\b.*\bto public\b/,
  "drop-policy": /^drop policy\b/,
  "disable-rls": /^alter table\b.*\b(?:disable row level security|no force row level security)\b/,
  "raw-sql": /.+/,
};

/**
 * Class `okm generate` would store for this statement.
 *
 * An `ALTER TABLE` is read one action at a time, the actions being the
 * top-level comma-separated parts ({@link alterTableActions}). Each action
 * is classified on its own and the statement takes the strictest class that
 * was decided. A column drop is contract whatever the step kind says. An
 * `ALTER TABLE` whose head cannot be read, or that ends inside a quote, a
 * comment, or a dollar quote, is `unclassified`, never `undefined`: it may
 * lose data, and a spelling the reader does not know is refused on a
 * protected target instead of applied.
 *
 * Any other statement: when `kind` is set, is not `raw-sql`, and the
 * statement matches that kind, the class is {@link classOf}. That is the
 * planner's own classifier. Otherwise every kind except `raw-sql` is
 * matched. One shared class is returned. Kinds that overlap and disagree
 * return `undefined` so a header is not strengthened past the SQL.
 *
 * A statement that no kind matches and that starts with `delete`,
 * `truncate`, or `drop` is `unclassified`: it can lose data, and the SQL
 * does not say what. `drop schema`, `drop owned`, `drop role`, and `drop rule`
 * are such statements, and every `drop` the planner emits matches a kind.
 * A statement that starts with `with` or `merge` and holds a `delete` outside
 * a string, a comment, or a dollar quote is `unclassified` too: a CTE delete
 * and `WHEN MATCHED THEN DELETE` lose rows. A `with` that only selects stays
 * undecided. No other verb is read that way.
 *
 * @param sql - Statement text
 * @param kind - Kind from the step header, when the file has one
 * @returns The class, or `undefined` when the SQL does not decide one
 */
export function classFromStatement(sql: string, kind?: StepKind): MigrationClass | undefined {
  const lexed = lexedStatement(sql);
  const actions = alterTableActions(lexed.text);
  if (actions === undefined) return classOfWhole(sql, kind);
  if (actions === UNREADABLE_ALTER_TABLE || lexed.open) return "unclassified";
  if (kind === "set-generated" && rebuildsGeneratedColumn(lexed.text)) return classOf(kind);
  const decided: MigrationClass[] = [];
  for (const action of actions) {
    const own = dropsColumnAction(action)
      ? classOf("drop-column")
      : classOfWhole(`alter table t ${action}`, kind);
    if (own !== undefined) decided.push(own);
  }
  return decided.length === 0 ? undefined : strictestClass(decided);
}

/**
 * Whether an `ALTER TABLE` statement drops a column.
 *
 * `lint` and the apply class share this recogniser, so OKM1512 and the
 * protected-target refusal cannot disagree. Every action is read, so
 * `add column x integer, drop column note` and `drop note` (no `COLUMN`) are
 * drops. A `set-generated` step that drops a generated column and adds it again
 * is not one: the server computes every value again.
 *
 * @param sql - One statement
 * @param kind - Kind from the step header, when the file has one
 * @returns `true` when any action of an `ALTER TABLE` drops a column
 */
export function dropsColumn(sql: string, kind?: StepKind): boolean {
  if (kind === "set-generated" && rebuildsGeneratedColumn(normalizedStatement(sql))) return false;
  return statementMatchesKind("drop-column", sql);
}

function classOfWhole(sql: string, kind: StepKind | undefined): MigrationClass | undefined {
  if (kind !== undefined && kind !== "raw-sql" && statementMatchesKind(kind, sql)) {
    return classOf(kind);
  }
  const found = new Set<MigrationClass>();
  for (const candidate of STEP_KINDS) {
    if (candidate === "raw-sql" || !statementMatchesKind(candidate, sql)) continue;
    found.add(classOf(candidate));
    if (found.size > 1) return undefined;
  }
  if (found.size === 1) return [...found][0];
  const normalized = normalizedStatement(sql);
  if (/^(?:with|merge)\b/.test(normalized) && hasWord(normalized, "delete")) return "unclassified";
  return /^(?:delete|truncate|drop)\b/.test(normalized) ? "unclassified" : undefined;
}

/**
 * Whether one `ALTER TABLE` action drops a column.
 *
 * `DROP [COLUMN] [IF EXISTS] name` is the only action that starts with
 * `drop` besides `DROP CONSTRAINT`. `COLUMN` is optional, so `drop note`
 * drops a column. The other drops (`default`, `not null`, `identity`,
 * `expression`) only exist after `alter column x`. A bare `drop identity`
 * is a column named `identity`.
 */
function dropsColumnAction(action: string): boolean {
  return /^drop\b/.test(action) && !/^drop constraint\b/.test(action);
}

/**
 * Whether the text is exactly `drop column x, add column x ... generated always as (...) stored`.
 *
 * @param text - One normalized statement
 */
function rebuildsGeneratedColumn(text: string): boolean {
  const actions = alterTableActions(text);
  if (actions === undefined || actions === UNREADABLE_ALTER_TABLE || actions.length !== 2) {
    return false;
  }
  const [drop = "", add = ""] = actions;
  const name = /^drop column ("(?:[^"]|"")*"|[a-z_][\w$]*)$/.exec(drop)?.[1];
  if (name === undefined || !add.startsWith(`add column ${name} `)) return false;
  return /\bgenerated always as \(.*\) stored\b/.test(foldSqlWords(add, { mask: true }));
}

/**
 * Comments removed, whitespace collapsed, unquoted words folded, and whether a
 * quote, block comment, or dollar quote was left open.
 *
 * The comment rules and the fold are the shared scanner's
 * ({@link stripComments}, {@link foldSqlWords}). The fold runs after the
 * lexer has read the original text, so a dollar tag, a string, an `E''` body,
 * and a quoted identifier keep their case. A statement that `sqlStatements`
 * already cleaned comes back unchanged apart from that fold.
 */
function lexedStatement(sql: string): { readonly text: string; readonly open: boolean } {
  const lexed = stripComments(sql);
  return { text: foldSqlWords(lexed.text).replace(/\s+/g, " ").trim(), open: lexed.open };
}

/** Comments removed, whitespace collapsed, unquoted words folded. */
function normalizedStatement(sql: string): string {
  return lexedStatement(sql).text;
}

/**
 * Accepts a lowering only when it is at least one trusted statement.
 *
 * A missing result, an empty list, or a step with no SQL is OKM1559. An
 * empty list used to drop the change.
 *
 * @param lowered - Whatever {@link DdlDialect.lower} returned
 * @returns The sealed steps
 * @throws OkmError OKM1559
 */
export function requireLowered(lowered: unknown): readonly LoweredStep[] {
  if (!Array.isArray(lowered) || lowered.length === 0) {
    throw new OkmError("OKM1559", "The dialect returned no statement for a change.", {
      fix: { summary: "The lowering for this change has to return at least one statement." },
    });
  }
  return sealLowered(lowered as readonly DdlStep[]);
}

/**
 * One logical catalog change.
 *
 * A dialect returns zero or more physical steps for one variant. Table,
 * column, constraint, index, type, extension, routine, view, policy,
 * privilege, sequence, check, and row-rewrite changes lower here. `pending`
 * stays for a change a dialect has nothing to emit for.
 */
type LogicalOperation =
  | { readonly op: "pending" }
  | {
      readonly op: "rename-table";
      readonly schema: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      /** `alter table from.name set schema schema`. The indexes, constraints, owned sequences, and policies move with it. */
      readonly op: "set-table-schema";
      readonly from: string;
      readonly name: string;
      readonly schema: string;
    }
  | {
      readonly op: "rename-column";
      readonly schema: string;
      readonly table: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "rename-constraint";
      readonly schema: string;
      readonly table: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "rename-index";
      readonly schema: string;
      readonly from: string;
      readonly to: string;
      /** The parent table, when it is partitioned. Its partitions' indexes are renamed too. */
      readonly partitioned?: TableObject;
    }
  | {
      readonly op: "drop-table";
      readonly object: TableObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-column";
      readonly object: ColumnObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-constraint";
      readonly object: ConstraintObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-table";
      readonly table: TableObject;
      readonly catalog: Catalog;
      readonly schema: string;
    }
  | {
      readonly op: "set-table-storage";
      readonly schema: string;
      readonly before: TableObject;
      readonly after: TableObject;
    }
  | {
      readonly op: "add-column";
      readonly column: ColumnObject;
      readonly schema: string;
      /** True when the parent table is created in this same plan. */
      readonly tableIsNew: boolean;
    }
  | {
      /** A stored generated column dropped and added again for a new expression. */
      readonly op: "rebuild-generated";
      readonly column: ColumnObject;
      readonly schema: string;
    }
  | {
      readonly op: "add-constraint";
      readonly constraint: ConstraintObject;
      readonly schema: string;
      /** True when the parent table is created in this same plan. */
      readonly tableIsNew: boolean;
    }
  | {
      readonly op: "comment";
      readonly object: CatalogObject;
      readonly schema: string;
      /** `null` clears a comment OKM previously wrote. */
      readonly text: string | null;
    }
  | {
      readonly op: "create-index";
      readonly index: IndexObject;
      readonly schema: string;
      /**
       * True when the parent table already exists.
       *
       * The dialect chooses a non-blocking build when it can.
       */
      readonly onExistingTable: boolean;
      /** The parent table, when it is partitioned at this point of the plan. */
      readonly partitioned?: TableObject;
      /** That table as the target has it, for a plan of one database. */
      readonly live?: LivePartition;
      /** `live` has this index, and a build that stopped left it invalid. The plan finishes it. */
      readonly resume?: boolean;
    }
  | {
      readonly op: "attach-partition";
      readonly schema: string;
      readonly table: TableObject;
      readonly catalog: Catalog;
      readonly children: readonly PartitionChild[];
      /** Grandchildren added to a sub-partitioned child that already exists. */
      readonly inside: readonly {
        readonly child: PartitionChild;
        readonly missing: readonly PartitionChild[];
      }[];
    }
  | {
      readonly op: "convert-partition";
      readonly schema: string;
      readonly table: TableObject;
      readonly catalog: Catalog;
      readonly before: Catalog;
      readonly attach: PartitionChild;
      readonly others: readonly PartitionChild[];
      /** Constraints of the table whose definition differs between the two catalogs. */
      readonly changed: ReadonlySet<string>;
    }
  | {
      /** A key or foreign key for a table that is already partitioned. */
      readonly op: "partition-constraint";
      readonly schema: string;
      readonly table: TableObject;
      readonly constraint: ConstraintObject;
      /** `build` makes a key's indexes while an old key stands. `adopt` is the rest. */
      readonly stage: "build" | "adopt";
      /** An old key stands during the builds. */
      readonly swap: boolean;
      /** Foreign keys that stand on a relation by themselves. */
      readonly held?: ReadonlySet<string>;
    }
  | {
      readonly op: "drop-index";
      readonly index: IndexObject;
      readonly schema: string;
      /**
       * True when the parent table remains.
       *
       * The dialect chooses a non-blocking drop when it can. The planner
       * still decides whether that drop waits for a replacement build.
       */
      readonly onExistingTable: boolean;
      /** True when the parent table is partitioned at this point of the plan. */
      readonly partitioned?: boolean;
    }
  | {
      readonly op: "alter-column";
      /** Column already applied, with alias spellings aligned to `after`. */
      readonly before: ColumnObject;
      readonly after: ColumnObject;
      readonly schema: string;
      /** Before and after catalogs, for the not-null check name. */
      readonly catalogs: readonly Catalog[];
    }
  | {
      /** A stored generated column set to the expression it has, so it is computed again. */
      readonly op: "recompute-generated";
      readonly column: ColumnObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-type";
      readonly object: TypeObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-type";
      readonly object: TypeObject;
      readonly schema: string;
    }
  | {
      readonly op: "add-enum-values";
      readonly schema: string;
      readonly name: string;
      readonly before: readonly string[];
      readonly after: readonly string[];
    }
  | {
      /** One label renamed in place. Catalog only: no table is read or rewritten. */
      readonly op: "rename-enum-value";
      readonly schema: string;
      readonly name: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "replace-enum";
      readonly schema: string;
      readonly name: string;
      readonly labels: readonly string[];
      /**
       * Columns that must be cast onto the recreated type, in planner order.
       *
       * A default is dropped before the type changes and set again after,
       * because PostgreSQL cannot cast a default to the new type.
       */
      readonly columns: readonly {
        readonly table: string;
        /** The schema of the table, when it is not the change's `schema`. */
        readonly schema?: string;
        readonly column: string;
        readonly defaultExpression?: string;
        readonly hadDefault?: boolean;
        /**
         * Removed labels this column replaces with a label the old type lacks.
         *
         * The old type cannot hold the replacement, so no update can run
         * before the swap. The cast maps `from` to `to` while the type changes.
         */
        readonly moves?: readonly { readonly from: string; readonly to: string }[];
      }[];
    }
  | {
      readonly op: "alter-domain-check";
      readonly schema: string;
      readonly name: string;
      readonly expression: string;
    }
  | {
      readonly op: "add-attribute";
      readonly schema: string;
      readonly type: string;
      readonly name: string;
      readonly dataType: string;
      readonly comment?: string;
    }
  | {
      readonly op: "drop-attribute";
      readonly schema: string;
      readonly type: string;
      readonly name: string;
    }
  | {
      readonly op: "rename-attribute";
      readonly schema: string;
      readonly type: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "alter-attribute";
      readonly schema: string;
      readonly type: string;
      readonly name: string;
      readonly dataType: string;
    }
  | {
      readonly op: "rename-type";
      readonly schema: string;
      readonly from: string;
      readonly to: string;
      readonly multirangeFrom: string;
      readonly multirangeTo: string;
    }
  | {
      readonly op: "swap-range";
      readonly schema: string;
      readonly name: string;
      readonly subtype: string;
      readonly subtypeDiff?: string;
      readonly collation?: string;
      readonly multirange: string;
      readonly columns: readonly {
        readonly table: string;
        /** The schema of the table, when it is not the change's `schema`. */
        readonly schema?: string;
        readonly column: string;
        readonly defaultExpression?: string;
      }[];
    }
  | {
      readonly op: "swap-composite";
      readonly schema: string;
      readonly name: string;
      readonly fields: readonly { readonly name: string; readonly dataType: string }[];
      readonly columns: readonly {
        readonly table: string;
        /** The schema of the table, when it is not the change's `schema`. */
        readonly schema?: string;
        readonly column: string;
        readonly defaultExpression?: string;
      }[];
    }
  | {
      readonly op: "fill-attribute";
      readonly schema: string;
      readonly table: string;
      readonly column: string;
      readonly field: string;
      readonly expression: string;
    }
  | {
      readonly op: "comment-view-column";
      readonly schema: string;
      readonly view: string;
      readonly column: string;
      readonly text: string | null;
    }
  | {
      readonly op: "comment-attribute";
      readonly schema: string;
      readonly type: string;
      readonly field: string;
      readonly text: string | null;
    }
  | {
      readonly op: "create-search-language" | "drop-search-language";
      readonly object: SearchLanguageObject;
      readonly schema: string;
    }
  | {
      readonly op: "alter-search-language";
      readonly before: SearchLanguageObject;
      readonly after: SearchLanguageObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-extension";
      readonly object: ExtensionObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-extension";
      readonly object: ExtensionObject;
      readonly schema: string;
    }
  | {
      readonly op: "move-extension";
      readonly name: string;
      readonly schema: string;
    }
  | {
      readonly op: "update-extension";
      readonly name: string;
      readonly version: string;
    }
  | {
      readonly op: "create-function";
      readonly object: FunctionObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-function";
      readonly object: FunctionObject;
      readonly schema: string;
    }
  | {
      readonly op: "replace-function";
      readonly object: FunctionObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-trigger";
      readonly object: TriggerObject;
      /** Schema of the table. */
      readonly schema: string;
      /** The plan's schema, where a called function without its own namespace lives. */
      readonly planSchema: string;
    }
  | {
      readonly op: "replace-trigger";
      readonly object: TriggerObject;
      /** Schema of the table. */
      readonly schema: string;
      /** The plan's schema, where a called function without its own namespace lives. */
      readonly planSchema: string;
    }
  | {
      readonly op: "drop-trigger";
      readonly object: TriggerObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-event-trigger";
      readonly object: EventTriggerObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-event-trigger";
      readonly object: EventTriggerObject;
      readonly schema: string;
    }
  | {
      readonly op: "alter-event-trigger";
      readonly name: string;
      readonly enabled: "origin" | "disabled" | "replica" | "always";
      readonly schema: string;
    }
  | {
      readonly op: "rename-event-trigger";
      readonly from: string;
      readonly to: string;
      readonly schema: string;
    }
  | {
      readonly op: "alter-owner";
      readonly kind: "function" | "event trigger";
      readonly sql: string;
      readonly owner: string;
      readonly schema: string;
    }
  | {
      readonly op: "create-schema";
      readonly name: string;
      readonly schema: string;
    }
  | {
      readonly op: "create-view";
      readonly object: ViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-view";
      readonly object: ViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "replace-view";
      readonly object: ViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "rename-view-column";
      readonly object: ViewObject;
      readonly schema: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "create-matview";
      readonly object: MaterializedViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-matview";
      readonly object: MaterializedViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "refresh-matview";
      readonly object: MaterializedViewObject;
      readonly schema: string;
    }
  | {
      readonly op: "create-policy";
      readonly object: PolicyObject;
      readonly schema: string;
    }
  | {
      readonly op: "alter-policy";
      readonly object: PolicyObject;
      readonly schema: string;
      /** Only the role list moved, so the statement names `TO` alone. */
      readonly toOnly?: true;
    }
  | {
      readonly op: "drop-policy";
      readonly object: PolicyObject;
      readonly schema: string;
    }
  | {
      readonly op: "privileges";
      readonly phase: "revoke" | "prepare" | "grant";
      readonly before: readonly CatalogObject[];
      readonly after: readonly CatalogObject[];
      readonly schema: string;
      /** Identity keys this plan drops and creates again. */
      readonly recreated: readonly string[];
    }
  | {
      readonly op: "create-sequence";
      readonly object: SequenceObject;
      readonly schema: string;
    }
  | {
      readonly op: "drop-sequence";
      readonly object: SequenceObject;
      readonly schema: string;
    }
  | {
      readonly op: "rename-sequence";
      readonly schema: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly op: "swap-check";
      readonly schema: string;
      readonly table: string;
      readonly name: string;
      readonly expression: string;
      readonly kind: "narrow-check" | "widen-check";
    }
  | {
      readonly op: "rewrite-values";
      readonly schema: string;
      readonly table: string;
      readonly column: string;
      readonly from: string;
      readonly to: string | null;
      readonly cast: boolean;
      /** Batch predicate. The planner owns the `$1` / `$2` header. */
      readonly predicate: string;
      /** Quoted key columns, in primary-key order. */
      readonly key: readonly string[];
      readonly batch: number;
      readonly kind: "backfill-expand" | "backfill-contract";
    };

/**
 * Where the plan's managed types are. A type does not take its table's schema,
 * so a change carries this beside `schema`.
 */
export type TypeHome = {
  /** The plan's schema. */
  readonly schema: string;
  /** Names of the managed types, multiranges included. */
  readonly names: ReadonlySet<string>;
};

/** One logical change, with the type home a planner gives it. */
export type LogicalChange = LogicalOperation & { readonly types?: TypeHome };
/**
 * Dialect DDL lowering and the feature questions the planner is allowed to ask.
 *
 * The planner does not import a feature registry. It calls {@link DdlDialect.support}
 * and {@link DdlDialect.refuseUnsupported}.
 */
export type DdlDialect = {
  /** Dialect name used when a feature is refused. */
  readonly name: string;
  /**
   * Support recorded for one feature key.
   *
   * @param feature - Dotted registry key
   * @returns The registry support, or `undefined` when the key is absent
   */
  support(feature: string): DdlSupport | undefined;
  /**
   * Features of `catalog` this dialect knows how to read.
   *
   * @param catalog - Catalog the planner is about to diff
   * @returns Feature keys this dialect's registry understands
   */
  featuresUsed(catalog: Catalog): readonly string[];
  /**
   * Prints held generated expressions before the planner diffs the catalog.
   *
   * @param catalog - Catalog the planner is about to diff
   */
  prepare?(catalog: Catalog): void;
  /**
   * Refuses a feature this dialect marks `refused`.
   *
   * @param features - Keys to check. A refused key throws
   * @returns Emulation notes for the keys that are emulated
   * @throws OkmError OKM1860 when a key is refused
   */
  refuseUnsupported(features: readonly string[]): readonly DdlEmulatedNote[];
  /**
   * Physical steps for one logical change.
   *
   * Each step has non-empty SQL, a kind, and the class of that kind.
   * {@link sealLowered} refuses anything else with OKM1559.
   *
   * @param change - What changed. The dialect decides how many statements that is
   * @returns Steps in apply order. Empty when the change needs no statement
   * @throws OkmError OKM1559 when a step has no SQL, no kind, or a class that disagrees with the kind
   */
  lower(change: LogicalChange): readonly LoweredStep[];
  /**
   * Whether `from` and `to` are one casing of each other.
   *
   * Absent when the dialect does not spell names. The planner uses it to
   * name casing as the cause of an unexplained rename.
   *
   * @param from - Name that would be dropped
   * @param to - Name that would be added
   * @returns `true` when one casing of either name is the other
   */
  sameCasing?(from: string, to: string): boolean;
  /**
   * Where the types these catalogs manage are.
   *
   * Absent when the dialect has no types of its own.
   *
   * @param catalogs - Previous and next catalog
   * @param schema - Schema the plan writes types in
   * @returns The schema and the names of the managed types
   */
  typeHome?(catalogs: readonly Catalog[], schema: string): TypeHome;
  /**
   * Writes each cast to a managed type with the schema the type is in.
   *
   * @param sql - One statement of a finished plan
   * @param types - What {@link DdlDialect.typeHome} returned
   * @returns The statement, unchanged when it casts to no managed type
   */
  qualifyCasts?(sql: string, types: TypeHome): string;
  /**
   * Whether changing a column from one type to another leaves its storage as it is.
   *
   * Absent when the dialect never keeps storage. The planner then rebuilds
   * every index and key that reads a retyped column.
   *
   * @param before - Type the column has
   * @param after - Type the schema declares
   * @returns `true` when the change is catalog-only
   */
  keepsStorage?(before: string, after: string): boolean;
  /**
   * What a partition declaration change means for an existing table.
   *
   * Absent when the dialect has no partitions. The planner then diffs the
   * table as a plain table.
   *
   * @param before - Partition stored on the previous catalog, if any
   * @param after - Partition stored on the next catalog, if any
   * @returns Same, children to attach, or a plain-table conversion
   */
  partitionChange?(
    before: TablePartition | undefined,
    after: TablePartition | undefined,
  ): PartitionPlan;
  /**
   * Names that still point at a table, so it cannot be converted.
   *
   * @param table - Table name
   * @param catalog - Catalog that still holds the dependents
   * @returns Blocker descriptions. Empty when the conversion can proceed
   */
  partitionBlockers?(table: string, catalog: Catalog): readonly string[];
  /**
   * Constraints the conversion of a table puts on the new parent. The planner adds no others.
   *
   * @param table - Table name
   * @param after - Catalog the declaration compiled
   * @param before - Catalog that holds the plain table
   * @param changed - Constraints whose definition differs
   * @returns Constraint names
   */
  partitionCovers?(
    table: string,
    after: Catalog,
    before: Catalog,
    changed: ReadonlySet<string>,
  ): readonly string[];
};

/** One index a relation of a partitioned table has now. */
export type LiveIndex = {
  readonly name: string;
  readonly valid: boolean;
  /** The definition with no name and no table, so two levels of one index compare equal. */
  readonly body: string;
  /** The index one level up that it is attached to. */
  readonly parent?: string;
};

/** A partitioned table or one partition of it, as the database has it. */
export type LivePartition = {
  readonly name: string;
  readonly partitioned: boolean;
  readonly parts: readonly LivePartition[];
  readonly indexes: readonly LiveIndex[];
};

/** Each partitioned table of a database, by {@link livePartitionKey}. */
export type LivePartitions = ReadonlyMap<string, LivePartition>;

/**
 * Key of a table in {@link LivePartitions}.
 *
 * @param schema - Concrete schema
 * @param table - Table name
 */
export function livePartitionKey(schema: string, table: string): string {
  return JSON.stringify([schema, table]);
}

/** What a partition declaration change means. The planner does not import a dialect file to learn it. */
type PartitionPlan =
  | { readonly kind: "same" }
  | {
      readonly kind: "attach";
      readonly missing: readonly PartitionChild[];
      readonly inside: readonly {
        readonly child: PartitionChild;
        readonly missing: readonly PartitionChild[];
      }[];
    }
  | {
      readonly kind: "convert";
      readonly attach: PartitionChild;
      readonly others: readonly PartitionChild[];
    };
