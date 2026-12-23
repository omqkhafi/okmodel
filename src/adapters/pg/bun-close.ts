/**
 * Bounded close for a Bun.sql client.
 *
 * Bun 1.4.2 and 1.4.3 can leave `close()` pending after a kill storm
 * (oven-sh/bun#46166). Eight runs of the Bun kill and eviction tests on 1.4.4 did not hang with
 * a plain `close()`, but a race that shows up in some runs is not disproved by that. The bound
 * stays so a caller always gets its turn back.
 *
 * `close()` with no `timeout` waits for every statement in flight, forever on a dead peer
 * (decision:close-ends-what-is-still-open-after-five-seconds).
 */

import type { SQL } from "./bun-sql.js";

/**
 * Closes `sql`, ending the statements still running after `ms`.
 *
 * Bun rejects them and closes their sockets at its own `timeout`, so the second bound only
 * covers a `close()` that never settles. A rejection from `close()` is dropped. The timer
 * never outlives the close.
 *
 * @param sql - The client
 * @param ms - How long statements may still finish. `0` ends them at once
 */
export async function closeWithin(sql: SQL, ms: number): Promise<void> {
  const pending = sql.close({ timeout: ms / 1_000 });
  pending.catch(() => undefined);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms + 1_000);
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
