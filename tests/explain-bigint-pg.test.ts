/**
 * `explain()` runs for the filters `find` runs.
 *
 * A `bigint()` column takes a decimal string, and a JS number or bigint is also
 * accepted. `sql()` hands the planner's parameter on as it was given, so `find`
 * binds it through the driver. `explain()` refused it as not text (OKM1602). It now
 * sends the decimal text the driver does. One check per driver.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { OkmError } from "../src/contracts/error.js";
import { bigint, explain, gt, id, schema, table, text } from "../src/dialects/pg/index.js";

const items = table("items", {
  id: id(),
  qty: bigint(),
  exact: bigint({ as: "number" }),
  wide: bigint({ as: "bigint" }),
  label: text(),
});
const app = schema({ casing: "snake", tables: [items] });

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

for (const driver of DRIVERS) {
  describe(`${driver} explain on a bigint column`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof app> | undefined;
    const client = (): Opened<typeof app>["db"] => {
      if (opened === undefined) throw new Error("client is not open");
      return opened.db;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, app);
      await opened.db.items.insert({ qty: "5", exact: 5, wide: 5n, label: "a" });
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    // A string column is typed as a string. A number or bigint is the call the brief names, so the
    // value is passed through `as never`, the way a JavaScript caller would.
    const cases: readonly (readonly [string, string, unknown])[] = [
      ["string column, string", "qty", "5"],
      ["string column, number", "qty", 5],
      ["string column, bigint", "qty", 5n],
      ["number column, number", "exact", 5],
      ["bigint column, bigint", "wide", 5n],
      ["bigint column, gt(bigint)", "wide", gt(4n)],
      ["number column, gt(number)", "exact", gt(4)],
    ];
    for (const [name, field, value] of cases) {
      run(`${name}: find returns the row and explain returns a plan`, async () => {
        const query = client().items.find({ where: { [field]: value } as never, limit: 5 });
        expect(await query).toHaveLength(1);
        const result = await explain(client().items, query);
        expect(result.plan?.length ?? 0).toBeGreaterThan(0);
        expect(result.params[0]).toBe(typeof value === "object" ? "4" : "5");
      });
    }

    run("a value that is not an integer is refused the same way by find and explain", async () => {
      const query = client().items.find({ where: { qty: 5.5 } as never, limit: 5 });
      const found = await query.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(found).toBeInstanceOf(OkmError);
      const explained = await explain(client().items, query).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(explained).toBeInstanceOf(OkmError);
      expect((explained as OkmError).code).toBe((found as OkmError).code);
    });
  });
}
