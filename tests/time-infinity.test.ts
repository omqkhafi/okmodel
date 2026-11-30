/**
 * `infinity` and `-infinity` on timestamptz, timestamp, and date columns.
 *
 * A database value is never turned into null. `iso` mode returns the text.
 * `date` and `temporal` have no value for it, so a read or a write raises
 * OKM1210 naming the column and the mode.
 */

import { expect } from "bun:test";

import { DRIVERS, driverRuns, withClient } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { OkmError } from "../src/contracts/error.js";
import {
  date,
  fragment,
  gt,
  integer,
  lt,
  raw,
  schema,
  table,
  timestamp,
  timestamptz,
} from "../src/dialects/pg/index.js";

const KINDS = { timestamptz, timestamp, date } as const;
type Kind = keyof typeof KINDS;
const FINITE = {
  timestamptz: "2026-01-01T00:00:00.000000Z",
  timestamp: "2026-01-01T00:00:00.000000",
  date: "2026-01-01",
} as const;

/** A finite value of timestamptz in `date` or `temporal` mode. */
function finiteInstant(mode: "date" | "temporal"): unknown {
  return mode === "date"
    ? new Date(0)
    : (
        globalThis as never as { Temporal: { Instant: { from(s: string): unknown } } }
      ).Temporal.Instant.from("1970-01-01T00:00:00Z");
}

class Inserted {
  id = 0;
}

function build(kind: Kind, mode: "iso" | "date" | "temporal", nullable: boolean) {
  const column = (KINDS[kind] as (o: { mode: string }) => { nullable(): unknown })({ mode });
  const events = table("events", {
    id: integer().primaryKey(),
    at: (nullable ? column.nullable() : column) as never,
  });
  return schema({ casing: "snake", tables: [events] });
}

async function failure(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected an OkmError");
}

// The driver loop is the outer one so a failing driver shows by name.
const gate = await loadPostgresGate();

for (const driver of DRIVERS) {
  const run = driverTest(gate, driver, driverRuns(driver));

  for (const kind of ["timestamptz", "timestamp", "date"] as const) {
    for (const nullable of [true, false]) {
      for (const word of ["infinity", "-infinity"]) {
        run(
          `${driver}: iso ${kind} ${nullable ? "nullable" : "NOT NULL"}: insert returns "${word}" and a later read returns "${word}"`,
          async () => {
            const app = build(kind, "iso", nullable);
            await withClient(driver, app, async (db) => {
              const db2 = db as never as {
                events: {
                  insert(row: object): Promise<{ at: unknown }>;
                  find(o: object): { all(l: string): Promise<{ at: unknown }[]> };
                };
              };
              const inserted = await db2.events.insert({ id: 1, at: word });
              expect(inserted.at).toBe(word);
              const read = await db2.events.find({ where: { id: 1 } }).all("t");
              expect(read[0]?.at).toBe(word);
            });
          },
        );
      }
    }

    run(`${driver}: iso ${kind}: gt and lt against infinity and -infinity rows`, async () => {
      const app = build(kind, "iso", false);
      await withClient(driver, app, async (db) => {
        const db2 = db as never as {
          events: {
            insert(row: object[]): Promise<unknown>;
            find(o: object): { all(l: string): Promise<{ id: number }[]> };
          };
        };
        await db2.events.insert([
          { id: 1, at: FINITE[kind] },
          { id: 2, at: "infinity" },
          { id: 3, at: "-infinity" },
        ]);
        const ids = async (where: object) =>
          (await db2.events.find({ where, orderBy: { id: "asc" } }).all("t")).map((r) => r.id);
        expect(await ids({ at: gt(FINITE[kind]) })).toEqual([2]);
        expect(await ids({ at: lt(FINITE[kind]) })).toEqual([3]);
        expect(await ids({ at: gt("-infinity") })).toEqual([1, 2]);
        expect(await ids({ at: lt("infinity") })).toEqual([1, 3]);
      });
    });
  }

  for (const mode of ["date", "temporal"] as const) {
    for (const kind of ["timestamptz", "timestamp", "date"] as const) {
      for (const word of ["infinity", "-infinity"]) {
        const seed = async (db: never) =>
          raw(
            (db as { events: object }).events,
            Inserted,
            "write",
            fragment`insert into events (id, at) values (1, ${word}) returning id`,
          );
        run(
          `${driver}: ${mode} ${kind} NOT NULL: a later read of ${word} raises OKM1210 naming events.at and ${mode}`,
          async () => {
            const app = build(kind, mode, false);
            await withClient(driver, app, async (db) => {
              await seed(db as never);
              const error = await failure(() =>
                (
                  db as never as {
                    events: { find(o: object): { all(l: string): Promise<unknown> } };
                  }
                ).events
                  .find({ where: { id: 1 } })
                  .all("t"),
              );
              expect(error.code).toBe("OKM1210");
              expect(error.message).toContain("events.at");
              expect(error.message).toContain(mode);
              expect(error.message).toContain(word);
            });
          },
        );
      }
    }

    run(
      `${driver}: ${mode} timestamptz nullable: a later read of infinity raises, not null`,
      async () => {
        const app = build("timestamptz", mode, true);
        await withClient(driver, app, async (db) => {
          await raw(
            (db as never as { events: object }).events,
            Inserted,
            "write",
            fragment`insert into events (id, at) values (1, 'infinity') returning id`,
          );
          const error = await failure(() =>
            (
              db as never as { events: { find(o: object): { all(l: string): Promise<unknown> } } }
            ).events
              .find({ where: { id: 1 } })
              .all("t"),
          );
          expect(error.code).toBe("OKM1210");
          expect(error.message).toContain("events.at");
        });
      },
    );

    run(
      `${driver}: ${mode} timestamptz: a select of id alone still returns the infinity row`,
      async () => {
        const app = build("timestamptz", mode, false);
        await withClient(driver, app, async (db) => {
          await raw(
            (db as never as { events: object }).events,
            Inserted,
            "write",
            fragment`insert into events (id, at) values (1, 'infinity') returning id`,
          );
          const rows = await (
            db as never as {
              events: { find(o: object): { all(l: string): Promise<{ id: number }[]> } };
            }
          ).events
            .find({ where: { at: gt(finiteInstant(mode) as never) }, select: ["id"] })
            .all("t");
          expect(rows.map((r) => r.id)).toEqual([1]);
        });
      },
    );

    for (const kind of ["timestamptz", "timestamp", "date"] as const) {
      run(
        `${driver}: ${mode} ${kind}: insert of "infinity" raises OKM1210 naming events.at and ${mode}`,
        async () => {
          const app = build(kind, mode, false);
          await withClient(driver, app, async (db) => {
            const error = await failure(() =>
              (db as never as { events: { insert(r: object): Promise<unknown> } }).events.insert({
                id: 1,
                at: "infinity",
              }),
            );
            expect(error.code).toBe("OKM1210");
            expect(error.message).toContain("events.at");
            expect(error.message).toContain(mode);
          });
        },
      );
    }

    run(
      `${driver}: ${mode} timestamptz: update to "-infinity" raises OKM1210 naming events.at`,
      async () => {
        const app = build("timestamptz", mode, false);
        await withClient(driver, app, async (db) => {
          const handle = (
            db as never as {
              events: { insert(r: object): Promise<unknown>; update(o: object): Promise<unknown> };
            }
          ).events;
          await handle.insert({ id: 1, at: finiteInstant(mode) });
          const error = await failure(() =>
            handle.update({ where: { id: 1 }, set: { at: "-infinity" } }),
          );
          expect(error.code).toBe("OKM1210");
          expect(error.message).toContain("events.at");
          expect(error.message).toContain(mode);
        });
      },
    );

    run(
      `${driver}: ${mode} timestamptz: a filter with "infinity" raises OKM1210 naming events.at`,
      async () => {
        const app = build("timestamptz", mode, false);
        await withClient(driver, app, async (db) => {
          const error = await failure(() =>
            (
              db as never as { events: { find(o: object): { all(l: string): Promise<unknown> } } }
            ).events
              .find({ where: { at: gt("infinity" as never) } })
              .all("t"),
          );
          expect(error.code).toBe("OKM1210");
          expect(error.message).toContain("events.at");
          expect(error.message).toContain(mode);
        });
      },
    );
  }
}
