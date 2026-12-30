/**
 * Builds the catalog document from descriptors `schema()` already validated.
 *
 * Not a static import of `schema()`. The first `.catalog` read loads this file.
 * A query never reads it. Plan goldens and `catalogHash` see the same objects as before.
 */

import { OkmError } from "../../contracts/error.js";
import { refuseValue } from "../../contracts/option.js";
import type { PartitionFeature, WatchFeature } from "../../contracts/feature.js";
import { catalog } from "../../contracts/catalog/build.js";
import { enumType } from "../../contracts/catalog/enum-type.js";
import { catalogError } from "../../contracts/error.js";
import { extensionObject } from "../../contracts/catalog/extension.js";
import { identitySequenceName } from "../../contracts/catalog/identifier.js";
import {
  compareText,
  constraint,
  index as catalogIndex,
  sequence,
  table as catalogTable,
} from "../../contracts/catalog/object.js";
import type { Catalog, CatalogObject, ObjectIdentity } from "../../contracts/catalog/types.js";
import { compileColumn } from "./compile.js";
import { compileTableStorage } from "./storage.js";
import type {
  CatalogCompileInput,
  CompileColumn,
  CompileTable,
  HeldCheck,
} from "./catalog-draft.js";
import { compositeMark, type HeldType, rangeMark } from "./column-mark.js";
import { clearTypeGrants, rememberTypeGrant } from "./composite-mark.js";
import {
  parsePostgresFloor,
  POSTGRES_FLOOR,
  refusePartitionExclusion,
  refuseTemporal,
} from "./floor.js";
import { noteSources, sourcesOf } from "./fn/call-mark.js";
import { holdOnce } from "./generated-hold.js";
import { linkUses } from "./links.js";
import { definition } from "./misuse.js";
import { declaredRlsSchemas, readEventCompiler } from "./event/slot.js";
import { readPolicyCompiler } from "./policy-slot.js";
import { rememberGrants } from "./role/grant-slot.js";
import { refuseUnlistedLanguages } from "./search-slot.js";
import { readSeriesCompiler } from "./series-slot.js";

const holdExpression = holdOnce();

/**
 * Compiles one schema's catalog.
 *
 * Object order matches the old jobs: each table, then its columns, keys, indexes,
 * and checks, then every foreign key, then enums, extensions, and policies.
 *
 * @param input - Descriptors captured while the query model was built
 * @returns The catalog `catalogHash` and migrate read
 */
export function compileCatalog(input: CatalogCompileInput): Catalog {
  clearTypeGrants();
  const objects: CatalogObject[] = [];
  for (const item of input.prepared) emitTable(input, item, objects);
  for (const fk of input.foreignKeys) objects.push(constraint(fk));
  for (const [name, note] of [...input.enums.entries()].sort((left, right) =>
    compareText(left[0], right[0]),
  )) {
    objects.push(
      enumType({
        namespace: input.namespace,
        name,
        labels: note.labels,
        provenance: note.provenance,
        ...(note.comment !== undefined ? { comment: note.comment } : {}),
      }),
    );
    const schemaName = input.namespace.form === "static" ? input.namespace.name : "public";
    rememberTypeGrant(schemaName, name, note.grants);
  }
  recordHeldTypes(input, objects);
  contributeListed(input.extensions, objects, input.names);
  contributeSearchLanguages(input, objects);
  contributeListed(input.functions, objects, input.names, input.tables);
  input.session?.contribute({
    ...(input.tenancyKeyType !== undefined ? { tenant: input.tenancyKeyType } : {}),
    objects,
  });
  contributeListed(input.schemaTraits, objects, input.names);
  for (const item of input.tables) {
    contributeListed(
      (item.options as { readonly traits?: unknown } | undefined)?.traits,
      objects,
      input.names,
    );
  }
  contributeListed(input.triggers, objects, input.names);
  contributeListed(input.views, objects, input.names);
  if (
    objects.some(
      (object) =>
        object.kind === "constraint" &&
        (object.definition.withoutOverlaps === true || object.definition.period === true),
    )
  ) {
    refuseTemporal(input.requires);
  }
  if (
    input.extra.gist &&
    !objects.some((object) => object.kind === "extension" && object.identity.name === "btree_gist")
  ) {
    objects.push(
      extensionObject({
        name: "btree_gist",
        schema: "public",
        provenance: { origin: "file", name: "btree_gist" },
      }),
    );
  }
  if (Array.isArray(input.sequences)) {
    for (const item of input.sequences) {
      (
        item as {
          contribute(namespace: CatalogCompileInput["namespace"], objects: CatalogObject[]): void;
        }
      ).contribute(input.namespace, objects);
    }
  }
  rememberSequenceGrants(input.prepared);
  if (tablesWantPolicies(input.tables)) {
    const compile = readPolicyCompiler();
    if (compile === undefined) {
      throw new OkmError(
        "OKM1924",
        "Import okmodel/policy before schema() when a table sets policies or rls.",
        { fix: { summary: "Import okmodel/policy in the file that calls schema()." } },
      );
    }
    compile(
      input.tables,
      (tsName) => {
        const item = input.prepared.find((candidate) => candidate.tsName === tsName);
        if (item === undefined) return undefined;
        return {
          sqlName: item.sqlName,
          parent: item.parent,
          provenance: item.provenance,
          column: (field) => {
            const column = item.byField.get(field);
            return column === undefined
              ? undefined
              : { sql: column.sqlName, dataType: column.dataType };
          },
        };
      },
      objects,
    );
  }
  const rlsSchemas = declaredRlsSchemas(input.triggers);
  if (rlsSchemas !== undefined) {
    refuseDisabledRls(input.tables, objects, rlsSchemas, input.names);
    const events = readEventCompiler();
    if (events === undefined) {
      throw new OkmError(
        "OKM1931",
        "Import okmodel/event before schema() when a trigger uses enableRls.",
        { fix: { summary: "Import okmodel/event in the file that calls schema()." } },
      );
    }
    events.stampRls(objects, rlsSchemas);
  }
  checkPartitions(input, objects);
  objects.push(...(firstFeature<WatchFeature>(input, "watch")?.objects(input) ?? []));
  const built = catalog(linkUses(objects));
  refuseUnlistedLanguages(built);
  return built;
}

/** One object per `searchLanguage()` value. A `copy` the floor does not ship is refused. */
function contributeSearchLanguages(input: CatalogCompileInput, objects: CatalogObject[]): void {
  const listed = (input.searchLanguages ?? []) as readonly {
    readonly kind?: unknown;
    readonly name: string;
    readonly since: number;
    contribute(namespace: CatalogCompileInput["namespace"]): CatalogObject;
  }[];
  if (listed.length === 0) return;
  const declared = parsePostgresFloor(input.requires?.postgres);
  const floor = declared > 0 ? declared : POSTGRES_FLOOR;
  for (const language of listed) {
    if (language.kind !== "searchLanguage") {
      refuseValue(
        "schema()",
        "an entry of searchLanguages",
        language,
        "Pass a value searchLanguage() returned.",
      );
    }
    if (language.since > floor) {
      const need = String(language.since);
      throw new OkmError(
        "OKM1812",
        `Text search configuration ${language.name} copies one PostgreSQL ${need} ships. minPostgres: ${need}.`,
        { fix: { summary: `Set minPostgres to ${need}, or copy another configuration.` } },
      );
    }
    objects.push(language.contribute(input.namespace));
  }
}

/**
 * Records the types that only another type uses.
 *
 * It runs after every column recorded the type it names, and only adds. So a
 * type a column already recorded keeps that column's provenance, and the hash.
 */
function recordHeldTypes(input: CatalogCompileInput, objects: CatalogObject[]): void {
  const types = objects.filter((object) => object.kind === "type");
  const recorded = types.length;
  for (const item of input.prepared) {
    for (const column of item.columns) {
      declareType(column.state, item.parent, column.provenance, types);
    }
  }
  objects.push(...types.slice(recorded));
}

/** Declares the types one column state holds, then its own. A declared type is left as it is. */
function declareType(
  state: HeldType,
  parent: CompileTable["parent"],
  provenance: CompileColumn["provenance"],
  types: CatalogObject[],
): void {
  const composite = compositeMark(state.encode);
  const range = rangeMark(state.encode);
  for (const held of composite?.holds ?? range?.holds ?? []) {
    declareType(held, parent, provenance, types);
  }
  state.domain?.emit?.(parent.namespace, provenance, types);
  composite?.declare(parent.namespace, provenance, types);
  range?.emit?.(parent, provenance, types, "", false);
  const { enumLabels: labels, typeDependency: name } = state;
  if (labels === undefined || name === undefined) return;
  const previous = types.find((object) => object.kind === "type" && object.identity.name === name);
  if (previous === undefined) {
    types.push(
      enumType({
        namespace: parent.namespace,
        name,
        labels,
        provenance,
        ...(state.enumComment !== undefined ? { comment: state.enumComment } : {}),
      }),
    );
    const schemaName = parent.namespace.form === "static" ? parent.namespace.name : "public";
    rememberTypeGrant(schemaName, name, state.enumGrants);
  } else if (
    previous.kind === "type" &&
    !(
      "labels" in previous.definition &&
      JSON.stringify(previous.definition.labels) === JSON.stringify(labels)
    )
  ) {
    catalogError(
      "OKM1020",
      `Enum ${name} is declared with ${labels.join(", ")} on ${provenance.name} and differently on ${previous.provenance.name}. One enum has one label list.`,
    );
  }
}

function emitTable(input: CatalogCompileInput, item: CompileTable, objects: CatalogObject[]): void {
  const partition = compileTablePartition(input, item);
  const storage = compileTableStorage(
    item.options?.storage,
    `Table ${item.sqlName}`,
    partition !== undefined,
  );
  objects.push(
    catalogTable({
      namespace: input.namespace,
      name: item.sqlName,
      provenance: item.provenance,
      ...(item.options?.comment !== undefined ? { comment: item.options.comment } : {}),
      ...(partition !== undefined ? { partition } : {}),
      ...(storage !== undefined ? { storage } : {}),
    }),
  );
  for (const column of item.columns) emitColumn(input, item, column, objects);
  if (item.primaryKey !== undefined) objects.push(constraint(item.primaryKey));
  for (const exclusion of item.exclusions) {
    objects.push(noteSources(constraint(exclusion), sourcesOf(exclusion)));
  }
  for (const unique of item.namedUniques) objects.push(constraint(unique));
  for (const index of item.indexes) {
    objects.push(noteSources(catalogIndex(index), sourcesOf(index)));
  }
  for (const check of item.checks) emitCheck(objects, check);
}

function compileTablePartition(input: CatalogCompileInput, item: CompileTable) {
  const options = item.options as
    | { readonly partition?: PartitionFeature; readonly partitions?: unknown }
    | undefined;
  if (options?.partition === undefined) {
    if (options?.partitions === undefined) return undefined;
    throw new OkmError("OKM1932", `Table ${item.sqlName} sets partitions without partition.`, {
      fix: { summary: "Set partition: partition({ by, key }) next to partitions." },
    });
  }
  if (item.exclusions.length > 0) refusePartitionExclusion(input.requires);
  const keys: string[][] = [];
  if (item.primaryKey?.columns !== undefined) keys.push([...item.primaryKey.columns]);
  for (const unique of item.namedUniques) {
    if (unique.columns !== undefined) keys.push([...unique.columns]);
  }
  for (const exclusion of item.exclusions) {
    const columns = (exclusion.exclusion ?? [])
      .map((element) => element.column)
      .filter((column): column is string => column !== undefined);
    if (columns.length > 0) keys.push(columns);
  }
  return options.partition.compile({
    table: item.sqlName,
    partitions: options.partitions,
    columns: item.columns.map((column) => ({
      field: column.field,
      sql: column.sqlName,
      dataType: column.state.baseType,
      generated: column.state.generated !== undefined,
      nullable: column.state.nullable,
    })),
    keys,
  });
}

/**
 * Runs the partition cross-table check once.
 *
 * Two installed copies of the package make two `check` functions. The feature name is the
 * identity, so the first value's check runs and the other copies' do not.
 */
function checkPartitions(input: CatalogCompileInput, objects: readonly CatalogObject[]): void {
  const feature = firstFeature<PartitionFeature>(input, "partition");
  if (feature !== undefined) feature.check(objects);
}

/**
 * The first value a table holds under the option `name`, in table order.
 *
 * `watch` and `partition` compile every table that holds one in a single pass, so one value
 * stands for the catalog. Two installed copies of the package make two functions that do the
 * same work and would emit the same objects twice: the feature name is the identity, not the
 * function.
 */
function firstFeature<T>(input: CatalogCompileInput, name: "watch" | "partition"): T | undefined {
  for (const item of input.prepared) {
    const held = (item.options as Record<string, unknown> | undefined)?.[name];
    if (held !== undefined) return held as T;
  }
  return undefined;
}

function emitColumn(
  input: CatalogCompileInput,
  item: CompileTable,
  declared: CompileColumn,
  objects: CatalogObject[],
): void {
  const { column, value: generated } = bindGenerated(declared, item);
  const identity = column.state.identity;
  const draft = column.state.seriesDraft;
  if (identity !== undefined) {
    const seqName = identitySequenceName(item.sqlName, column.sqlName);
    const seq = sequence({
      namespace: input.namespace,
      name: seqName,
      dataType:
        column.state.baseType === "integer" || column.state.baseType === "smallint"
          ? column.state.baseType
          : "bigint",
      provenance: item.provenance,
      dependencies: [{ kind: "table", namespace: input.namespace, name: item.sqlName }],
      ...(identity.comment !== undefined ? { comment: identity.comment } : {}),
      ...(identity.start !== undefined ? { start: identity.start } : {}),
      ...(identity.increment !== undefined ? { increment: identity.increment } : {}),
      ...(identity.min !== undefined ? { min: identity.min } : {}),
      ...(identity.max !== undefined ? { max: identity.max } : {}),
      ...(identity.cache !== undefined ? { cache: identity.cache } : {}),
      ...(identity.cycle === true ? { cycle: true } : {}),
    });
    objects.push(seq);
    pushCompiled(objects, column, {
      parent: item.parent,
      name: column.sqlName,
      provenance: column.provenance,
      dependencies: [seq.identity],
    });
    return;
  }
  if (draft !== undefined) {
    const compile = readSeriesCompiler();
    if (compile === undefined) {
      definition("Import sequence from okmodel/seq before schema() when a column uses sequence().");
    }
    compile({
      tableName: item.tsName,
      sqlName: item.sqlName,
      columnSql: column.sqlName,
      column: declared,
      draft,
      options: item.options,
      namespace: input.namespace,
      provenance: item.provenance,
      parent: item.parent,
      columnProvenance: column.provenance,
      columns: item.byField,
      handles: item.handles,
      objects,
      finish: (set, dependencies) =>
        pushCompiled(objects, withState(column, set), {
          generated,
          parent: item.parent,
          name: column.sqlName,
          provenance: column.provenance,
          ...(dependencies !== undefined ? { dependencies } : {}),
        }),
    });
    return;
  }
  pushCompiled(objects, column, {
    generated,
    parent: item.parent,
    name: column.sqlName,
    provenance: column.provenance,
  });
}

function emitCheck(objects: CatalogObject[], check: HeldCheck): void {
  const made = noteSources(constraint(check.input), sourcesOf(check.input));
  if (check.enforced === false) (made as { enforced?: false }).enforced = false;
  objects.push(made);
}

/**
 * The column with the text of its generated expression, and what the author's callback gave.
 *
 * The column state is what `schema()` was built from, and another schema can share it, so the
 * compiler writes to a copy.
 */
function bindGenerated(
  column: CompileColumn,
  item: CompileTable,
): { readonly column: CompileColumn; readonly value?: unknown } {
  const generated = column.state.generated;
  if (generated?.build === undefined) return { column };
  const value = generated.build(item.handles);
  if (generated.expression !== undefined) return { column, value };
  const expression = holdExpression(
    column,
    value,
    (field) => item.byField.get(field)?.sqlName ?? field,
  );
  return { column: withState(column, { generated: { ...generated, expression } }), value };
}

function withState(column: CompileColumn, set: Partial<CompileColumn["state"]>): CompileColumn {
  return { ...column, state: { ...column.state, ...set } };
}

function pushCompiled(
  objects: CatalogObject[],
  column: CompileColumn,
  spec: {
    /** What the callback of `.generated()` returned. */
    readonly generated?: unknown;
    readonly parent: CompileTable["parent"];
    readonly name: string;
    readonly provenance: CompileColumn["provenance"];
    readonly dependencies?: readonly ObjectIdentity[];
  },
): void {
  const compiled = compileColumn(column, spec);
  objects.push(noteSources(compiled.column, [column.state.defaultFrom, spec.generated]));
  if (compiled.check !== undefined) objects.push(compiled.check);
  if (compiled.unique !== undefined) objects.push(compiled.unique);
  column.state.domain?.emit?.(spec.parent.namespace, spec.provenance, objects);
  const ranged = rangeMark(column.state.encode);
  if (ranged?.emit !== undefined) {
    ranged.emit(spec.parent, spec.provenance, objects, spec.name, column.state.nullable);
  }
  const mark = compositeMark(column.state.encode);
  if (mark !== undefined) {
    if (column.state.generated?.stored === false) {
      definition(
        `A virtual generated column cannot use composite type ${mark.type}. PostgreSQL refuses it (0A000). Store the column.`,
      );
    }
    mark.emit(spec.parent, spec.provenance, objects, spec.name, column.state.nullable);
  }
}

function rememberSequenceGrants(prepared: readonly CompileTable[]): void {
  for (const item of prepared) {
    const schemaName = sequenceSchema(item);
    for (const column of item.columns) {
      const grants = column.state.identity?.grants;
      if (grants === undefined) continue;
      rememberGrants(
        "sequence",
        schemaName,
        identitySequenceName(item.sqlName, column.sqlName),
        grants,
      );
    }
  }
  for (const item of prepared) {
    const schemaName = sequenceSchema(item);
    for (const column of item.columns) {
      const draft = column.state.seriesDraft;
      if (
        draft?.grants === undefined ||
        draft.reset !== undefined ||
        draft.when !== undefined ||
        (draft.scope?.length ?? 0) > 0
      ) {
        continue;
      }
      const name =
        draft.name.length > 0 ? draft.name : identitySequenceName(item.sqlName, column.sqlName);
      rememberGrants("sequence", schemaName, name, draft.grants);
    }
  }
}

/** Schema the sequence object is compiled into. A non-static namespace stays `public`. */
function sequenceSchema(item: CompileTable): string {
  const namespace = item.parent.namespace;
  return namespace.form === "static" ? namespace.name : "public";
}

/**
 * `rls: false` in a schema `enableRls` covers is OKM1931.
 *
 * The policy compiler omits row security when it is off, so the catalog
 * object cannot tell an explicit false from a default. The table options
 * still can. A table's schema is the namespace on its catalog object after
 * trigger placement. A table that has not moved is `public`.
 *
 * @param tables - Tables passed to `schema()`
 * @param objects - Catalog objects built so far, after trigger placement
 * @param schemas - Schema names the preset covers
 * @param names - SQL names for the tables
 */
function refuseDisabledRls(
  tables: CatalogCompileInput["tables"],
  objects: readonly CatalogObject[],
  schemas: readonly string[],
  names: CatalogCompileInput["names"],
): void {
  const covered = new Set(schemas);
  const home = new Map<string, string>();
  for (const object of objects) {
    if (object.kind !== "table" || object.identity.namespace.form !== "static") continue;
    home.set(object.identity.name, object.identity.namespace.name);
  }
  for (const item of tables) {
    const schemaName = home.get(names.table(item)) ?? "public";
    if (!covered.has(schemaName)) continue;
    const options = item.options as { readonly rls?: unknown } | undefined;
    const rls = options?.rls;
    const off =
      rls === false ||
      (typeof rls === "object" &&
        rls !== null &&
        "enable" in rls &&
        (rls as { readonly enable?: unknown }).enable === false);
    if (!off) continue;
    throw new OkmError(
      "OKM1931",
      `Table ${item.name} sets rls: false, and enableRls covers schema ${schemaName}.`,
      { fix: { summary: "Remove rls: false, or take the table's schema out of enableRls." } },
    );
  }
}

function tablesWantPolicies(tables: CatalogCompileInput["tables"]): boolean {
  for (const item of tables) {
    const options = item.options as
      | { readonly policies?: unknown; readonly rls?: unknown }
      | undefined;
    if (options?.policies !== undefined || options?.rls !== undefined) return true;
  }
  return false;
}

function contributeListed(
  value: unknown,
  objects: CatalogObject[],
  names: CatalogCompileInput["names"],
  sources?: readonly object[],
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    refuseValue(
      "schema()",
      "a declaration list",
      value,
      "Pass a list of declarations, or omit the key.",
    );
  }
  for (const item of value) {
    const call = (
      item as {
        contribute?: (
          this: void,
          peers: unknown,
          built: unknown,
          names: CatalogCompileInput["names"],
          sources?: readonly object[],
        ) => unknown;
      }
    ).contribute;
    if (typeof call !== "function") {
      refuseValue(
        "schema()",
        "a declaration list entry",
        item,
        "Each entry is a declaration, such as extension(), fn(), trigger(), or view().",
      );
    }
    const produced = call(value, objects, names, sources);
    if (Array.isArray(produced)) {
      for (const object of produced) objects.push(object as CatalogObject);
    }
  }
}
