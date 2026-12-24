/**
 * Installs one driver at one version and runs the suites that touch it.
 *
 *   bun ./scripts/ci-driver-floor.ts postgres 4.2.0
 *   bun ./scripts/ci-driver-floor.ts pg latest
 *
 * The version is installed in a scratch directory (`bun add --cwd`). The
 * repository's `node_modules` entries for that package are then replaced by
 * links to it, in the root and in each workspace package, so the lockfile and
 * the working tree stay as they are. The run needs the Postgres topology
 * (`bun run db:up`) and fails when the install is not the version asked for.
 * A suite that cannot reach Postgres fails; it is not skipped
 * (`REQUIRE_DOCKER=1`).
 *
 * The floors live in `package.json` `peerDependencies`. {@link FLOOR_ENTRIES}
 * names each one by number, and `tests/ci-driver-floor.test.ts` holds the two
 * equal. The files that depend on the session time zone are not run here:
 * a suite shard runs them on the locked drivers (`postgres-suite.ts --zones`).
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { repoRoot } from "./root.js";

/** One driver the job covers. */
export type FloorDriver = {
  /** The npm package. */
  readonly pkg: string;
  /** Test name filter that picks this driver's cases in the shared suites. */
  readonly filter?: string;
  /** Files that run with the filter, in the shared suites. */
  readonly shared: readonly string[];
  /** Files that exercise this driver only and run whole. */
  readonly own: readonly string[];
};

const CONFORMANCE = [
  "tests/driver-suite.test.ts",
  "tests/error-suite.test.ts",
  "tests/tx-suite.test.ts",
] as const;

/** The drivers, by the name the workflow passes. */
export const FLOOR_DRIVERS: Readonly<Record<string, FloorDriver>> = {
  postgres: {
    pkg: "postgres",
    filter: "postgres\\.js",
    shared: CONFORMANCE,
    own: [
      "tests/postgresjs-write-count-pg.test.ts",
      "tests/acquire-timeout-pg.test.ts",
      "tests/postgresjs-4-pg.test.ts",
      "tests/postgres-close-wait-pg.test.ts",
      "tests/postgresjs-upstream-storm-pg.test.ts",
    ],
  },
  pg: {
    pkg: "pg",
    filter: "node-postgres",
    shared: CONFORMANCE,
    own: [],
  },
  neon: {
    pkg: "@neondatabase/serverless",
    shared: [],
    own: [
      "tests/neon.test.ts",
      "tests/neon-wire-types-pg.test.ts",
      "tests/neon-close-pg.test.ts",
      "tests/neon-close-early-pg.test.ts",
      "tests/neon-signal-pg.test.ts",
    ],
  },
  pglite: {
    pkg: "@electric-sql/pglite",
    filter: "pglite",
    shared: CONFORMANCE,
    own: [
      "tests/describe-pglite.test.ts",
      "tests/pglite-numbers.test.ts",
      "tests/pglite-template.test.ts",
      "tests/pglite-extensions.test.ts",
    ],
  },
};

/** One floor job: a driver at its declared floor or at the newest release. */
export interface FloorEntry {
  readonly driver: string;
  readonly version: string;
}

/**
 * Every floor job. Before release runs them all, and a pull request the part `ci-paths.ts` plans.
 * A floor is `peerDependencies` in `package.json`; `tests/ci-driver-floor.test.ts` holds this list
 * and the workflow's default equal.
 */
export const FLOOR_ENTRIES: readonly FloorEntry[] = [
  { driver: "postgres", version: "4.2.0" },
  { driver: "postgres", version: "latest" },
  { driver: "pg", version: "8.16.0" },
  { driver: "pg", version: "latest" },
  { driver: "neon", version: "1.2.1" },
  { driver: "neon", version: "latest" },
  { driver: "pglite", version: "0.6.1" },
];

/**
 * Directories whose `node_modules` hold a link to the package.
 *
 * @param root - Repository root
 * @returns The root and every workspace package that has a `node_modules`
 */
function modulesDirs(root: string): readonly string[] {
  const dirs = [join(root, "node_modules")];
  for (const parent of ["packages"]) {
    for (const name of readdirSync(join(root, parent))) {
      const path = join(root, parent, name, "node_modules");
      if (existsSync(path)) dirs.push(path);
    }
  }
  return dirs;
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync(command, [...args], {
    cwd: repoRoot(),
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${String(result.status)}`);
  }
}

/**
 * Installs `pkg@version` in a scratch directory and links it into the working tree.
 *
 * @param pkg - npm package
 * @param version - An exact version, or `latest`
 * @returns The version that is now linked
 */
export function installDriver(pkg: string, version: string): string {
  const root = repoRoot();
  const scratch = mkdtempSync(join(tmpdir(), "okm-floor-"));
  writeFileSync(join(scratch, "package.json"), '{"name":"okm-floor","private":true}\n');
  run("bun", ["add", "--cwd", scratch, `${pkg}@${version}`]);
  const installed = join(scratch, "node_modules", pkg);
  const found = (
    JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  if (version !== "latest" && found !== version) {
    throw new Error(`asked for ${pkg}@${version}, installed ${found}`);
  }
  for (const dir of modulesDirs(root)) {
    const link = join(dir, pkg);
    if (!existsSync(link) && !isLink(link)) continue;
    rmSync(link, { recursive: true, force: true });
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(installed, link);
  }
  return found;
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Runs the suites for one driver.
 *
 * @param name - Key of {@link FLOOR_DRIVERS}
 * @param version - An exact version, or `latest`
 */
export function floor(name: string, version: string): void {
  const driver = FLOOR_DRIVERS[name];
  if (driver === undefined) throw new Error(`unknown driver ${name}`);
  const found = installDriver(driver.pkg, version);
  process.stdout.write(`\n${driver.pkg}@${found} (asked for ${version})\n\n`);
  const env = { REQUIRE_DOCKER: "1", TZ: "UTC" };
  if (driver.shared.length > 0) {
    const filter = driver.filter === undefined ? [] : ["-t", driver.filter];
    run("bun", ["test", ...driver.shared, ...filter], env);
  }
  if (driver.own.length > 0) run("bun", ["test", ...driver.own], env);
}

if (import.meta.main) {
  const [name, version] = process.argv.slice(2);
  if (name === undefined || version === undefined) {
    process.stderr.write("usage: ci-driver-floor.ts <postgres|pg|neon|pglite> <version|latest>\n");
    process.exit(2);
  }
  floor(name, version);
}
