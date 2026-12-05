/**
 * Which `src/runtime` files reach a dialect through static imports.
 *
 * A dialect-free runtime file can move below the dialects layer without
 * pulling any dialect code along. The graph is the value imports of `src/`:
 * `import type`, `export type`, and a dynamic `import()` are not edges.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { listTypeScriptFiles, resolveRelative } from "./files.js";
import { posixRelative } from "./posix.js";
import { importEdges } from "./specifiers.js";

/** A source file and the first dialect file it reaches. */
export type DialectReach = {
  /** Repository-relative path, `/` separated. */
  readonly file: string;
  /** The dialect file at the end of the shortest chain, or undefined when none is reachable. */
  readonly dialect: string | undefined;
  /** The chain from `file` to `dialect`, both included. */
  readonly chain: readonly string[];
};

const DIALECTS = "src/dialects/";

/**
 * Every file under `src/runtime`, with the shortest static chain to a dialect file.
 *
 * @param root - Repository root
 * @returns One entry per runtime file, sorted by path
 */
export function runtimeDialectReach(root: string): readonly DialectReach[] {
  const edges = sourceEdges(root);
  const reaches: DialectReach[] = [];
  for (const file of [...edges.keys()].filter((path) => path.startsWith("src/runtime/")).sort()) {
    const parent = new Map<string, string | undefined>([[file, undefined]]);
    const queue = [file];
    let found: string | undefined;
    for (let index = 0; index < queue.length && found === undefined; index += 1) {
      const path = queue[index] ?? "";
      for (const next of edges.get(path) ?? []) {
        if (parent.has(next)) continue;
        parent.set(next, path);
        if (next.startsWith(DIALECTS)) {
          found = next;
          break;
        }
        queue.push(next);
      }
    }
    const chain: string[] = [];
    for (let at = found; at !== undefined; at = parent.get(at)) chain.unshift(at);
    reaches.push({ file, dialect: found, chain });
  }
  return reaches;
}

/**
 * The runtime files with no static path to a dialect.
 *
 * @param root - Repository root
 * @returns Sorted repository-relative paths
 */
export function dialectFreeFiles(root: string): readonly string[] {
  return runtimeDialectReach(root)
    .filter((item) => item.dialect === undefined)
    .map((item) => item.file);
}

function sourceEdges(root: string): ReadonlyMap<string, readonly string[]> {
  const edges = new Map<string, readonly string[]>();
  for (const file of listTypeScriptFiles(join(root, "src"))) {
    const next = new Set<string>();
    for (const edge of importEdges(readFileSync(file, "utf8"), file)) {
      if (edge.dynamic || edge.typeOnly || !edge.specifier.startsWith(".")) continue;
      const target = resolveRelative(file, edge.specifier);
      if (target !== undefined) next.add(posixRelative(root, target));
    }
    edges.set(posixRelative(root, file), [...next].sort());
  }
  return edges;
}
