/**
 * What a driver's `connect` was given as its first argument.
 *
 * A pool the app opened, the value `topology()` returned, or a URL. The old
 * `{ primary, replicas }` object is refused with OKM1950, so the core never
 * guesses a shape.
 */

import type { DriverPool } from "../contracts/driver.js";
import type { TopologyFeature } from "../contracts/feature.js";
import { removedReplicas } from "./removed.js";

/** Reports whether the target is a pool the app opened. */
export function isPool(target: unknown): target is DriverPool {
  return (
    typeof target === "object" && target !== null && "execute" in target && "capabilities" in target
  );
}

/**
 * Reports whether the target is the value `topology()` returned.
 *
 * @param target - First argument of `connect`
 * @returns `false` for a URL, a pool, or no target
 * @throws OKM1950 for an object that is neither a pool nor a topology value
 */
export function isTopology(target: unknown): target is TopologyFeature {
  if (typeof target !== "object" || target === null || isPool(target)) return false;
  if ((target as { readonly "~feature"?: unknown })["~feature"] === "topology") return true;
  return removedReplicas();
}
