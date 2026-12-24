/**
 * A per-program result cache for the docs closed loop (`tests/docs-examples-pg.test.ts`).
 *
 * Only a pass is cached; a failure never is. An entry is valid for one key, and the key is
 * a hash of everything that can change the result: the program, the output fences the page
 * shows for it, the content of the code the loop runs (all of `src/` and `packages/harness/`,
 * the loop's own import closure, `package.json`, the lockfile), the PostgreSQL server version, the
 * pgvector image when the program ran on it, and the Bun version. The code is hashed by content
 * of tracked and untracked files that are not ignored, never by mtime.
 *
 * State lives in `.cache/docs-loop/<major>.json`: one entry per program and the programs that
 * failed last time, so the next run starts with them.
 *
 *   OKM_DOCS_CACHE=0      no cache: nothing read, nothing written
 *   OKM_DOCS_FAILED=1     run only the programs that failed last time
 *   CI set                no cache
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { cachesOff, readState, stateFile, writeState } from "./test-state.js";

/** What the loop remembers about one program that passed. */
type Entry = { readonly key: string; readonly image: string | null };

type CacheFile = {
  readonly version: 1;
  readonly major: string;
  readonly entries: Readonly<Record<string, Entry>>;
  readonly failed: readonly string[];
};

/** The files the loop runs besides `src/` and `packages/harness/`, and what it imports from them. */
const LOOP_ROOTS = [
  "tests/docs-examples-pg.test.ts",
  "tests/docs-examples.worker.ts",
  "tests/closed-loop.ts",
  "site/lib/handbook-fences.ts",
] as const;

/** Files whose content changes what a program does without being imported. */
const CONFIG = ["package.json", "bun.lock", "tsconfig.json", "bunfig.toml"] as const;

const SCANNED = /\.[cm]?[jt]sx?$/;

/**
 * Files a module reaches through relative imports, the module itself included.
 *
 * A bare specifier and anything in `node_modules` is left out: the lockfile covers those.
 *
 * @param root - Repository root
 * @param entries - Paths from the root to start at
 * @returns Absolute paths
 */
export function importClosure(root: string, entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visit = (path: string): void => {
    if (seen.has(path) || !existsSync(path)) return;
    seen.add(path);
    if (!SCANNED.test(path)) return;
    for (const found of transpiler.scanImports(readFileSync(path, "utf8"))) {
      if (!found.path.startsWith(".")) continue;
      try {
        const target = Bun.resolveSync(found.path, dirname(path));
        if (target.startsWith(`${root}/`) && !target.includes("/node_modules/")) visit(target);
      } catch {
        // An import that does not resolve fails the loop itself, not the cache.
      }
    }
  };
  for (const entry of entries) visit(join(root, entry));
  return [...seen];
}

/** Directories whose every tracked file is code the loop runs. */
const CODE_DIRECTORIES = ["src", "packages/harness"] as const;

/**
 * What can change the output of a docs program, as paths from the repository root.
 *
 * The cache key hashes these, and the CI path filter starts the loop on a pull request that touches
 * one. `directories` holds all of `src/` (the CLI the loop runs and the packages the programs
 * import) and `packages/harness/`. `files` holds the loop's own import closure and the config files.
 * The handbook pages are not here: the key hashes the program and its fences instead.
 *
 * @param root - Repository root
 * @returns Directories without a trailing slash, and files
 */
export function docsLoopInputs(root: string): {
  readonly directories: readonly string[];
  readonly files: readonly string[];
} {
  const files = new Set<string>(CONFIG);
  for (const path of importClosure(root, LOOP_ROOTS)) files.add(path.slice(root.length + 1));
  return { directories: CODE_DIRECTORIES, files: [...files].sort() };
}

/**
 * A hash of the code the loop runs.
 *
 * @param root - Repository root
 * @returns A hex digest
 * @throws When git cannot list the files
 */
function codeFingerprint(root: string): string {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...CODE_DIRECTORIES],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr.trim()}`);
  const files = new Set<string>(
    listed.stdout
      .split("\0")
      .filter((path) => path !== "")
      .map((path) => join(root, path)),
  );
  for (const path of docsLoopInputs(root).files) files.add(join(root, path));
  const hash = createHash("sha256");
  for (const path of [...files].sort()) {
    if (!existsSync(path)) continue;
    hash.update(`${path.slice(root.length)}\0`);
    hash.update(createHash("sha256").update(readFileSync(path)).digest());
  }
  return hash.digest("hex");
}

function isCacheFile(value: unknown): value is CacheFile {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Record<string, unknown>;
  return (
    file.version === 1 &&
    typeof file.major === "string" &&
    typeof file.entries === "object" &&
    file.entries !== null &&
    Array.isArray(file.failed)
  );
}

/** The cache for one run of the loop on one major. */
export type DocsLoopCache = {
  /** Whether results are read and written. */
  readonly enabled: boolean;
  /** Whether only the programs that failed last time run. */
  readonly failedOnly: boolean;
  /**
   * The programs in the order to run them: the ones that failed last time first. With
   * `failedOnly`, only those.
   */
  arrange(ids: readonly string[]): string[];
  /** The key for one program. */
  key(parts: readonly string[]): string;
  /** Whether this program passed before with this key. */
  hit(id: string, key: string, image: string | null): boolean;
  /** Records a pass. */
  pass(id: string, key: string, image: string | null): void;
  /** Records a failure. It is never cached, and runs first next time. */
  fail(id: string): void;
  /** A program that neither passed nor failed (a documented refusal, a skip). */
  forget(id: string): void;
  /**
   * Writes the state.
   *
   * @param known - Every program of the whole docs set. Pass it only for a run of every page:
   *   state for a program that is not in it is dropped
   */
  finish(known?: ReadonlySet<string>): void;
};

/**
 * Opens the cache.
 *
 * Nothing is computed, read, or written when it is off, so `CI` set leaves no trace.
 *
 * @param options - Repository root, Postgres major, the server version reader, environment, and a line sink
 * @returns A cache, off when the environment says so or when git cannot list the code
 */
export async function openDocsLoopCache(options: {
  readonly root: string;
  readonly major: string;
  readonly serverVersion: () => Promise<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly log?: (line: string) => void;
}): Promise<DocsLoopCache> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.error(`[docs-loop] ${line}`));
  const off = (failedOnly: boolean): DocsLoopCache => ({
    enabled: false,
    failedOnly,
    arrange: (ids) => [...ids],
    key: () => "",
    hit: () => false,
    pass: () => {},
    fail: () => {},
    forget: () => {},
    finish: () => {},
  });
  const wantsFailed = env.OKM_DOCS_FAILED === "1";
  if (cachesOff(env) || env.OKM_DOCS_CACHE === "0") {
    if (wantsFailed) log("OKM_DOCS_FAILED=1 needs the cache, which is off: running every program");
    return off(false);
  }
  let salt: string;
  try {
    salt = [
      codeFingerprint(options.root),
      options.major,
      await options.serverVersion(),
      `bun ${Bun.version}`,
    ].join("|");
  } catch (error) {
    log(
      `cache off, cannot fingerprint the code: ${error instanceof Error ? error.message : String(error)}`,
    );
    return off(false);
  }
  const path = stateFile(options.root, "docs-loop", `${options.major}.json`);
  const stored = readState(path, isCacheFile, log);
  const known = stored?.major === options.major ? stored : undefined;
  const entries = new Map(Object.entries(known?.entries ?? {}));
  const failed = new Set(known?.failed ?? []);
  const failedOnly = wantsFailed && known !== undefined;
  if (wantsFailed && known === undefined)
    log("OKM_DOCS_FAILED=1 but no state: running every program");
  let lastWrite = Date.now();
  const write = (): void => {
    lastWrite = Date.now();
    writeState(path, {
      version: 1,
      major: options.major,
      entries: Object.fromEntries(entries),
      failed: [...failed],
    } satisfies CacheFile);
  };
  return {
    enabled: true,
    failedOnly,
    arrange(ids) {
      const first = ids.filter((id) => failed.has(id));
      return failedOnly ? first : [...first, ...ids.filter((id) => !failed.has(id))];
    },
    key: (parts) =>
      createHash("sha256")
        .update(JSON.stringify([salt, ...parts]))
        .digest("hex"),
    hit(id, key, image) {
      const entry = entries.get(id);
      // An entry made on the pgvector image is valid only while that image is the one in use.
      return (
        entry !== undefined && entry.key === key && (entry.image === null || entry.image === image)
      );
    },
    pass(id, key, image) {
      entries.set(id, { key, image });
      failed.delete(id);
      // A run that times out keeps what it proved.
      if (Date.now() - lastWrite > 5_000) write();
    },
    fail(id) {
      entries.delete(id);
      failed.add(id);
    },
    forget(id) {
      entries.delete(id);
      failed.delete(id);
    },
    finish(only) {
      if (only !== undefined) {
        for (const id of entries.keys()) if (!only.has(id)) entries.delete(id);
        for (const id of failed) if (!only.has(id)) failed.delete(id);
      }
      write();
    },
  };
}
