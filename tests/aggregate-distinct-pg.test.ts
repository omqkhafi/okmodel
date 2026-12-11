/**
 * A distinct count inside `aggregate({ select })`.
 *
 * `{ count: "field", distinct: true }` is `count(distinct column)`. It sits
 * next to `count: true` and the other named aggregates. NULL is not a value.
 */

import { expect } from "bun:test";

import { gt } from "../src/dialects/pg/index.js";
import { caught, onEveryDriver, seed, type Db } from "./sql-options-fixture.js";

onEveryDriver(
  "a distinct count sits next to a plain count, and having names it",
  async (db: Db) => {
    const empty = db.for({ tenantId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c99" });
    expect(
      await empty.sales.aggregate({
        select: {
          customers: { count: "customer", distinct: true },
          n: { count: true },
        },
        limit: 1,
      }),
    ).toEqual([{ customers: 0, n: 0 }]);
    expect(
      await empty.sales.aggregate({
        groupBy: ["region"],
        select: { customers: { count: "customer", distinct: true } },
        limit: 5,
      }),
    ).toEqual([]);

    const { a } = await seed(db);
    const byRegion = await a.sales.aggregate({
      groupBy: ["region"],
      select: {
        customers: { count: "customer", distinct: true },
        present: { count: "customer", distinct: false },
        rows: { count: true },
        revenue: { sum: "amount" },
      },
      orderBy: { customers: "desc" },
      limit: 10,
    });
    expect(byRegion).toEqual([
      { region: "north", customers: 2, present: 3, rows: 4, revenue: 35 },
      { region: "south", customers: 1, present: 2, rows: 2, revenue: 7 },
      { region: "east", customers: 0, present: 0, rows: 1, revenue: null },
    ]);

    const kept = await a.sales.aggregate({
      groupBy: ["region"],
      select: { customers: { count: "customer", distinct: true } },
      having: { customers: gt(1) },
      limit: 5,
    });
    expect(kept).toEqual([{ region: "north", customers: 2 }]);

    const sql = await a.sales
      .aggregate({
        select: { customers: { count: "customer", distinct: true } },
        limit: 1,
      })
      .sql();
    expect(sql.text).toContain('count(distinct t."customer")::text');

    // Same name, different distinct flag: the cached plan must not reuse the first count.
    const different = await a.sales.aggregate({
      select: { customers: { count: "customer", distinct: true } },
      limit: 1,
    });
    const same = await a.sales.aggregate({
      select: { customers: { count: "customer", distinct: false } },
      limit: 1,
    });
    expect(different).toEqual([{ customers: 3 }]);
    expect(same).toEqual([{ customers: 5 }]);
  },
);

onEveryDriver("distinct on the wrong aggregate is refused", async (db: Db) => {
  const { a } = await seed(db);
  const run = (select: unknown): ReturnType<typeof caught> =>
    caught(a.sales.aggregate({ select: select as never, limit: 1 }));
  const form = 'count: "field", distinct: true';

  for (const select of [
    { revenue: { sum: "amount", distinct: true } },
    { mean: { avg: "amount", distinct: true } },
    { low: { min: "amount", distinct: true } },
    { high: { max: "amount", distinct: true } },
    { n: { count: true, distinct: true } },
    { n: { count: true, distinct: false } },
  ]) {
    const error = await run(select);
    expect(error.code).toBe("OKM1120");
    expect(error.message).toContain("does not take distinct");
    expect(error.fix.summary).toContain(form);
  }

  const listed = await run({ customers: { count: "customer", distinct: ["customer"] } });
  expect(listed.code).toBe("OKM1120");
  expect(listed.message).toContain("does not take a field list for distinct");
  expect(listed.fix.summary).toContain(form);

  const countList = await run({ customers: { count: ["customer"], distinct: true } });
  expect(countList.code).toBe("OKM1120");
  expect(countList.message).toContain("does not take a field list for count");
  expect(countList.fix.summary).toContain(form);

  const word = await run({ customers: { count: "customer", distinct: "customer" } });
  expect(word.code).toBe("OKM1120");
  expect(word.message).toContain("does not accept");
  expect(word.fix.summary).toContain("true or false");

  const plain = await a.sales.aggregate({
    where: { region: "north" },
    select: { present: { count: "customer", distinct: false } },
    limit: 1,
  });
  expect(plain).toEqual([{ present: 3 }]);
});
