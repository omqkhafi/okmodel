/**
 * No test reads a cluster-wide view with no limit (`scripts/cluster-reads.ts`).
 */

import { expect, test } from "bun:test";

import { clusterReadProblems, clusterReadReport } from "../scripts/cluster-reads.js";
import { repoRoot } from "../scripts/root.js";

/** A test file that runs one statement, after `setup`. */
function file(statement: string, setup = "", path = "tests/new-pg.test.ts"): readonly string[] {
  return clusterReadProblems(`${setup}\nawait sql\`${statement}\`;\n`, path);
}

const OWN = "await createIsolatedDatabase();";

test("every cluster-wide read of the repository has a limit", () => {
  expect(clusterReadReport(repoRoot())).toEqual([]);
});

test("a view with no limit is refused", () => {
  const unlimited = [
    "select 1 from pg_stat_activity where state like 'idle in transaction%'",
    "select 1 from pg_stat_activity where pid <> pg_backend_pid() and wait_event_type = 'Lock'",
    "select 1 from pg_stat_activity where application_name = 'okmodel'",
    "select 1 from pg_catalog.pg_locks where locktype = 'advisory' and not granted",
    "select 1 from pg_stat_replication",
    "select 1 from pg_replication_slots",
    "select count(*) from pg_roles",
  ];
  for (const statement of unlimited) expect(file(statement, OWN)).toHaveLength(1);
});

test("a database, role, application name, or pid is a limit", () => {
  const limited = [
    "select 1 from pg_stat_activity where datname = current_database()",
    "select 1 from pg_stat_activity where usename = ${role}",
    "select 1 from pg_stat_activity where application_name = ${name}",
    "select 1 from pg_locks where pid = pg_backend_pid()",
    "select 1 from pg_stat_activity where pid in (${a}, ${b})",
    "select 1 from pg_roles where rolname = ${name}",
    "select 1 from pg_class c join pg_roles r on r.oid = c.relowner",
  ];
  for (const statement of limited) expect(file(statement, OWN)).toEqual([]);
});

test("current_database() is no limit in a database the file shares", () => {
  const statement = "select 1 from pg_stat_activity where datname = current_database()";
  expect(file(statement)[0]).toContain("createFileDatabase()");
  // A worker takes its database from the test that spawns it.
  expect(file(statement, "", "tests/new.worker.ts")).toEqual([]);
});

test("the horizon is allowed only in the serial lane", () => {
  const statement = "select pg_snapshot_xmin(pg_current_snapshot())";
  expect(file(statement, OWN)[0]).toContain("serial lane");
  expect(file(statement, OWN, "tests/watch-named-pg.test.ts")).toEqual([]);
});
