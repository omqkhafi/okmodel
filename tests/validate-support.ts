/**
 * Helpers the validation tests share. No database: the pool is a stub that is
 * never reached, because a refused body never waits for the pool.
 */

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/index.js";
import { createClient } from "../src/runtime/client.js";

/** The error a value rejects with. Throws when it does not reject. */
export async function rejection(value: unknown): Promise<OkmError> {
  try {
    await value;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

/** The error a call throws now, not later. Throws when it does not throw. */
export function thrown(call: () => unknown): OkmError {
  try {
    call();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a throw");
}

/** A client over a pool that is never used. */
export function stubClient<S extends Parameters<typeof createClient>[0]>(built: S) {
  const db = createClient(built, {} as DriverPool, { ownsPool: false });
  void db.connected.catch(() => undefined);
  return db;
}
