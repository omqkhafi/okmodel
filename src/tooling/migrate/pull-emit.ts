/**
 * Turns an introspected catalog into table files and a schema file.
 *
 * `schema()` is the only writer. Functions, triggers, and views are written
 * beside the tables. A kind it cannot store is returned, with the SQL the
 * catalog already holds, and is not guessed.
 */

import { relative, dirname } from "node:path";

import { caseName, type Casing } from "../../dialects/pg/casing.js";
import {
  sameDictionaries,
  SEARCH_TOKENS,
  SHIPPED_SEARCH_LANGUAGES,
  shippedSearchMapping,
} from "../../contracts/catalog/search-language.js";
import { isComposite } from "../../contracts/catalog/composite.js";
import { isGeneratedCompositeCheck } from "../../dialects/pg/composite-mark.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { deterministicName } from "../../contracts/catalog/identifier.js";
import { catalog } from "../../contracts/catalog/build.js";
import { renderCatalog } from "../../dialects/pg/ddl.js";
import { storageOptionLine } from "../../dialects/pg/storage.js";
import { isWatchFunctionName, isWatchTriggerName } from "../../dialects/pg/watch-ddl.js";
import { VIA_MARK, VIA_MOVE } from "../../dialects/pg/watch-path.js";
import { isManagedFeedTable, keepFromComment } from "../../dialects/pg/watch-feed-ddl.js";
import { partitionOptions, usesSentinels, type PartitionFacts } from "./pull-partition.js";
import { counted, plural } from "./plural.js";
import type { PulledTenancy } from "./pull-tenancy.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  IndexObject,
  PolicyObject,
  SequenceObject,
  SeriesReset,
  TableObject,
  SearchToken,
} from "../../contracts/catalog/types.js";
import {
  avoidImportBinding,
  planRoutines,
  routineDeclarations,
  triggerDeclarations,
  type RenderedDeclaration,
  type RoutinePlan,
  type RoutineVerdict,
} from "./pull-routines.js";
import { handleWriter, type HandleWriter } from "./pull-handles.js";
import {
  layoutPull,
  mergedImports,
  type LaidFile,
  type Layout,
  type TableDeclaration,
} from "./pull-layout.js";
import {
  jsKey,
  pulledTypes,
  type PulledTypes,
  RESERVED,
  typeCall,
  typeImports,
} from "./pull-types.js";
import { sqlTemplate } from "./sql-template.js";

/** One file `okm pull` writes. */
export type PullFile = {
  /** Absolute path. */
  readonly path: string;
  /** Source text, before the project formatter runs. */
  readonly text: string;
};

/** One object the schema file does not declare. */
export type PullSkip = {
  /** {@link identityKey} of the catalog object. */
  readonly key: string;
  /** Catalog kind, or `column` for a type `table()` cannot build. */
  readonly kind: string;
  /** `table.column`, or the object name. */
  readonly label: string;
  /** Why this step left it out. */
  readonly reason: string;
  /** SQL from the catalog. Empty when the kind has no statement of its own. */
  readonly sql: string;
};

/** Extension written on relative imports. Files on disk stay `.ts`. */
export type PullImportExt = "ts" | "js" | "none";

/** Where the schema file and the table files go. */
export type PullLayout = {
  /** Absolute path of the schema module. */
  readonly schemaFile: string;
  /** Absolute directory of one file per table. */
  readonly tablesDir: string;
};

/** Files to write, and the objects those files leave out. */
export type PullEmission = {
  readonly files: readonly PullFile[];
  readonly skipped: readonly PullSkip[];
  /** Scratch results for the routines the files declare. */
  readonly verdicts: readonly RoutineVerdict[];
  /**
   * `table.column (constraint)` for each column the database holds as
   * `NOT NULL … NOT VALID` (PostgreSQL 18). The files declare it nullable.
   */
  readonly unvalidated: readonly string[];
  /**
   * `table.column: serial` (or `smallserial`, `bigserial`) for each column whose default is the
   * sequence it owns. The files declare it as a `sequence()` column of the same width.
   */
  readonly serials: readonly string[];
  /**
   * `table.column` or a table name whose cased key does not spell the
   * database name. Empty when casing is omitted.
   */
  readonly renames: readonly string[];
  /** Calls written as text that the migration of this pull may not create in order. */
  readonly findings: readonly string[];
  readonly counts: {
    readonly tables: number;
    readonly functions: number;
    readonly triggers: number;
    readonly views: number;
    readonly materializedViews: number;
  };
};

/** What a table pulled beside tenancy says about having no key. */
const GLOBAL_REASON = "pulled: the table has no tenant key column";

/** What a pulled `.global()` index or unique says: the database holds it without the key. */
const GLOBAL_SHAPE_REASON = "pulled: the database does not lead it with the tenant key";

/** One relation a `via()` path walks, on the table that declares it. */
type PathRelation = { readonly name: string; readonly parent: string; readonly local: string };

/** The `via()` text of a table, and the relations it declares for its own and other paths. */
type TablePath = { via?: string; readonly relations: PathRelation[] };

/**
 * Names the relations each pulled `via()` path walks, and writes each path with them.
 *
 * A relation is named for its foreign key without the `Id` ending, or for the parent when that
 * name is taken. Two paths through one foreign key share the relation.
 */
function pathRelations(
  tenancy: PulledTenancy | undefined,
  tableExports: ReadonlyMap<string, string>,
  byParent: ReadonlyMap<string, ParentBag>,
  casing: Casing | undefined,
): ReadonlyMap<string, TablePath> {
  const found = new Map<string, TablePath>();
  const of = (table: string): TablePath => {
    const held = found.get(table) ?? { relations: [] };
    found.set(table, held);
    return held;
  };
  for (const [table, steps] of tenancy?.paths ?? []) {
    const names = steps.map((step) => {
      const relations = of(step.child).relations;
      const held = relations.find(
        (item) => item.local === step.local && item.parent === step.parent,
      );
      if (held !== undefined) return held.name;
      const taken = new Set(
        (byParent.get(step.child)?.columns ?? []).map((column) =>
          declaredIdent(column.provenance.source, column.identity.name, casing).toLowerCase(),
        ),
      );
      for (const item of relations) taken.add(item.name.toLowerCase());
      const short = declaredIdent(undefined, step.local, casing).replace(/(?:_id|Id)$/, "");
      const free = short.length > 0 && !taken.has(short.toLowerCase());
      const name = freshIdent(
        free ? short : (tableExports.get(step.parent) ?? exportNameOf(step.parent)),
        taken,
      );
      relations.push({ name, parent: step.parent, local: step.local });
      return name;
    });
    of(table).via = names.join(".");
  }
  return found;
}

/** A kind the catalog cannot store, counted for the report. */
export type PullCount = {
  readonly kind: string;
  readonly count: number;
  readonly reason: string;
  /** One line for each thing counted, printed under the entry. */
  readonly items?: readonly string[];
};

/**
 * The counts for what pull and import leave to a later step: roles, grants, and default privileges.
 *
 * @param roles - Roles that hold a privilege on a selected object
 * @param grants - Objects with a privilege granted to another role
 * @param defaults - Default privilege entries of the selected namespaces
 * @returns One entry for each, in report order
 */
export function accessCounts(
  roles: number,
  grants: number,
  defaults: number,
): readonly PullCount[] {
  const reason = "a later step writes roles and grants";
  return [
    { kind: "role", count: roles, reason },
    { kind: "grant", count: grants, reason },
    { kind: "defaultPrivilege", count: defaults, reason },
  ];
}

/** Scratch verdicts and the kinds the catalog has no object for. */
export type PullReview = {
  readonly plan: RoutinePlan;
  readonly verdicts: readonly RoutineVerdict[];
  readonly unexpressed: readonly PullCount[];
  /** What the catalog cannot say about each partitioned table, by table name. */
  readonly partitions?: ReadonlyMap<string, PartitionFacts>;
};

/**
 * Writes one table module per table and the schema module that imports them.
 *
 * Column order, import order, and option keys are sorted, so the same catalog
 * produces the same text.
 *
 * @param source - Catalog from introspection, logical namespace `public`
 * @param layout - Schema file and tables directory
 * @param review - Scratch verdicts. Omitted marks every function candidate-only
 * @param options - `importExt` defaults to `ts`. `casing` rewrites keys
 * @returns The files and the objects they do not declare
 */
export function emitPull(
  source: Catalog,
  layout: PullLayout,
  review?: PullReview,
  options?: {
    readonly importExt?: PullImportExt;
    readonly casing?: Casing;
    /** The tenancy the catalog was found to carry. The tables in it are written without the key. */
    readonly tenancy?: PulledTenancy;
    /** Tables to write `namespace: "public"` on: the catalog schema is another one. */
    readonly inPublic?: ReadonlySet<string>;
    /** `as` for a bigint column, by `table.column`. A source that knows the JavaScript type says it. */
    readonly bigintAs?: ReadonlyMap<string, "number" | "bigint">;
  },
): PullEmission {
  const importExt = options?.importExt ?? "ts";
  const casing = options?.casing;
  const renames: string[] = [];
  const statements = rendered(source);
  const skipped: PullSkip[] = [];
  const types = pulledTypes(source);
  const byParent = groupByParent(source);
  const tables = source.objects
    .filter((object): object is TableObject => object.kind === "table")
    .filter((object) => !isManagedFeedTable(object.identity.name))
    .sort((left, right) => compare(left.identity.name, right.identity.name));
  const declarations: TableDeclaration[] = [];
  const tableFiles = new Map<string, string>();
  const usedFiles = new Set<string>();
  const usedExports = new Set<string>();
  const identitySequences = new Set<string>();
  const tableExports = new Map<string, string>();
  const sequences = new Map<string, SequenceObject>();
  for (const object of source.objects) {
    if (object.kind === "sequence") sequences.set(object.identity.name, object);
  }

  for (const table of tables) {
    const exportName = freshIdent(
      declaredIdent(table.provenance.source, table.identity.name, casing),
      usedExports,
    );
    tableExports.set(table.identity.name, exportName);
  }

  const plan = review?.plan ?? planPullRoutines(source, tableExports);
  const handles = handleWriter(plan.functions);
  const pulledColumns = pulledColumnNames(tables, byParent, types);
  const paths = pathRelations(options?.tenancy, tableExports, byParent, casing);
  for (const table of tables) {
    const exportName = tableExports.get(table.identity.name);
    if (exportName === undefined) continue;
    const refs = new Set<string>();
    const planned = planTable(
      (object, expression) => handles.write(object, expression, refs),
      table,
      byParent,
      types,
      statements,
      skipped,
      exportName,
      tableExports,
      pulledColumns,
      casing,
      renames,
      sequences,
      watchOption(source, table.identity.name),
      options?.tenancy?.globalTables.has(table.identity.name) === true,
      options?.tenancy,
      options?.bigintAs,
      review?.partitions?.get(table.identity.name),
      options?.inPublic?.has(table.identity.name) === true,
      paths.get(table.identity.name),
    );
    if (planned === undefined) continue;
    if (planned.identitySequence !== undefined) identitySequences.add(planned.identitySequence);
    const fileName = uniqueFile(planned.exportName, usedFiles);
    tableFiles.set(planned.exportName, `${layout.tablesDir}/${fileName}.ts`);
    declarations.push({
      binding: planned.exportName,
      text: planned.text,
      imports: planned.imports,
      refs: [...refs],
    });
  }

  const skippedKeys = new Set(skipped.map((item) => item.key));
  const referenced = referencedSequences(source);
  const sequenceCalls: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "sequence" || skippedKeys.has(identityKey(object.identity))) continue;
    if (identitySequences.has(object.identity.name) || referenced.has(object.identity.name))
      continue;
    const parent = object.dependencies.find((edge) => edge.target.kind === "table");
    const parentName =
      parent !== undefined && parent.target.kind === "table" ? parent.target.name : "";
    if (isManagedFeedTable(parentName)) continue;
    const kept =
      parentName.length > 0 &&
      tables.some(
        (table) => table.identity.name === parentName && table.definition.partition === undefined,
      );
    if (kept) continue;
    if (parentName.length > 0) {
      skipped.push(
        skip(
          object,
          "sequence",
          object.identity.name,
          "table() has no standalone sequence. An identity column writes its own",
          statementFor(statements, object.identity.name),
        ),
      );
      continue;
    }
    sequenceCalls.push(sequenceObjectCall(object));
  }

  for (const item of plan.skipped) skipped.push(item);
  const used = usedTypes(source, skipped);
  for (const object of source.objects) {
    if (object.kind !== "type" || used.has(object.identity.name)) continue;
    const label = object.identity.name;
    skipped.push(
      skip(
        object,
        "type",
        label,
        "no pulled column uses this type",
        statementFor(statements, label),
      ),
    );
  }
  const verdictList = review?.verdicts ?? [];
  const key = options?.tenancy?.keys[0];
  const viewReasons = options?.tenancy?.viewReasons;
  const byVerdict = new Map(verdictList.map((item) => [item.key, item]));
  const routines = routineDeclarations(
    plan,
    byVerdict,
    (object, named) => handles.write(object, object.definition.query, undefined, named),
    key,
    viewReasons,
  );
  const placed = layoutPull(
    declarations,
    routines,
    new Set(
      plan.functions
        .filter((item) => item.object.definition.language === "plpgsql")
        .map((item) => item.binding),
    ),
  );
  const files = laidFiles(placed, layout, tableFiles, importExt);
  const needsSession = declarations.some(
    (item) => item.text.includes("policies:") || item.text.includes("rls:"),
  );
  const imports = declarations.map((item) => {
    const file = placed.tables.get(item.binding) as LaidFile;
    return { name: item.binding, file: filePath(file, layout, tableFiles) };
  });
  files.push({
    path: layout.schemaFile,
    text: schemaText(
      layout.schemaFile,
      imports,
      extensionCalls(source),
      schemaRoutines(placed, plan, byVerdict, layout, tableFiles, importExt),
      importExt,
      casing,
      needsSession,
      sequenceCalls,
      options?.tenancy,
      searchLanguageCalls(source),
    ),
  });
  files.sort((left, right) => compare(left.path, right.path));
  skipped.sort((left, right) =>
    compare(`${left.kind}\0${left.label}`, `${right.kind}\0${right.label}`),
  );
  const viewCount = plan.views.filter((item) => item.object.kind === "view").length;
  return {
    files,
    skipped,
    verdicts: verdictList,
    unvalidated: unvalidatedColumns(source, skippedKeys),
    serials: serialColumns(source, skippedKeys),
    renames: [...new Set(renames)].sort(compare),
    findings: textCalls(source, plan, handles, placed, skipped),
    counts: {
      tables: tables.length - skippedTables(source, skipped),
      functions: plan.functions.length,
      triggers: plan.triggers.length,
      views: viewCount,
      materializedViews: plan.views.length - viewCount,
    },
  };
}

/** The path of a file that holds tables, functions, or views. */
function filePath(
  file: LaidFile,
  layout: PullLayout,
  tableFiles: ReadonlyMap<string, string>,
): string {
  if (file.folder === "tables") return tableFiles.get(file.stem) as string;
  return `${dirname(layout.schemaFile)}/${file.folder}/${uniqueFile(file.stem, new Set())}.ts`;
}

/** `import` lines for bindings that other files export. */
function bindingImports(
  from: string,
  needs: ReadonlyMap<LaidFile, readonly string[]>,
  layout: PullLayout,
  tableFiles: ReadonlyMap<string, string>,
  importExt: PullImportExt,
): readonly string[] {
  return [...needs]
    .map(([file, names]) => {
      const specifier = importSpecifier(from, filePath(file, layout, tableFiles), importExt);
      return `import { ${[...names].sort(compare).join(", ")} } from ${JSON.stringify(specifier)};`;
    })
    .sort(compare);
}

/** Every file but the schema file. */
function laidFiles(
  placed: Layout,
  layout: PullLayout,
  tableFiles: ReadonlyMap<string, string>,
  importExt: PullImportExt,
): PullFile[] {
  return placed.files.map((file) => {
    const path = filePath(file, layout, tableFiles);
    const routines = file.declarations.filter((item) => item.routine === true);
    const body = routines.map((item) => item.text).join("\n");
    const pg = [
      ...(/\bindex\(/.test(body) && body.includes("materializedView(") ? ["index"] : []),
      ...(body.includes("sql`") ? ["sql"] : []),
      ...(body.includes("t.") ? ["t"] : []),
    ];
    const imports = mergedImports([
      ...file.declarations.flatMap((item) => item.imports),
      ...(pg.length > 0 ? [`import { ${pg.join(", ")} } from "okmodel/pg";`] : []),
      ...(body.includes("tenancy: global(") ? ['import { global } from "okmodel/tenancy";'] : []),
      ...typeImports(body.split("\n")),
      ...bindingImports(path, file.needs, layout, tableFiles, importExt),
    ]);
    const declarations = file.declarations.map((item) =>
      item.routine === true ? `${item.text.replace("\nconst ", "\nexport const ")}\n` : item.text,
    );
    return { path, text: `${imports.join("\n")}\n\n${declarations.join("\n")}` };
  });
}

/** What the schema file declares and imports beside its tables. */
function schemaRoutines(
  placed: Layout,
  plan: RoutinePlan,
  verdicts: ReadonlyMap<string, RoutineVerdict>,
  layout: PullLayout,
  tableFiles: ReadonlyMap<string, string>,
  importExt: PullImportExt,
): SchemaRoutines {
  const declared: readonly RenderedDeclaration[] = [
    ...placed.before,
    ...triggerDeclarations(plan, verdicts),
    ...placed.after,
  ];
  const body = declared.map((item) => `${item.text}\n`).join("\n");
  const lines = declared.flatMap((item) => item.imports);
  const from = (module: string): string[] =>
    lines.filter((line) => line.endsWith(`"okmodel/${module}";`));
  return {
    imports: [
      ...mergedImports([...from("fn"), ...from("event"), ...from("view")]),
      ...typeImports(body.split("\n")),
      ...bindingImports(layout.schemaFile, placed.imports, layout, tableFiles, importExt),
    ],
    body,
    functions: plan.functions.map((item) => item.binding),
    triggers: [...plan.triggers, ...plan.events].map((item) => item.binding),
    views: plan.views.map((item) => item.binding),
    needsIndex: /indexes: \(columns\) => \[index\(/.test(body),
    needsGlobal: body.includes("tenancy: global("),
  };
}

/** A line for each call left as text where a handle would have put the function first. */
function textCalls(
  source: Catalog,
  plan: RoutinePlan,
  handles: HandleWriter,
  placed: Layout,
  skipped: readonly PullSkip[],
): readonly string[] {
  const names = new Map(
    [...plan.functions, ...plan.views].map((item) => [item.binding, item.object.identity.name]),
  );
  const out = new Set(skipped.map((item) => item.key));
  const parts = source.objects.flatMap((object) => {
    if (object.kind !== "column" && object.kind !== "constraint" && object.kind !== "index") {
      return [];
    }
    // A view's index is created with the view, after every function.
    if (!("parent" in object.identity) || out.has(identityKey(object.identity))) return [];
    const label = `${object.identity.parent.name}.${object.identity.name}`;
    return handles
      .unwritten(object)
      .map(
        (fn) =>
          `${label} calls ${fn.identity.name}() as text, so the migration of this pull may create ${object.identity.parent.name} first. Create ${fn.identity.name}() before it in that file.`,
      );
  });
  const between = placed.unlinked.map(
    (call) =>
      `${names.get(call.from) ?? call.from}() and ${names.get(call.to) ?? call.to}() call each other. PostgreSQL checks a LANGUAGE sql body when it creates it, so the migration of this pull does not apply to an empty database until one of them is PL/pgSQL.`,
  );
  return [...parts, ...between].sort(compare);
}

function unvalidatedColumns(source: Catalog, skippedKeys: ReadonlySet<string>): readonly string[] {
  const labels: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "column" || object.definition.unvalidatedNotNull === undefined) continue;
    if (skippedKeys.has(identityKey(object.identity))) continue;
    labels.push(
      `${object.identity.parent.name}.${object.identity.name} (${object.definition.unvalidatedNotNull})`,
    );
  }
  return labels.sort(compare);
}

const SERIAL_TYPES = { smallint: "smallserial", integer: "serial", bigint: "bigserial" } as const;

function serialColumns(source: Catalog, skippedKeys: ReadonlySet<string>): readonly string[] {
  const sequences = new Set<string>();
  for (const object of source.objects) {
    if (object.kind === "sequence") sequences.add(object.identity.name);
  }
  const labels: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "column" || skippedKeys.has(identityKey(object.identity))) continue;
    if (object.definition.identity !== undefined || object.definition.series !== undefined)
      continue;
    const type = SERIAL_TYPES[object.definition.dataType as keyof typeof SERIAL_TYPES];
    const owned = `${object.identity.parent.name}_${object.identity.name}_seq`;
    if (type === undefined || nextvalTarget(object.definition.defaultExpression) !== owned)
      continue;
    if (!sequences.has(owned)) continue;
    labels.push(`${object.identity.parent.name}.${object.identity.name}: ${type}`);
  }
  return labels.sort(compare);
}

function skippedTables(source: Catalog, skipped: readonly PullSkip[]): number {
  let count = 0;
  for (const object of source.objects) {
    if (object.kind !== "table") continue;
    if (skipped.some((item) => item.key === identityKey(object.identity))) count += 1;
  }
  return count;
}

/**
 * Text `okm pull` prints.
 *
 * Deferred kinds and kinds the catalog cannot store are always listed,
 * including a count of zero, so a kind is not dropped without a line.
 * Each pulled function is `verified`, `candidate-only`, or `unverified`.
 *
 * @param counts - Objects the files declare
 * @param skipped - Objects the files leave out
 * @param verdicts - Scratch results. Empty when no routine was pulled
 * @param unexpressed - Aggregates, procedures, event triggers, and rules
 * @param verb - `imported` for `okm import drizzle`. `pulled` is `okm pull`
 * @param unvalidated - Columns the database holds as `NOT NULL … NOT VALID`
 * @param renames - Cased keys that do not spell the database name
 * @param findings - Casing choices that were not guessed
 * @param serials - `table.column: serial` for each serial column, which is written as a `sequence()` column
 * @returns The report, with a trailing newline
 */
export function formatPullReport(
  counts: PullEmission["counts"],
  skipped: readonly PullSkip[],
  verdicts: readonly RoutineVerdict[] = [],
  unexpressed: readonly PullCount[] = [],
  verb: "pulled" | "imported" = "pulled",
  unvalidated: readonly string[] = [],
  renames: readonly string[] = [],
  findings: readonly string[] = [],
  serials: readonly string[] = [],
): string {
  const lines = [
    verb === "imported"
      ? `imported ${counted(counts.tables, "table")}`
      : `pulled ${counted(counts.tables, "table")}, ${counted(counts.functions, "function")}, ${counted(counts.triggers, "trigger")}, ${counted(counts.views, "view")}, ${counted(counts.materializedViews, "materialized view")}`,
  ];
  const marked = [...verdicts].sort((left, right) => compare(left.label, right.label));
  for (const item of marked) {
    const detail = item.detail.length > 0 ? ` — ${item.detail}` : "";
    lines.push(`  ${item.label}: ${item.status}${detail}`);
  }
  if (renames.length > 0) {
    lines.push(
      `  sqlName: ${String(renames.length)} — cased key does not round-trip to the database name`,
    );
    for (const label of renames) lines.push(`    ${label}`);
  }
  if (serials.length > 0) {
    lines.push(
      `  serial: ${String(serials.length)} — written as a sequence() column of the same width, not as an identity column`,
    );
    for (const label of serials) lines.push(`    ${label}`);
  }
  for (const finding of findings) lines.push(`  finding: ${finding}`);
  lines.push(verb === "imported" ? "not imported" : "not pulled yet");
  for (const item of unexpressed) {
    lines.push(`  ${kindLabel(item.kind)}: ${String(item.count)} — ${item.reason}`);
    for (const line of item.items ?? []) lines.push(`    ${line}`);
  }
  const groups = new Map<string, PullSkip[]>();
  for (const item of skipped) {
    const group = groups.get(item.kind) ?? [];
    group.push(item);
    groups.set(item.kind, group);
  }
  for (const kind of [...groups.keys()].sort()) {
    const rows = groups.get(kind) ?? [];
    const header = rows[0]?.reason ?? "";
    lines.push(`  ${kindLabel(kind)}: ${String(rows.length)} — ${header}`);
    for (const row of rows) {
      const note = row.reason === header ? "" : ` — ${row.reason}`;
      lines.push(`    ${row.label}${note}`);
      if (row.sql.length > 0) lines.push(`      ${row.sql}`);
    }
  }
  if (unvalidated.length > 0) {
    lines.push(
      `  not validated: ${String(unvalidated.length)} — NOT NULL NOT VALID in the database, so the column is declared nullable until the constraint is validated`,
    );
    for (const label of unvalidated) lines.push(`    ${label}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Renders the expression of one object, with the handles it calls. */
type Write = (object: CatalogObject, expression: string) => string;

type PlannedTable = {
  readonly exportName: string;
  /** The declaration alone. */
  readonly text: string;
  readonly imports: readonly string[];
  /** Sequence `t.identity()` writes, when this table has one. */
  readonly identitySequence?: string;
};

type ParentBag = {
  columns: ColumnObject[];
  constraints: ConstraintObject[];
  indexes: IndexObject[];
  sequences: SequenceObject[];
  policies: PolicyObject[];
};

function planTable(
  write: Write,
  table: TableObject,
  byParent: ReadonlyMap<string, ParentBag>,
  types: PulledTypes,
  statements: readonly string[],
  skipped: PullSkip[],
  exportName: string,
  tableExports: ReadonlyMap<string, string>,
  pulledColumns: ReadonlyMap<string, ReadonlySet<string>>,
  casing: Casing | undefined,
  renames: string[],
  sequences: ReadonlyMap<string, SequenceObject>,
  watchLine: string | undefined,
  global: boolean,
  tenancy: PulledTenancy | undefined,
  bigintAs: ReadonlyMap<string, "number" | "bigint"> = new Map(),
  partitionFact?: PartitionFacts,
  inPublic = false,
  path?: TablePath,
): PlannedTable | undefined {
  const bag = byParent.get(table.identity.name) ?? {
    columns: [],
    constraints: [],
    indexes: [],
    sequences: [],
    policies: [],
  };
  const names = new Set<string>();
  const fields = new Map<string, string>();
  const columnLines: string[] = [];
  const emitted = new Set<string>();
  // A tenant key is no column of a tenant table here. A list holds it where tenancy keeps the author's order.
  const tenantKeys = tenancy?.tenantTables.has(table.identity.name) === true ? tenancy.keys : [];
  const pulled = (name: string): boolean => emitted.has(name) || tenantKeys.includes(name);
  for (const key of tenantKeys) fields.set(key, declaredIdent(undefined, key, casing));
  const primary = bag.constraints.find((item) => item.definition.constraintKind === "primaryKey");
  const primaryColumns = primary?.definition.columns ?? [];
  const identityColumn = identityPrimary(bag.columns, primaryColumns);

  for (const column of [...bag.columns].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const field = freshIdent(
      declaredIdent(column.provenance.source, column.identity.name, casing),
      names,
    );
    fields.set(column.identity.name, field);
    const label = `${table.identity.name}.${column.identity.name}`;
    if (column === identityColumn) {
      const renamed = sqlNameCall(casing, field, column.identity.name, label, renames);
      const owned = bag.sequences.find(
        (item) =>
          item.identity.name === identitySequence(table.identity.name, column.identity.name),
      );
      const options = identityOptionText(column, owned, bigintAs.get(label));
      const call =
        column.definition.dataType === "integer"
          ? options.length === 0
            ? "t.integerIdentity()"
            : `t.integerIdentity({ ${options} })`
          : options.length === 0
            ? "t.identity()"
            : `t.identity({ ${options} })`;
      const columnComment =
        column.comment === undefined ? "" : `.comment(${JSON.stringify(column.comment)})`;
      columnLines.push(`    ${jsKey(field)}: ${call}${columnComment}${renamed},`);
      emitted.add(column.identity.name);
      continue;
    }
    const built = columnSource(
      column,
      field,
      types,
      casing,
      label,
      renames,
      sequences,
      bigintAs.get(label),
      write,
    );
    if (built === undefined) {
      skipped.push(
        skip(
          column,
          "column",
          `${table.identity.name}.${column.identity.name}`,
          columnReason(column),
          "",
        ),
      );
      continue;
    }
    if (column.definition.unvalidatedNotNull !== undefined) {
      columnLines.push(
        `    // NOT NULL NOT VALID (${column.definition.unvalidatedNotNull}) in the database: rows with NULL may exist.`,
        `    // Validate the constraint, then remove .nullable().`,
      );
    }
    columnLines.push(`    ${jsKey(field)}: ${built},`);
    emitted.add(column.identity.name);
  }

  const options: string[] = [];
  if (nameDiffers(casing, exportName, table.identity.name)) {
    if (casing !== undefined) renames.push(table.identity.name);
    options.push(`    sqlName: ${JSON.stringify(table.identity.name)},`);
  }
  const elsewhere =
    table.identity.namespace.form === "static" && table.identity.namespace.name !== "public";
  if (table.identity.namespace.form === "static" && (elsewhere || inPublic)) {
    // Pull folds the catalog schema into `public`, so a table left in another schema was kept there.
    options.push(`    namespace: ${JSON.stringify(table.identity.namespace.name)},`);
  }
  if (table.comment !== undefined) {
    options.push(`    comment: ${JSON.stringify(table.comment)},`);
  }
  const storageLine = storageOptionLine(table.definition.storage);
  if (storageLine !== undefined) options.push(storageLine);
  // An identity column that is the whole key writes no list. Any other key is a `primaryKey` list.
  const identityIsKey = identityColumn !== undefined && primaryColumns.length === 1;
  if (primary !== undefined && !identityIsKey && primaryColumns.length > 0) {
    if (primaryColumns.every(pulled) && plainConstraint(primary)) {
      const list = primaryColumns
        .map((name) => JSON.stringify(fields.get(name) ?? name))
        .join(", ");
      options.push(
        primary.definition.withoutOverlaps === true
          ? `    primaryKey: { columns: [${list}], withoutOverlaps: true },`
          : `    primaryKey: [${list}],`,
      );
    } else {
      skipped.push(
        skip(
          primary,
          "constraint",
          `${table.identity.name}.${primary.identity.name}`,
          "primary key uses a column this step did not pull",
          statementFor(statements, primary.identity.name),
        ),
      );
    }
  }

  const uniques: string[] = [];
  const checks: string[] = [];
  const exclusions: string[] = [];
  const namedForeign: string[] = [];
  const foreign: Map<string, string> = new Map();
  for (const constraint of [...bag.constraints].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const kind = constraint.definition.constraintKind;
    if (kind === "primaryKey") continue;
    if (kind === "exclusion") {
      const elements = constraint.definition.exclusion ?? [];
      const body = elements
        .map((element) => {
          const target =
            element.expression !== undefined
              ? JSON.stringify(element.expression)
              : `columns.${fields.get(element.column ?? "") ?? element.column ?? ""}`;
          return `[${target}, ${JSON.stringify(element.operator)}]`;
        })
        .join(", ");
      const where =
        constraint.definition.expression === undefined
          ? ""
          : `, where: ${write(constraint, constraint.definition.expression)}`;
      const defer =
        constraint.definition.deferrable && constraint.definition.initially === "deferred"
          ? `, deferrable: Deferrable.initiallyDeferred`
          : "";
      const comment =
        constraint.comment === undefined ? "" : `, comment: ${JSON.stringify(constraint.comment)}`;
      exclusions.push(
        `      ${jsKey(constraint.definition.nameKey)}: { on: [${body}]${where}${defer}${comment} },`,
      );
      continue;
    }
    const label = `${table.identity.name}.${constraint.identity.name}`;
    if (!constraint.definition.columns.every(pulled)) {
      skipped.push(
        skip(
          constraint,
          "constraint",
          label,
          "a column of this constraint was not pulled",
          statementFor(statements, constraint.identity.name),
        ),
      );
      continue;
    }
    if (!plainConstraint(constraint)) {
      skipped.push(
        skip(
          constraint,
          "constraint",
          label,
          "deferrable, initially deferred, and nulls not distinct are not table() options",
          statementFor(statements, constraint.identity.name),
        ),
      );
      continue;
    }
    if (kind === "unique") {
      const unique = columnUnique(constraint, tenantKeys, tenancy);
      const field = fields.get(constraint.definition.columns[0] ?? "") ?? "";
      const at = columnLines.findIndex((line) => line.startsWith(`    ${jsKey(field)}: `));
      if (unique !== undefined && at >= 0) {
        columnLines[at] = (columnLines[at] ?? "").replace(/,$/, `${unique},`);
        continue;
      }
      const cols = constraint.definition.columns
        .map((name) => JSON.stringify(fields.get(name) ?? name))
        .join(", ");
      uniques.push(`      ${jsKey(constraint.identity.name)}: [${cols}],`);
      continue;
    }
    if (
      kind === "check" &&
      constraint.definition.nameKey.startsWith("cf_") &&
      constraint.definition.expression !== undefined &&
      isGeneratedCompositeCheck(constraint.definition.expression)
    ) {
      continue;
    }
    if (kind === "check" && constraint.definition.expression !== undefined) {
      const touches = constraint.definition.columns
        .map((name) => `void columns.${fields.get(name) ?? name}`)
        .join("; ");
      const touch = touches.length > 0 ? `${touches}; ` : "";
      const off = constraint.definition.enforced === false;
      const expression = off
        ? constraint.definition.expression
        : stripNotValid(constraint.definition.expression);
      const comment =
        constraint.comment === undefined ? "" : `, comment: ${JSON.stringify(constraint.comment)}`;
      const body =
        off || comment.length > 0
          ? `{ expression: (columns) => { ${touch}return ${write(constraint, expression)}; }${off ? ", enforced: false" : ""}${comment} }`
          : `(columns) => { ${touch}return ${write(constraint, expression)}; }`;
      checks.push(`      ${jsKey(constraint.definition.nameKey)}: ${body},`);
      continue;
    }
    if (kind === "foreignKey") {
      const local = constraint.definition.columns;
      const references = constraint.definition.references;
      const field = local[0] === undefined ? undefined : fields.get(local[0]);
      const widened =
        references !== undefined && tenancy?.tenantTables.has(references.parent.name) === true
          ? tenantKeys
          : [];
      const named =
        local.length !== 1 ||
        references === undefined ||
        constraint.definition.deferrable ||
        references?.match === "full" ||
        references?.onDeleteColumns !== undefined ||
        hasCustomForeignKeyName(constraint, widened) ||
        (field !== undefined && foreign.has(field));
      if (tenancy?.misplaced.has(label) === true) {
        skipped.push(
          skip(
            constraint,
            "constraint",
            label,
            "the tenant key is before the last column of this foreign key, and table() writes it last",
            statementFor(statements, constraint.identity.name),
          ),
        );
        continue;
      }
      if (named && references !== undefined) {
        if (!referencedColumnsPulled(references, pulledColumns)) {
          skipped.push(
            skip(
              constraint,
              "constraint",
              label,
              "references a column that was not pulled",
              statementFor(statements, constraint.identity.name),
            ),
          );
          continue;
        }
        if (!targetIsKey(byParent, references, widened)) {
          skipped.push(
            skip(
              constraint,
              "constraint",
              label,
              "the referenced columns are not a primary key or a unique constraint",
              statementFor(statements, constraint.identity.name),
            ),
          );
          continue;
        }
        namedForeign.push(foreignKeyLine(constraint, fields, tableExports, widened));
        continue;
      }
      if (local.length !== 1 || local[0] === undefined || references === undefined) {
        skipped.push(
          skip(
            constraint,
            "constraint",
            label,
            "references() takes one local column",
            statementFor(statements, constraint.identity.name),
          ),
        );
        continue;
      }
      if (field === undefined || !referencedColumnsPulled(references, pulledColumns)) {
        skipped.push(
          skip(
            constraint,
            "constraint",
            label,
            "references a column that was not pulled",
            statementFor(statements, constraint.identity.name),
          ),
        );
        continue;
      }
      foreign.set(field, referenceCall(references, tableExports, constraint.comment));
      continue;
    }
    skipped.push(
      skip(
        constraint,
        "constraint",
        label,
        "table() cannot store this constraint",
        statementFor(statements, constraint.identity.name),
      ),
    );
  }

  if (uniques.length > 0) {
    options.push("    unique: {");
    options.push(...uniques);
    options.push("    },");
  }
  if (exclusions.length > 0) {
    options.push("    exclusions: (columns) => ({");
    options.push(...exclusions);
    options.push("    }),");
  }
  if (checks.length > 0) {
    options.push("    checks: {");
    options.push(...checks);
    options.push("    },");
  }
  if (namedForeign.length > 0) {
    options.push("    foreignKeys: (_columns) => ({");
    options.push(...namedForeign);
    options.push("    }),");
  }

  const indexLines: string[] = [];
  let needsIndex = false;
  let needsSql =
    checks.length > 0 ||
    exclusions.some((line) => line.includes("sql`")) ||
    columnLines.some((line) => line.includes("sql`"));
  for (const index of [...bag.indexes].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const label = `${table.identity.name}.${index.identity.name}`;
    if (!index.definition.columns.every((name) => emitted.has(name))) {
      skipped.push(
        skip(
          index,
          "index",
          label,
          "a column of this index was not pulled",
          statementFor(statements, index.identity.name),
        ),
      );
      continue;
    }
    if (index.definition.columns.length === 0 && index.definition.expression === undefined) {
      skipped.push(
        skip(
          index,
          "index",
          label,
          "index() needs a column or an expression",
          statementFor(statements, index.identity.name),
        ),
      );
      continue;
    }
    const unscoped =
      tenancy?.globalIndexes.has(label) === true
        ? `.global(${JSON.stringify(GLOBAL_SHAPE_REASON)})`
        : "";
    const written = `${indexCall(index, fields, write)}${unscoped}`;
    if (written.includes("sql`")) needsSql = true;
    indexLines.push(`      ${written},`);
    needsIndex = true;
  }
  if (indexLines.length > 0) {
    options.push("    indexes: (columns) => [");
    options.push(...indexLines);
    options.push("    ],");
  }
  const partitioned = partitionOptions(table, bag.columns, fields, partitionFact);
  const partitionLines = partitioned.lines;
  options.push(...partitionLines);
  const policyLines = policyOptions(bag.policies, table.definition.rowSecurity);
  if (policyLines.length > 0) {
    options.push(...policyLines);
    if (bag.policies.length > 0) needsSql = true;
  }
  if (watchLine !== undefined) options.push(watchLine);
  if (global) {
    const reason = tenancy?.globalReasons.get(table.identity.name) ?? GLOBAL_REASON;
    options.push(`    tenancy: global(${JSON.stringify(reason)}),`);
  }
  if (path?.via !== undefined) options.push(`    tenancy: via(${JSON.stringify(path.via)}),`);
  if (path !== undefined && path.relations.length > 0) {
    options.push("    relations: {");
    for (const relation of path.relations) {
      const parent = tableExports.get(relation.parent) ?? exportNameOf(relation.parent);
      const local = fields.get(relation.local) ?? relation.local;
      options.push(
        `      ${jsKey(relation.name)}: one(${JSON.stringify(parent)}, ${JSON.stringify(local)}),`,
      );
    }
    options.push("    },");
  }

  for (const sequence of bag.sequences) {
    const owned =
      identityColumn !== undefined &&
      sequence.identity.name ===
        identitySequence(table.identity.name, identityColumn.identity.name);
    if (owned) continue;
    const used = bag.columns.some(
      (column) => nextvalTarget(column.definition.defaultExpression) === sequence.identity.name,
    );
    if (used) continue;
    skipped.push(
      skip(
        sequence,
        "sequence",
        sequence.identity.name,
        "table() has no standalone sequence. An identity column writes its own",
        statementFor(statements, sequence.identity.name),
      ),
    );
  }

  const columnText = rewriteForeign(columnLines, foreign);
  const needsTable = true;
  const needsDeferrable =
    columnLines.some((line) => line.includes("Deferrable.")) ||
    options.some((line) => line.includes("Deferrable."));
  const relates = path !== undefined && path.relations.length > 0;
  const imports = importLine(needsTable, needsIndex, needsSql, needsDeferrable, relates);
  const tenancyNames = [...(global ? ["global"] : []), ...(path?.via !== undefined ? ["via"] : [])];
  const sequenceImport =
    (columnLines.some((line) => line.includes("sequence(") || line.includes("Moves.renumber"))
      ? `\nimport { ${columnLines.some((line) => line.includes("Moves.renumber")) ? "Moves, sequence" : "sequence"} } from "okmodel/seq";`
      : "") +
    (tenancyNames.length > 0
      ? `\nimport { ${tenancyNames.join(", ")} } from "okmodel/tenancy";`
      : "") +
    typeImports(columnLines)
      .map((line) => `\n${line}`)
      .join("") +
    (options.some((line) => line.includes("watch: watch("))
      ? '\nimport { watch } from "okmodel/pg/watch";'
      : "") +
    (options.some((line) => line.includes("partition: partition("))
      ? `\nimport { ${usesSentinels(partitionLines) ? "MAXVALUE, MINVALUE, " : ""}partition } from "okmodel/pg/partition";`
      : "") +
    (partitioned.helpers.length > 0
      ? `\nimport { ${partitioned.helpers.join(", ")} } from "okmodel/expr";`
      : "");
  const optionBlock =
    options.length === 0
      ? ""
      : `,
  {
${options.join("\n")}
  }`;
  const text = `export const ${exportName} = table(
  ${JSON.stringify(exportName === table.identity.name ? table.identity.name : exportName)},
  {
${columnText.join("\n")}
  }${optionBlock},
);
`;
  return {
    exportName,
    text,
    imports: `${imports}${sequenceImport}`.split("\n").filter((line) => line.length > 0),
    ...(identityColumn === undefined
      ? {}
      : { identitySequence: identitySequence(table.identity.name, identityColumn.identity.name) }),
  };
}

/**
 * The identity column the table's primary key holds, whether it is the whole key or one of several.
 *
 * `t.identity()` and `t.integerIdentity()` are the key by themselves, and a `primaryKey` list that
 * holds one is the key, so the column is written the same way in both.
 */
function identityPrimary(
  columns: readonly ColumnObject[],
  primaryColumns: readonly string[],
): ColumnObject | undefined {
  return columns.find(
    (column) =>
      column.definition.identity !== undefined &&
      !column.definition.nullable &&
      primaryColumns.includes(column.identity.name) &&
      (column.definition.dataType === "bigint" || column.definition.dataType === "integer"),
  );
}

/**
 * SQL column names `planTable` will write, keyed by table name.
 *
 * A foreign key to a name outside this set is not emitted. `t.identity()` is
 * the bigint form and `t.integerIdentity()` is the integer form. Each takes
 * `generated: "byDefault"` and is a column of the primary key. Any other identity is
 * absent, and a foreign key that points at it is listed instead of built.
 */
function pulledColumnNames(
  tables: readonly TableObject[],
  byParent: ReadonlyMap<string, ParentBag>,
  types: PulledTypes,
): ReadonlyMap<string, ReadonlySet<string>> {
  const pulled = new Map<string, ReadonlySet<string>>();
  for (const table of tables) {
    const bag = byParent.get(table.identity.name);
    const columns = bag?.columns ?? [];
    const primary = bag?.constraints.find(
      (item) => item.definition.constraintKind === "primaryKey",
    );
    const identityColumn = identityPrimary(columns, primary?.definition.columns ?? []);
    const names = new Set<string>();
    for (const column of columns) {
      if (column === identityColumn) {
        names.add(column.identity.name);
        continue;
      }
      if (columnSource(column, column.identity.name, types, undefined, "", []) !== undefined) {
        names.add(column.identity.name);
      }
    }
    pulled.set(table.identity.name, names);
  }
  return pulled;
}

function targetIsKey(
  byParent: ReadonlyMap<string, ParentBag>,
  references: NonNullable<ConstraintObject["definition"]["references"]>,
  tenantKeys: readonly string[],
): boolean {
  const bag = byParent.get(references.parent.name);
  if (bag === undefined) return false;
  // A tenant parent lists its key in a primary key or a unique, and `references` here does not.
  const bare = (columns: readonly string[]): string =>
    columns
      .filter((name) => !tenantKeys.includes(name))
      .sort()
      .join("\0");
  const wanted = bare(references.columns);
  const same = (columns: readonly string[]): boolean => bare([...columns]) === wanted;
  if (
    bag.constraints.some(
      (item) =>
        (item.definition.constraintKind === "primaryKey" ||
          item.definition.constraintKind === "unique") &&
        same(item.definition.columns),
    )
  ) {
    return true;
  }
  return bag.indexes.some(
    (item) =>
      item.definition.unique &&
      item.definition.predicate === undefined &&
      same(item.definition.columns),
  );
}

function referencedColumnsPulled(
  references: NonNullable<ConstraintObject["definition"]["references"]>,
  pulled: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const columns = pulled.get(references.parent.name);
  if (columns === undefined) return false;
  return references.columns.every((name) => columns.has(name));
}

function columnSource(
  column: ColumnObject,
  field: string,
  types: PulledTypes,
  casing: Casing | undefined,
  label: string,
  renames: string[],
  sequences: ReadonlyMap<string, SequenceObject> = new Map(),
  bigintAs?: "number" | "bigint",
  write: Write = (_object, expression) => sqlTemplate(expression),
): string | undefined {
  if (column.definition.identity !== undefined) return undefined;
  const series = column.definition.series;
  const nextval = nextvalTarget(column.definition.defaultExpression);
  if (series !== undefined || nextval !== undefined) {
    const found = nextval === undefined ? undefined : sequences.get(nextval);
    let call =
      series !== undefined
        ? `${seriesCall(series)}.column(${seriesColumnOptions(series)})`
        : `${found === undefined ? `sequence(${JSON.stringify(nextval)})` : sequenceObjectCall(found)}.column()`;
    call += sqlNameCall(casing, field, column.identity.name, label, renames);
    if (column.definition.nullable || column.definition.unvalidatedNotNull !== undefined) {
      call += ".nullable()";
    }
    if (column.definition.generated !== undefined) {
      const stored = column.definition.generated.stored ? "" : ", { stored: false }";
      call += `.generated((columns) => ${write(column, column.definition.generated.expression)}${stored})`;
    }
    if (column.comment !== undefined) call += `.comment(${JSON.stringify(column.comment)})`;
    return call;
  }
  let call = typeCall(column.definition.dataType, types);
  if (bigintAs !== undefined && column.definition.dataType === "bigint") {
    call = `t.bigint({ as: ${JSON.stringify(bigintAs)} })`;
  }
  if (call === undefined) return undefined;
  call += sqlNameCall(casing, field, column.identity.name, label, renames);
  if (column.definition.nullable || column.definition.unvalidatedNotNull !== undefined) {
    call += ".nullable()";
  }
  if (column.definition.defaultExpression !== undefined) {
    call += `.default(${write(column, column.definition.defaultExpression)})`;
  }
  if (column.definition.generated !== undefined) {
    const stored = column.definition.generated.stored ? "" : ", { stored: false }";
    call += `.generated((columns) => ${write(column, column.definition.generated.expression)}${stored})`;
  }
  if (column.comment !== undefined) call += `.comment(${JSON.stringify(column.comment)})`;
  if (column.definition.collation !== undefined) return undefined;
  return call;
}

function columnReason(column: ColumnObject): string {
  if (column.definition.identity !== undefined) {
    if (column.definition.dataType === "smallint") {
      return "no identity builder is smallint. t.identity() is bigint and t.integerIdentity() is integer";
    }
    return "t.identity() and t.integerIdentity() are bigint and integer, and a table pulls one identity column of its primary key";
  }
  if (column.definition.generated !== undefined && column.definition.generated.stored !== true) {
    return "generated columns are stored";
  }
  if (column.definition.collation !== undefined) return "table() has no collation option";
  return `table() has no builder for ${column.definition.dataType}`;
}

function rewriteForeign(lines: readonly string[], foreign: ReadonlyMap<string, string>): string[] {
  return lines.map((line) => {
    for (const [field, call] of foreign) {
      const key = jsKey(field);
      const prefix = `    ${key}: `;
      if (!line.startsWith(prefix) || !line.endsWith(",")) continue;
      const body = line.slice(prefix.length, -1);
      return `${prefix}${body}${call},`;
    }
    return line;
  });
}

function foreignKeyLine(
  constraint: ConstraintObject,
  fields: ReadonlyMap<string, string>,
  tableExports: ReadonlyMap<string, string>,
  tenantKeys: readonly string[],
): string {
  const references = constraint.definition.references;
  const widen = tenantKeys.map((key) => JSON.stringify(key));
  const local = [...constraint.definition.columns, ...tenantKeys]
    .map((name) => JSON.stringify(fields.get(name) ?? name))
    .join(", ");
  const remote = [
    ...(references?.columns ?? []).map((name) => JSON.stringify(name)),
    ...widen,
  ].join(", ");
  const options: string[] = [];
  if (references?.onDelete !== undefined && references.onDeleteColumns === undefined) {
    options.push(`onDelete: ${JSON.stringify(references.onDelete)}`);
  }
  if (references?.onDeleteColumns !== undefined && references.onDelete !== undefined) {
    const list = references.onDeleteColumns.map((name) => JSON.stringify(name)).join(", ");
    const action = JSON.stringify(references.onDelete);
    options.push(`onDelete: { action: ${action}, columns: [${list}] }`);
  }
  if (references?.onUpdate !== undefined)
    options.push(`onUpdate: ${JSON.stringify(references.onUpdate)}`);
  if (references?.match === "full") options.push(`match: "full"`);
  if (constraint.definition.deferrable) {
    options.push(
      `deferrable: ${constraint.definition.initially === "deferred" ? "Deferrable.initiallyDeferred" : "Deferrable.initiallyImmediate"}`,
    );
  }
  if (constraint.definition.period === true) options.push(`period: true`);
  if (constraint.comment !== undefined)
    options.push(`comment: ${JSON.stringify(constraint.comment)}`);
  const extra = options.length === 0 ? "" : `, ${options.join(", ")}`;
  // `references.table` is a table key, the first argument of `table()`. The SQL name is the key
  // only when no casing renames it, so the key is the same one `.references()` writes.
  const parent =
    references === undefined
      ? ""
      : (tableExports.get(references.parent.name) ?? exportNameOf(references.parent.name));
  return `      ${jsKey(constraint.identity.name)}: { columns: [${local}], references: { table: ${JSON.stringify(parent)}, columns: [${remote}] }${extra} },`;
}

function referenceCall(
  references: NonNullable<ConstraintObject["definition"]["references"]>,
  tableExports: ReadonlyMap<string, string>,
  comment?: string,
): string {
  const options: string[] = [];
  if (references.columns.length > 0) {
    options.push(`columns: [${references.columns.map((name) => JSON.stringify(name)).join(", ")}]`);
  }
  if (references.onDelete !== undefined)
    options.push(`onDelete: ${JSON.stringify(references.onDelete)}`);
  if (references.onUpdate !== undefined)
    options.push(`onUpdate: ${JSON.stringify(references.onUpdate)}`);
  if (comment !== undefined) options.push(`comment: ${JSON.stringify(comment)}`);
  const optionText = options.length === 0 ? "" : `, { ${options.join(", ")} }`;
  const parent = tableExports.get(references.parent.name) ?? exportNameOf(references.parent.name);
  return `.references(${JSON.stringify(parent)}${optionText})`;
}

function indexCall(index: IndexObject, fields: ReadonlyMap<string, string>, write: Write): string {
  const definition = index.definition;
  const elements = definition.elements ?? [];
  const elementOf = (name: string) => elements.find((element) => element.column === name);
  const columnArg = (name: string): string => {
    const element = elementOf(name);
    let text = `columns.${fields.get(name) ?? name}`;
    if (element?.order === "desc") text += ".desc()";
    if (element?.nulls === "last") text += ".nullsLast()";
    if (element?.nulls === "first") text += ".nullsFirst()";
    if (element?.opclass !== undefined) text += `.ops(${JSON.stringify(element.opclass)})`;
    return text;
  };
  const expression =
    definition.expression !== undefined ? write(index, definition.expression) : undefined;
  const args = [
    ...definition.columns.map((name) => columnArg(name)),
    ...(expression !== undefined ? [expression] : []),
  ];
  const head = `index(${args.join(", ")})`;
  let call = head;
  if (definition.unique) {
    call += definition.nullsNotDistinct ? ".unique({ nullsNotDistinct: true })" : ".unique()";
  }
  if (
    definition.method !== undefined &&
    definition.method !== "btree" &&
    definition.expression?.startsWith("using ") !== true
  ) {
    call += `.using(${JSON.stringify(definition.method)})`;
  }
  if (definition.include !== undefined && definition.include.length > 0) {
    const included = definition.include
      .map((name) => `columns.${fields.get(name) ?? name}`)
      .join(", ");
    call += `.include(${included})`;
  }
  if (definition.storage !== undefined) call += `.with(${storageLiteral(definition.storage)})`;
  if (definition.predicate !== undefined) {
    call += `.where(${write(index, definition.predicate)})`;
  }
  if (index.comment !== undefined) call += `.comment(${JSON.stringify(index.comment)})`;
  const sqlName = customIndexName(index);
  if (sqlName !== undefined) call += `.name(${JSON.stringify(sqlName)})`;
  return call;
}

function storageLiteral(storage: Readonly<Record<string, string>>): string {
  const fields = Object.entries(storage)
    .map(([key, value]) => `${key}: ${/^-?\d+$/.test(value) ? value : JSON.stringify(value)}`)
    .join(", ");
  return `{ ${fields} }`;
}

/**
 * The database name when it is not `{table}_{columns}_idx`.
 *
 * Pull omits `.name()` for the generated spelling so a default index stays
 * `index(columns.field)`. `schema()` then stores the same name introspection
 * read, and baseline has nothing to reconcile.
 */
function customIndexName(index: IndexObject): string | undefined {
  const nameKey =
    index.definition.columns.length > 0
      ? index.definition.columns.join("_")
      : index.definition.nameKey;
  const expected = deterministicName({
    parent: index.identity.parent.name,
    purpose: "index",
    nameKey,
  });
  return index.identity.name === expected ? undefined : index.identity.name;
}

/**
 * Whether a foreign key has a name `schema()` would not generate for its columns.
 *
 * A column's `.references()` cannot carry a name, so a key named `notes_owner` is written
 * in `foreignKeys`, where the key is the name. Otherwise baseline plans a rename. Between two
 * tenant tables the generated name ends with the tenant key, a column the pulled table no
 * longer lists, so `tenantKey` is added to the columns the name is generated from.
 *
 * @param constraint - The foreign key as pulled, without the tenant key
 * @param tenantKeys - The keys tenancy widens this foreign key with, empty when it does not
 */
function hasCustomForeignKeyName(
  constraint: ConstraintObject,
  tenantKeys: readonly string[],
): boolean {
  const expected = deterministicName({
    parent: constraint.identity.parent.name,
    purpose: "foreignKey",
    nameKey: [...constraint.definition.columns, ...tenantKeys].join("_"),
  });
  return constraint.identity.name !== expected;
}

function plainConstraint(constraint: ConstraintObject): boolean {
  if (constraint.definition.nullsNotDistinct) return false;
  if (constraint.definition.constraintKind === "foreignKey") return true;
  return !constraint.definition.deferrable && constraint.definition.initially === "immediate";
}

function identitySequence(table: string, column: string): string {
  return `${table}_${column}_seq`;
}

function identityOptionText(
  column: ColumnObject,
  owned: SequenceObject | undefined,
  bigintAs: "number" | "bigint" | undefined,
): string {
  const identity = column.definition.identity;
  const parts: string[] = [];
  if (bigintAs !== undefined && column.definition.dataType === "bigint") {
    parts.push(`as: ${JSON.stringify(bigintAs)}`);
  }
  if (identity?.always === false) parts.push('generated: "byDefault"');
  if (identity?.start !== undefined && identity.start !== "1")
    parts.push(`start: ${identity.start}`);
  if (identity?.increment !== undefined && identity.increment !== "1") {
    parts.push(`increment: ${identity.increment}`);
  }
  if (identity?.min !== undefined) parts.push(`min: ${identity.min}`);
  if (identity?.max !== undefined) parts.push(`max: ${identity.max}`);
  if (identity?.cache !== undefined) parts.push(`cache: ${identity.cache}`);
  if (identity?.cycle === true) parts.push("cycle: true");
  if (owned?.comment !== undefined) parts.push(`comment: ${JSON.stringify(owned.comment)}`);
  return parts.join(", ");
}

function referencedSequences(source: Catalog): Set<string> {
  const names = new Set<string>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    const name = nextvalTarget(object.definition.defaultExpression);
    if (name !== undefined) names.add(name);
  }
  return names;
}

function nextvalTarget(expression: string | undefined): string | undefined {
  if (expression === undefined || !expression.startsWith("nextval('")) return undefined;
  return /nextval\('(?:[\w]+\.)?([^']+)'/.exec(expression)?.[1];
}

function sequenceObjectCall(object: SequenceObject): string {
  return sequenceCall(object.identity.name, {
    as: object.definition.dataType,
    start: object.definition.start,
    increment: object.definition.increment,
    ...(object.definition.min !== undefined ? { min: object.definition.min } : {}),
    ...(object.definition.max !== undefined ? { max: object.definition.max } : {}),
    ...(object.definition.cache !== undefined ? { cache: object.definition.cache } : {}),
    cycle: object.definition.cycle,
    ...(object.comment !== undefined ? { comment: object.comment } : {}),
  });
}

function seriesCall(series: ColumnObject["definition"]["series"]): string {
  if (series === undefined) return "sequence()";
  return sequenceCall(series.name, {
    as: series.as,
    start: series.start,
    increment: series.increment,
    ...(series.min !== undefined ? { min: series.min } : {}),
    ...(series.max !== undefined ? { max: series.max } : {}),
    ...(series.cache !== undefined ? { cache: series.cache } : {}),
    cycle: series.cycle === true,
    ...(series.reset !== undefined ? { reset: series.reset } : {}),
    ...(series.at !== undefined ? { at: series.at } : {}),
    ...(series.comment !== undefined ? { comment: series.comment } : {}),
  });
}

function sequenceCall(
  name: string,
  options: {
    readonly as: string;
    readonly start: string;
    readonly increment: string;
    readonly min?: string;
    readonly max?: string;
    readonly cache?: string;
    readonly cycle: boolean;
    readonly reset?: SeriesReset;
    readonly at?: string;
    readonly comment?: string;
  },
): string {
  const parts: string[] = [];
  if (options.as !== "bigint") parts.push(`as: ${JSON.stringify(options.as)}`);
  if (options.start !== "1") parts.push(`start: ${options.start}`);
  if (options.increment !== "1") parts.push(`increment: ${options.increment}`);
  if (options.min !== undefined) parts.push(`min: ${options.min}`);
  if (options.max !== undefined) parts.push(`max: ${options.max}`);
  if (options.cache !== undefined) parts.push(`cache: ${options.cache}`);
  if (options.cycle) parts.push("cycle: true");
  if (typeof options.reset === "string") parts.push(`reset: ${JSON.stringify(options.reset)}`);
  else if (options.reset !== undefined) {
    parts.push(
      `reset: { every: ${String(options.reset.every)}, unit: ${JSON.stringify(options.reset.unit)}, origin: ${JSON.stringify(options.reset.from)} }`,
    );
  }
  if (options.at !== undefined) parts.push(`timeZone: ${JSON.stringify(options.at)}`);
  if (options.comment !== undefined) parts.push(`comment: ${JSON.stringify(options.comment)}`);
  const body = parts.length === 0 ? "" : `, { ${parts.join(", ")} }`;
  return `sequence(${JSON.stringify(name)}${body})`;
}

function seriesColumnOptions(series: NonNullable<ColumnObject["definition"]["series"]>): string {
  const parts: string[] = [];
  if (series.by !== undefined) parts.push(`resetBy: ${JSON.stringify(series.by)}`);
  if (series.scope !== undefined && series.scope.length > 0) {
    parts.push(`scope: [${series.scope.map((item) => JSON.stringify(item.name)).join(", ")}]`);
  }
  if (series.when !== undefined) parts.push(`when: () => ${sqlTemplate(series.when)}`);
  if (series.moves === "renumber") parts.push("moves: Moves.renumber");
  return parts.length === 0 ? "" : `{ ${parts.join(", ")} }`;
}

type SchemaRoutines = {
  readonly imports: readonly string[];
  readonly body: string;
  readonly functions: readonly string[];
  readonly triggers: readonly string[];
  readonly views: readonly string[];
  readonly needsIndex: boolean;
  readonly needsGlobal: boolean;
};

function schemaText(
  schemaFile: string,
  imports: readonly { readonly name: string; readonly file: string }[],
  extensions: readonly string[],
  routines: SchemaRoutines,
  importExt: PullImportExt,
  casing: Casing | undefined,
  needsSession: boolean,
  sequenceCalls: readonly string[] = [],
  tenancy?: PulledTenancy,
  searchLanguages: readonly string[] = [],
): string {
  const pgNames = ["schema"];
  if (routines.body.includes("t.")) pgNames.push("t");
  if (routines.needsIndex) pgNames.push("index");
  if (routines.body.includes("sql`")) pgNames.push("sql");
  pgNames.sort();
  const lines = [`import { ${pgNames.join(", ")} } from "okmodel/pg";`];
  if (sequenceCalls.length > 0) lines.push('import { sequence } from "okmodel/seq";');
  if (needsSession) lines.push('import "okmodel/policy";');
  if (tenancy !== undefined) {
    const names = [tenancy.factory, ...(routines.needsGlobal ? ["global"] : [])];
    lines.push(`import { ${names.join(", ")} } from "okmodel/tenancy";`);
  }
  if (extensions.length > 0) lines.push('import { extension } from "okmodel/ext";');
  if (searchLanguages.length > 0) {
    lines.push('import { searchLanguage } from "okmodel/pg/search";');
  }
  for (const line of routines.imports) lines.push(line);
  const sorted = [...imports].sort((left, right) => compare(left.name, right.name));
  for (const item of sorted) {
    lines.push(
      `import { ${item.name} } from ${JSON.stringify(importSpecifier(schemaFile, item.file, importExt))};`,
    );
  }
  // Two tables that share a file, or a table and a function, are one import of it.
  const merged = mergedImports(lines);
  const tables = sorted.map((item) => item.name).join(", ");
  const casingBlock = casing === undefined ? "" : `,\n  casing: ${JSON.stringify(casing)}`;
  const extensionBlock =
    extensions.length === 0
      ? ""
      : `,
  extensions: [
${extensions.map((call) => `    ${call},`).join("\n")}
  ]`;
  const searchBlock =
    searchLanguages.length === 0
      ? ""
      : `,
  searchLanguages: [
${searchLanguages.map((call) => `    ${call},`).join("\n")}
  ]`;
  const functionBlock =
    routines.functions.length === 0
      ? ""
      : `,
  functions: [${routines.functions.join(", ")}]`;
  const triggerBlock =
    routines.triggers.length === 0
      ? ""
      : `,
  triggers: [${routines.triggers.join(", ")}]`;
  const viewBlock =
    routines.views.length === 0
      ? ""
      : `,
  views: [${routines.views.join(", ")}]`;
  const body = routines.body.length === 0 ? "" : `\n${routines.body}`;
  const tenancyBlock =
    tenancy === undefined
      ? ""
      : `,
  tenancy: ${tenancy.factory}({ key: ${tenantKeyText(tenancy, casing)}, type: ${JSON.stringify(tenancy.type)} })`;
  const sequenceBlock =
    sequenceCalls.length === 0
      ? ""
      : `,
  sequences: [
${sequenceCalls.map((call) => `    ${call},`).join("\n")}
  ]`;
  return `${merged.join("\n")}
${body}
export default schema({
  tables: [${tables}]${tenancyBlock}${casingBlock}${extensionBlock}${searchBlock}${functionBlock}${triggerBlock}${viewBlock}${sequenceBlock},
});
`;
}

/**
 * The `.unique()` a column of a tenant table declared, when the constraint is one.
 *
 * Tenancy widens it with the keys, or leaves it alone for `.unique({ global })`, and names it
 * from the column either way. A `unique:` entry would take the SQL name as its own, which is a
 * different catalog, so it is written back on the column.
 *
 * @returns The modifier, or `undefined` for a constraint a `unique:` entry writes
 */
function columnUnique(
  constraint: ConstraintObject,
  tenantKeys: readonly string[],
  tenancy: PulledTenancy | undefined,
): string | undefined {
  const [column, ...rest] = constraint.definition.columns;
  if (tenantKeys.length === 0 || column === undefined || rest.length > 0) return undefined;
  const parent = constraint.identity.parent.name;
  const global = tenancy?.globalUniques.has(`${parent}.${constraint.identity.name}`) === true;
  const expected = deterministicName({
    parent,
    purpose: "unique",
    nameKey: global ? column : [...tenantKeys, column].join("_"),
  });
  if (constraint.identity.name !== expected) return undefined;
  return global ? `.unique({ global: ${JSON.stringify(GLOBAL_SHAPE_REASON)} })` : ".unique()";
}

/** The `key` argument: one field name, or the list `compositeTenancy()` takes. */
function tenantKeyText(tenancy: PulledTenancy, casing: Casing | undefined): string {
  const fields = tenancy.keys.map((key) => JSON.stringify(declaredIdent(undefined, key, casing)));
  return tenancy.factory === "compositeTenancy" ? `[${fields.join(", ")}]` : fields.join("");
}

function extensionCalls(source: Catalog): string[] {
  const calls: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "extension") continue;
    const options: string[] = [`namespace: ${JSON.stringify(object.definition.schema)}`];
    if (object.definition.version !== undefined) {
      options.push(`version: ${JSON.stringify(object.definition.version)}`);
    }
    options.push(`relocatable: ${object.definition.relocatable ? "true" : "false"}`);
    calls.push(`extension(${JSON.stringify(object.identity.name)}, { ${options.join(", ")} })`);
  }
  calls.sort();
  return calls;
}

/**
 * One `searchLanguage()` per configuration, from the shipped mapping that leaves the fewest
 * tokens to write. A name `searchLanguage()` refuses stays in the database, undeclared.
 */
function searchLanguageCalls(source: Catalog): string[] {
  const shipped = Object.entries(SHIPPED_SEARCH_LANGUAGES);
  // Copies every supported major has, so the pulled schema needs no `minPostgres` for one.
  const copies = shipped.filter(([, since]) => since === 15).map(([name]) => name);
  const calls: string[] = [];
  for (const object of source.objects) {
    if (object.kind !== "searchLanguage") continue;
    const name = object.identity.name;
    if (!/^[a-z_][a-z0-9_]*$/.test(name) || Object.hasOwn(SHIPPED_SEARCH_LANGUAGES, name)) continue;
    const { mapping } = object.definition;
    const changed = (copy: string): SearchToken[] => {
      const base = shippedSearchMapping(copy);
      return SEARCH_TOKENS.filter((token) => !sameDictionaries(mapping[token], base[token]));
    };
    const best = copies
      .map((copy) => ({ copy, tokens: changed(copy) }))
      .reduce((left, right) => (right.tokens.length < left.tokens.length ? right : left));
    const options = [`copy: ${JSON.stringify(best.copy)}`];
    if (best.tokens.length > 0) {
      const entries = best.tokens.map((token) => `${token}: ${JSON.stringify(mapping[token])}`);
      options.push(`mapping: { ${entries.join(", ")} }`);
    }
    if (object.comment !== undefined) options.push(`comment: ${JSON.stringify(object.comment)}`);
    calls.push(`searchLanguage(${JSON.stringify(name)}, { ${options.join(", ")} })`);
  }
  calls.sort();
  return calls;
}

function importLine(
  needsTable: boolean,
  needsIndex: boolean,
  needsSql: boolean,
  needsDeferrable: boolean,
  needsOne: boolean,
): string {
  const names = ["t"];
  if (needsDeferrable) names.push("Deferrable");
  if (needsOne) names.push("one");
  if (needsIndex) names.push("index");
  if (needsSql) names.push("sql");
  if (needsTable) names.push("table");
  names.sort();
  return `import { ${names.join(", ")} } from "okmodel/pg";`;
}

/**
 * Relative import path from one pulled file to another, including the `.ts`
 * extension so Node type stripping and `bunx okm` can resolve the module.
 *
 * @param fromFile - Absolute path of the importing file
 * @param toFile - Absolute path of the imported file
 * @param importExt - `ts` keeps `.ts`. `js` rewrites it to `.js`. `none` drops it
 * @returns A relative specifier that starts with `.`
 */
function importSpecifier(fromFile: string, toFile: string, importExt: PullImportExt): string {
  let spec = relative(dirname(fromFile), toFile).replaceAll("\\", "/");
  if (!spec.startsWith(".")) spec = `./${spec}`;
  if (importExt === "js") return spec.slice(0, -".ts".length) + ".js";
  if (importExt === "none") return spec.slice(0, -".ts".length);
  return spec;
}

function groupByParent(source: Catalog): Map<string, ParentBag> {
  const map = new Map<string, ParentBag>();
  const ensure = (name: string): ParentBag => {
    const found = map.get(name);
    if (found !== undefined) return found;
    const bag: ParentBag = {
      columns: [],
      constraints: [],
      indexes: [],
      sequences: [],
      policies: [],
    };
    map.set(name, bag);
    return bag;
  };
  for (const object of source.objects) {
    if (
      object.kind === "column" ||
      object.kind === "constraint" ||
      object.kind === "index" ||
      object.kind === "policy"
    ) {
      const bag = ensure(object.identity.parent.name);
      if (object.kind === "column") bag.columns.push(object);
      else if (object.kind === "constraint") bag.constraints.push(object);
      else if (object.kind === "index") bag.indexes.push(object);
      else bag.policies.push(object);
      continue;
    }
    if (object.kind === "sequence") {
      const owned = object.dependencies.find((edge) => edge.target.kind === "table");
      if (owned === undefined || owned.target.kind !== "table") continue;
      ensure(owned.target.name).sequences.push(object);
    }
  }
  return map;
}

/**
 * The types a pulled column names, and every type those hold.
 *
 * @param source - Introspected catalog
 * @param skipped - Columns the pulled source leaves out
 */
function usedTypes(source: Catalog, skipped: readonly PullSkip[]): ReadonlySet<string> {
  const skippedKeys = new Set(skipped.map((item) => item.key));
  const types = pulledTypes(source);
  const used = new Set<string>();
  const use = (name: string): void => {
    const object = types.get(name.replace(/(?:\[\])+$/, ""));
    if (object === undefined || used.has(object.identity.name)) return;
    used.add(object.identity.name);
    const definition = object.definition;
    if (isRange(definition)) use(definition.subtype);
    else if (isDomain(definition)) use(definition.base);
    else if (isComposite(definition)) for (const field of definition.fields) use(field.dataType);
  };
  for (const object of source.objects) {
    if (object.kind !== "column" || skippedKeys.has(identityKey(object.identity))) continue;
    use(object.definition.dataType);
    for (const edge of object.dependencies) {
      if (edge.target.kind === "type") use(edge.target.name);
    }
  }
  return used;
}

function rendered(source: Catalog): readonly string[] {
  try {
    return renderCatalog(source, "public");
  } catch {
    return [];
  }
}

function statementFor(statements: readonly string[], name: string): string {
  if (name.length === 0) return "";
  const quoted = `"${name.replaceAll('"', '""')}"`;
  return statements.find((statement) => statement.includes(quoted)) ?? "";
}

function skip(
  object: CatalogObject,
  kind: string,
  label: string,
  reason: string,
  sql: string,
): PullSkip {
  return { key: identityKey(object.identity), kind, label, reason, sql };
}

function kindLabel(kind: string): string {
  if (kind === "materializedView") return plural("materialized view");
  if (kind === "defaultPrivilege") return plural("default privilege");
  if (kind === "eventTrigger") return plural("event trigger");
  if (kind === "rowLevelSecurity") return "row level security";
  return plural(kind);
}

/**
 * Policy options `okm pull` writes. The expression is the `sql` form.
 *
 * A table with no policies carries its row-security flags itself, and `rls` is all it needs.
 *
 * @param policies - Policies on one table
 * @param security - The table's own flags, set only when it has no policies
 * @returns Option lines, including `rls` when it differs from the default
 */
function policyOptions(
  policies: readonly PolicyObject[],
  security: { readonly enable: boolean; readonly force: boolean } | undefined,
): string[] {
  if (policies.length === 0) {
    if (security === undefined) return [];
    return [
      security.enable && !security.force
        ? "    rls: true,"
        : `    rls: { enable: ${String(security.enable)}, force: ${String(security.force)} },`,
    ];
  }
  const lines = ["    policies: () => ({"];
  let force = false;
  let disabled = true;
  for (const policy of [...policies].sort((left, right) =>
    compare(left.identity.name, right.identity.name),
  )) {
    const definition = policy.definition;
    if (definition.force) force = true;
    if (definition.disabled !== true) disabled = false;
    const fields = [`for: "${definition.command}"`];
    if (definition.restrictive === true) fields.push('as: "restrictive"');
    const roles = definition.roles;
    if (definition.unaddressed !== true) {
      fields.push(roles === undefined ? 'to: "public"' : `to: ${roleLiteral(roles)}`);
    }
    if (definition.checkOnly === true) fields.push(`check: ${sqlTemplate(definition.expression)}`);
    else fields.push(`using: ${sqlTemplate(definition.expression)}`);
    if (definition.check !== undefined) fields.push(`check: ${sqlTemplate(definition.check)}`);
    if (policy.comment !== undefined) fields.push(`comment: ${JSON.stringify(policy.comment)}`);
    lines.push(`      ${definitionKey(policy.identity.name)}: { ${fields.join(", ")} },`);
  }
  lines.push("    }),");
  if (disabled && force) lines.push("    rls: { enable: false, force: true },");
  else if (disabled) lines.push("    rls: false,");
  else if (force) lines.push("    rls: { force: true },");
  return lines;
}

function definitionKey(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}

function roleLiteral(roles: readonly string[]): string {
  if (roles.length === 1) return JSON.stringify(roles[0]);
  return `[${roles.map((role) => JSON.stringify(role)).join(", ")}]`;
}

/**
 * Windows device stems (any case). A file named `con.ts` is refused on NTFS.
 * Comparison is lowercase-folded; the written stem keeps its original case
 * after a stable `_` prefix when the bare stem is reserved.
 */
const WINDOWS_RESERVED = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

/**
 * One table file stem: case-insensitive unique, never a Windows reserved name.
 *
 * `used` stores lowercase-folded stems so `Tasks` and `tasks` cannot share a
 * path on a case-insensitive volume. The same database always yields the same
 * stems: tables are sorted by SQL name before this runs, and the suffix is
 * deterministic (`_2`, `_3`, …).
 *
 * @param name - Export binding that would become the stem
 * @param used - Folded stems already taken
 * @returns The stem to write (without `.ts`)
 */
function uniqueFile(name: string, used: Set<string>): string {
  const base = reservedFileStem(name);
  let file = base;
  let salt = 2;
  while (used.has(file.toLowerCase())) {
    file = `${base}_${String(salt)}`;
    salt += 1;
  }
  used.add(file.toLowerCase());
  return file;
}

function reservedFileStem(name: string): string {
  return WINDOWS_RESERVED.has(name.toLowerCase()) ? `_${name}` : name;
}

/**
 * SQL table name to the binding `table()` writes.
 *
 * A partitioned table is omitted. The binding matches the table file.
 *
 * @param source - Introspected catalog
 * @param casing - When set, keys are the other casing and tables are ordered by name
 * @returns Bindings for tables this step writes
 */
export function tableExportNames(source: Catalog, casing?: Casing): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  const tables = source.objects.filter(
    (object): object is TableObject =>
      object.kind === "table" && object.definition.partition === undefined,
  );
  const ordered =
    casing === undefined
      ? tables
      : [...tables].sort((left, right) => compare(left.identity.name, right.identity.name));
  for (const object of ordered) {
    names.set(
      object.identity.name,
      freshIdent(declaredIdent(object.provenance.source, object.identity.name, casing), used),
    );
  }
  return names;
}

function exportNameOf(name: string): string {
  return freshIdent(name, new Set());
}

/**
 * TypeScript name stored on provenance, or the SQL name.
 *
 * `okm import drizzle` sets `field:<property>` and `export:<binding>`.
 * Introspection leaves `source` unset, so `okm pull` keeps the SQL name.
 * With `casing`, that SQL name becomes the other casing: `snake` writes a
 * camelCase key, and `camel` writes a snake_case key. `field:` and `export:`
 * stay as recorded.
 *
 * @param source - Provenance source, when the author recorded one
 * @param fallback - SQL name
 * @param casing - Schema casing, when the pull asked for it
 * @returns The name to sanitize into an identifier
 */
function declaredIdent(source: string | undefined, fallback: string, casing?: Casing): string {
  if (source !== undefined) {
    const field = prefixed(source, "field:");
    if (field !== undefined) return field;
    const exported = prefixed(source, "export:");
    if (exported !== undefined) return exported;
  }
  if (casing === undefined) return fallback;
  const key = caseName(casing === "snake" ? "camel" : "snake", fallback);
  return key.length > 0 ? key : fallback;
}

function nameDiffers(casing: Casing | undefined, key: string, sqlName: string): boolean {
  const spelled = casing === undefined ? key : caseName(casing, key);
  return spelled !== sqlName;
}

function sqlNameCall(
  casing: Casing | undefined,
  field: string,
  sqlName: string,
  label: string,
  renames: string[],
): string {
  if (!nameDiffers(casing, field, sqlName)) return "";
  if (casing !== undefined) renames.push(label);
  return `.sqlName(${JSON.stringify(sqlName)})`;
}

function prefixed(source: string, prefix: string): string | undefined {
  if (!source.startsWith(prefix)) return undefined;
  const name = source.slice(prefix.length);
  return name.length > 0 ? name : undefined;
}

function freshIdent(sql: string, used: Set<string>): string {
  const base = avoidImportBinding(jsIdent(sql));
  let name = base;
  let salt = 2;
  // Folded so `Tasks` and `tasks` cannot share a binding (row types collide).
  while (used.has(name.toLowerCase())) {
    name = `${base}_${String(salt)}`;
    salt += 1;
  }
  used.add(name.toLowerCase());
  return name;
}

function jsIdent(sql: string): string {
  let out = "";
  for (const char of sql) {
    const ok =
      (char >= "A" && char <= "Z") ||
      (char >= "a" && char <= "z") ||
      (char >= "0" && char <= "9") ||
      char === "_";
    out += ok ? char : "_";
  }
  if (out.length === 0) out = "table";
  const first = out[0] ?? "";
  if (first >= "0" && first <= "9") out = `t_${out}`;
  if (RESERVED.has(out)) out = `${out}Name`;
  return out;
}

function stripNotValid(expression: string): string {
  const marker = " NOT VALID";
  return expression.endsWith(marker) ? expression.slice(0, -marker.length) : expression;
}

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Tables whose statement triggers are the watch triggers.
 *
 * @param source - Introspected catalog
 * @returns SQL table names
 */
function watchOption(source: Catalog, tableName: string): string | undefined {
  let functionName: string | undefined;
  for (const object of source.objects) {
    if (object.kind !== "trigger" || object.identity.parent.name !== tableName) continue;
    if (!isWatchTriggerName(object.identity.name)) continue;
    if (!isWatchFunctionName(object.definition.calls.name)) continue;
    functionName = object.definition.calls.name;
  }
  if (functionName === undefined) return undefined;
  const fn = source.objects.find(
    (object) => object.kind === "function" && object.identity.name === functionName,
  );
  if (fn === undefined || fn.kind !== "function") return "    watch: watch(),";
  const feed = fn.definition.body.includes("okm_changes");
  if (!feed) return "    watch: watch(),";
  const keep = keepFromComment(fn.comment);
  if (keep === undefined) return "    watch: watch(),";
  const push = fn.definition.body.includes("pg_notify");
  const option = push
    ? `watch({ feed: { keep: ${JSON.stringify(keep)} } })`
    : `watch({ notify: false, feed: { keep: ${JSON.stringify(keep)} } })`;
  return `    watch: ${option},`;
}

function watchTables(source: Catalog): Set<string> {
  const names = new Set<string>();
  for (const object of source.objects) {
    if (object.kind !== "trigger" || !isWatchTriggerName(object.identity.name)) continue;
    if (!isWatchFunctionName(object.definition.calls.name)) continue;
    names.add(object.identity.parent.name);
  }
  return names;
}

/**
 * The routines pull writes: every function, trigger, and view except the
 * ones `watch` creates, which the table option declares.
 *
 * @param source - Introspected catalog
 * @param tableExports - SQL table name to its export name
 * @returns The plan {@link emitPull} renders
 */
export function planPullRoutines(
  source: Catalog,
  tableExports: ReadonlyMap<string, string>,
): RoutinePlan {
  const tables = source.objects.filter(
    (object): object is TableObject =>
      object.kind === "table" && !isManagedFeedTable(object.identity.name),
  );
  const pulled = pulledColumnNames(tables, groupByParent(source), pulledTypes(source));
  const unpulled = new Set<string>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    if (pulled.get(object.identity.parent.name)?.has(object.identity.name) === true) continue;
    unpulled.add(identityKey(object.identity));
  }
  return planRoutines(withoutWatch(source, watchTables(source)), tableExports, unpulled);
}

/**
 * Drops watch functions and triggers so pull does not write them as `fn()`.
 *
 * @param source - Introspected catalog
 * @param tables - Tables from {@link watchTables}
 * @returns A catalog the routine planner can read
 */
function withoutWatch(source: Catalog, tables: ReadonlySet<string>): Catalog {
  // A `via()` marker or move trigger is on a table that need not be watched.
  const owned = (object: CatalogObject): boolean =>
    object.kind === "trigger" &&
    (object.identity.name === VIA_MARK ||
      object.identity.name === VIA_MOVE ||
      (tables.has(object.identity.parent.name) && isWatchTriggerName(object.identity.name)));
  const functions = new Set<string>();
  for (const object of source.objects) {
    if (object.kind === "trigger" && owned(object)) functions.add(object.definition.calls.name);
  }
  return catalog(
    source.objects.filter((object) => {
      if (owned(object)) return false;
      if (object.kind === "function" && functions.has(object.identity.name)) return false;
      return true;
    }),
  );
}
