/**
 * What the site tests read from outside `site/`. `scripts/ci-paths.ts` starts `site / tests` for
 * these paths, and `site/lib/site-reads-preload.ts` holds the list equal to what a run reads.
 *
 * This module has no imports, so loading it in the site tests adds no read but its own.
 */

/** Files, and directories that end in `/`. `package.json` is read by content in the plan. */
export const SITE_READS: readonly string[] = [
  "README.md",
  "changelog.md",
  "docs/",
  "package.json",
  "packages/harness/src/version.ts",
  "schemas/cli-1/",
  "scripts/api-surface.ts",
  "scripts/docs-frontmatter.ts",
  "scripts/docs-reference.ts",
  "scripts/docs-support.ts",
  "scripts/root.ts",
  "scripts/site-reads.ts",
  "skills/okmodel/",
  "src/",
];

/**
 * Where the list and a run of the site tests differ.
 *
 * @param reads - Paths from the repository root, outside `site/`. A directory has no trailing `/`
 * @param complete - Whether every site test ran, so an entry nothing read is stale
 * @returns One line per difference. Empty when they agree
 */
export function siteReadProblems(reads: Iterable<string>, complete: boolean): readonly string[] {
  const paths = [...reads];
  const covers = (entry: string, path: string): boolean =>
    entry.endsWith("/") ? `${path}/`.startsWith(entry) : path === entry;
  const unlisted = paths
    .filter((path) => !SITE_READS.some((entry) => covers(entry, path)))
    .map((path) => `${path}: read by the site tests and not in SITE_READS (scripts/site-reads.ts)`);
  if (!complete) return unlisted;
  const stale = SITE_READS.filter((entry) => !paths.some((path) => covers(entry, path))).map(
    (entry) => `${entry}: in SITE_READS (scripts/site-reads.ts) and no site test reads it`,
  );
  return [...unlisted, ...stale];
}
