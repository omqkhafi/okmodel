/**
 * Reference rows declared on a table (D198).
 *
 * The rows live on the schema, not as a catalog diff. Apply and push insert a
 * row when its key is missing and do not update or delete. The statements are
 * not migration steps, so OKM1542 does not see them.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteLiteral, quoteIdent } from "../../dialects/pg/quote.js";
import { nextvalName, sequenceUsers } from "../../dialects/pg/sequence-home.js";
import { type Casing, type Names, namesFor } from "../../dialects/pg/casing.js";
import type { AnyTable, ReferenceOption } from "../../dialects/pg/table.js";

/** One value a reference row may store. */
type ReferenceValue = string | number | boolean | null;

/** One table's reference declaration, in SQL names. */
/** A column whose explicit reference value must move the sequence. */
type ReferenceSequence = {
  readonly column: string;
  readonly sequence: string;
  /** `true` when the column is `GENERATED ALWAYS`. */
  readonly always: boolean;
  /** Several columns use it, so it is in the catalog schema and not in the table's. */
  readonly shared?: boolean;
};

export type ReferenceTable = {
  readonly table: string;
  /** The schema the table's `namespace` option names, when it is not the catalog schema. */
  readonly namespace?: string;
  readonly key: readonly string[];
  readonly rows: readonly (readonly (readonly [string, ReferenceValue])[])[];
  /** Identity and `nextval` columns on this table. Absent when there are none. */
  readonly sequences?: readonly ReferenceSequence[];
};

/**
 * Reads `reference` from the schema and checks it against the head catalog.
 *
 * A key must be a primary key, a unique constraint, or a unique index, in
 * that column order. The catalog is not given a copy of the rows.
 *
 * @param tables - Tables the schema built
 * @param casing - Schema casing. Absent means keys are SQL names as written
 * @param head - Head snapshot the rows will be inserted into
 * @returns One entry per table that declares rows
 */
export function readReference(
  tables: readonly AnyTable[],
  casing: Casing | undefined,
  head: Catalog,
): readonly ReferenceTable[] {
  const names = namesFor(casing);
  const declared: ReferenceTable[] = [];
  for (const item of tables) {
    const reference = (item.options as { readonly requiredRows?: ReferenceOption } | undefined)
      ?.requiredRows;
    if (reference === undefined) continue;
    const table = names.table(item);
    const key = keyNames(item, reference, names);
    if (!headHasTable(head, table)) {
      throw new OkmError(
        "invalid",
        `Table ${item.name} declares reference rows and is not in the head snapshot.`,
        { fix: { summary: "Run okm generate so the snapshot includes the table." } },
      );
    }
    if (!headHasKey(head, table, key)) {
      throw new OkmError(
        "invalid",
        `Reference key ${key.join(", ")} on ${table} is not a primary key or a unique constraint.`,
        {
          fix: {
            summary:
              "Declare the key as the primary key or a unique constraint, in that column order.",
          },
        },
      );
    }
    const sequences = sequenceWrites(head, table);
    const namespace = (item.options as { readonly namespace?: string } | undefined)?.namespace;
    declared.push({
      table,
      ...(namespace === undefined ? {} : { namespace }),
      key,
      rows: rowsOf(item, reference, key, names),
      ...(sequences.length === 0 ? {} : { sequences }),
    });
  }
  return declared;
}

/**
 * Insert-if-missing statements for one schema.
 *
 * Each row is its own `INSERT … ON CONFLICT DO NOTHING`. There is no
 * `UPDATE` and no `DELETE`.
 *
 * @param tables - Declarations from {@link readReference}
 * @param schema - Schema the statements write
 * @returns SQL in declaration order
 */
export function referenceInserts(
  tables: readonly ReferenceTable[],
  schema: string,
): readonly string[] {
  const statements: string[] = [];
  for (const item of tables) {
    const home = item.namespace ?? schema;
    const conflict = item.key.map((name) => quoteIdent(name)).join(", ");
    const touched = new Set<string>();
    for (const row of item.rows) {
      const columns = row.map(([name]) => quoteIdent(name)).join(", ");
      const values = row.map(([, value]) => literal(value)).join(", ");
      const always = (item.sequences ?? []).some(
        (entry) =>
          entry.always && row.some(([name, value]) => name === entry.column && value !== null),
      );
      const override = always ? " overriding system value" : "";
      statements.push(
        `insert into ${qualify(home, item.table)} (${columns})${override} values (${values}) on conflict (${conflict}) do nothing`,
      );
      for (const entry of item.sequences ?? []) {
        if (row.some(([name, value]) => name === entry.column && typeof value === "number")) {
          touched.add(entry.column);
        }
      }
    }
    for (const entry of item.sequences ?? []) {
      if (!touched.has(entry.column)) continue;
      const qualified = quoteLiteral(`${entry.shared === true ? schema : home}.${entry.sequence}`);
      const column = quoteIdent(entry.column);
      statements.push(
        `select setval(${qualified}, s.v, true) from (select greatest(coalesce((select max(${column}) from ${qualify(home, item.table)}), 0), coalesce(pg_sequence_last_value(${qualified}::regclass), 0)) as v) s where s.v > 0`,
      );
    }
  }
  return statements;
}

function sequenceWrites(head: Catalog, table: string): readonly ReferenceSequence[] {
  const writes: ReferenceSequence[] = [];
  const users = sequenceUsers(head.objects);
  for (const object of head.objects) {
    if (object.kind !== "column" || object.identity.parent.name !== table) continue;
    const identity = object.definition.identity;
    if (identity !== undefined) {
      writes.push({
        column: object.identity.name,
        sequence: `${table}_${object.identity.name}_seq`,
        always: identity.always,
      });
      continue;
    }
    const name = nextvalName(object.definition.defaultExpression);
    if (name === undefined) continue;
    const shared = (users.get(name)?.length ?? 0) > 1;
    writes.push({
      column: object.identity.name,
      sequence: name,
      always: false,
      ...(shared ? { shared: true } : {}),
    });
  }
  return writes;
}

function keyNames(item: AnyTable, reference: ReferenceOption, names: Names): readonly string[] {
  const fields = typeof reference.key === "string" ? [reference.key] : [...reference.key];
  if (fields.length === 0) {
    throw new OkmError("invalid", `Table ${item.name} reference key is empty.`, {
      fix: { summary: "Name the column or columns that identify a reference row." },
    });
  }
  return fields.map((field) => fieldSql(item, field, names));
}

function rowsOf(
  item: AnyTable,
  reference: ReferenceOption,
  key: readonly string[],
  names: Names,
): ReferenceTable["rows"] {
  if (!Array.isArray(reference.rows)) {
    throw new OkmError("invalid", `Table ${item.name} reference rows must be a list.`, {
      fix: { summary: "Pass requiredRows: { key, rows } with one object per row." },
    });
  }
  return reference.rows.map((row, index) => rowOf(item, row, key, names, index));
}

function rowOf(
  item: AnyTable,
  row: Readonly<Record<string, string | number | boolean | null>>,
  key: readonly string[],
  names: Names,
  index: number,
): readonly (readonly [string, ReferenceValue])[] {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new OkmError(
      "invalid",
      `Table ${item.name} reference row ${String(index)} is not an object.`,
      {
        fix: { summary: "Each reference row is an object of column names and values." },
      },
    );
  }
  const pairs: (readonly [string, ReferenceValue])[] = [];
  const seen = new Set<string>();
  for (const name of key) {
    const field = fieldFor(item, name, names);
    if (field === undefined || !Object.hasOwn(row, field)) {
      throw new OkmError(
        "invalid",
        `Table ${item.name} reference row ${String(index)} is missing key ${name}.`,
        { fix: { summary: "Every reference row includes its key columns." } },
      );
    }
    pairs.push([name, valueOf(item, index, field, row[field])]);
    seen.add(field);
  }
  for (const field of Object.keys(row)) {
    if (seen.has(field)) continue;
    pairs.push([fieldSql(item, field, names), valueOf(item, index, field, row[field])]);
  }
  return pairs;
}

function fieldFor(item: AnyTable, sqlName: string, names: Names): string | undefined {
  for (const field of Object.keys(item.columns)) {
    if (fieldSql(item, field, names) === sqlName) return field;
  }
  return undefined;
}

function fieldSql(item: AnyTable, field: string, names: Names): string {
  if (item.columns[field] === undefined) {
    throw new OkmError(
      "invalid",
      `Table ${item.name} reference names ${field}, which is not a column.`,
      {
        fix: { summary: "Use a column of that table." },
      },
    );
  }
  return names.column(item, field);
}

function valueOf(item: AnyTable, index: number, field: string, value: unknown): ReferenceValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new OkmError(
    "invalid",
    `Table ${item.name} reference row ${String(index)} column ${field} is not a string, number, boolean, or null.`,
    {
      fix: { summary: "Reference values are scalars. A later release can add other column types." },
    },
  );
}

function literal(value: ReferenceValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return quoteLiteral(value);
}

function headHasTable(head: Catalog, table: string): boolean {
  return head.objects.some((object) => object.kind === "table" && object.identity.name === table);
}

function headHasKey(head: Catalog, table: string, key: readonly string[]): boolean {
  const want = key.join("\0");
  for (const object of head.objects) {
    if (object.kind === "constraint" && object.identity.parent.name === table) {
      const kind = object.definition.constraintKind;
      if (
        (kind === "primaryKey" || kind === "unique") &&
        object.definition.columns.join("\0") === want
      ) {
        return true;
      }
    }
    if (
      object.kind === "index" &&
      object.identity.parent.name === table &&
      object.definition.unique &&
      object.definition.predicate === undefined &&
      object.definition.columns.join("\0") === want
    ) {
      return true;
    }
  }
  return false;
}
