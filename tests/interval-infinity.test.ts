/**
 * `infinity` and `-infinity` on interval columns (PostgreSQL 17 and later).
 *
 * `iso` returns the text, as it does for every interval. An interval has no
 * `Date`, so `date` mode is `iso`. `temporal` has no duration for it, so a read
 * or a write raises OKM1210 naming the column and the mode. Below 17 the server
 * has no interval infinity and the tests are skipped.
 */

import { expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  okmError,
  withClient,
} from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import {
  fragment,
  gt,
  integer,
  interval,
  lt,
  raw,
  schema,
  table,
} from "../src/dialects/pg/index.js";

const gate = await loadPostgresGate();
// PGlite is a Postgres 17 build. The other drivers follow the major the topology runs.
const SERVER_MAJOR = await topologyMajor();

async function topologyMajor(): Promise<number> {
  if (!gate.run) return 0;
  const sql = openPostgres();
  try {
    const rows = await sql.unsafe("show server_version_num");
    return Math.floor(Number(rows[0]?.server_version_num) / 10_000);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

class Inserted {
  id = 0;
}

type Handle = {
  insert(row: object): Promise<{ d: unknown }>;
  find(options: object): { all(label: string): Promise<{ id: number; d: unknown }[]> };
};

function build(mode: "iso" | "date" | "temporal", nullable: boolean) {
  const column = interval({ mode } as never) as unknown as { nullable(): unknown };
  const events = table("events", {
    id: integer().primaryKey(),
    d: (nullable ? column.nullable() : column) as never,
  });
  return schema({ casing: "snake", tables: [events] });
}

const events = (db: unknown): Handle => (db as { events: Handle }).events;

const seed = (db: unknown, word: string) =>
  raw(
    (db as { events: object }).events,
    Inserted,
    "write",
    fragment`insert into events (id, d) values (1, ${word}) returning id`,
  );

for (const driver of DRIVERS) {
  const needsServer = driver !== "PGlite" && gate.run && SERVER_MAJOR < 17;
  const run = needsServer
    ? (name: string) => {
        test.skip(`${name} (skipped: PostgreSQL ${String(SERVER_MAJOR)} has no interval infinity, it starts at 17)`, () => {});
      }
    : driverTest(gate, driver, driverRuns(driver));

  for (const nullable of [true, false]) {
    for (const word of ["infinity", "-infinity"]) {
      run(
        `${driver}: iso interval ${nullable ? "nullable" : "NOT NULL"}: insert returns "${word}" and a later read returns "${word}"`,
        async () => {
          await withClient(driver, build("iso", nullable), async (db) => {
            const inserted = await events(db).insert({ id: 1, d: word });
            expect(inserted.d).toBe(word);
            const rows = await events(db)
              .find({ where: { id: 1 } })
              .all("t");
            expect(rows[0]?.d).toBe(word);
          });
        },
      );
    }
  }

  run(`${driver}: date interval: an interval has no Date, so infinity reads as text`, async () => {
    await withClient(driver, build("date", false), async (db) => {
      await seed(db, "-infinity");
      const rows = await events(db)
        .find({ where: { id: 1 } })
        .all("t");
      expect(rows[0]?.d).toBe("-infinity");
    });
  });

  run(`${driver}: iso interval: gt and lt against infinity and -infinity rows`, async () => {
    await withClient(driver, build("iso", false), async (db) => {
      const handle = events(db) as Handle & { insert(rows: object[]): Promise<unknown> };
      await handle.insert([
        { id: 1, d: "-infinity" },
        { id: 2, d: "infinity" },
        { id: 3, d: "1 day" },
      ] as never);
      const ids = async (where: object) =>
        (await handle.find({ where, orderBy: { id: "asc" } }).all("t")).map((r) => r.id);
      expect(await ids({ d: gt("1 day") })).toEqual([2]);
      expect(await ids({ d: lt("1 day") })).toEqual([1]);
      expect(await ids({ d: gt("-infinity") })).toEqual([2, 3]);
      expect(await ids({ d: lt("infinity") })).toEqual([1, 3]);
    });
  });

  for (const word of ["infinity", "-infinity"]) {
    run(
      `${driver}: temporal interval NOT NULL: a later read of ${word} raises OKM1210 naming events.d and temporal`,
      async () => {
        await withClient(driver, build("temporal", false), async (db) => {
          await seed(db, word);
          const error = await okmError(() =>
            events(db)
              .find({ where: { id: 1 } })
              .all("t"),
          );
          expect(error.code).toBe("OKM1210");
          expect(error.message).toContain("events.d");
          expect(error.message).toContain("temporal");
          expect(error.message).toContain(word);
        });
      },
    );

    run(
      `${driver}: temporal interval: insert of "${word}" raises OKM1210 naming events.d and temporal`,
      async () => {
        await withClient(driver, build("temporal", false), async (db) => {
          const error = await okmError(() => events(db).insert({ id: 1, d: word }));
          expect(error.code).toBe("OKM1210");
          expect(error.message).toContain("events.d");
          expect(error.message).toContain("temporal");
        });
      },
    );
  }

  run(
    `${driver}: temporal interval nullable: a later read of infinity raises, not null`,
    async () => {
      await withClient(driver, build("temporal", true), async (db) => {
        await seed(db, "infinity");
        const error = await okmError(() =>
          events(db)
            .find({ where: { id: 1 } })
            .all("t"),
        );
        expect(error.code).toBe("OKM1210");
        expect(error.message).toContain("events.d");
      });
    },
  );

  run(
    `${driver}: temporal interval: a select of id alone still returns the infinity row`,
    async () => {
      await withClient(driver, build("temporal", false), async (db) => {
        await seed(db, "infinity");
        const rows = await events(db)
          .find({ where: { id: 1 }, select: ["id"] })
          .all("t");
        expect(rows.map((r) => r.id)).toEqual([1]);
      });
    },
  );
}
