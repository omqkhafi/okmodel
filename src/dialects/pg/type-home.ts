/**
 * Where a plan's managed types are.
 *
 * A table takes its own schema from `namespace`. A type does not: it stays in
 * the plan's schema. Every statement names both, so neither is found through
 * the `search_path` of whoever runs it.
 */

import { isRange } from "../../contracts/catalog/range.js";
import type { Catalog } from "../../contracts/catalog/types.js";
import type { TypeHome } from "../ddl.js";
import { blockComment, lineCommentEnd, literalAt } from "../sql-scan.js";
import { quoteIdent } from "./quote.js";

const ARRAY_TAIL = /(?:\[\])+$/;
/** An unquoted word: it starts with a letter or `_`, and may hold digits and `$`. */
const WORD = /[\p{L}_][\p{L}\p{M}\p{N}_$]*/uy;
const SPACE = /\s*/y;

/**
 * The type home of a plan.
 *
 * @param sources - Catalogs whose types the plan may name
 * @param schema - The plan's schema, where types are
 * @returns The schema and the names of the managed types, multiranges included
 */
export function typeHome(sources: readonly Catalog[], schema: string): TypeHome {
  const names = new Set<string>();
  for (const source of sources) {
    for (const object of source.objects) {
      if (object.kind !== "type" || object.owner === "external" || object.owner === "ignored") {
        continue;
      }
      names.add(object.identity.name);
      if (isRange(object.definition)) names.add(object.definition.multirange);
    }
  }
  return { schema, names };
}

/**
 * A type as a statement writes it: a managed type with its schema, any other as stored.
 *
 * @param dataType - Stored type, with a `[]` tail for an array
 * @param types - The plan's type home
 */
export function typeInHome(dataType: string, types: TypeHome): string {
  const tail = ARRAY_TAIL.exec(dataType)?.[0] ?? "";
  const scalar = dataType.slice(0, dataType.length - tail.length);
  if (!types.names.has(scalar)) return dataType;
  return `${quoteIdent(types.schema)}.${quoteIdent(scalar)}${tail}`;
}

/**
 * Adds the type's schema to every `::type` cast of a managed type.
 *
 * Text in a string, a comment, or a dollar quote is left alone, and so is a
 * cast that already names a schema. An unquoted name is folded the way
 * Postgres folds it.
 *
 * @param sql - A statement or an expression
 * @param types - The plan's type home
 * @returns The same text when it casts to no managed type
 */
export function castsInHome(sql: string, types: TypeHome): string {
  if (types.names.size === 0 || !sql.includes("::")) return sql;
  let out = "";
  let copied = 0;
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      index = blockComment(sql, index + 2).index;
      continue;
    }
    const literal = literalAt(sql, index);
    if (literal !== undefined) {
      index = literal.index;
      continue;
    }
    if (!sql.startsWith("::", index)) {
      index += 1;
      continue;
    }
    const start = skipSpace(sql, index + 2);
    const cast = nameAt(sql, start, types.names);
    if (cast === undefined) {
      index = start;
      continue;
    }
    if (sql[skipSpace(sql, cast.end)] !== ".") {
      out += `${sql.slice(copied, start)}${quoteIdent(types.schema)}.${quoteIdent(cast.name)}`;
      copied = cast.end;
    }
    index = cast.end;
  }
  return out + sql.slice(copied);
}

function skipSpace(sql: string, index: number): number {
  SPACE.lastIndex = index;
  SPACE.exec(sql);
  return SPACE.lastIndex;
}

/** The managed type named at `index`, quoted or not. */
function nameAt(
  sql: string,
  index: number,
  names: ReadonlySet<string>,
): { readonly name: string; readonly end: number } | undefined {
  const found = identifierAt(sql, index);
  return found !== undefined && names.has(found.name) ? found : undefined;
}

/** A type a reprint stands in for. `schema` is where a managed type is, and is absent otherwise. */
type StandIn = {
  readonly name: string;
  readonly multirange?: string;
  readonly schema?: string;
};

/**
 * SQL as a scratch object reads it: a managed type by its name alone.
 *
 * A stand-in is a temporary type of the same name. `"public"."mood"` would be the installed type,
 * which is another one and may not exist yet, so the schema is taken off and the name finds the
 * stand-in. Text in a string, a comment, or a dollar quote is left alone, and so are a call and a
 * column of a table that happens to have the name.
 *
 * @param sql - An expression, or the body of a scratch statement
 * @param types - The types the scratch object can stand in for
 * @param current - The schema unqualified names are created in, which a replay renames
 * @returns The text, and the managed types it names, which need a stand-in as a column's type does
 */
export function forStandIns(
  sql: string,
  types: readonly StandIn[],
  current: string | undefined,
): { readonly text: string; readonly named: readonly string[] } {
  const schemas = new Map<string, string>();
  for (const type of types) {
    if (type.schema === undefined) continue;
    schemas.set(type.name, type.schema);
    if (type.multirange !== undefined) schemas.set(type.multirange, type.schema);
  }
  if (schemas.size === 0) return { text: sql, named: [] };
  const named = new Set<string>();
  let out = "";
  let copied = 0;
  let index = 0;
  // Whether the next name is where a type goes: after `::`, or the `as` of a `CAST`.
  let cast = false;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      index = blockComment(sql, index + 2).index;
      continue;
    }
    if (sql.startsWith("::", index)) {
      cast = true;
      index = skipSpace(sql, index + 2);
      continue;
    }
    const literal = sql[index] === '"' ? undefined : literalAt(sql, index);
    if (literal !== undefined) {
      cast = false;
      index = literal.index;
      continue;
    }
    const first = identifierAt(sql, index);
    if (first === undefined) {
      if (!/\s/.test(sql[index] ?? "")) cast = false;
      index += 1;
      continue;
    }
    const dot = skipSpace(sql, first.end);
    if (sql[dot] !== ".") {
      if (cast && schemas.has(first.name)) named.add(first.name);
      cast = first.name === "as";
      index = first.end;
      continue;
    }
    cast = false;
    const start = skipSpace(sql, dot + 1);
    const second = identifierAt(sql, start);
    const schema = second === undefined ? undefined : schemas.get(second.name);
    if (
      second === undefined ||
      schema === undefined ||
      (first.name !== schema && first.name !== current) ||
      /^[.(]/.test(sql.slice(skipSpace(sql, second.end)))
    ) {
      index = start;
      continue;
    }
    named.add(second.name);
    out += sql.slice(copied, index);
    copied = start;
    index = second.end;
  }
  return { text: out + sql.slice(copied), named: [...named] };
}

/** The identifier at `index`, folded the way Postgres folds it. */
function identifierAt(
  sql: string,
  index: number,
): { readonly name: string; readonly end: number } | undefined {
  if (sql[index] === '"') {
    const quoted = literalAt(sql, index);
    if (quoted === undefined || quoted.open) return undefined;
    return {
      name: sql.slice(index + 1, quoted.index - 1).replaceAll('""', '"'),
      end: quoted.index,
    };
  }
  WORD.lastIndex = index;
  const word = WORD.exec(sql)?.[0];
  if (word === undefined) return undefined;
  const name = word.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return { name, end: index + word.length };
}
