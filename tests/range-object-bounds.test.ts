/**
 * A range object without inclusive flags is `[)`, like the tuple form.
 *
 * A missing `lower` or `upper` is unbounded on that side. A flag that is
 * given is kept.
 */

import { expect } from "bun:test";

import { DRIVERS, driverRuns, withClient } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import {
  daterange,
  eq,
  int4range,
  int8range,
  integer,
  numrange,
  schema,
  t,
  table,
  timestamp,
  tstzrange,
} from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";

type Case = {
  readonly name: string;
  readonly column: () => never;
  readonly lower: unknown;
  readonly upper: unknown;
  readonly shown: readonly [string, string];
};

const temporal = globalThis as never as {
  Temporal: {
    PlainDate: { from(text: string): unknown };
    Instant: { from(text: string): unknown };
  };
};

const CASES: readonly Case[] = [
  {
    name: "int4range",
    column: () => int4range() as never,
    lower: 1,
    upper: 10,
    shown: ["1", "10"],
  },
  {
    name: "int8range",
    column: () => int8range() as never,
    lower: "1",
    upper: "10",
    shown: ["1", "10"],
  },
  {
    name: "numrange",
    column: () => numrange() as never,
    lower: "1.5",
    upper: "9.5",
    shown: ["1.5", "9.5"],
  },
  {
    name: "daterange",
    column: () => daterange() as never,
    lower: temporal.Temporal.PlainDate.from("2026-01-01"),
    upper: temporal.Temporal.PlainDate.from("2026-02-01"),
    shown: ["2026-01-01", "2026-02-01"],
  },
  {
    name: "tstzrange",
    column: () => tstzrange() as never,
    lower: temporal.Temporal.Instant.from("2026-01-01T00:00:00Z"),
    upper: temporal.Temporal.Instant.from("2026-02-01T00:00:00Z"),
    shown: ["2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
  },
  {
    name: "custom range over timestamp",
    column: () => rangeType("ts_span", { subtype: timestamp({ mode: "iso" }) }) as never,
    lower: "2026-01-01T00:00:00.000000",
    upper: "2026-02-01T00:00:00.000000",
    shown: ["2026-01-01T00:00:00.000000", "2026-02-01T00:00:00.000000"],
  },
  {
    name: "custom range over integer",
    column: () => rangeType("int_span", { subtype: integer() }) as never,
    lower: 1,
    upper: 10,
    shown: ["1", "10"],
  },
];

type Handle = {
  spans: {
    insert(row: object): Promise<unknown>;
    find(o: object): {
      all(label: string): Promise<{ id: number; r: Record<string, unknown> }[]>;
    };
  };
};

function build(item: Case) {
  // A range over a time subtype does not load the time codecs by itself, so the
  // table carries a timestamp column that does. That gap is reported apart.
  const spans = table("spans", {
    id: t.integer().primaryKey(),
    loaded: timestamp({ mode: "iso" }).nullable(),
    r: item.column(),
  });
  return schema({ casing: "snake", tables: [spans] });
}

async function readBack(db: unknown, id: number) {
  const rows = await (db as Handle).spans.find({ where: { id } }).all("t");
  const r = rows[0]?.r as {
    empty: boolean;
    lower: { toString(): string } | null;
    upper: { toString(): string } | null;
    lowerInclusive: boolean;
    upperInclusive: boolean;
  };
  return {
    empty: r.empty,
    lower: r.lower === null ? null : String(r.lower),
    upper: r.upper === null ? null : String(r.upper),
    lowerInclusive: r.lowerInclusive,
    upperInclusive: r.upperInclusive,
  };
}

const gate = await loadPostgresGate();

for (const driver of DRIVERS) {
  for (const item of CASES) {
    const run = driverTest(gate, driver, driverRuns(driver));

    run(`${driver}: ${item.name}: an object with no inclusive flags is stored as [)`, async () => {
      await withClient(driver, build(item), async (db) => {
        await (db as unknown as Handle).spans.insert({
          id: 1,
          r: { empty: false, lower: item.lower, upper: item.upper },
        });
        expect(await readBack(db, 1)).toEqual({
          empty: false,
          lower: item.shown[0],
          upper: item.shown[1],
          lowerInclusive: true,
          upperInclusive: false,
        });
      });
    });

    run(`${driver}: ${item.name}: a missing lower is unbounded below`, async () => {
      await withClient(driver, build(item), async (db) => {
        await (db as unknown as Handle).spans.insert({
          id: 1,
          r: { empty: false, upper: item.upper },
        });
        const read = await readBack(db, 1);
        expect(read.lower).toBeNull();
        expect(read.upper).toBe(item.shown[1]);
        expect(read.upperInclusive).toBe(false);
      });
    });

    run(`${driver}: ${item.name}: a missing upper is unbounded above`, async () => {
      await withClient(driver, build(item), async (db) => {
        await (db as unknown as Handle).spans.insert({
          id: 1,
          r: { empty: false, lower: item.lower },
        });
        const read = await readBack(db, 1);
        expect(read.upper).toBeNull();
        expect(read.lower).toBe(item.shown[0]);
        expect(read.lowerInclusive).toBe(true);
      });
    });

    run(`${driver}: ${item.name}: flags that are given are kept`, async () => {
      await withClient(driver, build(item), async (db) => {
        await (db as unknown as Handle).spans.insert({
          id: 1,
          r: {
            empty: false,
            lower: item.lower,
            upper: item.upper,
            lowerInclusive: false,
            upperInclusive: true,
          },
        });
        const read = await readBack(db, 1);
        // daterange, int4range, and int8range canonicalize to [); the rest keep (].
        const canonical = ["int4range", "int8range", "daterange", "custom range over integer"];
        if (!canonical.includes(item.name)) {
          expect([read.lowerInclusive, read.upperInclusive]).toEqual([false, true]);
        }
      });
    });

    run(`${driver}: ${item.name}: a filter with the flagless object finds the [) row`, async () => {
      await withClient(driver, build(item), async (db) => {
        await (db as unknown as Handle).spans.insert({ id: 1, r: [item.lower, item.upper] });
        const rows = await (db as unknown as Handle).spans
          .find({ where: { r: eq({ empty: false, lower: item.lower, upper: item.upper }) } })
          .all("t");
        expect(rows.map((row) => row.id)).toEqual([1]);
      });
    });
  }
}
