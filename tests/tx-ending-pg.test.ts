/**
 * A statement issued while a transaction is ending is refused.
 *
 * `tx()` used to set its end marker after ROLLBACK or COMMIT had been awaited, and a nested
 * `tx()` had no marker of its own. A sibling branch that was still running (the other half of a
 * `Promise.all` whose first half rejected) then issued its next statement behind ROLLBACK on the
 * same connection, in autocommit, and the write survived.
 *
 * Each scope (the transaction and every nested `tx()`) now has a gate that closes before its
 * COMMIT, ROLLBACK, RELEASE SAVEPOINT or ROLLBACK TO SAVEPOINT is sent. A statement already in
 * flight when the callback returns stays in the scope and is waited for before COMMIT.
 *
 * Runs on postgres.js, node-postgres, Bun.sql and PGlite.
 */

import { expect, test } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const notes = table("ending_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });
const gate = await loadPostgresGate();

const TABLE = "create table ending_notes (id text primary key)";
const SLOW = [
  "create function ending_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.1); return new; end $$",
  "create trigger ending_slow before insert on ending_notes for each row execute function ending_slow()",
];
const ROUNDS = 200;

type Notes = {
  insert(row: { id: string }): PromiseLike<unknown>;
  find(args?: { limit?: number }): PromiseLike<unknown> & { stream(): AsyncIterable<unknown> };
};

type Tx = {
  readonly ending_notes: Notes;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  batch(operations: readonly unknown[]): Promise<unknown>;
  afterCommit(callback: () => void): void;
  notify(channel: string): Promise<void>;
  advisoryLock(key: string): Promise<unknown>;
};

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
};

type Rig = {
  readonly db: Db;
  /** The ids stored, read outside every transaction. */
  stored(): Promise<string[]>;
  /** Stores `id` outside the transaction under test. */
  seed(id: string): Promise<void>;
  /** Makes every insert take 100 ms, so a statement is still running when the callback returns. */
  slowInserts(): Promise<void>;
  close(): Promise<void>;
};

type Driver = { readonly name: string; readonly rig: () => Promise<Rig> };

/** A Postgres driver on a database of its own, over a pool of one connection. */
function server(
  name: string,
  open: (url: string) => { db: Db },
): { readonly name: string; readonly rig: () => Promise<Rig> } {
  return {
    name,
    rig: async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      await admin.unsafe(TABLE);
      const { db } = open(database.url);
      await db.connected;
      return {
        db,
        stored: async () =>
          (await admin<{ id: string }[]>`select id from ending_notes order by id`).map(
            (row) => row.id,
          ),
        seed: async (id) => {
          await admin`insert into ending_notes (id) values (${id})`;
        },
        slowInserts: async () => {
          for (const statement of SLOW) await admin.unsafe(statement);
        },
        close: async () => {
          await db.close();
          await admin.end({ timeout: 5 });
          await database.close();
        },
      };
    },
  };
}

const SERVERS: readonly Driver[] = [
  server("postgres.js", (url) => ({
    db: connectPostgresJs(openPostgresJs({ url, max: 1 }), { schema: app }) as unknown as Db,
  })),
  server("node-postgres", (url) => ({
    db: connectPg(openPg({ url, max: 1 }), { schema: app }) as unknown as Db,
  })),
  server("bun.sql", (url) => ({
    db: connectBun(openBun({ url, max: 1 }), { schema: app }) as unknown as Db,
  })),
];

const PGLITE: Driver = {
  name: "pglite",
  rig: async () => {
    const pool = await openPglite();
    await pool.execute(TABLE);
    const db = (await connectPglite(pool, { schema: app })) as unknown as Db;
    return {
      db,
      stored: async () =>
        (await pool.execute("select id from ending_notes order by id")).rows.map((row) =>
          String(row[0]),
        ),
      seed: async (id) => {
        await pool.execute("insert into ending_notes (id) values ($1)", [id]);
      },
      slowInserts: async () => {
        for (const statement of SLOW) await pool.execute(statement);
      },
      close: async () => {
        await db.close();
        await pool.close();
      },
    };
  },
};

/** Keeps a call the callback does not await from ending the process when it fails. */
function quiet(call: Promise<unknown>): void {
  call.catch(() => undefined);
}

/** Runs the call now: a statement builder is lazy until something calls `then`. */
function go<T>(call: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    call.then(resolve, reject);
  });
}

function finished(error: unknown): boolean {
  return (
    error instanceof OkmError &&
    error.kind === "driver" &&
    error.message.startsWith("The transaction has finished")
  );
}

type Late = "accepted" | "refused" | "failed";

/** Runs a statement sequence and says whether it was refused by an ended scope, ran, or failed. */
function outcome(run: () => Promise<unknown>): Promise<Late> {
  return run().then(
    () => "accepted",
    (error: unknown) => (finished(error) ? "refused" : "failed"),
  );
}

/** Reads every row of a `stream()`. */
async function drain(notes: Notes): Promise<void> {
  for await (const row of notes.find({ limit: 10 }).stream()) void row;
}

/** Resolves after `count` turns of the microtask queue. */
function hops(count: number): Promise<void> {
  let turns = Promise.resolve();
  for (let index = 0; index < count; index += 1) turns = turns.then(() => undefined);
  return turns;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Registers one test on every driver. The three servers need Docker, PGlite does not. */
function everywhere(
  name: string,
  body: (rig: Rig, driver: string) => Promise<void>,
  timeoutMs = 120_000,
): void {
  for (const driver of [...SERVERS, PGLITE]) {
    const run = async (): Promise<void> => {
      const rig = await driver.rig();
      try {
        await body(rig, driver.name);
      } finally {
        await rig.close();
      }
    };
    const title = `${driver.name}: ${name}`;
    if (driver === PGLITE) test(title, run, { timeout: timeoutMs });
    else postgresTest(gate, title, run, timeoutMs);
  }
}

everywhere(
  `Promise.all with an application error in a sibling leaves nothing stored (${String(ROUNDS)} rounds)`,
  async (rig) => {
    const seen: Late[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      let stock: Promise<Late> | undefined;
      const error = await rig.db
        .tx(async (tx) => {
          stock = outcome(async () => {
            await go(tx.ending_notes.find({ limit: 1 }));
            await go(tx.ending_notes.insert({ id: `stock-${String(round)}` }));
          });
          await Promise.all([Promise.reject(new Error("charge")), stock]);
        })
        .then(
          () => undefined,
          (reason: unknown) => reason,
        );
      expect((error as Error).message).toBe("charge");
      seen.push(await (stock as Promise<Late>));
    }
    expect(await rig.stored()).toEqual([]);
    // The sibling reached its write after the rollback began, and the gate refused it.
    expect(seen.filter((each) => each !== "refused")).toEqual([]);
  },
);

everywhere(
  `Promise.all with a database error in a sibling leaves nothing stored (${String(ROUNDS)} rounds)`,
  async (rig) => {
    await rig.seed("taken");
    for (let round = 0; round < ROUNDS; round += 1) {
      let stock: Promise<Late> | undefined;
      await rig.db
        .tx(async (tx) => {
          stock = outcome(async () => {
            await go(tx.ending_notes.find({ limit: 1 }));
            await go(tx.ending_notes.insert({ id: `stock-${String(round)}` }));
          });
          await Promise.all([go(tx.ending_notes.insert({ id: "taken" })), stock]);
        })
        .catch(() => undefined);
      await stock;
    }
    expect(await rig.stored()).toEqual(["taken"]);
  },
);

/** Every delay of the sweep: 0 to 20 microtask turns, then 0 to 5 ms. */
const DELAYS: readonly { readonly label: string; readonly wait: () => Promise<void> }[] = [
  ...Array.from({ length: 21 }, (_, turns) => ({
    label: `${String(turns)} microtasks`,
    wait: () => hops(turns),
  })),
  ...Array.from({ length: 6 }, (_, ms) => ({ label: `${String(ms)} ms`, wait: () => sleep(ms) })),
];

for (const kind of ["throws", "returns"] as const) {
  everywhere(
    `a statement issued after a callback that ${kind} is refused, nothing is stored`,
    async (rig) => {
      let turn = 0;
      for (const { label, wait } of DELAYS) {
        for (let round = 0; round < 3; round += 1) {
          turn += 1;
          const id = `late-${String(turn)}`;
          let late: Promise<Late> | undefined;
          await rig.db
            .tx(async (tx) => {
              await go(tx.ending_notes.find({ limit: 1 }));
              late = outcome(async () => {
                await wait();
                await go(tx.ending_notes.insert({ id }));
              });
              if (kind === "throws") throw new Error("stop");
              return "done";
            })
            .catch(() => undefined);
          expect(await (late as Promise<Late>), `${label} after a callback that ${kind}`).toBe(
            "refused",
          );
        }
      }
      expect(await rig.stored()).toEqual([]);
    },
  );
}

everywhere(
  `a nested scope that ended refuses its client, and the outer scope goes on (${String(ROUNDS)} rounds)`,
  async (rig) => {
    const seen: Late[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      let stock: Promise<Late> | undefined;
      await rig.db.tx(async (tx) => {
        await tx
          .tx(async (inner) => {
            stock = outcome(async () => {
              await go(inner.ending_notes.find({ limit: 1 }));
              await go(inner.ending_notes.insert({ id: `inner-${String(round)}` }));
            });
            await Promise.all([Promise.reject(new Error("charge")), stock]);
          })
          .catch(() => undefined);
        // The outer client reads and writes while the inner sibling is still running.
        await go(tx.ending_notes.find({ limit: 1 }));
        await go(tx.ending_notes.insert({ id: `outer-${String(round)}` }));
        await stock;
      });
      seen.push(await (stock as Promise<Late>));
    }
    const rows = await rig.stored();
    expect(rows.filter((id) => id.startsWith("inner-"))).toEqual([]);
    expect(rows).toHaveLength(ROUNDS);
    expect(seen.filter((each) => each !== "refused")).toEqual([]);
  },
);

everywhere(
  "the client of an ended savepoint is refused for good, the outer one is not",
  async (rig) => {
    let kept: Tx | undefined;
    await rig.db.tx(async (tx) => {
      await go(tx.ending_notes.insert({ id: "outer-1" }));
      // A savepoint that is released.
      await tx.tx(async (inner) => {
        kept = inner;
        await go(inner.ending_notes.insert({ id: "inner-1" }));
      });
      const after = kept as Tx;
      expect(await outcome(() => go(after.ending_notes.insert({ id: "inner-late" })))).toBe(
        "refused",
      );
      expect(await outcome(() => go(after.ending_notes.find({ limit: 1 })))).toBe("refused");
      expect(await outcome(() => drain(after.ending_notes))).toBe("refused");
      expect(await outcome(() => after.tx(async () => "nested"))).toBe("refused");
      expect(await outcome(() => after.notify("ending"))).toBe("refused");
      expect(await outcome(() => after.advisoryLock("ending"))).toBe("refused");
      expect(
        await outcome(async () => {
          after.afterCommit(() => undefined);
        }),
      ).toBe("refused");
      expect(
        await outcome(() => after.batch([after.ending_notes.insert({ id: "inner-batch" })])),
      ).toBe("refused");
      // A savepoint that is rolled back.
      await tx
        .tx(async (inner) => {
          kept = inner;
          await go(inner.ending_notes.insert({ id: "inner-2" }));
          throw new Error("undo");
        })
        .catch(() => undefined);
      expect(
        await outcome(() => go((kept as Tx).ending_notes.insert({ id: "inner-late-2" }))),
      ).toBe("refused");
      // The outer client reads and writes after both.
      await go(tx.ending_notes.find({ limit: 1 }));
      await go(tx.ending_notes.insert({ id: "outer-2" }));
    });
    // The released savepoint's write is part of the outer commit. The rolled back one is not.
    expect(await rig.stored()).toEqual(["inner-1", "outer-1", "outer-2"]);
  },
);

everywhere(
  "a handle kept after the transaction is refused, also on a connection another caller holds",
  async (rig) => {
    let kept: Tx | undefined;
    await rig.db.tx(async (tx) => {
      kept = tx;
      await go(tx.ending_notes.insert({ id: "first" }));
    });
    const old = kept as Tx;
    expect(await outcome(() => go(old.ending_notes.insert({ id: "after" })))).toBe("refused");
    expect(await outcome(() => go(old.ending_notes.find({ limit: 1 })))).toBe("refused");
    expect(await outcome(() => drain(old.ending_notes))).toBe("refused");
    expect(await outcome(() => old.tx(async () => "nested"))).toBe("refused");
    expect(await outcome(() => old.notify("ending"))).toBe("refused");
    expect(await outcome(() => old.advisoryLock("ending"))).toBe("refused");
    expect(await outcome(() => old.batch([old.ending_notes.insert({ id: "batched" })]))).toBe(
      "refused",
    );
    // The pool has one connection, so this transaction holds the one the old handle used.
    await rig.db.tx(async (other) => {
      expect(await outcome(() => go(old.ending_notes.insert({ id: "stolen" })))).toBe("refused");
      await go(other.ending_notes.insert({ id: "second" }));
    });
    expect(await rig.stored()).toEqual(["first", "second"]);
  },
);

/** Lets a statement the callback started reach the driver. A client call takes several turns to get there. */
function reached(): Promise<void> {
  return sleep(10);
}

everywhere("statements in flight when the callback returns commit with it", async (rig) => {
  await rig.slowInserts();
  await rig.db.tx(async (tx) => {
    quiet(go(tx.ending_notes.insert({ id: "a" })));
    quiet(go(tx.ending_notes.insert({ id: "b" })));
    await reached();
    return "done";
  });
  expect(await rig.stored()).toEqual(["a", "b"]);
  // The same in a savepoint: the savepoint waits for them before it is released.
  await rig.db.tx(async (tx) => {
    await tx.tx(async (inner) => {
      quiet(go(inner.ending_notes.insert({ id: "c" })));
      await reached();
    });
  });
  expect(await rig.stored()).toEqual(["a", "b", "c"]);
});

everywhere(
  "a call the callback did not await, which has not reached the driver, is refused",
  async (rig) => {
    let call: Promise<Late> | undefined;
    await rig.db.tx(async (tx) => {
      call = outcome(() => go(tx.ending_notes.insert({ id: "unawaited" })));
      return "done";
    });
    expect(await (call as Promise<Late>)).toBe("refused");
    expect(await rig.stored()).toEqual([]);
  },
);

function rejected(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
}

everywhere(
  "a statement in flight at return that fails rejects the tx() and stores nothing",
  async (rig) => {
    await rig.seed("taken");
    await rig.slowInserts();
    // The transaction is aborted, and the tx() says why.
    const statement = await rejected(
      rig.db.tx(async (tx) => {
        quiet(go(tx.ending_notes.insert({ id: "taken" })));
        await reached();
        return "done";
      }),
    );
    expect(statement).toBeInstanceOf(OkmError);
    expect(await rig.stored()).toEqual(["taken"]);
    // In a savepoint the savepoint rejects, and the outer scope can still commit.
    const inner = await rig.db.tx(async (tx) => {
      await go(tx.ending_notes.insert({ id: "outer" }));
      return rejected(
        tx.tx(async (scope) => {
          quiet(go(scope.ending_notes.insert({ id: "taken" })));
          await reached();
          return "done";
        }),
      );
    });
    expect(inner).toBeInstanceOf(OkmError);
    expect(await rig.stored()).toEqual(["outer", "taken"]);
  },
);

/**
 * A batch is a savepoint of its own and does not abort the transaction, so only the gate can say a
 * batch the callback never awaited failed. PGlite is left out: it runs a statement to the end inside
 * one turn of the event loop, so none is in flight when the callback returns.
 */
for (const driver of SERVERS) {
  postgresTest(
    gate,
    `${driver.name}: a batch in flight at return that fails rejects the tx() and stores nothing`,
    async () => {
      const rig = await driver.rig();
      try {
        await rig.seed("taken");
        await rig.slowInserts();
        const batched = await rejected(
          rig.db.tx(async (tx) => {
            quiet(tx.batch([tx.ending_notes.insert({ id: "taken" })]));
            await reached();
            return "done";
          }),
        );
        expect(batched).toBeInstanceOf(OkmError);
        expect(await rig.stored()).toEqual(["taken"]);
        const inner = await rig.db.tx(async (tx) => {
          await go(tx.ending_notes.insert({ id: "outer" }));
          return rejected(
            tx.tx(async (scope) => {
              quiet(scope.batch([scope.ending_notes.insert({ id: "taken" })]));
              await reached();
              return "done";
            }),
          );
        });
        expect(inner).toBeInstanceOf(OkmError);
        expect(await rig.stored()).toEqual(["outer", "taken"]);
      } finally {
        await rig.close();
      }
    },
    120_000,
  );
}

/** A client derived from a nested scope's client (`with()` here, `for()` under tenancy) stays under that scope's gate. */
postgresTest(
  gate,
  "postgres.js: a client derived from an ended savepoint client is refused, one derived from the outer client is not",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    await admin.unsafe(TABLE);
    const settings = sessionSettings({
      userId: { name: "app.user_id", type: "uuid" },
    });
    const db = connectPostgresJs(openPostgresJs({ url: database.url, max: 1 }), {
      schema: app,
      session: settings,
    }) as unknown as Db;
    type Scoped = { with(values: { userId: string }): Tx };
    const user = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
    try {
      await db.connected;
      await db.tx(async (tx) => {
        let kept: Tx | undefined;
        await tx.tx(async (inner) => {
          kept = inner;
        });
        const derived = (kept as unknown as Scoped).with({ userId: user });
        expect(await outcome(() => go(derived.ending_notes.insert({ id: "derived" })))).toBe(
          "refused",
        );
        const outer = (tx as unknown as Scoped).with({ userId: user });
        await go(outer.ending_notes.insert({ id: "outer" }));
      });
      expect(
        (await admin<{ id: string }[]>`select id from ending_notes order by id`).map((r) => r.id),
      ).toEqual(["outer"]);
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
