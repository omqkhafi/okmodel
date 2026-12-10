/**
 * The refusals of the write path and the runtime features on a real Postgres server
 * (decision:every-option-object-refuses-what-it-does-not-take).
 *
 * `closed-runtime-options.test.ts` holds the matrix of code, message, and fix. This file proves what
 * needs a server round trip: a refused call sends no statement and leaves no row, a refused call in a
 * transaction releases the connection, and a valid call with the same option still runs.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const any = (value: unknown): never => value as never;

/** The transaction handle with the calls the typed surface keeps off a plain client. */
const loose = (value: unknown) =>
  value as {
    notify(...args: unknown[]): Promise<void>;
    advisoryLock(...args: unknown[]): Promise<void>;
  };

const notes = table("notes", {
  id: t.integer().primaryKey(),
  title: t.text(),
  n: t.integer().nullable(),
});
const app = schema({ tables: [notes] });

/** The refusal an awaited call throws, so a test names the code and the sentence. */
async function refusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("the call was not refused");
}

async function withNotes(
  body: (db: ReturnType<typeof open>, schemaName: string) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (sql, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) {
      await sql.unsafe(statement);
    }
    const db = open(schemaName);
    try {
      await db.connected;
      await body(db, schemaName);
    } finally {
      await db.close();
    }
  });
}

function open(schemaName: string) {
  return connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
}

postgresTest(gate, "a refused write option sends no statement and leaves no row", async () => {
  await withNotes(async (db) => {
    const bad = await refusal(() => db.notes.insert({ id: 1, title: "x" }, any({ zzz: 1 })));
    expect(bad.code).toBe("OKM1120");
    expect(bad.message).toContain("insert() does not accept the option `zzz`.");

    const expectOption = await refusal(() =>
      db.notes.insert({ id: 1, title: "x" }, any({ expect: 1 })),
    );
    expect(expectOption.code).toBe("OKM1120");
    expect(expectOption.fix.summary).toContain("Call .expect(n) on the handle.");

    const unknownKey = await refusal(() => db.notes.update(any({ where: { id: 1 }, zzz: 1 })));
    expect(unknownKey.code).toBe("OKM1120");

    expect(await db.notes.find({ limit: 10 })).toEqual([]);
  });
});

postgresTest(gate, "valid options on the same calls still run", async () => {
  await withNotes(async (db) => {
    const controller = new AbortController();
    await db.notes.insert(
      { id: 1, title: "one" },
      { signal: controller.signal, timeout: "5s", returning: false },
    );
    await db.notes.insert(
      { id: 1, title: "again" },
      { onConflict: { on: "id", update: { title: "again" } } },
    );
    await db.notes.insert({ id: 2, title: "two" }, { onConflict: { on: "id", return: true } });
    await db.notes.insert({ id: 2, title: "dup" }, { onConflict: { on: "id", return: true } });
    await db.notes.insert({ id: 3, title: "three" }).expect(1);
    const rows = await db.notes.find({ orderBy: { id: "asc" }, limit: 10 });
    expect(rows.map((row: { id: number; title: string }) => [row.id, row.title])).toEqual([
      [1, "again"],
      [2, "two"],
      [3, "three"],
    ]);
  });
});

postgresTest(gate, "a refused onConflict option leaves the table unchanged", async () => {
  await withNotes(async (db) => {
    await db.notes.insert({ id: 1, title: "one" });
    const unknown = await refusal(() =>
      db.notes.insert({ id: 1, title: "two" }, any({ onConflict: { on: "id", zzz: 1 } })),
    );
    expect(unknown.code).toBe("OKM1120");
    expect(unknown.message).toContain("onConflict does not accept the option `zzz`.");
    const returns = await refusal(() =>
      db.notes.insert({ id: 1, title: "two" }, any({ onConflict: { on: "id", return: false } })),
    );
    expect(returns.code).toBe("OKM1120");
    expect(returns.fix.summary).toContain("Pass return: true, or leave it out.");
    const rows = await db.notes.find({ limit: 10 });
    expect(rows.map((row: { title: string }) => row.title)).toEqual(["one"]);
  });
});

postgresTest(gate, "a refused tx option releases the connection", async () => {
  await withNotes(async (db) => {
    // max: 1, so a leaked connection would hang the next call until the test times out.
    const unknown = await refusal(() => db.tx(any({ zzz: 1 }), async () => 1));
    expect(unknown.code).toBe("OKM1120");
    const isolation = await refusal(() => db.tx(any({ isolation: "zzz" }), async () => 1));
    expect(isolation.code).toBe("OKM1120");
    const signal = await refusal(() => db.tx(any({ signal: "x" }), async () => 1));
    expect(signal.code).toBe("OKM1120");

    const done = await db.tx({ isolation: "serializable", timeout: "5s" }, async (inside) => {
      await inside.notes.insert({ id: 1, title: "in tx" });
      return "committed";
    });
    expect(done).toBe("committed");
    expect((await db.notes.find({ limit: 10 })).length).toBe(1);
  });
});

postgresTest(
  gate,
  "notify and advisoryLock refuse inside a real transaction and roll it back",
  async () => {
    await withNotes(async (db) => {
      const extra = await refusal(() =>
        db.tx(async (inside) => {
          await inside.notes.insert({ id: 1, title: "rolled back" });
          await loose(inside).notify("jobs", "payload");
        }),
      );
      expect(extra.code).toBe("OKM1120");
      expect(extra.message).toContain("notify() does not accept");
      expect(extra.fix.summary).toContain("Call notify(channel) with the channel only.");
      expect(await db.notes.find({ limit: 10 })).toEqual([]);

      const lock = await refusal(() =>
        db.tx(async (inside) => {
          await loose(inside).advisoryLock(7, { zzz: 1 });
        }),
      );
      expect(lock.code).toBe("OKM1120");
      expect(lock.message).toContain("advisoryLock() does not accept the option `zzz`.");

      await db.tx(async (inside) => {
        await loose(inside).advisoryLock(7, { timeout: "2s" });
        await loose(inside).notify("jobs");
        await inside.notes.insert({ id: 2, title: "kept" });
      });
      expect((await db.notes.find({ limit: 10 })).length).toBe(1);
    });
  },
);

postgresTest(
  gate,
  "a refused batch option holds no connection and a valid batch runs",
  async () => {
    await withNotes(async (db) => {
      const unknown = await refusal(() =>
        db.batch([db.notes.insert({ id: 1, title: "x" })], any({ zzz: 1 })),
      );
      expect(unknown.code).toBe("OKM1120");
      const timeout = await refusal(() =>
        db.batch([db.notes.insert({ id: 1, title: "x" })], any({ timeout: "soon" })),
      );
      expect(timeout.code).toBe("OKM1120");
      const signal = await refusal(() =>
        db.batch([db.notes.insert({ id: 1, title: "x" })], any({ signal: "x" })),
      );
      expect(signal.code).toBe("OKM1120");
      expect(await db.notes.find({ limit: 10 })).toEqual([]);

      await db.batch(
        [db.notes.insert({ id: 1, title: "a" }), db.notes.insert({ id: 2, title: "b" })],
        {
          timeout: "5s",
        },
      );
      expect((await db.notes.find({ limit: 10 })).length).toBe(2);
    });
  },
);
