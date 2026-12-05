/**
 * The static import graph of the built package.
 *
 * Nodes are the `.js` files under `dist/`. An edge is a static `import ... from`,
 * `export ... from`, or bare `import "x"`. A dynamic `import()` is not an edge.
 * What an unbundled app pays for an entry is the closure of that entry here.
 *
 * Shared chunks are named by content hash, so a file path is not a stable
 * name. {@link DistFile.id} is: the first source module the chunk holds. A
 * module sits in one chunk, so the name changes only when that module moves
 * or a module that sorts before it joins the chunk.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { posixRelative } from "./posix.js";
import { importEdges } from "./specifiers.js";

/** A static import from one dist file to another. */
export type DistEdge = {
  /** Dist-relative path of the target. */
  readonly to: string;
  /** Names the statement imports, `*` for a namespace or `export *`. */
  readonly symbols: readonly string[];
};

/** One `.js` file under `dist/`. */
export type DistFile = {
  /** Path relative to `dist/`, with `/`. */
  readonly path: string;
  /** Stable name: the path, or the first source module of a hashed chunk. */
  readonly id: string;
  readonly bytes: number;
  /** Source modules bundled into this file, from the `// src/...` markers. */
  readonly modules: readonly string[];
  /** Static edges to other dist files, one per target, in source order. */
  readonly imports: readonly DistEdge[];
  /** Static specifiers that leave `dist/` (`node:fs`, `postgres`, ...). */
  readonly external: readonly string[];
};

/** Every `.js` file of one `dist/` directory. */
export type DistGraph = {
  readonly dir: string;
  readonly files: ReadonlyMap<string, DistFile>;
};

/** A public entry from the `package.json` exports map. */
export type ExportEntry = {
  /** `okmodel`, `okmodel/pg`, `okmodel/pg#workerd`. */
  readonly name: string;
  /** Dist-relative path of the file the condition resolves to. */
  readonly file: string;
};

const MODULE_MARKER = /^\/\/ ((?:src|packages\/[^/\s]+\/src)\/\S+\.tsx?)$/gm;
const HASHED_CHUNK = /(?:^|\/)shared\/[a-z0-9]{8}\.js$/;
const HASHED_REFERENCE = /\.\/[a-z0-9]{8}\.js/g;
const EXPORT_CLAUSE = /^export \{([^}]*)\};?$/gm;

/**
 * Reads every `.js` file under `dir` and its static edges.
 *
 * @param dir - A `dist/` directory
 * @returns The graph
 * @throws When a static relative import has no file
 */
export function readDist(dir: string): DistGraph {
  const texts = new Map<string, string>();
  for (const path of listJs(dir, dir)) texts.set(path, readFileSync(join(dir, path), "utf8"));

  const parsed = new Map<
    string,
    { modules: string[]; imports: DistEdge[]; external: string[]; bytes: number }
  >();
  for (const [path, text] of texts) {
    const imports = new Map<string, string[]>();
    const external: string[] = [];
    for (const edge of importEdges(text, path)) {
      if (edge.dynamic) continue;
      if (!edge.specifier.startsWith(".")) {
        external.push(edge.specifier);
        continue;
      }
      const to = posix.normalize(posix.join(posix.dirname(path), edge.specifier));
      if (!texts.has(to))
        throw new Error(`dist/${path} imports ${edge.specifier}, which is not in dist`);
      imports.set(to, [...(imports.get(to) ?? []), ...edge.symbols]);
    }
    parsed.set(path, {
      modules: [
        ...new Set([...text.matchAll(MODULE_MARKER)].map((match) => match[1] ?? "")),
      ].sort(),
      imports: [...imports].map(([to, symbols]) => ({ to, symbols: [...new Set(symbols)].sort() })),
      external: [...new Set(external)].sort(),
      bytes: statSync(join(dir, path)).size,
    });
  }

  const ids = stableIds(texts, parsed);
  const files = new Map<string, DistFile>();
  for (const path of [...texts.keys()].sort()) {
    const item = parsed.get(path);
    if (item === undefined) continue;
    files.set(path, { path, id: ids.get(path) ?? path, ...item });
  }
  return { dir, files };
}

/**
 * Dist-relative paths of every file `from` loads, `from` included.
 *
 * @param graph - The dist graph
 * @param from - Dist-relative start file
 * @returns Paths in breadth-first order
 */
export function closure(graph: DistGraph, from: string): readonly string[] {
  return reach(graph, from, undefined);
}

/**
 * The shortest static import chain from `from` to the first file for which `match` holds.
 *
 * @param graph - The dist graph
 * @param from - Dist-relative start file
 * @param match - Predicate on a dist file
 * @returns Paths from `from` to the match, or undefined when none is reachable
 */
export function importChain(
  graph: DistGraph,
  from: string,
  match: (file: DistFile) => boolean,
): readonly string[] | undefined {
  const parent = new Map<string, string | undefined>([[from, undefined]]);
  const queue = [from];
  for (let index = 0; index < queue.length; index += 1) {
    const path = queue[index] ?? "";
    const file = graph.files.get(path);
    if (file === undefined) continue;
    if (match(file)) {
      const chain: string[] = [];
      for (let at: string | undefined = path; at !== undefined; at = parent.get(at))
        chain.unshift(at);
      return chain;
    }
    for (const edge of file.imports) {
      if (parent.has(edge.to)) continue;
      parent.set(edge.to, path);
      queue.push(edge.to);
    }
  }
  return undefined;
}

/** An import edge and the bytes only it brings. */
export type EdgeWeight = {
  readonly from: string;
  readonly to: string;
  readonly symbols: readonly string[];
  /** Bytes of the files `from` would stop loading if it dropped this import. */
  readonly bytes: number;
  readonly files: number;
};

/**
 * The exclusive weight of every import edge.
 *
 * For an edge `A -> B` that is the bytes of the files in B's closure that A
 * does not reach through any other path. It is what A pays for this one import.
 *
 * @param graph - The dist graph
 * @param minBytes - Keep edges at or above this weight
 * @returns Edges, heaviest first, then by name
 */
export function edgeWeights(graph: DistGraph, minBytes: number): readonly EdgeWeight[] {
  const found: EdgeWeight[] = [];
  for (const file of graph.files.values()) {
    for (const edge of file.imports) {
      const kept = new Set(reach(graph, file.path, { from: file.path, to: edge.to }));
      let bytes = 0;
      let files = 0;
      for (const path of reach(graph, edge.to, undefined)) {
        if (kept.has(path)) continue;
        bytes += graph.files.get(path)?.bytes ?? 0;
        files += 1;
      }
      if (bytes >= minBytes)
        found.push({ from: file.path, to: edge.to, symbols: edge.symbols, bytes, files });
    }
  }
  return found.sort(
    (a, b) =>
      b.bytes - a.bytes ||
      (graph.files.get(a.from)?.id ?? "").localeCompare(graph.files.get(b.from)?.id ?? "") ||
      (graph.files.get(a.to)?.id ?? "").localeCompare(graph.files.get(b.to)?.id ?? ""),
  );
}

/**
 * The public entries: every file the exports map names, per condition.
 *
 * The `types` condition is not an entry. A condition other than `import` is
 * named `<entry>#<condition>`, so the `workerd` file of `okmodel/pg` is its own entry.
 *
 * @param root - Repository root
 * @returns Entries sorted by name
 */
export function exportEntries(root: string): readonly ExportEntry[] {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    exports: Record<string, string | Record<string, string>>;
  };
  const entries: ExportEntry[] = [];
  for (const [key, value] of Object.entries(manifest.exports)) {
    const base = key === "." ? "okmodel" : `okmodel/${key.slice(2)}`;
    const conditions = typeof value === "string" ? { import: value } : value;
    for (const [condition, target] of Object.entries(conditions)) {
      if (condition === "types") continue;
      const name =
        condition === "import" || condition === "default" ? base : `${base}#${condition}`;
      entries.push({ name, file: posix.normalize(target.replace(/^\.\/dist\//, "")) });
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Display text for a source module path: `src/` and the extension are dropped.
 *
 * @param module - A `src/...` path
 * @returns The short form
 */
export function shortModule(module: string): string {
  return module.replace(/^src\//, "").replace(/\.tsx?$/, "");
}

function reach(
  graph: DistGraph,
  from: string,
  without: { readonly from: string; readonly to: string } | undefined,
): readonly string[] {
  const seen = new Set<string>([from]);
  const queue = [from];
  for (let index = 0; index < queue.length; index += 1) {
    const file = graph.files.get(queue[index] ?? "");
    if (file === undefined) continue;
    for (const edge of file.imports) {
      if (without !== undefined && file.path === without.from && edge.to === without.to) continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return queue;
}

function listJs(root: string, dir: string): readonly string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...listJs(root, full));
    else if (entry.isFile() && entry.name.endsWith(".js")) paths.push(posixRelative(root, full));
  }
  return paths;
}

function stableIds(
  texts: ReadonlyMap<string, string>,
  parsed: ReadonlyMap<string, { modules: readonly string[] }>,
): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const path of [...texts.keys()].sort()) {
    let id = path;
    if (HASHED_CHUNK.test(path)) {
      const text = texts.get(path) ?? "";
      const first = parsed.get(path)?.modules[0];
      const label =
        first === undefined
          ? `${barrelLabel(text)}#${digest8(text.replace(HASHED_REFERENCE, "./~"))}`
          : shortModule(first);
      id = `${posix.dirname(path)}/${label}`;
    }
    while (used.has(id)) id = `${id}'`;
    used.add(id);
    ids.set(path, id);
  }
  return ids;
}

function barrelLabel(text: string): string {
  const names: string[] = [];
  for (const match of text.matchAll(EXPORT_CLAUSE)) {
    for (const part of (match[1] ?? "").split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop();
      if (name !== undefined && name.length > 0) names.push(name);
    }
  }
  names.sort();
  if (names.length === 0) return "barrel:side-effects";
  return `barrel:${names.slice(0, 2).join(",")}${names.length > 2 ? `+${String(names.length - 2)}` : ""}`;
}

function digest8(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}
