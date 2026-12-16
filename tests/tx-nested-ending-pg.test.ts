/**
 * A failed `tx()` ends without waiting for a sibling nested `tx()` callback.
 *
 * Since #893 a failed `tx()` waited for everything its gate counted, and a nested `tx()` counted as
 * a hold on the enclosing gate for its whole callback. A sibling that failed fast then kept the
 * connection and every row lock until the nested callback returned. The gate now counts statements
 * handed to the driver apart from open nested scopes. A failure waits for the statements only. A
 * nested scope still running after its transaction ended sends no `RELEASE SAVEPOINT` and no
 * `ROLLBACK TO SAVEPOINT`, because the connection may serve another caller by then.
 *
 * Runs on postgres.js, node-postgres, Bun.sql and PGlite, each on a pool of one connection.
 */

import { expect } from "bun:test";

import { everywhere, finished, go, rejection, sleep, type Db, type Tx } from "./helpers/tx-rig.js";

/** Rejects after `ms`, like a sibling branch that fails fast. */
function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("charge")), ms));
}

/** Runs a transaction whose callback rejects at 10 ms beside a nested `tx()` that sleeps. */
async function probe(db: Db, nap: number, after: (tx: Tx) => Promise<unknown>) {
  const started = performance.now();
  let nested: Promise<unknown> | undefined;
  const error = await rejection(
    db.tx(async (tx) => {
      nested = tx.tx(async (t) => {
        await go(t.items.find({ limit: 1 }));
        await sleep(nap);
        return await after(t);
      });
      await Promise.all([rejectAfter(10), nested]);
    }),
  );
  return { error, elapsed: performance.now() - started, nested: nested as Promise<unknown> };
}

everywhere("a rollback does not wait for a sibling nested tx() callback", async (rig) => {
  // The first call loads the transaction module and the driver's first connection.
  await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
  const { error, elapsed, nested } = await probe(rig.db, 1500, async () => undefined);
  expect((error as Error).message).toBe("charge");
  expect(elapsed).toBeLessThan(100);
  expect(finished(await rejection(nested))).toBe(true);
});

everywhere("a statement the nested callback issues afterwards is refused", async (rig) => {
  await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
  const { error, nested } = await probe(rig.db, 300, async (t) => {
    await go(t.items.insert({ id: "late" }));
  });
  expect((error as Error).message).toBe("charge");
  expect(finished(await rejection(nested))).toBe(true);
  expect(await rig.stored()).toEqual([]);
});

for (const ending of ["returns", "throws"] as const) {
  everywhere(
    `a nested callback that ${ending} after the transaction ended sends nothing to the connection`,
    async (rig) => {
      await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
      // The pool has one connection. The second transaction holds it while the first one's nested
      // callback wakes, so a RELEASE or ROLLBACK TO of that stale savepoint would land in it.
      let nested: Promise<unknown> | undefined;
      const first = await rejection(
        rig.db.tx(async (tx) => {
          nested = tx.tx(async (t) => {
            await go(t.items.find({ limit: 1 }));
            await sleep(250);
            if (ending === "throws") throw new Error("late failure");
          });
          await Promise.all([rejectAfter(10), nested]);
        }),
      );
      expect((first as Error).message).toBe("charge");
      const second = await rig.db.tx(async (tx) => {
        await go(tx.items.insert({ id: "second-1" }));
        await sleep(400);
        await go(tx.items.insert({ id: "second-2" }));
        return "ok";
      });
      expect(second).toBe("ok");
      const late = await rejection(nested as Promise<unknown>);
      if (ending === "throws") expect((late as Error).message).toBe("late failure");
      else expect(finished(late)).toBe(true);
      expect(await rig.stored()).toEqual(["second-1", "second-2"]);
    },
  );
}

everywhere("a plain sibling still ends the transaction at once", async (rig) => {
  await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
  const started = performance.now();
  const error = await rejection(
    rig.db.tx(async (tx) => {
      await Promise.all([rejectAfter(10), go(tx.items.find({ limit: 1 }))]);
    }),
  );
  expect((error as Error).message).toBe("charge");
  expect(performance.now() - started).toBeLessThan(100);
});

everywhere("a statement in flight still finishes before the rollback is sent", async (rig) => {
  await rig.slowInserts();
  await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
  const error = await rejection(
    rig.db.tx(async (tx) => {
      await Promise.all([rejectAfter(10), go(tx.items.insert({ id: "in-flight" }))]);
    }),
  );
  expect((error as Error).message).toBe("charge");
  expect(await rig.stored()).toEqual([]);
});

everywhere(
  "a callback that returns still waits for a nested tx() it did not await",
  async (rig) => {
    await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
    let nested: Promise<unknown> | undefined;
    const started = performance.now();
    await rig.db.tx(async (tx) => {
      nested = tx.tx(async (t) => {
        await go(t.items.find({ limit: 1 }));
        await sleep(150);
      });
      await sleep(20);
      return "done";
    });
    // The commit waited for the nested scope, and the nested scope released its savepoint.
    expect(performance.now() - started).toBeGreaterThan(140);
    expect(await rejection(nested as Promise<unknown>)).toBeUndefined();
  },
);

everywhere(
  "a failed nested scope that the callback did not await rolls the transaction back",
  async (rig) => {
    await rig.db.tx(async (tx) => go(tx.items.find({ limit: 1 })));
    const error = await rejection(
      rig.db.tx(async (tx) => {
        await go(tx.items.insert({ id: "outer" }));
        const nested = tx.tx(async (t) => {
          await go(t.items.insert({ id: "inner" }));
          await sleep(100);
          throw new Error("inner failed");
        });
        nested.catch(() => undefined);
        await sleep(20);
      }),
    );
    expect((error as Error).message).toBe("inner failed");
    expect(await rig.stored()).toEqual([]);
  },
);
