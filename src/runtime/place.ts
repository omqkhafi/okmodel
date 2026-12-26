/**
 * Puts a schema's tables in the schemas `okm build` recorded.
 *
 * `schema()` builds every table with `ns: "public"`. `connect` calls
 * {@link placeSchema} once. A managed table takes the catalog namespace from
 * `.okm/namespace`, and an `external(...)` table takes its owner's schema from
 * `.okm/externals`. Each table's `ref` is quoted here, once, so a statement
 * prints one string and never joins a schema and a name per call.
 * A schema in `public` with no external table in another schema is returned
 * as it is.
 */

import { OkmError } from "../contracts/error.js";
import type { ArchiveLink, QuerySchema, TableModel } from "../dialects/pg/model.js";
import { qualifiedIdent } from "../dialects/pg/quote.js";
import { artifactDir, readTextSync } from "./artifact-file.js";

/**
 * SQL table name to the schema of an external table, from `.okm/externals`.
 *
 * `okm build` writes the file only when the schema declares an `external(...)`
 * table. A missing file means every external table sits in the catalog namespace.
 *
 * @param catalogDir - Directory `connect` was given, or the default `.okm`
 * @returns The map, empty when the file is missing
 * @throws OkmError OKM1122 when the file is not a JSON object of strings
 */
export function recordedExternals(
  catalogDir: string | undefined,
): Readonly<Record<string, string>> {
  const text = readTextSync(`${artifactDir(catalogDir)}/externals`);
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string" || value === "")
  ) {
    throw new OkmError("OKM1122", "The .okm/externals file is not a map of table to schema.", {
      fix: { summary: "Run okm build so .okm/externals is written from the catalog snapshots." },
    });
  }
  return parsed as Readonly<Record<string, string>>;
}

/**
 * The table a placed copy was made from.
 *
 * A value validated against the `schema()` result carries that table as its
 * brand, so the placed copy a client holds has to answer to it.
 */
export const placedFrom: WeakMap<TableModel, TableModel> = new WeakMap();

/**
 * Returns the schema with every table placed.
 *
 * The result is the same object when nothing moves. Otherwise it is a new
 * schema value whose `model` holds placed copies, so a schema shared by two
 * clients with different catalogs keeps its own placement in each.
 *
 * @param schema - The schema `connect` was given
 * @param namespace - The catalog namespace `okm build` recorded
 * @param catalogDir - Directory `connect` was given, or the default `.okm`
 * @returns The placed schema
 */
export function placeSchema<S extends QuerySchema>(
  schema: S,
  namespace: string,
  catalogDir: string | undefined,
): S {
  const names = Object.keys(schema.model);
  let externals: Readonly<Record<string, string>> | undefined;
  const homes = new Map<string, string>();
  let moved = false;
  for (const name of names) {
    const table = schema.model[name] as TableModel;
    let home = table.namespace ?? namespace;
    if (table.external === true) {
      externals ??= recordedExternals(catalogDir);
      home = externals[table.sql] ?? namespace;
    }
    homes.set(name, home);
    if (home !== table.ns) moved = true;
  }
  if (!moved) return schema;
  const model: Record<string, TableModel> = {};
  for (const name of names) {
    const table = schema.model[name] as TableModel;
    const home = homes.get(name) ?? namespace;
    const archive = table.archive;
    const placed: TableModel = {
      ...table,
      ns: home,
      ...(home === namespace ? {} : { catalog: namespace }),
      ref: qualifiedIdent(home, table.sql),
      ...(archive === undefined
        ? {}
        : {
            archive: {
              ...archive,
              cascade: archive.cascade.map((link) => placedLink(link, homes)),
              parents: archive.parents.map((link) => placedLink(link, homes)),
            },
          }),
    };
    placedFrom.set(placed, table);
    model[name] = placed;
  }
  return Object.create(schema, { model: { value: model, enumerable: true } }) as S;
}

function placedLink(link: ArchiveLink, homes: ReadonlyMap<string, string>): ArchiveLink {
  const home = homes.get(link.table);
  return home === undefined ? link : { ...link, ref: qualifiedIdent(home, link.sql) };
}
