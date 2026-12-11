/**
 * SQL text `okm pull` writes.
 *
 * A backtick or `${` in the expression stays literal in the generated source.
 */

/**
 * Renders one expression as an `sql` template.
 *
 * @param expression - SQL stored in the catalog
 * @returns Source text `sql`...``
 */
export function sqlTemplate(expression: string): string {
  const body = expression.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
  return `sql\`${body}\``;
}
