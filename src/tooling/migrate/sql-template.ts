/**
 * SQL text `okm pull` writes.
 *
 * A backtick or `${` in the expression stays literal in the generated source.
 */

/** A span of an expression written as a handle, such as the name of a call. */
export type Hole = { readonly start: number; readonly end: number; readonly binding: string };

/**
 * Renders one expression as an `sql` template.
 *
 * @param expression - SQL stored in the catalog
 * @param holes - Spans to interpolate, in order. Each binding prints as the text it replaces
 * @returns Source text `sql`...``
 */
export function sqlTemplate(expression: string, holes: readonly Hole[] = []): string {
  let body = "";
  let from = 0;
  for (const hole of holes) {
    body += `${literal(expression.slice(from, hole.start))}\${${hole.binding}}`;
    from = hole.end;
  }
  return `sql\`${body}${literal(expression.slice(from))}\``;
}

function literal(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
}
