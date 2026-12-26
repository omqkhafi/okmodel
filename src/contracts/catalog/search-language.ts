/**
 * Text search configuration catalog objects.
 *
 * Kind `searchLanguage`, identity `(namespace, name)`. The definition names the
 * dictionaries of every token the default parser reports, an empty list for a
 * token the configuration leaves out.
 */

import { assertIdentifier } from "./identifier.js";
import { assertNamespace } from "./identity.js";
import { assertProvenance } from "./object.js";
import type {
  Namespace,
  Provenance,
  SearchLanguageObject,
  SearchMapping,
  SearchToken,
} from "./types.js";

/**
 * The tokens of `pg_catalog."default"` a configuration can map, in the order a
 * plan adds them. `blank` is not mapped by any configuration Postgres ships.
 */
export const SEARCH_TOKENS: readonly SearchToken[] = [
  "asciiword",
  "word",
  "numword",
  "asciihword",
  "hword",
  "numhword",
  "hword_asciipart",
  "hword_part",
  "hword_numpart",
  "email",
  "protocol",
  "url",
  "host",
  "url_path",
  "file",
  "sfloat",
  "float",
  "int",
  "uint",
  "version",
  "tag",
  "entity",
];

/** The configurations Postgres ships, and the major the newer ones arrived in. */
export const SHIPPED_SEARCH_LANGUAGES = {
  arabic: 15,
  armenian: 15,
  basque: 15,
  catalan: 15,
  danish: 15,
  dutch: 15,
  english: 15,
  esperanto: 19,
  estonian: 18,
  finnish: 15,
  french: 15,
  german: 15,
  greek: 15,
  hindi: 15,
  hungarian: 15,
  indonesian: 15,
  irish: 15,
  italian: 15,
  lithuanian: 15,
  nepali: 15,
  norwegian: 15,
  polish: 19,
  portuguese: 15,
  romanian: 15,
  russian: 15,
  serbian: 15,
  simple: 15,
  spanish: 15,
  swedish: 15,
  tamil: 15,
  turkish: 15,
  yiddish: 15,
} as const;

/** The six tokens that carry words. */
const ASCII_WORDS: readonly SearchToken[] = ["asciiword", "asciihword", "hword_asciipart"];
const OTHER_WORDS: readonly SearchToken[] = ["word", "hword", "hword_part"];
const UNMAPPED: readonly SearchToken[] = ["tag", "protocol", "entity"];

/**
 * The mapping the shipped configuration `copy` has, filled in without a server.
 *
 * Every configuration on 15 to 19 maps the six word tokens to `<name>_stem` and the other
 * thirteen it maps to `simple`. Russian and Hindi read the ASCII tokens as English.
 *
 * @param copy - A shipped name
 * @returns The dictionaries of every token
 */
export function shippedSearchMapping(copy: string): SearchMapping {
  const ascii = copy === "russian" || copy === "hindi" ? "english" : copy;
  const stem = (language: string): string =>
    language === "simple" ? "simple" : `${language}_stem`;
  const mapping = {} as Record<SearchToken, readonly string[]>;
  for (const token of SEARCH_TOKENS) {
    mapping[token] = UNMAPPED.includes(token)
      ? []
      : ASCII_WORDS.includes(token)
        ? [stem(ascii)]
        : OTHER_WORDS.includes(token)
          ? [stem(copy)]
          : ["simple"];
  }
  return mapping;
}

/**
 * Builds a text search configuration object.
 *
 * @param input - Namespace, name, mapping, and comment
 * @returns The catalog object
 */
export function searchLanguageObject(input: {
  readonly namespace: Namespace;
  readonly name: string;
  readonly mapping: SearchMapping;
  readonly provenance: Provenance;
  readonly comment?: string;
}): SearchLanguageObject {
  assertNamespace(input.namespace);
  assertIdentifier(input.name, "text search configuration");
  assertProvenance(input.provenance);
  return {
    kind: "searchLanguage",
    identity: { kind: "searchLanguage", namespace: input.namespace, name: input.name },
    owner: "managed",
    definition: { mapping: input.mapping },
    dependencies: [],
    provenance: input.provenance,
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  };
}

/**
 * Whether two dictionary names mean the same dictionary.
 *
 * A name written without a schema is compared by name.
 *
 * @param left - `name` or `schema.name`
 * @param right - `name` or `schema.name`
 * @returns `true` when they match
 */
function sameDictionary(left: string, right: string): boolean {
  if (left === right) return true;
  const bare = (name: string): string => name.slice(name.lastIndexOf(".") + 1);
  return (!left.includes(".") || !right.includes(".")) && bare(left) === bare(right);
}

/**
 * Whether two dictionary lists are read the same way.
 *
 * @param left - Dictionaries of one token
 * @param right - Dictionaries of the same token on the other side
 * @returns `true` when every place names the same dictionary
 */
export function sameDictionaries(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((name, index) => sameDictionary(name, right[index] as string))
  );
}

/**
 * A string literal that names `name`, with or without a schema: `'name'`, `'app.name'`, or
 * `'"app"."name"'`.
 *
 * @param name - Configuration name, `[a-z_][a-z0-9_]*`
 * @returns A global pattern for that literal
 */
export function searchLanguageLiteral(name: string): RegExp {
  return new RegExp(`'(?:(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")\\.)?(?:${name}|"${name}")'`, "g");
}

/**
 * Whether any SQL text of a definition names the configuration.
 *
 * @param value - A definition, or any part of one
 * @param name - Configuration name
 * @returns `true` when a string under `value` holds the quoted name
 */
export function readsSearchLanguage(value: unknown, name: string): boolean {
  if (typeof value === "string") return searchLanguageLiteral(name).test(value);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some((item) => readsSearchLanguage(item, name));
}
