/**
 * R3-04: `sum`, `avg`, `runningTotal`, and computed totals over a number-mode
 * column refuse a total outside the safe integer range.
 *
 * `max` is the model: the codec of `t.bigint({ as: "number" })` refuses a value
 * past 2^53 with OKM1210. A string-mode column keeps its exact text.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  bigint,
  gt,
  integer,
  lt,
  lte,
  many,
  runningTotal,
  schema,
  table,
  text,
} from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const MAX = Number.MAX_SAFE_INTEGER;
const MIN = Number.MIN_SAFE_INTEGER;

const accounts = table(
  "accounts",
  { id: text().primaryKey() },
  { relations: { ledger: many("ledger") } },
);
const ledger = table("ledger", {
  id: integer().primaryKey(),
  accountId: text().references("accounts"),
  grp: text(),
  amt: bigint({ as: "number" }),
  exact: bigint({ as: "string" }),
  qty: integer(),
});
const app = schema({ tables: [accounts, ledger] });

type Row = readonly [id: number, grp: string, amt: string, qty?: number];

/** Replaces the ledger with `rows`. `amt` and `exact` take the same text. */
async function withLedger(
  rows: readonly Row[],
  run: (db: ReturnType<typeof open>["db"], admin: unknown, schemaName: string) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (admin, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await admin.unsafe(statement);
    await admin.unsafe(`insert into ${schemaName}.accounts values ('acct')`);
    for (const [id, grp, amt, qty] of rows) {
      await admin.unsafe(
        `insert into ${schemaName}.ledger (id, "accountId", grp, amt, exact, qty) values (${String(id)}, 'acct', '${grp}', ${amt}, ${amt}, ${String(qty ?? 0)})`,
      );
    }
    const { db } = open(schemaName);
    try {
      await db.connected;
      await run(db, admin, schemaName);
    } finally {
      await db.close();
    }
  });
}

function open(schemaName: string) {
  return { db: connect(primaryUrl(), { schema: app, max: 1, searchPath: schemaName }) };
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function refused(run: () => Promise<unknown>): Promise<OkmError> {
  const error = await caught(run);
  expect(error).toBeInstanceOf(OkmError);
  expect((error as OkmError).code).toBe("OKM1210");
  expect((error as OkmError).message).toContain("when as is number");
  return error as OkmError;
}

postgresTest(
  gate,
  "sum: a total of exactly MAX_SAFE_INTEGER is allowed",
  async () => {
    await withLedger(
      [
        [1, "a", String(MAX - 5)],
        [2, "a", "5"],
      ],
      async (db) => {
        const [row] = await db.ledger.aggregate({ select: { total: { sum: "amt" } }, limit: 1 });
        expect(row?.total).toBe(MAX);
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "sum: a total one above MAX_SAFE_INTEGER is OKM1210",
  async () => {
    await withLedger(
      [
        [1, "a", String(MAX)],
        [2, "a", "1"],
      ],
      async (db) => {
        await refused(() => db.ledger.aggregate({ select: { total: { sum: "amt" } }, limit: 1 }));
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "sum: a total that no double can hold is OKM1210, not a rounded number",
  async () => {
    await withLedger(
      [
        [1, "a", String(MAX)],
        [2, "a", "2"],
      ],
      async (db) => {
        const error = await refused(() =>
          db.ledger.aggregate({ select: { total: { sum: "amt" } }, limit: 1 }),
        );
        expect(error.message).toContain("9007199254740993");
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "sum: the negative side stops at MIN_SAFE_INTEGER",
  async () => {
    await withLedger(
      [
        [1, "a", String(MIN + 5)],
        [2, "a", "-5"],
        [3, "b", String(MIN)],
        [4, "b", "-1"],
      ],
      async (db) => {
        const ok = await db.ledger.aggregate({
          where: { grp: "a" },
          select: { total: { sum: "amt" } },
          limit: 1,
        });
        expect(ok[0]?.total).toBe(MIN);
        await refused(() =>
          db.ledger.aggregate({ where: { grp: "b" }, select: { total: { sum: "amt" } }, limit: 1 }),
        );
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "sum: a grouped result with one unsafe group is OKM1210, and a where that skips it is not",
  async () => {
    await withLedger(
      [
        [1, "safe", "10"],
        [2, "safe", "20"],
        [3, "big", String(MAX)],
        [4, "big", "1"],
      ],
      async (db) => {
        await refused(() =>
          db.ledger.aggregate({
            groupBy: ["grp"],
            select: { total: { sum: "amt" } },
            orderBy: { grp: "asc" },
            limit: 10,
          }),
        );
        const rows = await db.ledger.aggregate({
          where: { grp: "safe" },
          groupBy: ["grp"],
          select: { total: { sum: "amt" } },
          limit: 10,
        });
        expect(rows).toEqual([{ grp: "safe", total: 30 }]);
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "avg: an average past the safe range is OKM1210, an average that cancels is not",
  async () => {
    const big = String(2n ** 62n);
    await withLedger(
      [
        [1, "up", big],
        [2, "up", big],
        [3, "even", big],
        [4, "even", `-${big}`],
        [5, "small", "7"],
        [6, "small", "8"],
      ],
      async (db) => {
        await refused(() =>
          db.ledger.aggregate({
            where: { grp: "up" },
            select: { mean: { avg: "amt" } },
            limit: 1,
          }),
        );
        const even = await db.ledger.aggregate({
          where: { grp: "even" },
          select: { mean: { avg: "amt" } },
          limit: 1,
        });
        expect(even[0]?.mean).toBe(0);
        const small = await db.ledger.aggregate({
          where: { grp: "small" },
          select: { mean: { avg: "amt" } },
          limit: 1,
        });
        expect(small[0]?.mean).toBe(7.5);
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "sum and avg over a string-mode column keep the exact digits",
  async () => {
    const big = String(2n ** 62n);
    await withLedger(
      [
        [1, "a", big],
        [2, "a", "1"],
      ],
      async (db) => {
        const [row] = await db.ledger.aggregate({
          select: { total: { sum: "exact" }, mean: { avg: "exact" } },
          limit: 1,
        });
        expect(row?.total).toBe(String(2n ** 62n + 1n));
        expect(typeof row?.mean).toBe("string");
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "min, max, count, countDistinct, and having keep their behaviour, and having refuses the unsafe group it keeps",
  async () => {
    await withLedger(
      [
        [1, "a", String(MAX)],
        [2, "a", String(MAX)],
        [3, "b", "4"],
      ],
      async (db) => {
        const [row] = await db.ledger.aggregate({
          select: {
            rows: { count: true },
            kinds: { countDistinct: "amt" },
            low: { min: "amt" },
            high: { max: "amt" },
          },
          limit: 1,
        });
        expect(row).toEqual({ rows: 3, kinds: 2, low: 4, high: MAX });
        const kept = await db.ledger.aggregate({
          groupBy: ["grp"],
          select: { total: { sum: "amt" } },
          having: { total: lt(100) },
          limit: 10,
        });
        expect(kept).toEqual([{ grp: "b", total: 4 }]);
        // The filter runs in SQL on the exact total. The group it keeps is the unsafe one.
        await refused(() =>
          db.ledger.aggregate({
            groupBy: ["grp"],
            select: { total: { sum: "amt" } },
            having: { total: gt(100) },
            limit: 10,
          }),
        );
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "runningTotal: reaching MAX_SAFE_INTEGER is allowed and the next row is OKM1210",
  async () => {
    await withLedger(
      [
        [1, "a", String(MAX - 1)],
        [2, "a", "1"],
        [3, "a", "1"],
      ],
      async (db) => {
        const reads = (limit: number) =>
          db.ledger.find({
            where: { id: lte(limit) },
            select: ["id", runningTotal("amt", { orderBy: { id: "asc" }, as: "soFar" })],
            orderBy: { id: "asc" },
            limit: 10,
          });
        const ok = await reads(2);
        expect(ok.map((row) => row.soFar)).toEqual([MAX - 1, MAX]);
        await refused(() => reads(3));
      },
    );
  },
  60_000,
);

postgresTest(
  gate,
  "computed sum and avg: a total past the safe range is OKM1210",
  async () => {
    const big = String(2n ** 62n);
    await withLedger(
      [
        [1, "a", big],
        [2, "a", big],
      ],
      async (db) => {
        await refused(() =>
          db.accounts.find({ computed: { total: (u) => u.ledger.sum("amt") }, limit: 5 }),
        );
        await refused(() =>
          db.accounts.find({ computed: { mean: (u) => u.ledger.avg("amt") }, limit: 5 }),
        );
        const exact = await db.accounts.find({
          computed: { total: (u) => u.ledger.sum("exact") },
          limit: 5,
        });
        expect(exact[0]?.total).toBe(String(2n ** 63n));
        const safe = await db.accounts.find({
          computed: { total: (u) => u.ledger.sum("qty") },
          limit: 5,
        });
        expect(safe[0]?.total).toBe(0);
      },
    );
  },
  60_000,
);
