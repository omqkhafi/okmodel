/**
 * Two jobs create the application role at the same moment.
 *
 * Roles belong to the cluster. Both jobs can pass the existence check, and the
 * loser then fails with `unique_violation` on `pg_authid_rolname_index`, not
 * with `duplicate_object`. Each round uses a role name the cluster has not
 * seen, so every round is the first create on a fresh cluster.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../../harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../../harness/src/postgres.js";
import { ensureAppRole } from "./support.js";

const gate = await loadPostgresGate();
const ROUNDS = 40;

postgresTest(
  gate,
  "two concurrent creates of the application role both succeed",
  async () => {
    const database = await createIsolatedDatabase();
    const suffix = Math.random().toString(36).slice(2, 10);
    const roles = Array.from(
      { length: ROUNDS },
      (_, round) => `ref_race_${suffix}_${String(round)}`,
    );
    try {
      for (const role of roles) {
        const settled = await Promise.allSettled([
          ensureAppRole(database.url, role),
          ensureAppRole(database.url, role),
        ]);
        expect(settled.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      }
    } finally {
      const sql = openPostgres(database.url);
      try {
        for (const role of roles) await sql.unsafe(`drop role if exists ${role}`);
      } finally {
        await sql.end({ timeout: 5 });
      }
      await database.close();
    }
  },
  120_000,
);
