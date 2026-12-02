/**
 * What a reserved connection sends when it is released.
 *
 * A client with a startup `search_path` gets it back in the reset's own message. A client without one
 * sends exactly what it always did. PGlite has one session and no pooler, and the reset used to
 * drop its path too.
 */

import { expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { resetSession, restorePath } from "../src/adapters/pg/reserved.js";

/** The statements `resetSession` sends, in order. */
async function sent(depth: number, searchPath?: string): Promise<string[]> {
  const texts: string[] = [];
  await resetSession(
    depth,
    (text) => {
      texts.push(text);
      return Promise.resolve();
    },
    searchPath,
  );
  return texts;
}

test("a client with no startup path resets exactly as before", async () => {
  expect(await sent(0)).toEqual(["RESET ALL", "SELECT pg_advisory_unlock_all()"]);
  expect(await sent(1)).toEqual(["ROLLBACK", "RESET ALL", "SELECT pg_advisory_unlock_all()"]);
});

test("a client with a startup path restores it in the same message as RESET ALL", async () => {
  expect(await sent(0, '"billing"')).toEqual([
    `RESET ALL; SELECT set_config('search_path', '"billing"', false)`,
    "SELECT pg_advisory_unlock_all()",
  ]);
  expect(await sent(0, '"app", public')).toEqual([
    `RESET ALL; SELECT set_config('search_path', '"app", public', false)`,
    "SELECT pg_advisory_unlock_all()",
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
