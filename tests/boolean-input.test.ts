/**
 * A boolean column takes only JS `true` and `false`.
 *
 * Any other value is refused with OKM1210 naming the field, on insert, on
 * update, and in a filter. `null` on a nullable column still writes NULL, and
 * `where: { col: null }` is still IS NULL.
 */

import { expect } from "bun:test";

import { DRIVERS, driverRuns, withClient } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { OkmError } from "../src/contracts/error.js";
import { boolean, integer, schema, table } from "../src/dialects/pg/index.js";

const flags = table("flags", {
  id: integer().primaryKey(),
  flag: boolean().nullable(),
});
const app = schema({ casing: "snake", tables: [flags] });

type Flags = {
  flags: {
    insert(row: object): Promise<{ flag: boolean | null }>;
    update(options: object): Promise<unknown>;
    find(options: object): { all(label: string): Promise<{ id: number; flag: boolean | null }[]> };
  };
};

const REFUSED = ["false", "no", "true", "0", 0, 1, "", "yes"] as const;

async function failure(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected an OkmError");
}

function refused(error: OkmError): void {
  expect(error.code).toBe("OKM1210");
  expect(error.message).toContain("flags.flag");
}

const gate = await loadPostgresGate();

for (const driver of DRIVERS) {
  const run = driverTest(gate, driver, driverRuns(driver));

  for (const input of REFUSED) {
    const shown = JSON.stringify(input);

    run(
      `${driver}: insert of ${shown} on a boolean column is refused with OKM1210 naming flags.flag`,
      async () => {
        await withClient(driver, app, async (db) => {
          const h = db as unknown as Flags;
          refused(await failure(() => h.flags.insert({ id: 1, flag: input })));
          expect(await h.flags.find({}).all("t")).toEqual([]);
        });
      },
    );

    run(
      `${driver}: update to ${shown} on a boolean column is refused with OKM1210 naming flags.flag`,
      async () => {
        await withClient(driver, app, async (db) => {
          const h = db as unknown as Flags;
          await h.flags.insert({ id: 1, flag: true });
          refused(await failure(() => h.flags.update({ where: { id: 1 }, set: { flag: input } })));
          expect((await h.flags.find({}).all("t"))[0]?.flag).toBe(true);
        });
      },
    );

    run(
      `${driver}: a filter on ${shown} on a boolean column is refused with OKM1210 naming flags.flag`,
      async () => {
        await withClient(driver, app, async (db) => {
          const h = db as unknown as Flags;
          await h.flags.insert({ id: 1, flag: true });
          refused(await failure(() => h.flags.find({ where: { flag: input } }).all("t")));
        });
      },
    );
  }

  run(`${driver}: insert, update, and filter take true and false`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Flags;
      expect((await h.flags.insert({ id: 1, flag: true })).flag).toBe(true);
      expect((await h.flags.insert({ id: 2, flag: false })).flag).toBe(false);
      await h.flags.update({ where: { id: 1 }, set: { flag: false } });
      const off = await h.flags.find({ where: { flag: false }, orderBy: { id: "asc" } }).all("t");
      expect(off.map((row) => row.id)).toEqual([1, 2]);
      const on = await h.flags.find({ where: { flag: true } }).all("t");
      expect(on).toEqual([]);
    });
  });

  run(`${driver}: null on a nullable boolean column inserts NULL`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Flags;
      expect((await h.flags.insert({ id: 1, flag: null })).flag).toBeNull();
    });
  });

  run(`${driver}: update to null on a nullable boolean column sets NULL`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Flags;
      await h.flags.insert({ id: 1, flag: true });
      await h.flags.update({ where: { id: 1 }, set: { flag: null } });
      expect((await h.flags.find({}).all("t"))[0]?.flag).toBeNull();
    });
  });

  run(`${driver}: where on null on a boolean column is IS NULL`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Flags;
      await h.flags.insert({ id: 1, flag: true });
      await h.flags.insert({ id: 2, flag: null });
      const rows = await h.flags.find({ where: { flag: null } }).all("t");
      expect(rows.map((row) => row.id)).toEqual([2]);
    });
  });
}
