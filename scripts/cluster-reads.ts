/**
 * Refuses a test that reads something the whole cluster shares with no limit.
 *
 * A suite shard runs its files on two workers against one Postgres cluster, so
 * `pg_stat_activity`, `pg_locks`, replication, and roles also show the file beside a test. Each
 * statement that reads one limits it to its own database, role, application name, or session.
 * `pg_snapshot_xmin` has no limit: the oldest running transaction is the cluster's, so its file
 * goes in the serial lane (`scripts/postgres-serial-lane.ts`).
 *
 * It reads the SQL in string and template literals, one literal at a time. It does not see a read
 * that `src/` makes for the test, such as the change feed's horizon.
 *
 * `tests/package.cluster-reads.test.ts` runs it on every pull request.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { parseSync } from "oxc-parser";

import { listTypeScriptFiles } from "./files.js";
import { POSTGRES_SERIAL_LANE } from "./postgres-serial-lane.js";

/** Files that read the whole cluster on purpose, and why. */
export const CLUSTER_READ_ALLOWED: ReadonlyMap<string, string> = new Map([
  ["tests/lifecycle/stall-watchdog.ts", "prints every session when a test hangs; asserts nothing"],
  ["tests/package.cluster-reads.test.ts", "its statements are what the check is tested on"],
]);

const SESSIONS =
  /\b(?:from|join)\s+(?:pg_catalog\.)?(pg_stat_activity|pg_locks|pg_stat_replication|pg_replication_slots)\b/i;
/** A join to a role is bounded by the rows of its own database it joins, so only `from` counts. */
const ROLES = /\bfrom\s+(?:pg_catalog\.)?(pg_roles|pg_authid)\b/i;
const HORIZON = /\b(pg_snapshot_xmin|txid_snapshot_xmin)\s*\(/i;

/** `datname` or `current_database()`: a limit only in a database the file made. */
const OWN_DATABASE = /\bdatname\s*(?:=|in\b)|\bcurrent_database\(\)/i;
/** A role, a chosen application name, or one backend. `pid <> pg_backend_pid()` is not one. */
const OWN_SESSIONS =
  /\busename\s*=|\bapplication_name\s*=\s*\$\{|\bpid\s*(?:=\s*(?:pg_backend_pid\(\)|\$\{)|in\s*\(\s*\$\{|=\s*any\s*\()/i;
const ONE_ROLE = /\brolname\s*(?:=|like\b|in\b)|\boid\s*=/i;

/** What makes a database for one file, or for one of its tests. */
const MAKES_DATABASE = /\b(?:createIsolatedDatabase|createFileDatabase|openRig|openPglite)\s*\(/;

/** Any ESTree node. The walk reads the few fields it needs by name. */
type Node = { readonly type: string; readonly start: number; readonly [key: string]: unknown };

/** The text of each string and template literal, an interpolation written as `${}`. */
function literals(node: unknown, out: { text: string; start: number }[]): void {
  if (Array.isArray(node)) {
    for (const item of node) literals(item, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const current = node as Node;
  if (current.type === "Literal" && typeof current["value"] === "string") {
    out.push({ text: current["value"], start: current.start });
  }
  if (current.type === "TemplateLiteral") {
    const quasis = current["quasis"] as readonly { readonly value: { readonly raw: string } }[];
    out.push({ text: quasis.map((quasi) => quasi.value.raw).join("${}"), start: current.start });
  }
  for (const value of Object.values(current)) literals(value, out);
}

/**
 * The reads of one file that have no limit.
 *
 * @param source - File text
 * @param file - Path from the repository root, with `/` separators
 * @returns One `file:line` message per statement, in source order
 */
export function clusterReadProblems(source: string, file: string): readonly string[] {
  const parsed = parseSync(file, source, { sourceType: "module" });
  const failure = parsed.errors[0];
  if (failure !== undefined) return [`${file}: ${failure.message}`];

  // A worker takes its database from the test that spawns it.
  const ownDatabase = !file.endsWith(".test.ts") || MAKES_DATABASE.test(source);
  const inLane = POSTGRES_SERIAL_LANE.some((item) => item.file === file);
  const found: { text: string; start: number }[] = [];
  literals(parsed.program, found);
  found.sort((a, b) => a.start - b.start);

  const problems: string[] = [];
  for (const { text, start } of found) {
    // A literal with no `select` is a fragment a test matches against, not a statement.
    if (!/\bselect\b/i.test(text)) continue;
    const at = `${file}:${String(source.slice(0, start).split("\n").length)}`;
    const horizon = HORIZON.exec(text)?.[1];
    if (horizon !== undefined && !inLane) {
      problems.push(
        `${at}: ${horizon} is the cluster's oldest transaction. Add the file to the serial lane in scripts/postgres-serial-lane.ts`,
      );
    }
    const view = SESSIONS.exec(text)?.[1];
    if (
      view !== undefined &&
      !OWN_SESSIONS.test(text) &&
      !(ownDatabase && OWN_DATABASE.test(text))
    ) {
      problems.push(
        OWN_DATABASE.test(text)
          ? `${at}: ${view} is limited to current_database(), but the file shares that database. Make one with createFileDatabase()`
          : `${at}: ${view} shows every file's rows. Limit it with datname = current_database() in a database of the file's own, or by role, application name, or pid`,
      );
    }
    const roles = ROLES.exec(text)?.[1];
    if (roles !== undefined && !ONE_ROLE.test(text)) {
      problems.push(`${at}: ${roles} holds every file's roles. Limit it by rolname`);
    }
  }
  return problems;
}

/**
 * Every test source the check reads: `tests/`, the package tests, and the harness suites.
 *
 * @param root - Repository root
 * @returns Paths from the root with `/` separators, sorted
 */
export function clusterReadFiles(root: string): readonly string[] {
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "harness")
    .flatMap((entry) => {
      const test = join(root, "packages", entry.name, "test");
      return existsSync(test) ? [test] : [];
    });
  return [join(root, "tests"), join(root, "packages", "harness", "src"), ...packages]
    .flatMap((dir) => listTypeScriptFiles(dir))
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .sort();
}

/**
 * The unlimited reads of a repository, and the allowed entries that no longer name a file.
 *
 * @param root - Repository root
 * @returns One message per problem
 */
export function clusterReadReport(root: string): readonly string[] {
  const files = clusterReadFiles(root);
  const stale = [...CLUSTER_READ_ALLOWED.keys()]
    .filter((file) => !files.includes(file))
    .map((file) => `${file}: allowed in scripts/cluster-reads.ts, and not a test file`);
  const problems = files
    .filter((file) => !CLUSTER_READ_ALLOWED.has(file))
    .flatMap((file) => clusterReadProblems(readFileSync(join(root, file), "utf8"), file));
  return [...stale, ...problems];
}
