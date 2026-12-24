/**
 * `testing()` creates, uses, and drops a table in the schema its `namespace` names, on
 * postgres.js, node-postgres, and Bun.sql.
 *
 * `REQUIRE_DOCKER=1 bun test tests/testing-namespace-pg.test.ts`
 */

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { keptScenario, plainScenario, signedScenario } from "./testing-namespace-fixtures.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

/** Runs `run` with a pool opener on an empty database, and drops the database. */
async function inDatabase(
  open: (config: { url: string; max: number }) => DriverPool,
  run: (opener: () => Promise<DriverPool>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await run(() => Promise.resolve(open({ url: database.url, max: 2 })));
  } finally {
    await database.close();
  }
}

for (const [driver, open] of [
  ["postgres.js", openPostgres],
  ["node-postgres", openPg],
  ["Bun.sql", openBun],
] as const) {
  postgresTest(
    gate,
    `${driver}: a table in public and one in oke, three harnesses in a row`,
    () =>
      inDatabase(open, async (opener) => {
        for (let run = 0; run < 3; run += 1) await plainScenario(opener);
      }),
    120_000,
  );

  postgresTest(
    gate,
    `${driver}: signed rlsTenancy across public and oke passes isolation()`,
    () => inDatabase(open, signedScenario),
    120_000,
  );

  postgresTest(
    gate,
    `${driver}: close() and a failed apply leave what they did not make`,
    () => inDatabase(open, keptScenario),
    120_000,
  );
}
