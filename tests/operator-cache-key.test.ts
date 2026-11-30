/**
 * The second operator on the same query shape returns its own rows.
 *
 * The plan cache keys a call by the marks the planner writes. An operator
 * whose SQL depends on its operand has to put that operand in the key, or the
 * second call reuses the first call's statement. Every family in
 * `operator-variants.ts` runs on one client, in order and reversed, for a read,
 * an `update` and a `delete`, on each driver. The expected rows are plain
 * JavaScript over the seed.
 */

import { expect, test } from "bun:test";

import { DRIVERS, driverRuns, withClient } from "../packages/harness/src/client-matrix.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  EXEMPT,
  FAMILIES,
  SEEDS,
  app,
  expectedIds,
  insertOf,
  noteRows,
  operatorFiles,
  type Family,
  type Variant,
} from "./operator-variants.js";

const gate = await loadPostgresGate();

test("every operator helper is covered by a family or exempt with a reason", () => {
  const covered = new Set(FAMILIES.flatMap((family) => family.covers));
  const missing = operatorFiles().filter(
    (name) => !covered.has(name) && EXEMPT[name] === undefined,
  );
  expect(missing).toEqual([]);
  const stale = Object.keys(EXEMPT).filter((name) => !operatorFiles().includes(name));
  expect(stale).toEqual([]);
});

test("every family has two operators that return different rows", () => {
  for (const family of FAMILIES) {
    const rows = new Set(family.variants.map((variant) => expectedIds(variant).join(",")));
    expect(rows.size, family.family).toBeGreaterThan(1);
  }
});

for (const driver of DRIVERS) {
  for (const family of FAMILIES) {
    const title = `${driver} ${family.family}: ${String(family.variants.length)} operators in order and reversed on one client, for find, update and delete`;
    const run = (): Promise<void> => runFamily(driver, family);
    if (driver === "PGlite") test(title, run, 120_000);
    else if (!driverRuns(driver)) test.skip(title, run);
    else postgresTest(gate, title, run, 120_000);
  }
}

async function runFamily(driver: (typeof DRIVERS)[number], family: Family): Promise<void> {
  const orders: readonly (readonly Variant[])[] = [family.variants, [...family.variants].reverse()];
  await withClient(driver, app, async (db) => {
    await db.things.insert(SEEDS.map(insertOf) as never);
    await db.notes.insert(noteRows() as never);
    const ids = async (where: unknown): Promise<readonly number[]> =>
      (await db.things.find({ where: where as never, select: ["id"] }).all("test"))
        .map((row) => row.id)
        .sort((a, b) => a - b);
    for (const order of orders) {
      for (const variant of order) {
        expect(await ids(variant.where), `find ${variant.title}`).toEqual(expectedIds(variant));
      }
    }
    for (const order of orders) {
      for (const variant of order) {
        const expected = expectedIds(variant);
        const written = await db.things.update({
          where: variant.where as never,
          set: { flag: true },
        });
        expect(written, `update ${variant.title}`).toEqual({ count: expected.length });
        expect(await ids({ flag: true }), `update ${variant.title} flagged`).toEqual(expected);
        await db.things.update({ where: { flag: true }, set: { flag: false } });
      }
    }
    for (const order of orders) {
      for (const variant of order) {
        const expected = expectedIds(variant);
        const removed = await db.things.delete({ where: variant.where as never });
        expect(removed, `delete ${variant.title}`).toEqual({ count: expected.length });
        const left = SEEDS.filter((row) => !expected.includes(row.id)).map((row) => row.id);
        expect(await all(), `delete ${variant.title} left`).toEqual(left);
        await db.things.insert(
          SEEDS.filter((row) => expected.includes(row.id)).map(insertOf) as never,
        );
        const lost = noteRows().filter((note) => expected.includes(note.thingId as number));
        if (lost.length > 0) await db.notes.insert(lost as never);
      }
    }
    async function all(): Promise<readonly number[]> {
      return (await db.things.find({ select: ["id"] }).all("test"))
        .map((row) => row.id)
        .sort((a, b) => a - b);
    }
  });
}
