/**
 * PGlite refuses a positive `timeout` (D224, D239). Bun.sql cancels
 * (decision:bun-sql-cancels-and-honours-timeouts).
 *
 * It cannot cancel a statement that is already running. `timeout: 0` stays
 * kind `timeout`. A `signal` on its own still runs.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { DriverError } from "../src/adapters/error.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";

const notes = table("notes", { id: t.integer().primaryKey() });
const app = schema({ tables: [notes] });

test("PGlite throws OKM1111 for a positive timeout and still runs a signal", async () => {
  const pool = await openPglite();
  try {
    let thrown: unknown;
    try {
      await pool.execute("select 1", undefined, { timeout: 50 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OkmError);
    if (thrown instanceof OkmError) {
      expect(thrown.code).toBe("OKM1111");
      expect(thrown.kind).toBe("invalid");
      expect(thrown.message).toContain("`timeout`");
    }

    const immediate = await failure(pool.execute("select 1", undefined, { timeout: 0 }));
    expect(immediate).toBeInstanceOf(DriverError);
    if (immediate instanceof DriverError) expect(immediate.kind).toBe("timeout");

    const ran = await pool.execute("select 1", undefined, { signal: new AbortController().signal });
    expect(String(ran.rows[0]?.[0])).toBe("1");
  } finally {
    await pool.close();
  }
});

test("PGlite tx and batch refuse a positive timeout and still accept a signal", async () => {
  const db = await connectPglite(undefined, { schema: app });
  try {
    const timed = await failure(db.tx({ timeout: 50 }, async () => undefined));
    expect(timed).toBeInstanceOf(OkmError);
    if (timed instanceof OkmError) {
      expect(timed.code).toBe("OKM1111");
      expect(timed.kind).toBe("invalid");
      expect(timed.message).toContain("`timeout`");
    }
    const batched = await failure(db.batch([], { timeout: 50 }));
    expect(batched).toBeInstanceOf(OkmError);
    if (batched instanceof OkmError) {
      expect(batched.code).toBe("OKM1111");
      expect(batched.message).toContain("`timeout`");
    }
    const ran = await db.tx({ signal: new AbortController().signal }, async () => "ok");
    expect(ran).toBe("ok");
  } finally {
    await db.close();
  }
});

async function failure(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
    return undefined;
  } catch (error) {
    return error;
  }
}
