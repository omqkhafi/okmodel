/**
 * Every value `import()` under `src/runtime`, `src/adapters`, and `src/dialects`.
 *
 * The scan reads the source text. A type position (`typeof import("x")`, an
 * `import("x").Name` annotation) is not a lazy load and is left out. Each site
 * is grouped by the module it loads, so one row is one lazy module.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { repoRoot } from "../../../scripts/root.js";

/** Directories the audit reads. */
const ROOTS = ["src/runtime", "src/adapters", "src/dialects"] as const;

/** One `import()` call in source. */
export type ImportSite = {
  /** Source file, `src/...`. */
  readonly file: string;
  readonly line: number;
  /** The specifier as written, or `<dynamic>` for a computed one. */
  readonly specifier: string;
  /** The module it loads: `src/runtime/write`, or the package name. */
  readonly target: string;
  /** The nearest function above the call, as a hint to its trigger. */
  readonly within: string;
};

/** The sites that load one module. */
export type LazyTarget = {
  readonly target: string;
  readonly sites: readonly ImportSite[];
};

const TYPE_PREFIX = /(?:typeof\s+|[:|&<?]\s*|\bas\s+|\bextends\s+|\bkeyof\s+)$/;
/** `import("x").Name` with no call after the name is a type reference. */
const TYPE_MEMBER = /^\.\w+(?!\w|\s*\()/;
const IMPORT_CALL = /(?<![\w.$])import\s*\(\s*(?:"([^"]+)"|'([^']+)'|(`[^`]*`)|([^)]*))\s*\)/g;
/** Matches of the function pattern that are statements, not names. */
const NOT_NAMES = new Set(["if", "for", "while", "return", "switch", "catch"]);
const FUNCTION_HEAD =
  /^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)|^\s{2}(?:async\s+)?(?:get\s+)?(\w+)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$|^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(|^\s*(\w+)\s*:\s*(?:async\s*)?\(/;

/**
 * Every value `import()` in the three source trees.
 *
 * @param root - Repository root
 * @returns Sites sorted by file, then line
 */
export function importSites(root: string = repoRoot()): readonly ImportSite[] {
  const sites: ImportSite[] = [];
  for (const dir of ROOTS) {
    for (const file of listSource(root, dir)) {
      const lines = readFileSync(join(root, file), "utf8").split("\n");
      lines.forEach((text, index) => {
        const trimmed = text.trimStart();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
        for (const match of text.matchAll(IMPORT_CALL)) {
          if (TYPE_PREFIX.test(text.slice(0, match.index))) continue;
          if (TYPE_MEMBER.test(text.slice(match.index + match[0].length))) continue;
          const literal = match[1] ?? match[2];
          const specifier = literal ?? "<dynamic>";
          sites.push({
            file,
            line: index + 1,
            specifier,
            target: literal === undefined ? `<dynamic> ${file}` : resolveTarget(file, literal),
            within: enclosing(lines, index),
          });
        }
      });
    }
  }
  return sites;
}

/**
 * The sites grouped by the module they load.
 *
 * @param sites - Output of {@link importSites}
 * @returns One entry per module, sorted by name
 */
export function groupTargets(sites: readonly ImportSite[]): readonly LazyTarget[] {
  const groups = new Map<string, ImportSite[]>();
  for (const site of sites) groups.set(site.target, [...(groups.get(site.target) ?? []), site]);
  return [...groups]
    .map(([target, grouped]) => ({ target, sites: grouped }))
    .sort((a, b) => a.target.localeCompare(b.target));
}

function resolveTarget(file: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;
  return posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.(?:js|ts)$/, "");
}

function enclosing(lines: readonly string[], index: number): string {
  for (let at = index; at >= 0; at -= 1) {
    const head = FUNCTION_HEAD.exec(lines[at] ?? "");
    const name = head?.[1] ?? head?.[2] ?? head?.[3] ?? head?.[4];
    if (name !== undefined && !NOT_NAMES.has(name)) return name;
  }
  return "<module>";
}

function listSource(root: string, dir: string): readonly string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listSource(root, path));
    else if (/\.(?:ts|js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(path);
  }
  return found.sort();
}

/** Modules the stub driver cannot reach, and why. */
const NOT_REACHABLE: Readonly<Record<string, string>> = {
  "src/runtime/topology":
    "connectTopology builds every endpoint through the driver's own open() from a URL, so a stub pool cannot be an endpoint; a real run boots a driver inside the timed call",
  "src/runtime/tenancy/scope-pool":
    "its only lazy site is topology.ts (a failed RLS read-only unit), behind a topology",
  "src/runtime/listen-bun": "loaded on the first listen from the Bun.sql entry, not at connect",
  "src/runtime/listen-postgresjs":
    "loaded on the first listen from the postgres.js entry, not at connect",
  "src/runtime/namespace-http": "Neon HTTP driver only",
  "src/runtime/pg/neon-startup": "Neon driver only",
  "src/dialects/pg/time":
    "already in the okmodel/pg barrel (loadTimeCodecs); the lazy part is time-codec, row time",
  "src/runtime/observe-emit":
    "okmodel/observe imports it statically, so the lazy site finds it loaded; see row observe-write",
};

/**
 * Why a lazy module has no scenario, or `undefined` when it needs one.
 *
 * A stub driver replaces the adapter, so adapter code and the driver packages
 * never run in a probe.
 *
 * @param target - A module from {@link groupTargets}
 * @returns The reason, or `undefined`
 */
export function unmeasured(target: string): string | undefined {
  if (target.startsWith("src/adapters/")) {
    return "adapter code: the stub driver replaces the adapter";
  }
  if (target.startsWith("<dynamic>")) return "a computed specifier inside an adapter";
  if (!target.startsWith("src/")) return "a driver package: the stub driver does not load it";
  return NOT_REACHABLE[target];
}
