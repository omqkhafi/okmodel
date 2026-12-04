/**
 * What a reserved connection sends when it is released.
 *
 * `RESET ALL`, the restore of the startup `search_path` when the client has one, and
 * `pg_advisory_unlock_all()` leave in one message: a release is one round trip. PGlite takes one
 * statement per query, so it still gets them one at a time. It has one session and no pooler, and
 * the reset used to drop its path too.
 */

import { expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { resetSession, restorePath } from "../src/adapters/pg/reserved.js";

/** The statements `resetSession` sends, in order. */
async function sent(depth: number, searchPath?: string, joined?: boolean): Promise<string[]> {
  const texts: string[] = [];
  await resetSession(
    depth,
    (text) => {
      texts.push(text);
      return Promise.resolve();
    },
    searchPath,
    joined,
  );
  return texts;
}

test("a client with no startup path resets in one message", async () => {
  expect(await sent(0)).toEqual(["RESET ALL; SELECT pg_advisory_unlock_all()"]);
  expect(await sent(1)).toEqual(["ROLLBACK", "RESET ALL; SELECT pg_advisory_unlock_all()"]);
});

test("a client with a startup path restores it between RESET ALL and the unlock, in one message", async () => {
  expect(await sent(0, '"billing"')).toEqual([
    `RESET ALL; SELECT set_config('search_path', '"billing"', false); SELECT pg_advisory_unlock_all()`,
  ]);
  expect(await sent(0, '"app", public')).toEqual([
    `RESET ALL; SELECT set_config('search_path', '"app", public', false); SELECT pg_advisory_unlock_all()`,
  ]);
});

test("a driver that takes one statement per query gets them one at a time", async () => {
  expect(await sent(0, undefined, false)).toEqual(["RESET ALL", "SELECT pg_advisory_unlock_all()"]);
});

test("a failed reset rolls back and sends the same message once more", async () => {
  const texts: string[] = [];
  let calls = 0;
  await resetSession(0, (text) => {
    texts.push(text);
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("boom")) : Promise.resolve();
  });
  expect(texts).toEqual([
    "RESET ALL; SELECT pg_advisory_unlock_all()",
    "ROLLBACK",
    "RESET ALL; SELECT pg_advisory_unlock_all()",
  ]);
});

test("a quote in the path is doubled", () => {
  expect(restorePath("it's")).toBe(`SELECT set_config('search_path', 'it''s', false)`);
});

test("PGlite keeps its search path after a reserved release", async () => {
  const pool = await open({ searchPath: '"ns", public' });
  try {
    await pool.execute('create schema "ns"');
    if (pool.reserve === undefined) throw new Error("PGlite reserves");
    const connection = await pool.reserve();
    await connection.execute("select 1");
    await connection.release();
    const shown = await pool.execute("show search_path");
    expect(shown.rows).toEqual([['"ns", public']]);
  } finally {
    await pool.close();
  }
});
