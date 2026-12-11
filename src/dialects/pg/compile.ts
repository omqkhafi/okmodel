/**
 * Compiles one column builder into catalog objects.
 *
 * The column factory lives here, not on the builder, so encoding a value
 * does not load constraint naming.
 */

import {
  assertColumnIdentifier,
  assertIdentifier,
  assertStoredText,
} from "../../contracts/catalog/identifier.js";
import { column, constraint, identityFields } from "../../contracts/catalog/object.js";
import type {
  ColumnObject,
  ConstraintObject,
  ObjectIdentity,
  ObjectRef,
  Owner,
  Provenance,
} from "../../contracts/catalog/types.js";
import { formatType } from "./column.js";
import { definition } from "./misuse.js";

/** Column fields {@link compileColumn} reads. Builders satisfy this structurally. */
type CompilableColumn = {
  readonly state: {
    readonly baseType: string;
    readonly dims: number;
    readonly nullable: boolean;
    readonly defaultSql: string | undefined;
    readonly collation: string | undefined;
    readonly identity:
      | {
          readonly always: boolean;
          readonly start?: string;
          readonly increment?: string;
          readonly min?: string;
          readonly max?: string;
          readonly cache?: string;
          readonly cycle?: boolean;
        }
      | undefined;
    readonly series: import("../../contracts/catalog/types.js").SeriesDefinition | undefined;
    readonly generated: { readonly stored: boolean; readonly expression?: string } | undefined;
    readonly unique:
      | { readonly reason: string | undefined; readonly global: boolean | undefined }
      | undefined;
    readonly picklist: { readonly values: readonly string[]; readonly check: boolean } | undefined;
    readonly guarded: boolean;
    readonly hidden: boolean;
    readonly renamedFrom: string | undefined;
    readonly sqlName: string | undefined;
    readonly comment: string | undefined;
    readonly extension: string | undefined;
    readonly typeDependency: string | undefined;
    readonly enumLabels: readonly string[] | undefined;
    readonly domain: { readonly base: string; readonly check: string } | undefined;
  };
};
import { quoteLiteral } from "./quote.js";

/**
 * Refuses a default that did not become SQL text.
 *
 * A literal the column does not turn into text, such as a bigint, reaches
 * here as that value. Every later step reads the default as a string.
 *
 * @param table - SQL table name
 * @param name - SQL column name
 * @param value - What the column stored as its default
 * @throws OkmError OKM1060 naming the column
 */
function assertDefaultText(table: string, name: string, value: unknown): void {
  if (value === undefined || typeof value === "string") return;
  definition(
    `${table}.${name} has a default of type ${typeof value}, not SQL text. Write it with .default(sql\`...\`) or as a string the column accepts.`,
  );
}

/** Where the column is compiled. */
type CompileColumnInput = {
  readonly parent: ObjectRef;
  readonly name: string;
  readonly provenance: Provenance;
  readonly owner?: Owner;
  readonly dependencies?: readonly ObjectIdentity[];
};

/**
 * Catalog column plus the constraints and notes the column object cannot store.
 */
type CompiledColumn = {
  readonly column: ColumnObject;
  readonly check?: ConstraintObject;
  readonly unique?: ConstraintObject;
  readonly guarded: boolean;
  readonly hidden: boolean;
  readonly renamedFrom?: string;
  readonly comment?: string;
  readonly uniqueReason?: string;
  readonly uniqueGlobal?: boolean;
  readonly domain?: { readonly base: string; readonly check: string };
};

/**
 * Compiles a column into the catalog column definition.
 *
 * `citext` and `ltree` record an extension dependency. Enums and domains
 * record a type dependency. A picklist with `check` adds a CHECK constraint.
 * `.unique()` adds a unique constraint.
 *
 * @param builder - Column definition
 * @param input - Parent table, field name, and provenance
 * @returns The column and any constraints
 */
export function compileColumn(
  builder: CompilableColumn,
  input: CompileColumnInput,
): CompiledColumn {
  const state = builder.state;
  const name = state.sqlName ?? input.name;
  const dependencies: ObjectIdentity[] = [];
  if (state.extension !== undefined) {
    assertIdentifier(state.extension, "extension");
    dependencies.push({ kind: "extension", name: state.extension });
  }
  if (state.typeDependency !== undefined) {
    assertIdentifier(state.typeDependency, "type");
    dependencies.push({
      kind: "type",
      namespace: input.parent.namespace,
      name: state.typeDependency,
    });
  }
  if (state.renamedFrom !== undefined) {
    assertColumnIdentifier(state.renamedFrom, "renamed column");
  }
  if (state.picklist !== undefined) {
    for (const value of state.picklist.values) {
      assertStoredText(value, "picklist value");
    }
  }
  assertDefaultText(input.parent.name, name, state.defaultSql);
  const owner = input.owner !== undefined ? { owner: input.owner } : {};
  const built = column({
    parent: input.parent,
    name,
    dataType: formatType(state.baseType, state.dims),
    nullable: state.nullable,
    provenance: input.provenance,
    ...owner,
    ...(state.defaultSql !== undefined ? { defaultExpression: state.defaultSql } : {}),
    ...(state.collation !== undefined ? { collation: state.collation } : {}),
    ...(state.identity !== undefined ? { identity: identityFields(state.identity) } : {}),
    ...(state.series !== undefined ? { series: state.series } : {}),
    ...(state.comment !== undefined ? { comment: state.comment } : {}),
    ...(state.generated?.expression !== undefined
      ? {
          generated: {
            stored: state.generated.stored,
            expression: state.generated.expression,
          },
        }
      : {}),
    ...(dependencies.length > 0 || (input.dependencies?.length ?? 0) > 0
      ? { dependencies: [...dependencies, ...(input.dependencies ?? [])] }
      : {}),
  });
  const check =
    state.picklist !== undefined && state.picklist.check
      ? constraint({
          parent: input.parent,
          constraintKind: "check",
          columns: [name],
          nameKey: name,
          expression: picklistExpression(name, state.picklist.values, state.baseType, state.dims),
          provenance: input.provenance,
          ...owner,
        })
      : undefined;
  const unique =
    state.unique !== undefined
      ? constraint({
          parent: input.parent,
          constraintKind: "unique",
          columns: [name],
          nameKey: name,
          provenance: input.provenance,
          ...owner,
        })
      : undefined;
  return {
    column: built,
    guarded: state.guarded,
    hidden: state.hidden,
    ...(check !== undefined ? { check } : {}),
    ...(unique !== undefined ? { unique } : {}),
    ...(state.renamedFrom !== undefined ? { renamedFrom: state.renamedFrom } : {}),
    ...(state.comment !== undefined ? { comment: state.comment } : {}),
    ...(state.unique?.reason !== undefined ? { uniqueReason: state.unique.reason } : {}),
    ...(state.unique?.global !== undefined ? { uniqueGlobal: state.unique.global } : {}),
    ...(state.domain !== undefined ? { domain: state.domain } : {}),
  };
}

function picklistExpression(
  name: string,
  values: readonly string[],
  baseType: string,
  dims: number,
): string {
  const list = values.map((value) => quoteLiteral(value)).join(", ");
  if (dims === 0) return `(${name} IN (${list}))`;
  // `tags IN ('red')` compares a text[] to a scalar and Postgres rejects the
  // literal. Each element has to be one of the values.
  return `(${name} <@ ARRAY[${list}]::${formatType(baseType, dims)})`;
}
