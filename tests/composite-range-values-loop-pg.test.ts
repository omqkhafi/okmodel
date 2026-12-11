/**
 * The closed loop for `composite()` and `rangeType()`, with rows, through the real CLI.
 *
 * Version 1 is a table without the type and holds rows. Version 2 uses it. The loop is `generate`,
 * `apply`, `check`, `migrate verify`, `pull`, and `check` on the pulled project. The pulled project
 * must write the new form and its import, and check clean.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

const COMPOSITE_V1 = `import { schema, table, t } from "okmodel/pg";

const people = table("people", { id: t.integer().primaryKey(), name: t.text() });

export default schema({ tables: [people] });
`;

/** One composite on two tables, a nested composite, and a composite array column. */
const COMPOSITE_V2 = `import { schema, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";

const address = composite("address", { street: t.text(), city: t.text() });
const geo = composite("geo", { lat: t.integer(), lng: t.integer() });
const place = composite("place", { label: t.text(), geo });

const people = table("people", {
  id: t.integer().primaryKey(),
  name: t.text(),
  home: address.nullable(),
  homes: address.array().nullable(),
});

const offices = table("offices", {
  id: t.integer().primaryKey(),
  site: address.nullable(),
  spot: place.nullable(),
});

export default schema({ tables: [people, offices] });
`;

const RANGE_V1 = `import { schema, table, t } from "okmodel/pg";

const bookings = table("bookings", { id: t.integer().primaryKey(), room: t.integer() });

export default schema({ tables: [bookings] });
`;

/** A range in an exclusion constraint, and a multirange column over another range type. */
const RANGE_V2 = `import { schema, table, t } from "okmodel/pg";
import { rangeType } from "okmodel/pg/range";

const bookingWindow = rangeType("booking_window", { subtype: t.timestamptz() });
const seatSpan = rangeType("seat_span", { subtype: t.integer() });

const bookings = table(
  "bookings",
  {
    id: t.integer().primaryKey(),
    room: t.integer(),
    window: bookingWindow.nullable(),
    spans: seatSpan.multi().nullable(),
  },
  {
    exclusions: (columns) => ({
      clash: { on: [[columns.window, "overlaps"]] },
    }),
  },
);

export default schema({ tables: [bookings] });
`;

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "composite(): v1 without it, v2 uses it on two tables, nested and as an array, the loop closes and pull writes composite() with its import",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(COMPOSITE_V1, database.url, {
        evolve: {
          seed: [`insert into people (id, name) select g, 'p' || g from generate_series(1, 20) g`],
          next: COMPOSITE_V2,
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.values(outcome.pulled).join("\n");
      expect(pulled).toContain('composite("address"');
      expect(pulled).toContain('composite("geo"');
      expect(pulled).toContain('composite("place"');
      expect(pulled).toContain('import { composite } from "okmodel/pg/composite";');
      expect(pulled).not.toContain("t.composite(");
      expect(await scalar(database.url, `select count(*) from people`)).toBe("20");
      expect(
        await scalar(
          database.url,
          `select count(*) from pg_type where typname in ('address', 'geo', 'place') and typtype = 'c'`,
        ),
      ).toBe("3");
    } finally {
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "rangeType(): v1 without it, v2 uses it in an exclusion and as a multirange, the loop closes and pull writes rangeType() with its import",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(RANGE_V1, database.url, {
        evolve: {
          seed: [`insert into bookings (id, room) select g, g % 3 from generate_series(1, 20) g`],
          next: RANGE_V2,
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.values(outcome.pulled).join("\n");
      expect(pulled).toContain('rangeType("booking_window"');
      expect(pulled).toContain('rangeType("seat_span"');
      expect(pulled).toContain(".multi()");
      expect(pulled).toContain('import { rangeType } from "okmodel/pg/range";');
      expect(pulled).not.toContain("t.range(");
      expect(await scalar(database.url, `select count(*) from bookings`)).toBe("20");
      expect(
        await scalar(
          database.url,
          `select count(*) from pg_constraint where conname like '%clash%' and contype = 'x'`,
        ),
      ).toBe("1");
    } finally {
      await database.close();
    }
  },
  60_000,
);
