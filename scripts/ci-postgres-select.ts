/**
 * Which Postgres suite files a pull request can affect.
 *
 * A file runs when it changed, or when its closure reaches a changed file. The closure is the
 * import graph of `scripts/ci-postgres-shards.ts` plus the repository paths a test names as
 * strings: a spawned CLI, a worker, a page it reads, the `src/` entry a generated config imports.
 * A named directory stands for every file in it. A file that needs `dist/` reaches all of `src/`.
 * A test that loads a computed `import()` and names no `src/` path cannot be followed, so it
 * always runs.
 *
 * Everything runs when a changed path is one the graph cannot see
 * ({@link postgresFullRunReason}), is gone from the checkout, or is a `src/` file that is not a
 * module. The `changes / filter` job builds the graph once, through `scripts/ci-paths.ts`, and
 * the shard jobs get the list.
 *
 *   bun ./scripts/ci-postgres-select.ts --base <ref> [--head <ref>]
 *
 * prints the selection for this checkout against a base, one file per line.
 */

import { existsSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { join, posix } from "node:path";

import { postgresFullRunReason } from "./ci-paths.js";
import { importGraph, postgresFileNeedsBuild, postgresTestFiles } from "./ci-postgres-shards.js";
import { discoverTestFiles, POSTGRES_EXCLUSIONS } from "./postgres-suite.js";

/** The Postgres suite files of one diff. */
export type PostgresSelection = {
  /** Files to run, sorted. */
  readonly files: readonly string[];
  /** How many files the whole suite runs. */
  readonly total: number;
  /** Why everything runs, or undefined when the selection is by closure. */
  readonly full: string | undefined;
};

/** A string that holds only a path: `"../src/x.js"`, `` `${root}/docs/roles.md` ``. */
const PATH_LITERAL = /["'`]((?:\$\{[^}]*\}\/)?[\w@.-]*(?:\/[\w@.-]+)*)["'`]/g;

/** The fixed start of a template path: `` `../src/runtime/pg/${adapter}.js` ``. */
const TEMPLATE_DIRECTORY = /[`"']((?:\$\{[^}]*\}\/)?(?:[\w@.-]+\/)+)\$\{/g;

/** Adjacent string arguments, as in `join(root, "site", "content", "docs")`. */
const SEGMENTS = /(?:["'][\w@.-]+["']\s*,\s*)+["'][\w@.-]+["']/g;

/** One directory named right after the repository root: `join(root, "src")`. */
const ROOT_CHILD =
  /\b(?:join|resolve)\(\s*(?:root|ROOT|repo|repoRoot\(\))\s*,\s*["']([\w@.-]+)["']\s*\)/g;

/** `import(` whose argument is not a plain string. */
const COMPUTED_IMPORT = /(?<![\w.])import\(\s*(?!["'\s])(?!`[^`$]*`)/;

/** The package's own name in a specifier, as a generated project writes it. */
const SELF_IMPORT = /["'](okmodel(?:\/[\w./-]+)?)["']/g;

const MODULE = /\.[cm]?[jt]sx?$/;

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

const SKIPPED = new Set(["node_modules", "dist", ".git", ".cache"]);

/** Trees whose computed imports load user files or packages, never a file of this repository. */
function isProduct(file: string): boolean {
  return file.startsWith("src/") || file.startsWith("packages/harness/");
}

/** What is at a path, or undefined. A path under a file (`README.md/x`) is nothing too. */
function entry(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function filesUnder(root: string, directory: string): readonly string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return [];
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(root, path) : [path];
  });
}

/** `okmodel` specifiers to the source files behind the `dist` paths of `package.json` exports. */
function selfExports(root: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const path = join(root, "package.json");
  if (!existsSync(path)) return map;
  const { exports } = JSON.parse(readFileSync(path, "utf8")) as {
    exports?: Record<string, { import?: string }>;
  };
  for (const [subpath, target] of Object.entries(exports ?? {})) {
    const source = target.import?.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    if (source !== undefined) map.set(`okmodel${subpath.slice(1)}`, source);
  }
  return map;
}

/**
 * Selects the Postgres suite files for a set of changed paths.
 *
 * @param root - Repository root, checked out at the head of the diff
 * @param changed - Changed paths from the repository root. A rename lists both names
 * @returns The files, the size of the suite, and why everything runs when it does
 */
export function selectPostgresFiles(root: string, changed: readonly string[]): PostgresSelection {
  const excluded = new Set(POSTGRES_EXCLUSIONS.map((item) => item.file));
  const suite = postgresTestFiles(root, discoverTestFiles(root)).filter(
    (file) => !excluded.has(file),
  );
  const everything = (full: string): PostgresSelection => ({
    files: suite,
    total: suite.length,
    full,
  });
  for (const path of changed) {
    const reason = postgresFullRunReason(path);
    if (reason !== undefined) return everything(`${path} changed (${reason})`);
    const code = /^(?:src|packages|scripts|tests)\//.test(path);
    // A removed test file has nothing left to run.
    if (code && !existsSync(join(root, path)) && !/\.test(?:-d)?\.ts$/.test(path)) {
      return everything(`${path} was removed or renamed`);
    }
    if (path.startsWith("src/") && !MODULE.test(path)) {
      return everything(`${path} is not a module the graph can follow`);
    }
  }

  const read = importGraph(root);
  const own = selfExports(root);
  const directories = new Map<string, readonly string[]>();
  const expand = (directory: string): readonly string[] => {
    const known = directories.get(directory) ?? filesUnder(root, directory);
    directories.set(directory, known);
    return known;
  };

  // Comments name many files nothing reads, so strings are taken from the transpiled text.
  const plain = new Bun.Transpiler({ loader: "ts" });
  const markup = new Bun.Transpiler({ loader: "tsx" });

  /** Repository files a module names in strings. */
  const named = (file: string): readonly string[] => {
    const transpiler = /\.[jt]sx$/.test(file) ? markup : plain;
    const source = transpiler.transformSync(read(file).source);
    const product = isProduct(file);
    const here = posix.dirname(file);
    const found: string[] = [];
    const add = (literal: string, directory: boolean): void => {
      const path = literal.replace(/^\$\{[^}]*\}\//, "").replace(/\/$/, "");
      if (path === "" || path === "." || path === "..") return;
      for (const base of [here, "."]) {
        const target = posix.normalize(posix.join(base, path));
        // A test file is not something another file loads by name.
        if (target === "." || target.startsWith("..") || TEST_FILE.test(target)) continue;
        const parts = target.split("/");
        // The built package is made of `src/`.
        if (parts.includes("dist") && !product) {
          found.push(...expand("src"));
          continue;
        }
        if (parts.some((part) => SKIPPED.has(part))) continue;
        for (const candidate of [target, target.replace(/\.([cm]?)js$/, ".$1ts")]) {
          const info = entry(join(root, candidate));
          if (info?.isFile()) found.push(candidate);
          else if (info?.isDirectory() && directory && !product) found.push(...expand(candidate));
        }
      }
    };
    for (const [, literal = ""] of source.matchAll(PATH_LITERAL)) {
      // Product code loads its own files by relative path. A repository path there is prose.
      if (product && !literal.startsWith(".")) continue;
      // A bare word is a directory name in too many places to count as one.
      add(literal, literal.replace(/^(?:\.\.?\/)+/, "").includes("/"));
    }
    if (product) return found;
    for (const [, literal = ""] of source.matchAll(TEMPLATE_DIRECTORY)) add(literal, true);
    for (const [run] of source.matchAll(SEGMENTS)) {
      add([...run.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]).join("/"), true);
    }
    for (const [, child = ""] of source.matchAll(ROOT_CHILD)) add(child, true);
    for (const [, specifier = ""] of source.matchAll(SELF_IMPORT)) {
      const target = own.get(specifier);
      if (target !== undefined) add(target, false);
    }
    return found;
  };

  const edges = new Map<string, readonly string[]>();
  const edgesOf = (file: string): readonly string[] => {
    let known = edges.get(file);
    if (known === undefined) {
      known = MODULE.test(file) ? [...read(file).imports, ...named(file)] : [];
      edges.set(file, known);
    }
    return known;
  };

  const wanted = new Set(changed);
  const files = suite.filter((test) => {
    const seen = new Set([test]);
    const pending = [test];
    let computed = false;
    let namesSource = false;
    const reach = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      pending.push(file);
    };
    if (postgresFileNeedsBuild(test)) expand("src").forEach(reach);
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (wanted.has(next)) return true;
      const targets = edgesOf(next);
      if (!isProduct(next) && MODULE.test(next)) {
        computed ||= COMPUTED_IMPORT.test(read(next).source);
        namesSource ||= targets.some((target) => target.startsWith("src/"));
      }
      targets.forEach(reach);
    }
    return computed && !namesSource;
  });
  return { files, total: suite.length, full: undefined };
}

/**
 * One line for the job summary.
 *
 * @param selection - From {@link selectPostgresFiles}
 * @returns How many files run and why the rest do not
 */
export function selectionSummary(selection: PostgresSelection): string {
  const { files, total, full } = selection;
  if (full !== undefined) return `Postgres suite: all ${String(total)} files, because ${full}.`;
  return (
    `Postgres suite: ${String(files.length)} of ${String(total)} files; ` +
    `the other ${String(total - files.length)} reach no changed file.`
  );
}

if (import.meta.main) {
  const { parseArgs } = await import("node:util");
  const { diffPaths } = await import("./ci-paths.js");
  const { repoRoot } = await import("./root.js");
  const { values } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" } },
    args: process.argv.slice(2),
    strict: true,
  });
  if (values.base === undefined) {
    console.error("usage: bun ./scripts/ci-postgres-select.ts --base <ref> [--head <ref>]");
    process.exit(1);
  }
  const root = repoRoot();
  const selection = selectPostgresFiles(root, diffPaths(root, values.base, values.head ?? "HEAD"));
  console.error(selectionSummary(selection));
  for (const file of selection.files) console.log(file);
}
