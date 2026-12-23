/**
 * Refuses a positive timeout on a driver that cannot cancel.
 *
 * `tx({ timeout })` and `batch({ timeout })` load this with the call. The
 * connect graph does not. The OKM1111 text loads with the lazy error module.
 */

import type { DriverPool } from "../contracts/driver.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let lazyErrorsModule: Promise<typeof import("../adapters/lazy-errors.js")> | undefined;

/**
 * Throws OKM1111 when `timeout` is positive and the driver cannot cancel.
 *
 * @param pool - Driver the call will use
 * @param timeout - Milliseconds, when the caller passed one
 */
export async function refuseUncancellableTimeout(
  pool: DriverPool,
  timeout: number | undefined,
): Promise<void> {
  if (pool.capabilities.cancel === true || timeout === undefined || !(timeout > 0)) return;
  const { refused } = await (lazyErrorsModule ??= import("../adapters/lazy-errors.js"));
  await refused();
}
