/**
 * A pool opened with `prepared: named()` stays named under `testing()`, and the
 * statement log still counts the typed read. A pool opened without it stays unnamed
 * (decision:testing-keeps-a-named-pool-and-okm2132-follows-scope).
 *
 * `REQUIRE_DOCKER=1 bun test tests/testing-named-pg.test.ts`
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { fragment, raw, schema, table, t } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { testing } from "../src/tooling/testing/index.js";

const notes = schema({
  tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
});
const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

class Count {
  n = "";
}

for (const [label, open] of [
  ["postgresjs", openPostgres],
  ["pg", openPg],
] as const) {
  postgresTest(
    gate,
    `${label}: testing() keeps named statements and still records the read`,
    async () => {
      const isolated = await createIsolatedDatabase();
      const harness = await testing(open({ url: isolated.url, max: 1, prepared: named() }), {
        schema: notes,
      });
      try {
        const row = await harness.db.notes.insert({ id: "a", title: "basin" });
        const before = await preparedCount(harness.db.notes);
        await harness.expectQueries(1, () => harness.db.notes.one({ where: { id: row.id } }));
        expect(await preparedCount(harness.db.notes)).toBe(before + 1);
      } finally {
        await harness.close();
        await isolated.close();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${label}: a plain testing() client prepares nothing`,
    async () => {
      const isolated = await createIsolatedDatabase();
      const harness = await testing(open({ url: isolated.url, max: 1 }), { schema: notes });
      try {
        const row = await harness.db.notes.insert({ id: "a", title: "basin" });
        await harness.db.notes.one({ where: { id: row.id } });
        expect(await preparedCount(harness.db.notes)).toBe(0);
      } finally {
        await harness.close();
        await isolated.close();
      }
    },
    60_000,
  );
}

postgresTest(
  gate,
  "bun: testing() keeps the named marker and still records the read",
  async () => {
    const isolated = await createIsolatedDatabase();
    const harness = await testing(openBun({ url: isolated.url, max: 1, prepared: named() }), {
      schema: notes,
    });
    try {
      const row = await harness.db.notes.insert({ id: "a", title: "basin" });
      const before = await harness.db.statements();
      expect(before.mode).toBe("named");
      await harness.expectQueries(1, () => harness.db.notes.one({ where: { id: row.id } }));
      const after = await harness.db.statements();
      expect(after.routed.named).toBeGreaterThan(before.routed.named);
    } finally {
      await harness.close();
      await isolated.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "bun: a plain testing() client stays unnamed",
  async () => {
    const isolated = await createIsolatedDatabase();
    const harness = await testing(openBun({ url: isolated.url, max: 1 }), { schema: notes });
    try {
      const row = await harness.db.notes.insert({ id: "a", title: "basin" });
      await harness.db.notes.one({ where: { id: row.id } });
      const report = await harness.db.statements();
      expect(report.mode).toBe("unnamed");
      expect(report.routed.named).toBe(0);
    } finally {
      await harness.close();
      await isolated.close();
    }
  },
  60_000,
);

async function preparedCount(model: object): Promise<number> {
  const [row] = await raw(
    model as never,
    Count,
    "read",
    fragment`select count(*)::text as n from pg_prepared_statements`,
  );
  return Number(row?.n ?? 0);
}
