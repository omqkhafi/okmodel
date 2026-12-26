/**
 * `searchLanguage()` from `okmodel/pg/search`: a Postgres text search
 * configuration the schema declares.
 *
 * The mapping starts as the one the shipped configuration named by `copy` has,
 * filled in here without a server, and `mapping` replaces the tokens it names.
 * The core reads the value through `schema({ searchLanguages })`, `toTsvector`,
 * and `language`, so an app that never imports this module loads none of it.
 */

import {
  SEARCH_TOKENS,
  searchLanguageObject,
  SHIPPED_SEARCH_LANGUAGES as SHIPPED,
  shippedSearchMapping,
} from "../../contracts/catalog/search-language.js";
import type {
  CatalogObject,
  Namespace,
  SearchMapping,
  SearchToken,
} from "../../contracts/catalog/types.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import { definition } from "./misuse.js";
import type { TextSearchLanguage } from "./operators.js";
import { declaredSearchLanguages } from "./search-slot.js";

/** A text search configuration Postgres ships. `copy` starts from one. */
export type ShippedSearchLanguage = keyof typeof SHIPPED;

export type { SearchToken } from "../../contracts/catalog/types.js";

/** Options on {@link searchLanguage}. */
export type SearchLanguageOptions = {
  /**
   * The shipped configuration whose mapping this one starts from.
   *
   * `estonian` needs `minPostgres: 18`. `polish` and `esperanto` need 19.
   */
  readonly copy: ShippedSearchLanguage;
  /**
   * Dictionaries by token, read in order. `[]` leaves the token out. A name may
   * carry a schema, such as `extensions.unaccent`.
   */
  readonly mapping?: Readonly<Partial<Record<SearchToken, string | readonly string[]>>>;
  /** Comment on the configuration. */
  readonly comment?: string;
};

/** A declared text search configuration. */
export type SearchLanguage = TextSearchLanguage & {
  /** The oldest major that ships what `copy` names. */
  readonly since: number;
  /**
   * The catalog record. Core calls this.
   *
   * @param namespace - The catalog namespace
   * @returns The object
   */
  contribute(namespace: Namespace): CatalogObject;
};

const NAME = /^[a-z_][a-z0-9_]*$/;

const DICTIONARY = /^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/;

/**
 * Declares a text search configuration.
 *
 * List it in `schema({ searchLanguages })`. Pass the value to `toTsvector`, and
 * as the `language` of `search`, `matches`, and `relevance`.
 *
 * @param name - Postgres name, `[a-z_][a-z0-9_]*`, not one Postgres ships
 * @param options - `copy`, `mapping`, and `comment`
 * @returns The configuration
 */
export function searchLanguage(name: string, options: SearchLanguageOptions): SearchLanguage {
  closedKeys("searchLanguage()", options, ["copy", "mapping", "comment"]);
  if (typeof name !== "string" || !NAME.test(name)) {
    definition(`searchLanguage() name ${String(name)} must match [a-z_][a-z0-9_]*.`);
  }
  if (Object.hasOwn(SHIPPED, name)) {
    definition(
      `searchLanguage() name ${name} is a configuration Postgres ships, and pg_catalog is searched first. Choose another name.`,
    );
  }
  const { copy, comment } = options;
  if (!Object.hasOwn(SHIPPED, copy)) {
    refuseValue(
      "searchLanguage()",
      "the option `copy`",
      copy,
      `Pass one of: ${Object.keys(SHIPPED).join(", ")}.`,
    );
  }
  const mapping = mappingOf(copy, options.mapping);
  declaredSearchLanguages.add(name);
  return {
    kind: "searchLanguage",
    name,
    since: SHIPPED[copy],
    contribute: (namespace) =>
      searchLanguageObject({
        namespace,
        name,
        mapping,
        provenance: { origin: "file", name },
        ...(comment !== undefined ? { comment } : {}),
      }),
  };
}

/** The mapping of the shipped `copy`, with the tokens `changes` names replaced. */
function mappingOf(
  copy: ShippedSearchLanguage,
  changes: SearchLanguageOptions["mapping"],
): SearchMapping {
  const mapping = { ...shippedSearchMapping(copy) };
  if (changes === undefined) return mapping;
  closedKeys("searchLanguage() mapping", changes, SEARCH_TOKENS);
  for (const token of SEARCH_TOKENS) {
    const value = changes[token];
    if (value === undefined) continue;
    const list = typeof value === "string" ? [value] : value;
    if (!Array.isArray(list) || !list.every((item) => DICTIONARY.test(String(item)))) {
      refuseValue(
        "searchLanguage()",
        `the mapping of \`${token}\``,
        value,
        "Pass a dictionary name, such as english_stem or extensions.unaccent, or a list of them.",
      );
    }
    mapping[token] = [...list];
  }
  return mapping;
}
