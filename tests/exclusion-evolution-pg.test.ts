/**
 * An exclusion constraint added to a table that already has rows.
 *
 * Each case is the evolution closed loop from `closed-loop.ts`: v1 applied
 * with rows in it, v2 adds the exclusion, then `generate`, `migrate apply`,
 * `check`, `migrate verify`, `pull`, and `check` on the pulled project.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const ROOMS_V1 = `import { schema, table, t } from "okmodel/pg";

const rooms = table("rooms", { id: t.identity(), during: t.tstzrange() });

export default schema({ tables: [rooms] });
`;

const ROOMS_V2 = `import { schema, table, t } from "okmodel/pg";

const rooms = table(
  "rooms",
  { id: t.identity(), during: t.tstzrange() },
  { exclusions: (c) => ({ noov: { on: [[c.during, "overlaps"]] } }) },
);

export default schema({ tables: [rooms] });
`;

const BOOKINGS_V1 = `import { schema, table, t } from "okmodel/pg";

const bookings = table("bookings", {
  id: t.identity(),
  roomId: t.integer(),
  during: t.tstzrange(),
  cancelled: t.boolean().default(false),
});

export default schema({ tables: [bookings] });
`;

/** The exclusion on `bookings` with the given `where`, as schema source. */
function bookingsV2(where: string): string {
  const names = where.includes("sql`")
    ? "gt, not, schema, sql, table, t"
    : "gt, not, schema, table, t";
  return `import { ${names} } from "okmodel/pg";

const bookings = table(
  "bookings",
  {
    id: t.identity(),
    roomId: t.integer(),
    during: t.tstzrange(),
    cancelled: t.boolean().default(false),
  },
  {
    exclusions: (c) => ({
      one: { on: [[c.roomId, "eq"], [c.during, "overlaps"]], where: ${where} },
    }),
  },
);

export default schema({ tables: [bookings] });
`;
}

async function hasBtreeGist(url: string): Promise<boolean> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe(`select 1 from pg_extension where extname = 'btree_gist'`);
    return rows.length > 0;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function constraintNames(url: string, table: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ conname: string }[]>(
      `select conname from pg_constraint where conrelid = '${table}'::regclass and contype = 'x'`,
    );
    return rows.map((row) => row.conname);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "an exclusion added to a table with rows that do not overlap applies and closes the loop",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(ROOMS_V1, database.url, {
        evolve: {
          next: ROOMS_V2,
          seed: [
            `insert into rooms (during) values (tstzrange('2030-01-01', '2030-01-02')), (tstzrange('2030-02-01', '2030-02-02'))`,
          ],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await constraintNames(database.url, "rooms")).toEqual(["rooms_noov_excl"]);
    } finally {
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "an exclusion added to a table with overlapping rows stops with OKM1922 and changes nothing",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, ROOMS_V1, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, [
          `insert into rooms (during) values (tstzrange('2030-01-01', '2030-01-10')), (tstzrange('2030-01-05', '2030-01-12'))`,
        ]);
        project.write(ROOMS_V2);
        expect((await project.run("generate")).status).toBe(0);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).not.toBe(0);
        expect(applied.out).toContain("OKM1922");
        expect(applied.out).toContain("Nothing was changed");
      });
      expect(await constraintNames(database.url, "rooms")).toEqual([]);
      const sql = openPostgres(database.url);
      try {
        const [row] = await sql.unsafe<{ count: string }[]>(`select count(*)::text from rooms`);
        expect(row?.count).toBe("2");
        const [history] = await sql.unsafe<{ count: string }[]>(
          `select count(*)::text from okm_history`,
        );
        expect(history?.count).toBe("1");
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  180_000,
);

/** Two disjoint rows: the rows an exclusion with a predicate has to accept. */
const BOOKINGS_ROWS = [
  `insert into bookings ("roomId", during) values (1, tstzrange('2030-01-01', '2030-01-02')), (2, tstzrange('2030-02-01', '2030-02-02'))`,
];

/** Rows that overlap only when the predicate is ignored: the cancelled one is left out. */
const BOOKINGS_CANCELLED_OVERLAP = [
  `insert into bookings ("roomId", during, cancelled) values (1, tstzrange('2030-01-01', '2030-01-10'), false), (1, tstzrange('2030-01-05', '2030-01-12'), true)`,
];

async function evolvesBookings(where: string, seed: readonly string[]): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(BOOKINGS_V1, database.url, {
      evolve: { next: bookingsV2(where), seed },
    });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    expect(await constraintNames(database.url, "bookings")).toEqual(["bookings_one_excl"]);
    expect(await hasBtreeGist(database.url)).toBe(true);
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "an exclusion with a where on one column is added to a table with rows and the loop closes",
  () => evolvesBookings(`{ cancelled: false }`, BOOKINGS_ROWS),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a where on one column leaves out a row the predicate excludes",
  () => evolvesBookings(`{ cancelled: false }`, BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a where on several columns is added to a table with rows and the loop closes",
  () => evolvesBookings(`{ cancelled: false, roomId: gt(0) }`, BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a not() operand in the where is added to a table with rows and the loop closes",
  () => evolvesBookings(`{ cancelled: not(true) }`, BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a text where that uses or is added to a table with rows and the loop closes",
  () => evolvesBookings('sql`"cancelled" = false or "roomId" > 100`', BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a text where that uses not is added to a table with rows and the loop closes",
  () => evolvesBookings('sql`not ("cancelled")`', BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a text where that names columns without quotes is added to a table with rows and the loop closes",
  () => evolvesBookings('sql`cancelled = false and "roomId" > 0`', BOOKINGS_CANCELLED_OVERLAP),
  180_000,
);

postgresTest(
  gate,
  "an exclusion with a where still stops with OKM1922 when two rows that pass the predicate overlap",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, BOOKINGS_V1, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, [
          `insert into bookings ("roomId", during) values (1, tstzrange('2030-01-01', '2030-01-10')), (1, tstzrange('2030-01-05', '2030-01-12'))`,
        ]);
        project.write(bookingsV2(`{ cancelled: false }`));
        expect((await project.run("generate")).status).toBe(0);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).not.toBe(0);
        expect(applied.out).toContain("OKM1922");
      });
      expect(await constraintNames(database.url, "bookings")).toEqual([]);
      // The extension is created by the same migration, so it rolls back with it.
      expect(await hasBtreeGist(database.url)).toBe(false);
    } finally {
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "okm push of an exclusion with a where on an empty database creates the constraint",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, bookingsV2(`{ cancelled: false }`), async (project) => {
        const pushed = await project.run("push");
        expect(pushed.status).toBe(0);
        const again = await project.run("push");
        expect(again.out).toContain("no changes");
      });
      expect(await constraintNames(database.url, "bookings")).toEqual(["bookings_one_excl"]);
    } finally {
      await database.close();
    }
  },
  180_000,
);

const SPANS_V1 = `import { schema, table, t } from "okmodel/pg";

const spans = table("spans", {
  id: t.identity(),
  resourceId: t.integer(),
  startsAt: t.timestamptz(),
  endsAt: t.timestamptz(),
});

export default schema({ tables: [spans] });
`;

const SPANS_V2 = `import { schema, table, t } from "okmodel/pg";
import { range } from "okmodel/expr";

const spans = table(
  "spans",
  {
    id: t.identity(),
    resourceId: t.integer(),
    startsAt: t.timestamptz(),
    endsAt: t.timestamptz(),
  },
  {
    exclusions: (columns) => ({
      one: {
        on: [
          [columns.resourceId, "eq"],
          [range(columns.startsAt, columns.endsAt), "overlaps"],
        ],
      },
    }),
  },
);

export default schema({ tables: [spans] });
`;

postgresTest(
  gate,
  "an exclusion on a range() of two columns is added to a table with rows and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(SPANS_V1, database.url, {
        evolve: {
          next: SPANS_V2,
          seed: [
            `insert into spans ("resourceId", "startsAt", "endsAt") values (1, '2030-01-01', '2030-01-02'), (1, '2030-02-01', '2030-02-02')`,
          ],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await constraintNames(database.url, "spans")).toEqual(["spans_one_excl"]);
    } finally {
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "an exclusion on a range() of two columns stops with OKM1922 when two rows overlap",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, SPANS_V1, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, [
          `insert into spans ("resourceId", "startsAt", "endsAt") values (1, '2030-01-01', '2030-01-10'), (1, '2030-01-05', '2030-01-12')`,
        ]);
        project.write(SPANS_V2);
        expect((await project.run("generate")).status).toBe(0);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).not.toBe(0);
        expect(applied.out).toContain("OKM1922");
      });
      expect(await constraintNames(database.url, "spans")).toEqual([]);
    } finally {
      await database.close();
    }
  },
  180_000,
);
