/**
 * Which handbook programs one docs loop job runs.
 *
 * `tests/docs-examples-pg.test.ts` runs them, in CI as `docs loop / 18 (i/2)`.
 * `OKM_DOCS_PAGE=schema/views.mdx,…` limits the pages, and `OKM_DOCS_SHARD=i/2` takes every second
 * program of those, by its place in the list. The list is in path order, so every job deals the
 * same programs. `scripts/docs-shard.test.ts` holds that each program is on exactly one shard.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { pushableSchemas } from "../site/lib/handbook-fences.js";

/** One shard of the docs loop, `index` from 1 to `count`. */
export interface DocsShard {
  readonly index: number;
  readonly count: number;
}

/** One complete `schema()` program of a handbook page. */
export type DocsProgram = ReturnType<typeof pushableSchemas>[number] & {
  /** Page path from the handbook root. */
  readonly rel: string;
  /** The page source. */
  readonly text: string;
};

/**
 * Reads `OKM_DOCS_SHARD`.
 *
 * @param value - `i/n`, or unset or empty for everything
 * @returns The shard, or undefined when the loop is not sharded
 * @throws On any other text, so a typo cannot run nothing and pass
 */
export function parseDocsShard(value: string | undefined): DocsShard | undefined {
  if (value === undefined || value === "") return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (match === null || index > count) {
    throw new Error(`OKM_DOCS_SHARD must be i/n with 1 <= i <= n, got ${JSON.stringify(value)}`);
  }
  return { index, count };
}

/**
 * The part of a list one shard takes.
 *
 * @param items - The whole list, in the same order on every shard
 * @param shard - The shard, or undefined for the whole list
 * @returns Every `count`-th item, starting at `index`
 */
export function shardOf<T>(items: readonly T[], shard: DocsShard | undefined): readonly T[] {
  if (shard === undefined) return items;
  return items.filter((_, position) => position % shard.count === shard.index - 1);
}

/**
 * Reads `OKM_DOCS_PAGE`. An empty value is unset: CI passes an empty string when every page runs.
 *
 * @param value - Comma-separated page paths from the handbook root
 * @returns The pages, or undefined for every page
 */
export function parseDocsPages(value: string | undefined): readonly string[] | undefined {
  return value === undefined || value === "" ? undefined : value.split(",");
}

/**
 * Handbook page files, in path order.
 *
 * @param docs - The handbook directory
 * @param only - Pages from {@link parseDocsPages}
 * @returns Absolute paths
 */
export function handbookPages(docs: string, only?: readonly string[]): readonly string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".mdx")) found.push(path);
    }
  };
  walk(docs);
  return found
    .filter((file) => only === undefined || only.some((page) => file.endsWith(`/${page}`)))
    .sort();
}

/**
 * Every complete program of these pages, in page order and then fence order.
 *
 * @param docs - The handbook directory
 * @param only - Pages from {@link parseDocsPages}
 * @returns The programs, before any shard is taken
 */
export function docsPrograms(docs: string, only?: readonly string[]): readonly DocsProgram[] {
  return handbookPages(docs, only).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    const rel = file.slice(docs.length + 1);
    return pushableSchemas(text).map((sample) => ({ rel, ...sample, text }));
  });
}
