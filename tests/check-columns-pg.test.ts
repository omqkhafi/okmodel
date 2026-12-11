/**
 * A failed check names its columns, and a failed domain check names its table.
 *
 * PostgreSQL reports a check with its table and constraint but no column. A check
 * written with column handles has its columns in the schema, so `columns` and
 * `fields()` name them, keyed by SQL column name like a unique key. A check
 * written as plain text declares none. A domain check is reported with no table
 * and no column: the error gets the table of the call, and `columns` stays empty
 * because the same domain can type several columns.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  okmError,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { t, schema, sql as sqlText, table } from "../src/dialects/pg/index.js";

const items = table(
  "items",
  {
    id: t.id(),
    price: t.integer(),
    qtyLimit: t.integer(),
    note: t.text().nullable(),
    slug: t.domain("slug_text", t.text(), sqlText`VALUE ~ '^[a-z]+$'`).nullable(),
  },
  {
    checks: {
      price_positive: (columns) => sqlText`${columns.price} > 0`,
      qty_within_price: (columns) => sqlText`${columns.qtyLimit} <= ${columns.price}`,
      note_short: () => sqlText`length(note) < 10`,
    },
  },
);
const app = schema({ casing: "snake", tables: [items] });

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const OK = { price: 5, qtyLimit: 1 };

for (const driver of DRIVERS) {
  describe(`${driver} check violations`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof app> | undefined;
    const client = (): Opened<typeof app>["db"] => {
      if (opened === undefined) throw new Error("client is not open");
      return opened.db;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, app);
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    run("a check on one column names it", async () => {
      const error = await okmError(() => client().items.insert({ ...OK, price: -1 }));
      expect(error.kind).toBe("check");
      expect(error.table).toBe("items");
      expect(error.constraint).toBe("items_price_positive_check");
      expect(error.columns).toEqual(["price"]);
      expect(error.fields()).toEqual({ price: "price_positive" });
      expect(error.message).toBe("Check violation on items (price_positive)");
    });

    run("a check on two columns names both, in SQL column names", async () => {
      const error = await okmError(() => client().items.insert({ ...OK, qtyLimit: 9 }));
      expect(error.columns).toEqual(["qty_limit", "price"]);
      expect(error.fields()).toEqual({
        qty_limit: "qty_within_price",
        price: "qty_within_price",
      });
    });

    run("a check written without handles declares no column", async () => {
      const error = await okmError(() =>
        client().items.insert({ ...OK, note: "far too long a note" }),
      );
      expect(error.constraint).toBe("items_note_short_check");
      expect(error.columns).toEqual([]);
      expect(error.fields()).toEqual({});
    });

    run("a domain check names the table of the call and no column", async () => {
      const error = await okmError(() => client().items.insert({ ...OK, slug: "NOT-A-SLUG" }));
      expect(error.kind).toBe("check");
      expect(error.constraint).toBe("slug_text_check");
      expect(error.table).toBe("items");
      expect(error.columns).toEqual([]);
      expect(error.fields()).toEqual({});
      expect(error.message).toBe("Check violation");
    });

    run("the same values pass when the checks hold", async () => {
      await client().items.insert({ ...OK, slug: "fine" });
    });
  });
}
