/**
 * `.stream()` follows the configured `limits.find` the way `find()` does (F25).
 *
 * With no written `limit` and no `.all(reason)`, a stream takes the default.
 * With no configured default it stays OKM1101.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();
const items = table("items", { id: t.integer().primaryKey(), name: t.text() });
const app = schema({ casing: "snake", tables: [items] });

async function drain(rows: AsyncIterable<unknown>): Promise<number> {
  let count = 0;
  for await (const row of rows) {
    void row;
    count += 1;
  }
  return count;
}

postgresTest(
  gate,
  "stream takes limits.find like find, and stays OKM1101 with no default",
  async () => {
    await withPostgresSchema(async (admin, searchPath) => {
      await admin.unsafe("create table items (id int primary key, name text not null)");
      await admin.unsafe("insert into items select n, 'n' || n from generate_series(1, 250) n");
      const limited = connect(primaryUrl(), {
        schema: app,
        max: 2,
        searchPath,
        limits: { find: 100 },
      });
      const open = connect(primaryUrl(), { schema: app, max: 2, searchPath });
      try {
        expect((await limited.items.find({})).length).toBe(100);
        expect(await drain(limited.items.find({}).stream())).toBe(100);
        expect(await drain(limited.items.find({ limit: 120 }).stream())).toBe(120);
        expect(await drain(limited.items.find({}).all("export").stream())).toBe(250);
        expect(
          await drain(limited.items.find({ orderBy: { id: "desc" } }).stream({ batch: 30 })),
        ).toBe(100);

        // The type has no .stream() here: the call states no limit and sets no default.
        const bare = open.items.find({}) as unknown as { stream(): AsyncIterable<unknown> };
        const error = await drain(bare.stream()).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(OkmError);
        expect((error as OkmError).code).toBe("OKM1101");
        expect((error as OkmError).message).toBe("find() needs a limit.");
      } finally {
        await limited.close();
        await open.close();
      }
    });
  },
  60_000,
);
