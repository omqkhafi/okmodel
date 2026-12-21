/**
 * SQL quoting for identifiers, literals, and array elements.
 *
 * A leaf: it imports nothing, so a runtime entry that quotes a name does not
 * load the DDL renderer. A literal is safe under either setting of
 * `standard_conforming_strings`: a value with a backslash is an `E'...'` string with the
 * backslashes doubled, and any other value is a plain string.
 */

/**
 * Quotes one identifier.
 *
 * @param name - Identifier already checked by the catalog
 * @returns A double-quoted identifier
 */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Quotes a schema-qualified relation name, `"schema"."name"`.
 *
 * The model builds this once per table. A statement prints the string and
 * never joins the two parts per call.
 *
 * @param schema - Schema the relation lives in
 * @param name - Relation name
 * @returns The two quoted parts joined by a dot
 */
export function qualifiedIdent(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

/**
 * Wraps text in a SQL string literal.
 *
 * A plain `'...'` reads a backslash as itself only while `standard_conforming_strings` is on.
 * A value that holds one is an `E'...'` string with each backslash doubled, which reads the same
 * under either setting. A value without a backslash is the plain literal it always was.
 *
 * @param value - Raw text
 * @returns A single-quoted literal, prefixed with `E` when the value holds a backslash
 */
export function quoteLiteral(value: string): string {
  const quoted = value.replaceAll("'", "''");
  return value.includes("\\") ? `E'${quoted.replaceAll("\\", "\\\\")}'` : `'${quoted}'`;
}

/**
 * Quotes one element of a Postgres array literal.
 *
 * Bare tokens are integers, decimals, and booleans. Everything else is a
 * double-quoted element.
 *
 * @param encoded - Element text from the scalar codec
 * @param raw - When true, a numeric or boolean token may stay bare
 * @returns One array-literal element
 */
export function arrayElement(encoded: string, raw: boolean): string {
  if (raw && (encoded === "true" || encoded === "false" || isBareNumber(encoded))) {
    return encoded;
  }
  return `"${encoded.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * Reports whether `encoded` is a bare numeric token.
 */
function isBareNumber(encoded: string): boolean {
  let pattern = bareNumber;
  pattern ??= /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  bareNumber = pattern;
  return pattern.test(encoded);
}

let bareNumber: RegExp | undefined;
