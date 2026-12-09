/**
 * The closed loop for each feature, with rows, through the real CLI.
 *
 * Version 1 is a table without the feature and holds rows. Version 2 adds it
 * with `watch()` or `partition()`. The loop is `generate`, `apply`, `check`,
 * `migrate check`, `pull`, and `check` on the pulled project. The pulled project
 * must write the new form and its import, and check clean.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

const WATCH_V1 = `import { schema, table, t } from "okmodel/pg";

const orders = table("orders", { id: t.integer().primaryKey(), status: t.text() });

export default schema({ tables: [orders] });
`;

const WATCH_V2 = `import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);

const products = table(
  "products",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watch({ feed: { keep: "7d" } }) },
);

export default schema({ tables: [orders, products] });
`;

const PARTITION_V1 = `import { schema, table, t } from "okmodel/pg";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  { primaryKey: ["id", "occurredAt"] },
);

export default schema({ tables: [events] });
`;

const PARTITION_V2 = `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  {
    primaryKey: ["id", "occurredAt"],
    partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 }),
  },
);

export default schema({ tables: [events] });
`;

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "watch(): v1 without it, v2 adds it, the loop closes and pull writes watch() with its import",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(WATCH_V1, database.url, {
        evolve: {
          seed: [`insert into orders (id, status) select g, 'open' from generate_series(1, 20) g`],
          next: WATCH_V2,
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.values(outcome.pulled).join("\n");
      expect(pulled).toContain("watch: watch()");
      expect(pulled).toContain('watch: watch({ feed: { keep: "7d" } })');
      expect(pulled).toContain('import { watch } from "okmodel/pg/watch";');
      expect(pulled).not.toContain("watch: true");
      expect(await scalar(database.url, `select count(*) from orders`)).toBe("20");
      expect(
        await scalar(
          database.url,
          `select count(*) from pg_trigger where tgname like 'okm_watch_%' and not tgisinternal`,
        ),
      ).toBe("8");
    } finally {
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "partition(): v1 without it, v2 adds it, the loop closes and pull writes partition() with its import",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(PARTITION_V1, database.url, {
        evolve: {
          seed: [
            `insert into events (id, "occurredAt", body) select g, '2026-01-10T00:00:00Z'::timestamptz + (g || ' minutes')::interval, 'row ' || g from generate_series(1, 50) g`,
          ],
          next: PARTITION_V2,
          generate: ["--allow", "OKM1531=convert", "--allow", "OKM1523=convert"],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.values(outcome.pulled).join("\n");
      expect(pulled).toContain("partition: partition({");
      expect(pulled).toContain('import { partition } from "okmodel/pg/partition";');
      expect(pulled).not.toContain("partition: {");
      expect(
        await scalar(database.url, `select relkind::text from pg_class where relname = 'events'`),
      ).toBe("p");
      expect(await scalar(database.url, `select count(*) from events`)).toBe("50");
    } finally {
      await database.close();
    }
  },
  60_000,
);
