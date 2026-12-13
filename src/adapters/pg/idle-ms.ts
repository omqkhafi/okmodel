/**
 * Default and resolution for pool `idleTimeout`.
 *
 * One place so every driver that supports idle close shares the same default
 * and the same duration parser as `connect()`.
 */

import { closedKeys, requireDuration } from "../../contracts/option.js";

/** Default pool idle timeout in milliseconds. */
export const DEFAULT_IDLE_MS = 30_000;

/**
 * Resolves a parsed idle timeout for a pool open.
 *
 * @param value - Milliseconds from {@link readIdleTimeout}. Omitted means {@link DEFAULT_IDLE_MS}
 * @returns Milliseconds passed to the driver. `0` disables idle close
 */
export function idleMs(value: number | undefined): number {
  return value ?? DEFAULT_IDLE_MS;
}

/**
 * Reads `idleTimeout` for `open()` and refuses a key the driver does not take.
 *
 * `idleTimeoutMs` is the name `connect()` already refuses. A number is
 * milliseconds. A duration string uses {@link requireDuration}.
 *
 * @param config - The object `open()` was given
 * @param keys - Keys this `open()` accepts, including `idleTimeout`
 * @returns Milliseconds, or `undefined` when the option is omitted
 * @throws OKM1120 for an unknown key, `idleTimeoutMs`, or a value that is not a duration
 */
export function readIdleTimeout(config: object, keys: readonly string[]): number | undefined {
  closedKeys("open()", config, keys, undefined, { idleTimeoutMs: "idleTimeout" });
  const value = (config as { idleTimeout?: unknown }).idleTimeout;
  if (value === undefined) return undefined;
  return requireDuration(value, "open()", "idleTimeout");
}
