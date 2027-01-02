/**
 * Identifier rules and deterministic constraint and index names.
 *
 * Postgres stores 63 bytes (`NAMEDATALEN` minus the trailing NUL). A generated
 * name that would be longer keeps a hash suffix so two long names stay distinct.
 * The name is a function of a stable key, not of the field's current name, so
 * renaming a field does not rename the constraint.
 */

import { catalogError } from "../error.js";
import { truncateUtf8, utf8ByteLength } from "../utf8.js";
import { reservedWords } from "./words.js";

/** Maximum Postgres identifier size in bytes. `NAMEDATALEN - 1`. */
export const POSTGRES_IDENTIFIER_MAX_BYTES = 63;

const SUFFIX_HEX = 8;
const SUFFIX_BYTES = SUFFIX_HEX + 1;

/** Why a constraint or index name is being generated. */
export type NamePurpose = "primaryKey" | "unique" | "foreignKey" | "check" | "exclusion" | "index";

const NAME_TAG: { readonly [K in Exclude<NamePurpose, "primaryKey">]: string } = {
  unique: "key",
  foreignKey: "fkey",
  check: "check",
  exclusion: "excl",
  index: "idx",
};

export { utf8ByteLength };

/**
 * Reports whether a name is an unquoted reserved word.
 *
 * Comparison is case-insensitive.
 *
 * @param name - Candidate identifier
 * @returns `true` when Postgres would reject the unquoted word
 */
export function isReservedIdentifier(name: string): boolean {
  return reservedWords().has(name.toLowerCase());
}

const BARE_IDENT = /^[a-z_][a-z0-9_$]*$/;

/**
 * Spells an identifier the way `pg_get_expr` prints it.
 *
 * A lowercase unreserved name stays bare, so `tenant_id` does not move a
 * stored catalog. Anything else, including a reserved word, is double-quoted
 * with embedded quotes doubled.
 *
 * @param name - SQL name of a column or type
 * @returns The identifier as it appears in an expression
 */
export function printedIdentifier(name: string): string {
  if (BARE_IDENT.test(name) && !isReservedIdentifier(name)) return name;
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Rejects a name that fails the identifier rules.
 *
 * The rules are empty, NUL, other control characters, byte length, and an
 * unquoted reserved word (OKM1122).
 *
 * @param name - Candidate identifier
 * @param role - What the name refers to, used in the error
 * @param limit - Dialect byte limit. Defaults to the Postgres limit
 */
export function assertIdentifier(
  name: string,
  role: string,
  limit = POSTGRES_IDENTIFIER_MAX_BYTES,
): void {
  assertColumnIdentifier(name, role, limit);
  if (isReservedIdentifier(name)) {
    catalogError("OKM1122", `${role} ${name} is a reserved word.`);
  }
}

/**
 * Rejects a name that fails the identifier rules, except the reserved word.
 *
 * For a column, and for a function, a procedure, and their arguments. Every statement quotes
 * these, and an expression prints a column with {@link printedIdentifier}, so `select`, `order`,
 * `user`, and `table` are names. Empty, NUL, control characters, and byte length are still
 * OKM1122.
 *
 * @param name - Candidate name
 * @param role - What the name refers to, used in the error
 * @param limit - Dialect byte limit. Defaults to the Postgres limit
 */
export function assertColumnIdentifier(
  name: string,
  role: string,
  limit = POSTGRES_IDENTIFIER_MAX_BYTES,
): void {
  assertLimit(limit);
  assertIdentifierText(name, role);
  if (utf8ByteLength(name) > limit) {
    catalogError(
      "OKM1122",
      `${role} ${name} is ${String(utf8ByteLength(name))} bytes. The limit is ${String(limit)}.`,
    );
  }
}

/**
 * Returns a name the dialect can store without truncating it.
 *
 * Names that already fit are unchanged, including reserved words (those are
 * rejected by {@link assertIdentifier} before a name is stored). Longer names
 * become a UTF-8 prefix, an underscore, and 8 hex characters of the 32-bit
 * FNV-1a hash of the original name. Two different names can share a suffix; a
 * collision between two stored names is an OKM1023 duplicate identity when the
 * catalog is built.
 *
 * @param name - Requested identifier
 * @param limit - Dialect byte limit. Defaults to the Postgres limit
 * @returns The name to store
 */
export function fitIdentifier(name: string, limit = POSTGRES_IDENTIFIER_MAX_BYTES): string {
  assertLimit(limit);
  assertIdentifierText(name, "identifier");
  if (utf8ByteLength(name) <= limit) {
    return name;
  }
  const suffix = `_${fnv1a(name).toString(16).padStart(SUFFIX_HEX, "0")}`;
  const budget = limit - SUFFIX_BYTES;
  return `${truncateUtf8(name, budget)}${suffix}`;
}

/**
 * Recovers the stable name key from a stored constraint name.
 *
 * Introspection and `foreignKeys` both use this, so a pulled key plans as
 * zero steps. A name that is `{parent}_{key}_{tag}` yields `key`. Anything
 * else yields the columns, and a check keeps its stored name.
 *
 * @param kind - Constraint kind
 * @param parent - SQL name of the table
 * @param name - Stored constraint name
 * @param columns - SQL column names
 * @returns The name key stored on the catalog object
 */
export function recoveredNameKey(
  kind: "primaryKey" | "unique" | "foreignKey" | "check",
  parent: string,
  name: string,
  columns: readonly string[],
): string {
  if (kind === "primaryKey") return "pkey";
  const tag = NAME_TAG[kind];
  const prefix = `${parent}_`;
  const suffix = `_${tag}`;
  if (
    name.startsWith(prefix) &&
    name.endsWith(suffix) &&
    name.length > prefix.length + suffix.length
  ) {
    return name.slice(prefix.length, -suffix.length);
  }
  if (kind === "check") return name;
  if (columns.length > 0) return columns.join("_");
  return tag;
}

/**
 * Generates a constraint or index name.
 *
 * Primary keys are `{parent}_pkey`, so the column name is not part of the
 * name. Other purposes are `{parent}_{nameKey}_{tag}`. `nameKey` is chosen
 * once and kept; a later field rename must pass the same key. A result that
 * exceeds `limit` is fitted with a hash suffix.
 *
 * @param input - Parent, purpose, stable key, and dialect limit
 * @returns The name to store on the object
 */
export function deterministicName(input: {
  readonly parent: string;
  readonly purpose: NamePurpose;
  readonly nameKey?: string;
  readonly limit?: number;
}): string {
  const limit = input.limit ?? POSTGRES_IDENTIFIER_MAX_BYTES;
  assertIdentifier(input.parent, "parent", limit);
  if (input.purpose === "primaryKey") {
    return fitIdentifier(`${input.parent}_pkey`, limit);
  }
  const nameKey = input.nameKey ?? "";
  assertIdentifierText(nameKey, "name key");
  return fitIdentifier(`${input.parent}_${nameKey}_${NAME_TAG[input.purpose]}`, limit);
}

/**
 * Names the sequence behind an identity column.
 *
 * It is `{table}_{column}_seq`, fitted to the identifier limit. The schema
 * compiler, the rename planner, and the catalog rewrite all spell it here.
 *
 * @param table - SQL name of the table
 * @param column - SQL name of the identity column
 * @returns The sequence name
 */
export function identitySequenceName(table: string, column: string): string {
  return fitIdentifier(`${table}_${column}_seq`);
}

/**
 * Rejects NUL and other control characters in text that is not an identifier.
 *
 * @param value - Text stored in a definition
 * @param role - What the text refers to
 */
export function assertStoredText(value: string, role: string): void {
  if (hasControl(value)) {
    catalogError("OKM1122", `${role} contains a control character.`);
  }
}

/**
 * Rejects an empty comment and control characters other than newline and tab.
 *
 * Newline, carriage return, and tab are stored. The text is not trimmed.
 *
 * @param value - Comment text
 * @param role - What the text refers to
 */
export function assertCommentText(value: string, role: string): void {
  if (value.length === 0) {
    catalogError("OKM1122", `${role} is empty.`);
  }
  if (hasCommentControl(value)) {
    catalogError("OKM1122", `${role} contains a control character.`);
  }
}

function hasCommentControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

function assertIdentifierText(name: string, role: string): void {
  if (name.length === 0) {
    catalogError("OKM1122", `${role} is empty.`);
  }
  if (name.includes("\u0000")) {
    catalogError("OKM1122", `${role} ${name} contains NUL.`);
  }
  if (hasControl(name)) {
    catalogError("OKM1122", `${role} ${name} contains a control character.`);
  }
}

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < SUFFIX_BYTES) {
    catalogError(
      "OKM1122",
      `Identifier limit is ${String(limit)} bytes. It must be at least ${String(SUFFIX_BYTES)} so a fitted name can keep its hash suffix.`,
    );
  }
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}
