/**
 * The removed aggregate list form, and `count({ distinct })` on real Postgres.
 *
 * A distinct count inside `aggregate({ select })` has no form. `count` takes
 * `distinct: true` or a list of fields.
 */

import { expect } from "bun:test";

import { caught, onEveryDriver, seed, type Db } from "./sql-options-fixture.js";

onEveryDriver(
  "count({ distinct }) counts different values, and the old aggregate form is refused",
  async (db: Db) => {
    const { a } = await seed(db);
    expect(await a.sales.count({ distinct: ["customer"] })).toBe(3);
    expect(await a.sales.count({ distinct: ["customer", "region"] })).toBeGreaterThan(0);

    const listed = await caught(
      a.sales.aggregate({ countDistinct: ["customer"], limit: 1 } as never),
    );
    expect(listed.code).toBe("OKM1120");
    expect(listed.message).toContain("does not take countDistinct");
    expect(listed.fix.summary).toContain("no form");

    const summed = await caught(a.sales.aggregate({ sum: ["amount"], limit: 1 } as never));
    expect(summed.code).toBe("OKM1120");
    expect(summed.fix.summary).toContain('select: { name: { sum: "field" } }');

    const named = await a.sales.aggregate({
      where: { region: "north" },
      groupBy: ["region"],
      select: { revenue: { sum: "amount" }, n: { count: true } },
      having: { n: 4 },
      limit: 1,
    });
    expect(named).toEqual([{ region: "north", revenue: 35, n: 4 }]);
  },
);
