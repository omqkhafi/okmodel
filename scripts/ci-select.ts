/**
 * The test files one diff runs, and why. `scripts/ci-paths.ts` turns the answer into jobs, so CI
 * and `bun run test:affected` run the same files.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  AREAS,
  CORE_TESTS,
  HUBS,
  directImporters,
  matches,
  owners,
  testMatches,
  type Area,
} from "./ci-areas.js";
import { ciTestGroups } from "./ci-test-groups.js";

/**
 * A module that more test files import than this is loaded by them, not their subject:
 * `plan.ts`, the dialect entry, the driver entries. Its importers are not selected for it.
 */
export const IMPORT_LIMIT = 20;

/** Why a group of files runs. */
export interface Selected {
  /** An area's name, `core`, `changed test files`, `imports a changed module`, `cross-cutting`. */
  readonly name: string;
  readonly why: string;
  /** Files no earlier row lists. */
  readonly files: readonly string[];
}

/** What one diff selects. */
export interface Selection {
  readonly rows: readonly Selected[];
  /** Areas that own a changed path. They decide the other jobs and the docs pages. */
  readonly areas: readonly Area[];
  /** Every selected file, without the cross-cutting group. */
  readonly files: readonly string[];
  /** The `package` group of `scripts/ci-test-groups.ts`. */
  readonly crossCutting: readonly string[];
}

/** What a selection reads besides the paths. */
export interface SelectContext {
  readonly root: string;
  /** Discovered test files. */
  readonly tests: readonly string[];
  /** Whether the diff runs the core. */
  readonly core: boolean;
  /** Areas chosen by something other than an owned path, with the reason. */
  readonly extra?: ReadonlyMap<string, string>;
}

/** A diff that can change the API, the package, or what the package tests read. */
const CROSS_CUTTING = [
  "src/**",
  "packages/**",
  "scripts/**",
  "examples/**",
  "tests/fixtures/**",
  "package.json",
  "bun.lock",
  "site/vercel.json",
  ".github/**",
];

const isTest = (path: string): boolean => /\.test\.tsx?$/.test(path);

function why(paths: readonly string[]): string {
  const [first, ...rest] = paths;
  return `owns ${first!}${rest.length > 0 ? ` (+${String(rest.length)})` : ""}`;
}

/** A changed fixture or helper runs the test files that name it. */
function fixtureReaders(context: SelectContext, path: string): readonly string[] {
  const names = [basename(path), `${basename(dirname(path))}/`];
  for (const name of names) {
    const found = context.tests.filter((file) =>
      readFileSync(join(context.root, file), "utf8").includes(name),
    );
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * The test files that import a changed module, or that a changed worker or fixture belongs to.
 *
 * @param context - Repository and its tests
 * @param paths - Changed paths
 * @returns Test files by the changed path that selects them
 */
function importers(context: SelectContext, paths: readonly string[]): ReadonlyMap<string, string> {
  const graph = directImporters(context.root, context.tests);
  const found = new Map<string, string>();
  const known = new Set(context.tests);
  for (const path of paths) {
    if (isTest(path)) continue;
    const direct = graph.get(path) ?? [];
    const loaded = path.startsWith("src/") && direct.length > IMPORT_LIMIT;
    for (const file of loaded ? [] : direct) found.set(file, path);
    const worker = /^(.*)\.worker\.ts$/.exec(path)?.[1];
    for (const file of worker === undefined ? [] : [`${worker}.test.ts`, `${worker}-pg.test.ts`]) {
      if (known.has(file)) found.set(file, path);
    }
    if (path.startsWith("tests/fixtures/")) {
      for (const file of fixtureReaders(context, path)) found.set(file, path);
    }
  }
  return found;
}

/**
 * The selection for one diff.
 *
 * @param paths - Changed paths, without the ones that start nothing
 * @param context - Repository, tests, and whether the core runs
 * @returns One row per reason to run, in the order the files are counted
 */
export function selectTests(paths: readonly string[], context: SelectContext): Selection {
  const { root, tests } = context;
  const taken = new Set<string>();
  const rows: Selected[] = [];
  const row = (name: string, reason: string, files: readonly string[]): void => {
    const fresh = files.filter((file) => !taken.has(file));
    for (const file of fresh) taken.add(file);
    rows.push({ name, why: reason, files: fresh });
  };

  const changedTests = tests.filter((file) => paths.includes(file));
  const source = paths.filter((path) => !isTest(path));
  if (context.core) {
    const hubs = source.filter((path) => matches(HUBS, path) && owners(path).length === 0);
    row(
      "core",
      hubs.length > 0 ? `every change; hub ${hubs[0]!}` : "runs on every source change",
      tests.filter((file) => testMatches(CORE_TESTS, file)),
    );
  }
  const areas: Area[] = [];
  for (const area of AREAS) {
    const owned = source.filter((path) => matches(area.owns, path));
    const extra = context.extra?.get(area.name);
    if (owned.length === 0 && extra === undefined) continue;
    areas.push(area);
    row(
      area.name,
      owned.length > 0 ? why(owned) : extra!,
      tests.filter((file) => testMatches(area.tests, file)),
    );
  }
  if (changedTests.length > 0) row("changed test files", "the diff changes them", changedTests);
  const direct = importers(context, source);
  if (direct.size > 0) {
    const from = [...new Set(direct.values())];
    row("imports a changed module", why(from).replace(/^owns/, "imports"), [...direct.keys()]);
  }

  const crossCutting = source.some((path) => matches(CROSS_CUTTING, path))
    ? (ciTestGroups(root).find((group) => group.name === "package")?.files ?? [])
    : [];
  return {
    rows,
    areas,
    files: [...taken].filter((file) => existsSync(join(root, file))).sort(),
    crossCutting,
  };
}
