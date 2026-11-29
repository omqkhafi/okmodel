/**
 * An in-memory PGlite database for one Run press.
 *
 * Rows stay objects so introspection can read them. The OKModel adapter
 * asks for arrays and drops the names, so Run talks to PGlite directly.
 */

import { PGlite } from "@electric-sql/pglite";

import type { RunDatabase, RunQuery } from "./execute.js";

/**
 * Opens a database in memory and closes it on {@link RunDatabase.close}.
 */
export async function openMemoryDatabase(): Promise<RunDatabase> {
  const db = new PGlite();
  await db.waitReady;
  let closed = false;
  const query = async (
    text: string,
    params?: readonly string[],
  ): Promise<readonly Record<string, unknown>[]> => {
    const result = await db.query<Record<string, unknown>>(
      text,
      params === undefined ? [] : [...params],
    );
    return result.rows;
  };
  const runner: RunQuery = {
    query,
    isolate(body) {
      return isolate(db, runner, body);
    },
  };
  return {
    exec: async (sql) => {
      await db.exec(sql);
    },
    query,
    isolate: (body) => isolate(db, runner, body),
    async close() {
      if (closed) return;
      closed = true;
      await db.close();
    },
  };
}

/**
 * Runs `body` inside a transaction that always rolls back.
 *
 * @param db - The open database
 * @param runner - Query functions `body` receives
 * @param body - Statements that must not be kept
 */
async function isolate<T>(
  db: PGlite,
  runner: RunQuery,
  body: (query: RunQuery) => Promise<T>,
): Promise<T> {
  await db.exec("begin");
  try {
    return await body(runner);
  } finally {
    await db.exec("rollback");
  }
}
