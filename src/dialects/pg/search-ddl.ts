/**
 * The statements that create a text search configuration and change its mapping.
 *
 * The plan and `renderCatalog` both print through here, so a statement has one spelling.
 */

import { sameDictionaries, SEARCH_TOKENS } from "../../contracts/catalog/search-language.js";
import type {
  SearchLanguageObject,
  SearchMapping,
  SearchToken,
} from "../../contracts/catalog/types.js";
import { qualifiedIdent, quoteIdent } from "./quote.js";

/** One dictionary as written in a mapping: quoted, with its schema when it has one. */
function dictionary(name: string): string {
  const dot = name.indexOf(".");
  return dot < 0 ? quoteIdent(name) : qualifiedIdent(name.slice(0, dot), name.slice(dot + 1));
}

/**
 * One `<verb> mapping` per distinct list of dictionaries. Tokens and lists keep the order of
 * {@link SEARCH_TOKENS}, so the same mapping always prints the same statements.
 */
function mappingStatements(
  configuration: string,
  verb: "add" | "alter",
  mapping: SearchMapping,
  tokens: readonly SearchToken[],
): string[] {
  const groups = new Map<string, SearchToken[]>();
  for (const token of tokens) {
    const list = mapping[token].map(dictionary).join(", ");
    if (list === "") continue;
    groups.set(list, [...(groups.get(list) ?? []), token]);
  }
  return [...groups].map(
    ([list, named]) =>
      `alter text search configuration ${configuration} ${verb} mapping for ${named.join(", ")} with ${list}`,
  );
}

/**
 * `CREATE TEXT SEARCH CONFIGURATION` and its mappings.
 *
 * @param object - Configuration to create
 * @param schema - Concrete schema name
 * @returns The statements, in order
 */
export function createSearchLanguageSql(
  object: SearchLanguageObject,
  schema: string,
): readonly string[] {
  const configuration = qualifiedIdent(schema, object.identity.name);
  return [
    `create text search configuration ${configuration} (parser = pg_catalog."default")`,
    ...mappingStatements(configuration, "add", object.definition.mapping, SEARCH_TOKENS),
  ];
}

/**
 * The statements for the tokens whose dictionaries differ.
 *
 * @param before - Configuration the database has
 * @param after - Configuration the schema declares
 * @param schema - Concrete schema name
 * @returns `alter mapping`, `add mapping`, and `drop mapping`, or nothing
 */
export function alterSearchLanguageSql(
  before: SearchLanguageObject,
  after: SearchLanguageObject,
  schema: string,
): readonly string[] {
  const configuration = qualifiedIdent(schema, after.identity.name);
  const was = before.definition.mapping;
  const next = after.definition.mapping;
  const changed = SEARCH_TOKENS.filter((token) => !sameDictionaries(was[token], next[token]));
  const dropped = changed.filter((token) => next[token].length === 0);
  return [
    ...mappingStatements(
      configuration,
      "alter",
      next,
      changed.filter((token) => was[token].length > 0),
    ),
    ...mappingStatements(
      configuration,
      "add",
      next,
      changed.filter((token) => was[token].length === 0),
    ),
    ...(dropped.length === 0
      ? []
      : [
          `alter text search configuration ${configuration} drop mapping for ${dropped.join(", ")}`,
        ]),
  ];
}
