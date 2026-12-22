/**
 * Which rows of a `via()` path stand in for a parent that a cascade already deleted.
 *
 * Shared by the catalog compiler, which writes those rows, and the feed pass, which prunes
 * them. The runtime imports this file only, so a connect bundle does not load the trigger DDL.
 * See decision:feed-tenant-is-the-scope-and-via-resolves-top-down.
 */

/** One step of a `via()` path, as `tenancy.pathOf` returns it. */
export type PathStep = {
  readonly child: string;
  readonly parent: string;
  readonly localField: string;
  readonly remoteField: string;
};

/** A `via()` table's steps, or `undefined` for a table with its own tenant column. */
export type PathOf = (table: string) => readonly PathStep[] | undefined;

/** A parent whose deleted rows a child resolves its tenant from, matched on `field`. */
type PathLink = { readonly parent: string; readonly field: string };

/**
 * Every link a `via()` table's tenant can be resolved through: its parent, then that parent's
 * parent when the parent is a `via()` table itself.
 *
 * @param table - Table name
 * @param pathOf - The schema's paths
 * @returns The links, empty for a table with its own tenant column
 */
export function pathLinks(table: string, pathOf: PathOf): readonly PathLink[] {
  const links: PathLink[] = [];
  const seen = new Set<string>();
  let current: string | undefined = table;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const step: PathStep | undefined = pathOf(current)?.[0];
    if (step !== undefined) links.push({ parent: step.parent, field: step.remoteField });
    current = step?.parent;
  }
  return links;
}

/**
 * Where a parent's delete rows are in `okm_changes`.
 *
 * A fed parent whose key holds `field` already writes them under its own name. Every other
 * parent writes marker rows: under its own name when it has no feed, and under `name#via` when
 * its feed key cannot be matched on `field`. No consumer reads a marker.
 *
 * @param sql - The parent's SQL name
 * @param fed - The parent has `watch.feed`
 * @param key - The parent's primary-key fields
 * @param field - The field a child's foreign key matches
 */
export function markRel(
  sql: string,
  fed: boolean,
  key: readonly string[],
  field: string,
): { readonly rel: string; readonly marker: boolean } {
  if (!fed) return { rel: sql, marker: true };
  return key.includes(field) ? { rel: sql, marker: false } : { rel: `${sql}#via`, marker: true };
}

/** The after-delete trigger on a table a `via()` path reads, and the prefix of its function. */
export const VIA_MARK = "okm_via_mark";

/** The after-update trigger on a table a `via()` path reads, and the prefix of its function. */
export const VIA_MOVE = "okm_via_move";

/**
 * Whether a function is one `watch()` emits. Its body names its tables as `"public".x`, and
 * every place that moves a schema moves those names with it.
 *
 * @param name - Function name
 * @returns True for `okm_watch_*`, `okm_via_mark_*`, and `okm_via_move_*`
 */
export function isWatchFunctionName(name: string): boolean {
  return ["okm_watch", VIA_MARK, VIA_MOVE].some((prefix) => name.startsWith(`${prefix}_`));
}
