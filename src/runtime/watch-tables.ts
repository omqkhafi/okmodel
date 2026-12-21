/**
 * The tables a compiled read touches, for a live read's channels.
 *
 * One function, read by `watch` and `until` through the same subscription. The planner writes a
 * table only as `from "schema"."name" alias`, `join "schema"."name" alias`, or `, "schema"."name" alias`: an include at any
 * depth, a morph target, a `has`/`none`/`every` filter, a computed subquery, a join table of a
 * `manyThrough`, an order on a relation, and a policy that reads another table all take that
 * form, and every column is written as `alias."column"`. Reading the statement the read really
 * runs keeps this list equal to what Postgres reads, with no second parser of the options.
 * See decision:a-live-read-listens-on-every-table-it-reads.
 */

import type { QuerySchema } from "../dialects/pg/model.js";

const TABLE = /(?:\bfrom|\bjoin|,)\s+("(?:[^"]|"")+"\."(?:[^"]|"")+")(?=\s+[A-Za-z_])/g;

/**
 * Names the schema tables a statement reads, the read's own table first.
 *
 * @param schema - Connected schema
 * @param own - The table the read is on
 * @param text - The compiled statement of the read
 * @returns Model names, each once, in the order they first appear
 */
export function statementTables(schema: QuerySchema, own: string, text: string): readonly string[] {
  const names = new Map<string, string>();
  for (const name of Object.keys(schema.model)) {
    const ref = schema.model[name]?.ref;
    if (ref !== undefined && !names.has(ref)) names.set(ref, name);
  }
  const found = new Set<string>([own]);
  for (const match of text.matchAll(TABLE)) {
    const name = names.get(match[1] ?? "");
    if (name !== undefined) found.add(name);
  }
  return [...found];
}
