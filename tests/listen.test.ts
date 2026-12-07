/**
 * `listen(db, channel, handler)` and the refusal of `db.watch(channel, handler)`.
 *
 * PGlite runs in process, so these need no database server.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { listen } from "../src/runtime/pg/listen.js";

const bare = schema({ tables: [table("users", { id: t.integer().primaryKey() })] });

type Handle = { readonly state: string; run(): Promise<void>; stop(): Promise<void> };
const open = listen as unknown as (
  db: object,
  channel: string,
  handler: () => unknown,
  options?: object,
) => Handle;

test("the old db.watch(channel) call is refused and names listen and the import", async () => {
  await withClient("PGlite", bare, async (db) => {
    let error: unknown;
    try {
      (db as unknown as { watch: (...args: unknown[]) => unknown }).watch("cache_users", () => 0);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1948");
    expect((error as OkmError).message).toContain("listen(db, channel, handler)");
    expect((error as OkmError).message).toContain('from "okmodel/pg/listen"');
  });
});

test("a channel needs no watch() declaration, on PGlite too", async () => {
  await withClient("PGlite", bare, async (db) => {
    let calls = 0;
    const sub = open(db, "cache_users", () => {
      calls += 1;
    });
    await sub.run();
    expect(calls).toBe(1);
    await db.tx(async (tx) => {
      await (tx as unknown as { notify(channel: string): Promise<void> }).notify("cache_users");
    });
    await waitUntil(() => calls === 2);
    expect(sub.state).toBe("push");
    await sub.stop();
  });
});

test("a channel with a colon or capitals wakes the listener on PGlite and does not warn", async () => {
  await withClient("PGlite", bare, async (db) => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => {
      warnings.push(String(message));
    };
    try {
      for (const channel of ["cache:users", "Cache", 'a"b']) {
        let calls = 0;
        const sub = open(db, channel, () => {
          calls += 1;
        });
        await sub.run();
        await db.tx(async (tx) => {
          await (tx as unknown as { notify(channel: string): Promise<void> }).notify(channel);
        });
        await waitUntil(() => calls === 2);
        expect(sub.state).toBe("push");
        await sub.stop();
      }
    } finally {
      console.warn = original;
    }
    expect(warnings).toEqual([]);
  });
});

test("a bad channel or handler fails the first run, as the old form did", async () => {
  await withClient("PGlite", bare, async (db) => {
    const failure = (sub: Handle): Promise<unknown> =>
      sub.run().then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(await failure(open(db, "", () => 0))).toMatchObject({ code: "OKM1121" });
    expect(await failure(open(db, "ok", 5 as never))).toMatchObject({ code: "OKM1121" });
  });
});

test("on PGlite, listen() after close() is refused with OKM1805 and runs no handler", async () => {
  await withClient("PGlite", bare, async (db) => {
    await db.close();
    let calls = 0;
    const sub = open(db, "after", () => {
      calls += 1;
    });
    const error = await sub.run().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1805");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toBe(0);
  });
});

test("on PGlite, listen() while close() waits for a handler is refused and close() resolves", async () => {
  await withClient("PGlite", bare, async (db) => {
    let started = 0;
    let finished = 0;
    let release: () => void = () => undefined;
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = open(db, "pending", async () => {
      started += 1;
      if (started === 1) return;
      await gateOpen;
      finished += 1;
    });
    await first.run();
    await db.tx(async (tx) => {
      await (tx as unknown as { notify(channel: string): Promise<void> }).notify("pending");
    });
    await waitUntil(() => started === 2);
    const closing = db.close();
    let late = 0;
    const error = await open(db, "pending_late", () => {
      late += 1;
    })
      .run()
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect((error as OkmError).code).toBe("OKM1805");
    release();
    await closing;
    expect(finished).toBe(1);
    expect(late).toBe(0);
    expect(first.state).toBe("stopped");
  });
});

test("listen refuses something that is not a connected client", () => {
  expect(() => open({}, "chan", () => 0)).toThrow(OkmError);
});

async function waitUntil(ready: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
