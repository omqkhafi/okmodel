/**
 * A nested `tx()` that rolls back while statements of its enclosing transaction ran beside it.
 *
 * A transaction has one connection. A statement the enclosing scope sends between `SAVEPOINT` and
 * `ROLLBACK TO SAVEPOINT` is inside that savepoint, and it is undone with it. Before, the outer
 * `tx()` then committed without those rows and nothing said so. The runtime now tracks which scope
 * each statement comes from, and when a savepoint rolls back it fails every scope outside it that
 * ran a statement while it was open, so that scope's `tx()` rejects and rolls back instead of
 * committing part of its work.
 *
 * Each pattern runs on postgres.js, node-postgres, Bun.sql and PGlite, on a pool of one connection.
 */

import { expect } from "bun:test";

import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import {
  everywhere,
  go,
  rejection,
  sleep,
  type Db,
  type Items,
  type Tx,
} from "./helpers/tx-rig.js";

/** The code of a transaction that was rolled back because a nested one undid its statements. */
const ROLLED_BACK_BESIDE = "OKM1956";
const RUNS = 25;
const LINES = 3;

/** Three sequential inserts on the enclosing client, like one order's lines. */
async function insertLines(tx: { readonly items: Items }, round: number): Promise<void> {
  for (let line = 0; line < LINES; line += 1) {
    await go(tx.items.insert({ id: `line-${String(round)}-${String(line)}` }));
  }
}

function boom(): Error {
  return new Error("boom");
}

function isBeside(error: unknown): boolean {
  return error instanceof OkmError && error.code === ROLLED_BACK_BESIDE;
}

everywhere(
  `P1 outer inserts beside a nested tx that throws and is caught: the tx rejects (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      const error = await rejection(
        rig.db.tx(async (tx) => {
          await Promise.all([
            insertLines(tx, round),
            tx
              .tx(async (t) => {
                await go(t.items.insert({ id: `inner-${String(round)}` }));
                throw boom();
              })
              .catch(() => undefined),
          ]);
        }),
      );
      expect(isBeside(error), `run ${String(round)}: ${String(error)}`).toBe(true);
      expect((error as OkmError).message).toContain("A nested tx() rolled back while statements");
    }
    expect(await rig.stored()).toEqual([]);
  },
);

everywhere(`P2 the nested tx succeeds: every row is kept (${String(RUNS)} runs)`, async (rig) => {
  for (let round = 0; round < RUNS; round += 1) {
    await rig.db.tx(async (tx) => {
      await Promise.all([
        insertLines(tx, round),
        tx.tx(async (t) => {
          await go(t.items.insert({ id: `inner-${String(round)}` }));
        }),
      ]);
    });
  }
  expect((await rig.stored()).length).toBe(RUNS * (LINES + 1));
});

everywhere(
  `P3 the nested callback uses the outer client and commits (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      await rig.db.tx(async (tx) => {
        await tx.tx(async () => {
          await go(tx.items.find({ limit: 1 }));
          await go(tx.items.insert({ id: `outer-${String(round)}` }));
        });
      });
    }
    expect((await rig.stored()).length).toBe(RUNS);
  },
);

everywhere(
  `P3b the nested callback uses the outer client and throws, caught: the tx rejects (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      const error = await rejection(
        rig.db.tx(async (tx) => {
          await tx
            .tx(async () => {
              await go(tx.items.find({ limit: 1 }));
              await go(tx.items.insert({ id: `outer-${String(round)}` }));
              throw boom();
            })
            .catch(() => undefined);
        }),
      );
      expect(isBeside(error), `run ${String(round)}: ${String(error)}`).toBe(true);
    }
    expect(await rig.stored()).toEqual([]);
  },
);

everywhere(
  `P4 sequential: outer, nested, outer, nested throws and is caught, outer (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      await rig.db.tx(async (tx) => {
        await go(tx.items.insert({ id: `a-${String(round)}` }));
        await tx.tx(async (t) => {
          await go(t.items.insert({ id: `b-${String(round)}` }));
        });
        await go(tx.items.insert({ id: `c-${String(round)}` }));
        await tx
          .tx(async (t) => {
            await go(t.items.insert({ id: `d-${String(round)}` }));
            throw boom();
          })
          .catch(() => undefined);
        await go(tx.items.insert({ id: `e-${String(round)}` }));
      });
    }
    const stored = await rig.stored();
    expect(stored.length).toBe(RUNS * 4);
    expect(stored.filter((id) => id.startsWith("d-"))).toEqual([]);
  },
);

type Fail = "no" | "throw" | "duplicate";

/** A helper that opens a nested tx() of its own. Says whether that tx() resolved. */
async function helper(tx: Tx, id: string, fail: Fail): Promise<boolean> {
  return await tx
    .tx(async (t) => {
      await go(t.items.insert({ id }));
      if (fail === "throw") throw boom();
      if (fail === "duplicate") await go(t.items.insert({ id }));
    })
    .then(
      () => true,
      () => false,
    );
}

everywhere(
  `P5 a helper that opens its own nested tx, called in sequence (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      await rig.db.tx(async (tx) => {
        await helper(tx, `h1-${String(round)}`, "no");
        await helper(tx, `h2-${String(round)}`, "throw");
        await helper(tx, `h3-${String(round)}`, "no");
      });
    }
    const stored = await rig.stored();
    expect(stored.length).toBe(RUNS * 2);
    expect(stored.filter((id) => id.startsWith("h2-"))).toEqual([]);
  },
);

for (const fail of ["throw", "duplicate"] as const) {
  for (const position of [0, 1, 2]) {
    everywhere(
      `P5b the helper three times in Promise.all, number ${String(position + 1)} ${fail}s: no hang, no silent loss`,
      async (rig) => {
        for (let round = 0; round < 5; round += 1) {
          const done: boolean[] = [];
          const error = await rejection(
            rig.db.tx(async (tx) => {
              await Promise.all(
                [0, 1, 2].map(async (index) => {
                  const ok = await helper(
                    tx,
                    `p${String(index)}-${String(round)}`,
                    index === position ? fail : "no",
                  );
                  done[index] = ok;
                }),
              );
            }),
          );
          const stored = await rig.stored();
          if (error !== undefined) {
            // Whatever the tx() said, it rolled back: no row of a helper that failed is left behind.
            expect(stored, `run ${String(round)}: ${(error as Error).message}`).toEqual([]);
            await rig.clear();
            continue;
          }
          // The transaction committed, so every helper that said it succeeded left its row.
          const kept = [0, 1, 2].filter((index) => done[index] === true);
          expect(stored, `run ${String(round)}`).toEqual(
            kept.map((index) => `p${String(index)}-${String(round)}`),
          );
          await rig.clear();
        }
      },
    );
  }
}

everywhere(
  `P6 tx.tx() opened with the outer client inside a nested callback (${String(RUNS)} runs)`,
  async (rig) => {
    for (let round = 0; round < RUNS; round += 1) {
      await rig.db.tx(async (tx) => {
        await tx.tx(async (a) => {
          await go(a.items.insert({ id: `a-${String(round)}` }));
          await tx.tx(async (b) => {
            await go(b.items.insert({ id: `b-${String(round)}` }));
          });
          await go(a.items.insert({ id: `c-${String(round)}` }));
        });
      });
    }
    expect((await rig.stored()).length).toBe(RUNS * 3);
  },
);

everywhere(
  `P7 an outer stream() and afterCommit beside an open nested tx (${String(RUNS)} runs)`,
  async (rig) => {
    const hooks: number[] = [];
    for (let round = 0; round < RUNS; round += 1) {
      await rig.db.tx(async (tx) => {
        await go(tx.items.insert({ id: `seed-${String(round)}` }));
        await Promise.all([
          (async () => {
            let rows = 0;
            for await (const row of tx.items.find({ limit: 10 }).stream()) {
              void row;
              rows += 1;
            }
            expect(rows).toBeGreaterThan(0);
          })(),
          tx.tx(async (t) => {
            await go(t.items.insert({ id: `inner-${String(round)}` }));
            await go(t.items.find({ limit: 1 }));
          }),
        ]);
        tx.afterCommit(() => {
          hooks.push(round);
        });
      });
    }
    expect(hooks.length).toBe(RUNS);
    expect((await rig.stored()).length).toBe(RUNS * 2);
  },
);

everywhere(
  "P8 an abort signal while the outer client waits beside a sleeping nested tx cancels on time",
  async (rig) => {
    await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
    const controller = new AbortController();
    const started = performance.now();
    const error = await rejection(
      rig.db.tx({ signal: controller.signal }, async (tx) => {
        setTimeout(() => controller.abort(), 100);
        await Promise.all([
          tx.tx(async (t) => {
            await go(t.items.insert({ id: "inner" }));
            await sleep(5000);
          }),
          go(tx.items.insert({ id: "outer" })),
        ]);
      }),
    );
    expect((error as OkmError).kind).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(600);
    expect(await rig.stored()).toEqual([]);
  },
);

everywhere(
  "P8b an abort signal while a nested tx waits for a statement in flight cancels on time",
  async (rig, driver) => {
    // PGlite runs a statement on the thread that runs the timer, so nothing can abort one mid-flight.
    if (driver === "pglite") return;
    await rig.slowInserts();
    await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
    const controller = new AbortController();
    const started = performance.now();
    const error = await rejection(
      rig.db.tx({ signal: controller.signal }, async (tx) => {
        setTimeout(() => controller.abort(), 30);
        await Promise.all([
          go(tx.items.insert({ id: "outer" })),
          tx.tx(async (t) => {
            await go(t.items.insert({ id: "inner" }));
          }),
        ]);
      }),
    );
    expect((error as OkmError).kind).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await rig.stored()).toEqual([]);
  },
);

everywhere(
  "P10 a savepoint released by an older sibling's RELEASE cannot be rolled back, so its failure fails the transaction",
  async (rig) => {
    for (let round = 0; round < 5; round += 1) {
      const error = await rejection(
        rig.db.tx(async (tx) => {
          const first = tx.tx(async (t) => {
            await go(t.items.insert({ id: `first-${String(round)}` }));
          });
          const second = tx
            .tx(async (t) => {
              await go(t.items.insert({ id: `second-${String(round)}` }));
              await first;
              await sleep(20);
              throw boom();
            })
            .catch(() => undefined);
          await Promise.all([first, second]);
        }),
      );
      expect(error, `run ${String(round)}`).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("boom");
    }
    expect(await rig.stored()).toEqual([]);
  },
);

everywhere(
  "P11 a sibling savepoint opened after one that rolls back is failed with it, and the transaction goes on",
  async (rig) => {
    for (let round = 0; round < 5; round += 1) {
      const results: unknown[] = [];
      const error = await rejection(
        rig.db.tx(async (tx) => {
          await Promise.all([
            tx
              .tx(async (t) => {
                await go(t.items.insert({ id: `a-${String(round)}` }));
                await sleep(30);
                throw boom();
              })
              .catch(() => undefined),
            tx
              .tx(async (t) => {
                await go(t.items.insert({ id: `b-${String(round)}` }));
                await sleep(80);
              })
              .catch((reason: unknown) => {
                results.push(reason);
              }),
          ]);
        }),
      );
      expect(results.length, `run ${String(round)}`).toBe(1);
      expect(isBeside(results[0])).toBe(true);
      // The callback handled both failures and the enclosing transaction wrote nothing itself.
      expect(error).toBeUndefined();
    }
    expect(await rig.stored()).toEqual([]);
  },
);

const gate = await loadPostgresGate();

/** A client derived from a client keeps the scope of the client it came from. */
postgresTest(
  gate,
  "postgres.js: a client derived with() from the nested client stays in that scope, one derived from the outer client does not",
  async () => {
    const things = table("items", { id: t.text().primaryKey() });
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    await admin.unsafe("create table items (id text primary key)");
    const db = connectPostgresJs(openPostgresJs({ url: database.url, max: 1 }), {
      schema: schema({ tables: [things] }),
      session: sessionSettings({ userId: { name: "app.user_id", type: "uuid" } }),
    }) as unknown as Db;
    type Scoped = Tx & { with(values: { userId: string }): Tx };
    const user = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
    try {
      await db.connected;
      for (let round = 0; round < 10; round += 1) {
        // Derived from the nested client: its statements are the nested scope's own, undone with it.
        await db.tx(async (tx) => {
          await tx
            .tx(async (inner) => {
              const own = (inner as Scoped).with({ userId: user });
              await go(own.items.insert({ id: `derived-${String(round)}` }));
              throw boom();
            })
            .catch(() => undefined);
        });
      }
      expect(await admin`select id from items`).toHaveLength(0);
      // Derived from the outer client, used inside the nested callback: outside the savepoint.
      for (let round = 0; round < 10; round += 1) {
        const error = await rejection(
          db.tx(async (tx) => {
            const outer = (tx as Scoped).with({ userId: user });
            await tx
              .tx(async () => {
                await go(outer.items.insert({ id: `outer-${String(round)}` }));
                throw boom();
              })
              .catch(() => undefined);
          }),
        );
        expect(isBeside(error), `run ${String(round)}`).toBe(true);
      }
      expect(await admin`select id from items`).toHaveLength(0);
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
