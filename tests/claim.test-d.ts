/**
 * Atomic operators stay on the column they fit, and a claim is `wait: Wait.skip`.
 */

import { Lock, Wait } from "../src/runtime/pg/lock.js";
import { expectTypeOf } from "expect-type";

import { t, inc, schema, table, type NumericText } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const jobs = table("jobs", {
  id: t.text(),
  title: t.text(),
  status: t.text(),
  qty: t.integer(),
  left: t.integer().nullable(),
  whole: t.bigint({ as: "bigint" }),
  exact: t.numeric(12, 2, { as: "number" }),
  digits: t.numeric(),
  note: t.text().nullable(),
});

const app = schema({ casing: "snake", tables: [jobs] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  await db.jobs.update({ where: { id: "a" }, set: { qty: inc(1), left: inc(1) } });
  await db.jobs.update({ where: { id: "a" }, set: { left: null, whole: inc(1n) } });
  await db.jobs.update({ where: { id: "a" }, set: { exact: inc(1) } });
  await db.jobs.update({
    where: { status: "pending" },
    set: { title: "running" },
    limit: 10,
    wait: Wait.skip,
  });
  const counted = db.jobs.update({
    where: { status: "pending" },
    set: { title: "running" },
    limit: 1,
    wait: Wait.skip,
  });
  expectTypeOf(counted).resolves.toEqualTypeOf<{ readonly count: number }>();
  const rows = db.jobs.update(
    { where: { status: "pending" }, set: { title: "running" }, limit: 1, wait: Wait.skip },
    { returning: true },
  );
  expectTypeOf(rows).resolves.toEqualTypeOf<
    readonly {
      readonly id: string;
      readonly title: string;
      readonly status: string;
      readonly qty: number;
      readonly left: number | null;
      readonly whole: bigint;
      readonly exact: number;
      readonly digits: NumericText;
      readonly note: string | null;
    }[]
  >();

  // @ts-expect-error text does not take inc
  await db.jobs.update({ where: { id: "a" }, set: { title: inc(1) } });
  // @ts-expect-error a nullable text column does not take inc
  await db.jobs.update({ where: { id: "a" }, set: { note: inc(1) } });
  // @ts-expect-error numeric stored as a string is not a number here
  await db.jobs.update({ where: { id: "a" }, set: { digits: inc(1) } });
  // @ts-expect-error inc takes a number, not null
  await db.jobs.update({ where: { id: "a" }, set: { left: inc(null) } });
  await db.jobs.update({
    where: { id: "a" },
    set: { title: "running" },
    limit: 1,
    wait: Wait.skip,
  });

  await db.tx(async (tx) => {
    await tx.jobs.find({ limit: 1, lock: Lock.update, wait: Wait.skip });
    await tx.jobs.find({ limit: 1, wait: Wait.skip });
  });

  expectTypeOf(inc(1)).toMatchTypeOf<{ readonly value: number }>();
}

void shapes;
