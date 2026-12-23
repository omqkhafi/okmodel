/**
 * `okm import drizzle` reads a Drizzle schema and writes table files.
 *
 * The schema is imported with the project's own `drizzle-orm`. That import
 * runs the file. okmodel does not depend on drizzle-orm. The catalog is
 * written by the same emitter as `okm pull`.
 */

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Casing } from "../../dialects/pg/casing.js";
import { catalog } from "../../contracts/catalog/build.js";
import { enumType } from "../../contracts/catalog/enum-type.js";
import { staticNamespace } from "../../contracts/catalog/identity.js";
import {
  deterministicName,
  POSTGRES_IDENTIFIER_MAX_BYTES,
} from "../../contracts/catalog/identifier.js";
import { column, constraint, index, sequence, table } from "../../contracts/catalog/object.js";
import { policyObject } from "../../contracts/catalog/policy.js";
import type {
  CatalogObject,
  Namespace,
  ObjectRef,
  Provenance,
  ReferentialAction,
} from "../../contracts/catalog/types.js";
import { referentialAction } from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { truncateUtf8 } from "../../contracts/utf8.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import {
  chooseDrizzleCasing,
  drizzleCasingValue,
  effectiveColumnName,
  fallbackCamel,
  fallbackSnake,
  inferBuilderCasing,
  scanProjectCasing,
  type DrizzleCasing,
  type Spellings,
} from "./drizzle-casing.js";
import { commitPullFiles, pullLayout } from "./pull.js";
import { accessCounts, emitPull, formatPullReport, type PullSkip } from "./pull-emit.js";
import { loadConfig } from "./project.js";

/** What `okm import drizzle` prints, and the objects the files leave out. */
export type ImportDrizzleResult = {
  /** Report text, including the trailing newline. */
  readonly text: string;
  /** Objects that were not written. */
  readonly skipped: readonly PullSkip[];
  /** Postgres schema the tables share. `schema()` still compiles `public`. */
  readonly namespace: string;
};

type Loaded = {
  readonly is: (value: unknown, type: object) => boolean;
  readonly PgTable: object;
  readonly PgView: object;
  readonly PgMaterializedView: object;
  readonly PgSequence: object;
  readonly Relations: object | undefined;
  readonly getTableConfig: (table: object) => TableConfig;
  readonly getTableColumns: (table: object) => Record<string, object>;
  readonly getViewConfig: (view: object) => { readonly name?: string };
};

type TableConfig = {
  readonly columns: readonly object[];
  readonly indexes: readonly DrizzleIndex[];
  readonly foreignKeys: readonly DrizzleForeignKey[];
  readonly checks: readonly DrizzleCheck[];
  readonly primaryKeys: readonly DrizzlePrimary[];
  readonly uniqueConstraints: readonly DrizzleUnique[];
  readonly name: string;
  readonly schema: string | undefined;
  readonly policies?: readonly DrizzlePolicy[];
  readonly enableRLS?: boolean;
};

type DrizzlePolicy = {
  readonly name?: string;
  readonly as?: string;
  readonly for?: string;
  readonly to?: unknown;
  readonly using?: unknown;
  readonly withCheck?: unknown;
};

type DrizzleIndex = {
  readonly config: {
    readonly name?: string;
    readonly columns: readonly object[];
    readonly unique: boolean;
    readonly concurrently?: boolean;
    readonly only: boolean;
    readonly where?: unknown;
    readonly with?: unknown;
    readonly method?: string;
  };
};

type DrizzleForeignKey = {
  /** 1.0.0-rc only. Its presence says drizzle-kit names an unnamed key `_fkey`. 0.45 names it `_fk`. */
  readonly isNameExplicit?: () => boolean;
  readonly onUpdate: string | undefined;
  readonly onDelete: string | undefined;
  readonly reference: () => {
    /** The name the author gave to `foreignKey({ name })`. */
    readonly name?: string;
    readonly columns: readonly Named[];
    readonly foreignColumns: readonly Named[];
    readonly foreignTable: object;
  };
};

type DrizzleCheck = {
  readonly name: string;
  readonly value: unknown;
};

type DrizzlePrimary = {
  readonly columns: readonly Named[];
  readonly name?: string;
};

type DrizzleUnique = {
  readonly columns: readonly Named[];
  readonly name?: string;
  readonly nullsNotDistinct?: boolean;
};

type Named = {
  readonly name: string;
};

type Found = {
  readonly tables: { readonly value: object; readonly exportName: string }[];
  readonly enums: readonly EnumNote[];
  readonly views: readonly string[];
  readonly relations: readonly string[];
  readonly sequences: readonly { readonly name: string; readonly schema: string }[];
};

type EnumNote = {
  readonly name: string;
  readonly labels: readonly string[];
};

const ENUM_SYMBOL = Symbol.for("drizzle:isPgEnum");
const ENTITY_KIND = Symbol.for("drizzle:entityKind");

/**
 * Imports a Drizzle schema and writes one table file per table, plus the schema file.
 *
 * The path is a module in the project. `--out` is the directory that receives
 * `schema.ts` and `tables/`. Without it, an `okmodel.config.ts` in `cwd`
 * supplies the layout. A project that has no config yet writes `schema.ts`
 * and `tables/` in `cwd`.
 *
 * @param cwd - Project directory the files are written into
 * @param argv - Arguments after `import drizzle`
 * @returns The report and the Postgres schema name
 */
export async function importDrizzle(
  cwd: string,
  argv: readonly string[],
): Promise<ImportDrizzleResult> {
  const flags = parseImportArgs(argv);
  const file = readableFile(cwd, flags.path);
  const drizzle = await loadDrizzle(cwd);
  const spell = await loadSpellings(cwd);
  const imported = await loadSchemaModule(file);
  const found = collect(imported, drizzle);
  if (found.tables.length === 0) {
    throw new OkmError("invalid", `${file} exports no Drizzle tables.`, {
      fix: { summary: "Pass the module that exports pgTable or pgSchema tables." },
    });
  }
  const namespace = chooseNamespace(found.tables, drizzle);
  const chosen = chooseDrizzleCasing({
    flag: flags.casing,
    inferred: inferBuilderCasing(builderColumns(found, drizzle), spell),
    scan:
      flags.casing === undefined
        ? scanProjectCasing(cwd, file)
        : { casing: undefined, conflict: false },
  });
  const extras: PullSkip[] = [];
  const findings: string[] = [];
  if (chosen.finding !== undefined) findings.push(chosen.finding);
  const bigintAs = new Map<string, "number" | "bigint">();
  const objects = catalogOf(
    found,
    drizzle,
    namespace,
    extras,
    chosen.casing,
    spell,
    findings,
    bigintAs,
  );
  const built = catalog(objects);
  const layout = await layoutFor(cwd, flags.out);
  const casing = okmodelCasing(chosen.casing);
  const emitted = emitPull(built, layout, undefined, {
    bigintAs,
    ...(casing === undefined ? {} : { casing }),
  });
  const tables = emitted.files.filter((item) => item.path !== layout.schemaFile);
  if (tables.length === 0) {
    throw new OkmError("invalid", "The Drizzle schema has no table okmodel can write.", {
      fix: { summary: "See the not-imported list. table() has to be able to say the columns." },
    });
  }
  const skipped = [...emitted.skipped, ...extras].sort((left, right) =>
    compare(`${left.kind}\0${left.label}`, `${right.kind}\0${right.label}`),
  );
  commitPullFiles(emitted.files, "Import");
  const report = formatPullReport(
    { tables: tables.length, functions: 0, triggers: 0, views: 0, materializedViews: 0 },
    skipped,
    [],
    accessCounts(0, 0, 0),
    "imported",
    [],
    emitted.renames,
    [...findings].sort(compare),
  );
  return {
    text: `namespace ${namespace}\n${report}`,
    skipped,
    namespace,
  };
}

/**
 * Reads the schema path and `--out`.
 *
 * @param argv - Arguments after `import drizzle`
 * @returns The path and the optional output directory
 */
export function parseImportArgs(argv: readonly string[]): {
  readonly path: string;
  readonly out: string | undefined;
  readonly casing: DrizzleCasing | undefined;
} {
  let path: string | undefined;
  let out: string | undefined;
  let casing: DrizzleCasing | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--drizzle-casing" || arg.startsWith("--drizzle-casing=")) {
      const value =
        arg === "--drizzle-casing" ? argv[index + 1] : arg.slice("--drizzle-casing=".length);
      if (arg === "--drizzle-casing") index += 1;
      if (
        value === undefined ||
        value.startsWith("--") ||
        drizzleCasingValue(value) === undefined
      ) {
        throw new OkmError("invalid", "--drizzle-casing accepts snake_case, camelCase, or none.", {
          fix: {
            summary:
              "Pass --drizzle-casing snake_case, --drizzle-casing camelCase, or --drizzle-casing none.",
          },
        });
      }
      casing = drizzleCasingValue(value);
      continue;
    }
    if (arg === "--out") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new OkmError("invalid", "--out needs a value.", {
          fix: { summary: "Pass --out <directory>." },
        });
      }
      out = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
      continue;
    }
    if (arg.startsWith("--")) {
      throw new OkmError("invalid", `Unknown flag ${arg}.`, {
        fix: { summary: "okm import drizzle accepts <path>, --out, and --drizzle-casing." },
      });
    }
    if (path !== undefined) {
      throw new OkmError("invalid", `Unexpected argument ${arg}.`, {
        fix: { summary: "Pass one schema path." },
      });
    }
    path = arg;
  }
  if (path === undefined || path.length === 0) {
    throw new OkmError("invalid", "okm import drizzle needs a path.", {
      fix: { summary: "Pass the Drizzle schema file." },
    });
  }
  return { path, out, casing };
}

function readableFile(cwd: string, spec: string): string {
  const path = spec.startsWith("/") ? spec : join(cwd, spec);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unreadable";
    throw new OkmError("invalid", `Cannot read ${path}. ${detail}`, {
      fix: { summary: "Pass a Drizzle schema file the process can read." },
    });
  }
  if (!info.isFile()) {
    throw new OkmError("invalid", `Cannot read ${path}. It is not a file.`, {
      fix: { summary: "Pass a Drizzle schema file." },
    });
  }
  return path;
}

async function loadDrizzle(project: string): Promise<Loaded> {
  let pgEntry: string;
  let ormEntry: string;
  try {
    const require = createRequire(join(resolve(project), "package.json"));
    pgEntry = require.resolve("drizzle-orm/pg-core");
    ormEntry = require.resolve("drizzle-orm");
  } catch (error) {
    throw missingDrizzle(error);
  }
  // import-once: allow the user's project files, variable paths
  const pg = (await import(pathToFileURL(pgEntry).href)) as Record<string, unknown>;
  // import-once: allow the user's project files, variable paths
  const orm = (await import(pathToFileURL(ormEntry).href)) as Record<string, unknown>;
  const is = orm.is;
  const getTableConfig = pg.getTableConfig;
  const getTableColumns = orm.getTableColumns;
  const PgTable = pg.PgTable;
  const PgView = pg.PgView;
  const PgMaterializedView = pg.PgMaterializedView;
  const PgSequence = pg.PgSequence;
  const Relations = orm.Relations;
  const getViewConfig = pg.getViewConfig;
  if (
    typeof is !== "function" ||
    typeof getTableConfig !== "function" ||
    typeof getTableColumns !== "function" ||
    typeof PgTable !== "function" ||
    typeof PgView !== "function" ||
    typeof PgMaterializedView !== "function" ||
    typeof PgSequence !== "function" ||
    typeof getViewConfig !== "function"
  ) {
    throw new OkmError("OKM1856", "This project's drizzle-orm has no pg table helpers.", {
      fix: { summary: "Install a current drizzle-orm in the project that owns the schema." },
    });
  }
  return {
    is: is as Loaded["is"],
    PgTable,
    PgView,
    PgMaterializedView,
    PgSequence,
    Relations: typeof Relations === "function" ? (Relations as object) : undefined,
    getTableConfig: getTableConfig as Loaded["getTableConfig"],
    getTableColumns: getTableColumns as Loaded["getTableColumns"],
    getViewConfig: getViewConfig as Loaded["getViewConfig"],
  };
}

function missingDrizzle(error: unknown): OkmError {
  const detail = error instanceof Error && error.message.length > 0 ? ` ${error.message}` : "";
  return new OkmError("OKM1856", `drizzle-orm is not installed in this project.${detail}`, {
    cause: error,
    fix: { summary: "Install drizzle-orm in the project that owns the schema." },
  });
}

async function loadSchemaModule(file: string): Promise<Record<string, unknown>> {
  try {
    // import-once: allow the user's project files, variable paths
    const imported: unknown = await import(pathToFileURL(file).href);
    if (typeof imported !== "object" || imported === null) return {};
    return imported as Record<string, unknown>;
  } catch (error) {
    if (error instanceof OkmError) throw error;
    const detail = error instanceof Error && error.message.length > 0 ? error.message : "failed";
    throw new OkmError("invalid", `Importing ${file} failed. ${detail}`, {
      cause: error,
      fix: { summary: "The schema file is executed. Fix the error it raised." },
    });
  }
}

function collect(module: Record<string, unknown>, drizzle: Loaded): Found {
  const tables: { value: object; exportName: string }[] = [];
  const enums: EnumNote[] = [];
  const views: string[] = [];
  const relations: string[] = [];
  const sequences: { name: string; schema: string }[] = [];
  const seen = new Set<unknown>();
  const knownTables = new Set<object>();
  const visit = (value: unknown, exportName: string): void => {
    if (typeof value === "function") {
      const note = enumNote(value);
      if (note !== undefined && !enums.some((item) => item.name === note.name)) enums.push(note);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (drizzle.is(value, drizzle.PgTable)) {
      if (!knownTables.has(value)) {
        knownTables.add(value);
        tables.push({ value, exportName });
      }
      return;
    }
    if (drizzle.Relations !== undefined && drizzle.is(value, drizzle.Relations)) {
      relations.push(exportName);
      return;
    }
    if (drizzle.is(value, drizzle.PgView) || drizzle.is(value, drizzle.PgMaterializedView)) {
      views.push(viewName(value, drizzle, exportName));
      return;
    }
    if (drizzle.is(value, drizzle.PgSequence)) {
      const name = stringField(value, "seqName");
      if (name !== undefined) {
        sequences.push({ name, schema: stringField(value, "schema") ?? "public" });
      }
      return;
    }
    for (const child of Object.values(value)) visit(child, exportName);
  };
  const keys = Object.keys(module).sort();
  // A table exported directly keeps its own export name. Drizzle 1.0.0-rc returns a plain
  // object from `defineRelations`, and walking that object first would name every table in
  // it after the `relations` export.
  for (const key of keys) {
    const value = module[key];
    if (typeof value === "object" && value !== null && drizzle.is(value, drizzle.PgTable)) {
      visit(value, key);
    }
  }
  for (const key of keys) visit(module[key], key);
  tables.sort((left, right) => compare(left.exportName, right.exportName));
  return { tables, enums, views, relations, sequences };
}

function chooseNamespace(tables: readonly { readonly value: object }[], drizzle: Loaded): string {
  const names = new Set(
    tables.map((item) => drizzle.getTableConfig(item.value).schema ?? "public"),
  );
  if (names.size === 1) return [...names][0] ?? "public";
  if (names.has("public")) return "public";
  return [...names].sort()[0] ?? "public";
}

function catalogOf(
  found: Found,
  drizzle: Loaded,
  namespaceName: string,
  extras: PullSkip[],
  casing: DrizzleCasing,
  spell: Spellings,
  findings: string[],
  bigintAs: Map<string, "number" | "bigint">,
): CatalogObject[] {
  const namespace = staticNamespace(namespaceName);
  const objects: CatalogObject[] = [];
  const enums = new Map<string, readonly string[]>();
  for (const note of found.enums) enums.set(note.name, note.labels);
  for (const item of found.relations) {
    extras.push(extra("relation", item, "relations() is not a foreign key"));
  }
  for (const item of found.views) {
    extras.push(extra("view", item, "a later step writes views"));
  }
  for (const item of found.sequences) {
    if (item.schema !== namespaceName) {
      extras.push(
        extra(
          "sequence",
          item.name,
          "table() has no standalone sequence. An identity column writes its own",
        ),
      );
      continue;
    }
    objects.push(
      sequence({
        namespace,
        name: item.name,
        provenance: provenanceOf(),
      }),
    );
  }
  const namesByTable = new Map<object, SqlNames>();
  const namesFor = (table: object, tableName: string): SqlNames => {
    const hit = namesByTable.get(table);
    if (hit !== undefined) return hit;
    const names = sqlNamesOf(
      drizzle.getTableColumns(table),
      casing,
      spell,
      tableName,
      extras,
      findings,
    );
    namesByTable.set(table, names);
    return names;
  };
  for (const item of found.tables) {
    const config = drizzle.getTableConfig(item.value);
    const schemaName = config.schema ?? "public";
    if (schemaName !== namespaceName) {
      extras.push(
        extra(
          "table",
          config.name,
          "schema() has one namespace. Import that schema on its own and set namespace",
        ),
      );
      continue;
    }
    const parent: ObjectRef = { namespace, name: config.name };
    const policies = config.policies ?? [];
    objects.push(
      table({
        namespace,
        name: config.name,
        provenance: provenanceOf(`export:${item.exportName}`),
        rowSecurity:
          config.enableRLS === true && policies.length === 0
            ? { enable: true, force: false }
            : undefined,
      }),
    );
    appendDrizzlePolicies(objects, parent, config, policies, extras);
    const columns = drizzle.getTableColumns(item.value);
    const sqlNames = namesFor(item.value, config.name);
    const primaryColumns = primaryColumnsOf(config, columns, sqlNames);
    for (const [property, value] of Object.entries(columns)) {
      const sqlName = sqlNames.byProperty.get(property);
      if (sqlName === undefined) continue;
      const built = columnOf(
        parent,
        property,
        value,
        sqlName,
        primaryColumns,
        enums,
        objects,
        namespace,
        extras,
        config.name,
        bigintAs,
      );
      if (built !== undefined) objects.push(built);
    }
    for (const key of config.primaryKeys) {
      const names = key.columns
        .map((entry) => lookupSql(sqlNames, entry.name))
        .filter((name) => name.length > 0);
      if (names.length === 0) continue;
      if (sameColumns(names, primaryColumns)) continue;
      objects.push(
        constraint({
          parent,
          constraintKind: "primaryKey",
          columns: names,
          nameKey: keyName(key.name, names),
          provenance: provenanceOf(),
        }),
      );
    }
    if (primaryColumns.length > 0) {
      objects.push(
        constraint({
          parent,
          constraintKind: "primaryKey",
          columns: primaryColumns,
          nameKey: "pkey",
          provenance: provenanceOf(),
        }),
      );
    }
    const uniqueSets = new Set<string>();
    for (const unique of config.uniqueConstraints) {
      const names = unique.columns.map((entry) => lookupSql(sqlNames, entry.name));
      uniqueSets.add(names.join("\0"));
      objects.push(
        constraint({
          parent,
          constraintKind: "unique",
          columns: names,
          nameKey: keyName(unique.name, names),
          nullsNotDistinct: unique.nullsNotDistinct === true,
          provenance: provenanceOf(),
        }),
      );
    }
    for (const [property, value] of Object.entries(columns)) {
      if (!flag(value, "isUnique")) continue;
      const name = sqlNames.byProperty.get(property) ?? stringField(value, "name") ?? property;
      if (uniqueSets.has(name)) continue;
      objects.push(
        constraint({
          parent,
          constraintKind: "unique",
          columns: [name],
          nameKey: keyName(undefined, [name]),
          provenance: provenanceOf(),
        }),
      );
    }
    for (const key of config.foreignKeys) {
      const ref = key.reference();
      const target = drizzle.getTableConfig(ref.foreignTable);
      const local = ref.columns.map((entry) => lookupSql(sqlNames, entry.name));
      if ((target.schema ?? "public") !== namespaceName) {
        extras.push(
          extra(
            "constraint",
            `${config.name}.${local.join("_")}`,
            "the referenced table is in another schema",
          ),
        );
        continue;
      }
      const remote = ref.foreignColumns.map((entry) =>
        lookupSql(namesFor(ref.foreignTable, target.name), entry.name),
      );
      const onDelete = action(key.onDelete);
      const onUpdate = action(key.onUpdate);
      const storedName = foreignKeyName(key, ref.name, config.name, local, target.name, remote);
      objects.push(
        constraint({
          parent,
          constraintKind: "foreignKey",
          columns: local,
          nameKey: keyName(undefined, local),
          ...(storedName !== undefined ? { name: storedName } : {}),
          provenance: provenanceOf(),
          references: {
            parent: { namespace, name: target.name },
            columns: remote,
            ...(onDelete !== undefined ? { onDelete } : {}),
            ...(onUpdate !== undefined ? { onUpdate } : {}),
          },
        }),
      );
    }
    for (const check of config.checks) {
      const rendered = sqlText(check.value);
      if (rendered === undefined) {
        extras.push(
          extra(
            "constraint",
            `${config.name}.${check.name}`,
            "the check expression could not be read",
          ),
        );
        continue;
      }
      objects.push(
        constraint({
          parent,
          constraintKind: "check",
          columns: namesIn(check.value).map((name) => lookupSql(sqlNames, name)),
          nameKey: keyName(check.name, [check.name]),
          expression: rendered,
          provenance: provenanceOf(),
        }),
      );
    }
    for (const item of config.indexes) {
      const unsupported =
        item.config.concurrently === true ||
        item.config.only === true ||
        (item.config.method !== undefined && item.config.method !== "btree") ||
        item.config.with !== undefined;
      const label = `${config.name}.${item.config.name ?? "index"}`;
      if (unsupported) {
        extras.push(
          extra(
            "index",
            label,
            "index() cannot store concurrently, only, a non-btree method, or storage parameters",
          ),
        );
        continue;
      }
      const names = item.config.columns
        .map((entry) => stringField(entry, "name"))
        .filter((name): name is string => name !== undefined)
        .map((name) => lookupSql(sqlNames, name));
      const expression = item.config.columns
        .filter((entry) => stringField(entry, "name") === undefined)
        .map((entry) => sqlText(entry))
        .find((text): text is string => text !== undefined);
      const predicate = item.config.where === undefined ? undefined : sqlText(item.config.where);
      if (names.length === 0 && expression === undefined) {
        extras.push(extra("index", label, "index() needs a column. This index is an expression"));
        continue;
      }
      if (predicate === undefined && item.config.where !== undefined) {
        extras.push(extra("index", label, "the index predicate could not be read"));
        continue;
      }
      const nameKey = names.length > 0 ? names.join("_") : keyName(item.config.name, ["expr"]);
      const storedName = storedIndexName(parent.name, item.config.name, nameKey, names.length > 0);
      objects.push(
        index({
          parent,
          columns: names,
          unique: item.config.unique,
          nameKey,
          ...(storedName !== undefined ? { name: storedName } : {}),
          ...(predicate !== undefined ? { predicate } : {}),
          ...(expression !== undefined ? { expression } : {}),
          provenance: provenanceOf(),
        }),
      );
    }
  }
  for (const [name, labels] of enums) {
    objects.push(
      enumType({
        namespace,
        name,
        labels,
        provenance: provenanceOf(),
      }),
    );
  }
  return objects;
}

type SqlNames = {
  readonly byProperty: ReadonlyMap<string, string>;
  readonly byRaw: ReadonlyMap<string, string>;
};

function sqlNamesOf(
  columns: Record<string, object>,
  casing: DrizzleCasing,
  spell: Spellings,
  tableName: string,
  extras: PullSkip[],
  findings: string[],
): SqlNames {
  const byProperty = new Map<string, string>();
  const byRaw = new Map<string, string>();
  for (const [property, value] of Object.entries(columns)) {
    const rawField = recordField(value, "name");
    const raw = typeof rawField === "string" ? rawField : "";
    const keyAsName = flag(value, "keyAsName");
    const sql = effectiveColumnName(raw, keyAsName, property, casing, spell);
    if (sql === undefined) {
      extras.push(extra("column", `${tableName}.${property}`, "the SQL name is empty"));
      continue;
    }
    if (casing === "none" && keyAsName) {
      findings.push(
        `casing was not detected, so keyAsName column ${tableName}.${property} keeps the stored name`,
      );
    }
    byProperty.set(property, sql);
    if (raw.length > 0) byRaw.set(raw, sql);
  }
  return { byProperty, byRaw };
}

function lookupSql(names: SqlNames, raw: string): string {
  return names.byRaw.get(raw) ?? names.byProperty.get(raw) ?? raw;
}

function builderColumns(
  found: Found,
  drizzle: Loaded,
): readonly { readonly property: string; readonly name: string; readonly keyAsName: boolean }[] {
  const columns: { property: string; name: string; keyAsName: boolean }[] = [];
  for (const item of found.tables) {
    for (const [property, value] of Object.entries(drizzle.getTableColumns(item.value))) {
      const raw = recordField(value, "name");
      columns.push({
        property,
        name: typeof raw === "string" ? raw : "",
        keyAsName: flag(value, "keyAsName"),
      });
    }
  }
  return columns;
}

async function loadSpellings(project: string): Promise<Spellings> {
  try {
    const require = createRequire(join(resolve(project), "package.json"));
    const entry = require.resolve("drizzle-orm/casing");
    // import-once: allow the user's project files, variable paths
    const mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
    const snake = mod.toSnakeCase;
    const camel = mod.toCamelCase;
    if (typeof snake === "function" && typeof camel === "function") {
      return {
        snake: (name: string) => String((snake as (input: string) => unknown)(name)),
        camel: (name: string) => String((camel as (input: string) => unknown)(name)),
      };
    }
  } catch {
    // drizzle-orm/casing is absent. The 0.45 spellings cover that package.
  }
  return { snake: fallbackSnake, camel: fallbackCamel };
}

function okmodelCasing(casing: DrizzleCasing): Casing | undefined {
  if (casing === "snake_case") return "snake";
  if (casing === "camelCase") return "camel";
  return undefined;
}

function columnOf(
  parent: ObjectRef,
  property: string,
  value: object,
  sqlName: string,
  primaryColumns: readonly string[],
  enums: Map<string, readonly string[]>,
  objects: CatalogObject[],
  namespace: Namespace,
  extras: PullSkip[],
  tableName: string,
  bigintAs: Map<string, "number" | "bigint">,
): CatalogObject | undefined {
  const rawType = sqlType(value);
  if (rawType === undefined) return undefined;
  const mapped = catalogType(rawType);
  const note = enumNote(recordField(value, "enum"));
  if (note !== undefined) enums.set(note.name, note.labels);
  const inPrimary = primaryColumns.includes(sqlName);
  // serial and bigserial that are the whole primary key become by-default identity columns.
  // A smallserial, or a serial that is not the key, has no identity builder. It keeps its
  // sequence and `nextval` default, the shape `okm pull` writes for an existing serial.
  const identityKey =
    mapped.serial && mapped.dataType !== "smallint" && inPrimary && primaryColumns.length === 1;
  const identity = identityOf(value) ?? (identityKey ? { always: false } : undefined);
  const generated = generatedOf(value);
  if (mapped.dataType === "bigint") {
    const mode = recordField(value, "dataType");
    if (mode === "number" || mode === "bigint") bigintAs.set(`${tableName}.${sqlName}`, mode);
  }
  const ownedSequence = mapped.serial && !identityKey ? `${parent.name}_${sqlName}_seq` : undefined;
  if (ownedSequence !== undefined) {
    const dataType: "smallint" | "integer" | "bigint" =
      mapped.dataType === "smallint" || mapped.dataType === "bigint" ? mapped.dataType : "integer";
    objects.push(
      sequence({
        namespace,
        name: ownedSequence,
        dataType,
        provenance: provenanceOf(),
        dependencies: [{ kind: "table", namespace, name: parent.name }],
      }),
    );
  }
  const defaultExpression =
    ownedSequence !== undefined
      ? `nextval(${quoteLiteral(ownedSequence)}::regclass)`
      : identity !== undefined || generated !== undefined
        ? undefined
        : readDefault(value, extras, `${tableName}.${sqlName}`);
  const dataType = note !== undefined ? note.name : mapped.dataType;
  const nullable = inPrimary || mapped.serial || flag(value, "notNull") ? false : true;
  return column({
    parent,
    name: sqlName,
    dataType,
    nullable,
    provenance: provenanceOf(`field:${property}`),
    ...(defaultExpression !== undefined ? { defaultExpression } : {}),
    ...(identity !== undefined ? { identity } : {}),
    ...(generated !== undefined ? { generated } : {}),
    ...(note !== undefined
      ? { dependencies: [{ kind: "type" as const, namespace, name: note.name }] }
      : {}),
  });
}

function primaryColumnsOf(
  config: TableConfig,
  columns: Record<string, object>,
  sqlNames: SqlNames,
): readonly string[] {
  const declared = config.primaryKeys[0];
  if (declared !== undefined && declared.columns.length > 0) {
    return declared.columns
      .map((entry) => lookupSql(sqlNames, entry.name))
      .filter((name) => name.length > 0);
  }
  const names: string[] = [];
  for (const [property, value] of Object.entries(columns)) {
    if (!flag(value, "primary")) continue;
    const name = sqlNames.byProperty.get(property);
    if (name !== undefined && name.length > 0) names.push(name);
  }
  return names;
}

function catalogType(drizzleType: string): {
  readonly dataType: string;
  readonly serial: boolean;
} {
  // Drizzle spells `numeric(12, 2)`. Postgres and the builders spell `numeric(12,2)`.
  const sqlType = drizzleType.replace(
    /\(([^)]*)\)/,
    (_, inner: string) => `(${inner.replace(/\s+/g, "")})`,
  );
  if (sqlType === "serial") return { dataType: "integer", serial: true };
  if (sqlType === "bigserial") return { dataType: "bigint", serial: true };
  if (sqlType === "smallserial") return { dataType: "smallint", serial: true };
  if (sqlType === "timestamp") return { dataType: "timestamp without time zone", serial: false };
  if (sqlType === "time") return { dataType: "time without time zone", serial: false };
  return { dataType: sqlType, serial: false };
}

function identityOf(value: object): { readonly always: boolean } | undefined {
  const identity = recordField(value, "generatedIdentity");
  if (typeof identity !== "object" || identity === null) return undefined;
  const type = stringField(identity, "type");
  if (type === "always") return { always: true };
  if (type === "byDefault") return { always: false };
  return undefined;
}

function generatedOf(
  value: object,
): { readonly stored: boolean; readonly expression: string } | undefined {
  const generated = recordField(value, "generated");
  if (typeof generated !== "object" || generated === null) return undefined;
  const expression = sqlText(recordField(generated, "as"));
  if (expression === undefined || expression.length === 0) return undefined;
  const mode = stringField(generated, "mode");
  return { stored: mode !== "virtual", expression };
}

function readDefault(value: object, extras: PullSkip[], label: string): string | undefined {
  const hasFn = typeof recordField(value, "defaultFn") === "function";
  const raw = recordField(value, "default");
  if (raw === undefined) {
    if (hasFn) extras.push(extra("column", label, "a client default is not a SQL default"));
    return undefined;
  }
  const rendered = sqlText(raw);
  if (rendered === undefined || rendered.length === 0) {
    extras.push(extra("column", label, "the default expression could not be read"));
    return undefined;
  }
  return rendered;
}

function sqlType(value: object): string | undefined {
  if (!("getSQLType" in value) || typeof value.getSQLType !== "function") return undefined;
  const type = (value.getSQLType as () => unknown).call(value);
  return typeof type === "string" && type.length > 0 ? type : undefined;
}

function appendDrizzlePolicies(
  objects: CatalogObject[],
  parent: ObjectRef,
  config: TableConfig,
  policies: readonly DrizzlePolicy[],
  extras: PullSkip[],
): void {
  const commands = new Set(["all", "select", "insert", "update", "delete"]);
  for (const policy of policies) {
    const name = policy.name ?? "policy";
    const using = policy.using === undefined ? undefined : sqlText(policy.using);
    const check = policy.withCheck === undefined ? undefined : sqlText(policy.withCheck);
    if (
      (using === undefined && policy.using !== undefined) ||
      (check === undefined && policy.withCheck !== undefined)
    ) {
      extras.push(
        extra("policy", `${config.name}.${name}`, "the policy expression could not be read"),
      );
      continue;
    }
    if (using === undefined && check === undefined) {
      extras.push(extra("policy", `${config.name}.${name}`, "the policy has no expression"));
      continue;
    }
    const command = policy.for ?? "all";
    if (!commands.has(command)) {
      extras.push(extra("policy", `${config.name}.${name}`, "the policy command is not supported"));
      continue;
    }
    const roles = drizzleRoles(policy.to);
    objects.push(
      policyObject({
        parent,
        name,
        provenance: provenanceOf(),
        command: command as "all" | "select" | "insert" | "update" | "delete",
        expression: using ?? check ?? "true",
        force: false,
        ...(policy.as === "restrictive" ? { restrictive: true as const } : {}),
        ...(roles === undefined ? {} : { roles }),
        ...(using !== undefined && check !== undefined && check !== using ? { check } : {}),
        ...(using === undefined ? { checkOnly: true as const } : {}),
        ...(config.enableRLS === true ? {} : { disabled: true as const }),
      }),
    );
  }
}

function drizzleRoles(to: unknown): readonly string[] | undefined {
  if (to === undefined || to === "public") return undefined;
  if (typeof to === "string") return [to];
  if (Array.isArray(to)) {
    const names = to.filter(
      (item): item is string => typeof item === "string" && item !== "public",
    );
    return names.length === 0 ? undefined : names;
  }
  if (typeof to === "object" && to !== null) {
    const name = stringField(to, "name");
    if (name !== undefined && name !== "public") return [name];
  }
  return undefined;
}

function sqlText(value: unknown): string | undefined {
  if (typeof value === "string") return quoteLiteral(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value === null) return "null";
  if (typeof value !== "object") return undefined;
  const chunks = recordField(value, "queryChunks");
  if (!Array.isArray(chunks)) return undefined;
  let text = "";
  for (const chunk of chunks) {
    if (typeof chunk !== "object" || chunk === null) return undefined;
    const literal = recordField(chunk, "value");
    // 0.45 keeps the text of a `StringChunk` in a string array, 1.0.0-rc in a string. A `Param`
    // also has a `value`, and that one is data, not SQL text.
    if (typeof literal === "string" && isStringChunk(chunk)) {
      text += literal;
      continue;
    }
    if (Array.isArray(literal) && typeof literal[0] === "string") {
      text += literal[0];
      continue;
    }
    const name = stringField(chunk, "name");
    if (name !== undefined) {
      text += `"${name.replaceAll('"', '""')}"`;
      continue;
    }
    return undefined;
  }
  return text;
}

function isStringChunk(chunk: object): boolean {
  const kind: unknown = (chunk.constructor as unknown as Record<symbol, unknown>)[ENTITY_KIND];
  return kind === "StringChunk";
}

function namesIn(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const chunks = recordField(value, "queryChunks");
  if (!Array.isArray(chunks)) return [];
  const names: string[] = [];
  for (const chunk of chunks) {
    const name =
      typeof chunk === "object" && chunk !== null ? stringField(chunk, "name") : undefined;
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

function enumNote(value: unknown): EnumNote | undefined {
  if (typeof value !== "function" && (typeof value !== "object" || value === null))
    return undefined;
  if (typeof value === "function" && (!(ENUM_SYMBOL in value) || value[ENUM_SYMBOL] !== true)) {
    return undefined;
  }
  if (typeof value === "object" && value !== null && !("enumName" in value)) return undefined;
  const name = stringField(value, "enumName");
  const labels = recordField(value, "enumValues");
  if (name === undefined || !Array.isArray(labels)) return undefined;
  const strings = labels.filter((label): label is string => typeof label === "string");
  if (strings.length === 0) return undefined;
  return { name, labels: strings };
}

function action(value: string | undefined): ReferentialAction | undefined {
  if (value === undefined || value === "no action") return undefined;
  return referentialAction(value);
}

function storedIndexName(
  parent: string,
  declared: string | null | undefined,
  nameKey: string,
  columnIndex: boolean,
): string | undefined {
  const generated = deterministicName({ parent, purpose: "index", nameKey });
  // drizzle-kit 0.31 names an unnamed column index `{table}_{columns}_index`.
  // Leaving it unset makes the first push rename that index to `_idx`.
  const drizzleDefault = columnIndex ? `${parent}_${nameKey}_index` : undefined;
  const chosen = typeof declared === "string" && declared.length > 0 ? declared : drizzleDefault;
  if (chosen === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(chosen)) return undefined;
  return chosen === generated ? undefined : chosen;
}

/**
 * The foreign key name when it is not the one `table()` generates for these columns.
 *
 * A name the author gave to `foreignKey({ name })` is kept. Otherwise drizzle-kit names the key
 * from the SQL names: `{table}_{columns}_{parent}_{columns}_fk` on 0.45 and `_fkey` on 1.0.0-rc,
 * where drizzle-kit shortens a name over 63 characters itself.
 * `getName()` is not used for that: on 0.45 it spells the TypeScript property names, which
 * `drizzle-kit generate` replaces with the SQL names when `casing` is set, and on 1.0.0-rc it
 * still answers `_fk`. Postgres clips a name at 63 bytes, so the stored name is clipped the same
 * way. `table()` names a key `{table}_{columns}_fkey`, and a key that already has that name
 * stores none.
 *
 * @param key - The Drizzle foreign key
 * @param given - The name the author gave, if any
 * @param table - SQL name of the table that owns the key
 * @param local - SQL names of the owning columns
 * @param parent - SQL name of the referenced table
 * @param remote - SQL names of the referenced columns
 * @returns The name to store, or undefined for the generated one
 */
function foreignKeyName(
  key: DrizzleForeignKey,
  given: string | undefined,
  table: string,
  local: readonly string[],
  parent: string,
  remote: readonly string[],
): string | undefined {
  const drizzleName =
    given !== undefined && given.length > 0
      ? given
      : typeof key.isNameExplicit === "function"
        ? kitDefaultForeignKeyName(table, local, parent, remote)
        : `${[table, ...local, parent, ...remote].join("_")}_fk`;
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(drizzleName)) return undefined;
  const stored = truncateUtf8(drizzleName, POSTGRES_IDENTIFIER_MAX_BYTES);
  const generated = deterministicName({
    parent: table,
    purpose: "foreignKey",
    nameKey: local.join("_"),
  });
  return stored === generated ? undefined : stored;
}

/** `defaultNameForFK` of drizzle-kit 1.0.0-rc. A name over 63 characters is hashed, not clipped. */
function kitDefaultForeignKeyName(
  table: string,
  local: readonly string[],
  parent: string,
  remote: readonly string[],
): string {
  const desired = `${[table, ...local, parent, ...remote].join("_")}_fkey`;
  if (desired.length <= 63) return desired;
  return table.length < 45 ? `${table}_${kitHash(desired)}_fkey` : `${kitHash(desired)}_fkey`;
}

const KIT_HASH_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** The 12 character hash drizzle-kit 1.0.0-rc uses to shorten a name. */
function kitHash(input: string): string {
  const base = BigInt(KIT_HASH_ALPHABET.length);
  const length = 12;
  const space = base ** BigInt(length);
  let power = 1n;
  let sum = 0n;
  for (const character of input) {
    sum = (sum + BigInt(character.codePointAt(0) ?? 0) * power) % space;
    power = (power * 53n) % space;
  }
  let result = "";
  let rest = sum;
  for (let place = 0; place < length; place += 1) {
    result = `${KIT_HASH_ALPHABET[Number(rest % base)] ?? ""}${result}`;
    rest /= base;
  }
  return result;
}

function keyName(name: string | undefined, columns: readonly string[]): string {
  if (name !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  const joined = columns.join("_");
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(joined)) return joined;
  return "key";
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((name, index) => name === right[index]);
}

function provenanceOf(source?: string): Provenance {
  return source === undefined
    ? { origin: "file", name: "drizzle" }
    : { origin: "file", name: "drizzle", source };
}

function extra(kind: string, label: string, reason: string): PullSkip {
  return { key: `import:${kind}:${label}`, kind, label, reason, sql: "" };
}

function viewName(value: object, drizzle: Loaded, fallback: string): string {
  try {
    const config = drizzle.getViewConfig(value);
    return config.name ?? fallback;
  } catch {
    return fallback;
  }
}

function flag(value: object, key: string): boolean {
  return recordField(value, key) === true;
}

function stringField(value: object, key: string): string | undefined {
  const field = recordField(value, key);
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function recordField(value: object, key: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

async function layoutFor(cwd: string, out: string | undefined) {
  if (out !== undefined) return pullLayout(cwd, "schema.ts", "tables", out);
  const configPath = join(cwd, "okmodel.config.ts");
  if (!existsSync(configPath)) return pullLayout(cwd, "schema.ts", "tables", undefined);
  const config = await loadConfig(cwd);
  return pullLayout(cwd, config.schema, config.tables, undefined);
}

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
