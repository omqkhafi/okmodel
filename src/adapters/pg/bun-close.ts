/**
 * Bounded close for a Bun.sql client.
 *
 * Bun 1.4.2 and 1.4.3 can leave `close()` pending after a kill storm
 * (oven-sh/bun#46166). Eight runs of the Bun kill and eviction tests on 1.4.4 did not hang with
 * a plain `close()`, but a race that shows up in some runs is not disproved by that. The bound
 * stays so a caller always gets its turn back.
 */

import type { SQL } from "./bun-sql.js";

/**
 * Closes `sql` and returns when it has closed or after `ms`, whichever is first.
 *
 * A rejection from `close()` is dropped. The timer never outlives the close.
 *
 * @param sql - The client
 * @param ms - The longest the caller waits
 */
export async function closeWithin(sql: SQL, ms: number): Promise<void> {
  const pending = sql.close();
  pending.catch(() => undefined);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    pending.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}
