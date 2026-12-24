/**
 * `testing()` on PostgreSQL applies a generated expression written with `okmodel/expr`.
 *
 * `REQUIRE_DOCKER=1 bun test tests/testing-generated-pg.test.ts`
 */

import { open } from "../src/adapters/pg/postgresjs.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { testing } from "../src/tooling/testing/index.js";
import { pagesSchema, readsGeneratedValues } from "./testing-generated-fixtures.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

postgresTest(
  gate,
  "testing() applies generated columns written with helpers",
  async () => {
    const isolated = await createIsolatedDatabase();
    const app = pagesSchema();
    try {
      // Twice: the second call reads a schema whose expressions are already printed.
      for (let call = 0; call < 2; call += 1) {
        const harness = await testing(open({ url: isolated.url, max: 1 }), { schema: app });
        try {
          await readsGeneratedValues(harness.db);
        } finally {
          await harness.close();
        }
      }
    } finally {
      await isolated.close();
    }
  },
  60_000,
);
