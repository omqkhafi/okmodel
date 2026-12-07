/**
 * The refusal of a connect or client form that became a value (OKM1950), and of
 * `db.watch(channel, handler)`, which became the function `listen` (OKM1948).
 *
 * Before 0.12 the replicas object, `prepared: "named"` with `namedMax`,
 * `routing` beside the target, `db.guarded(fn)`, and a plain function as an
 * observer were data and methods the core read. They are values now: the app
 * imports a function, calls it, and passes what it returns. Each message names
 * the import and the call to write. One function per form, so a bundle keeps
 * only the text of the forms it checks. The two checks `connect` makes on its first argument
 * (a pool, or the value `topology()` returned) sit here too: they refuse the old
 * `{ primary, replicas }` object, and one file is one load for every driver's `connect`.
 */

import { OkmError } from "../contracts/error.js";
import type { DriverPool } from "../contracts/driver.js";
import type { TopologyFeature } from "../contracts/feature.js";
import { removedNamed } from "../contracts/prepared.js";

function refuse(message: string): never {
  throw new OkmError("OKM1950", message, {
    kind: "invalid",
    fix: { summary: "Import the function and pass the value it returns." },
  });
}

/** `connect({ primary, replicas })`. */
export function removedReplicas(): never {
  return refuse(
    'connect() no longer takes a { primary, replicas } object. Import { topology } from "okmodel/pg/topology" and pass topology({ primary, replicas, routing }).',
  );
}

/** `connect(target, { routing })`. */
export function removedRouting(): never {
  return refuse(
    'connect({ routing }) moved into the target. Import { topology } from "okmodel/pg/topology" and pass topology({ primary, replicas, routing }).',
  );
}

/** `db.guarded(fn)`. */
export function removedGuarded(): never {
  return refuse(
    'db.guarded(fn) was removed. Import { guarded } from "okmodel/calls" and write db.use(guarded(fn)).',
  );
}

/** `db.watch(channel, handler)`. A channel is not a table, so it is a function over the client. */
export function removedWatch(): never {
  throw new OkmError(
    "OKM1948",
    'db.watch(channel, handler) was removed. Import { listen } from "okmodel/pg/listen" and write listen(db, channel, handler).',
    { kind: "invalid", fix: { summary: 'Import listen from "okmodel/pg/listen".' } },
  );
}

/** `onWrite` that is not what `writeObserver()` returns. */
export function removedOnWrite(): never {
  return refuse(
    'onWrite takes the value writeObserver() returns. Import { writeObserver } from "okmodel/observe" and write onWrite: writeObserver({ ... }).',
  );
}

/** `onQuery` that is not what `queryObserver()` returns. */
export function removedOnQuery(): never {
  return refuse(
    'onQuery takes the value queryObserver() returns. Import { queryObserver } from "okmodel/observe" and write onQuery: queryObserver({ query }).',
  );
}

/**
 * Refuses the connect options that became values.
 *
 * @param options - What the app passed to `connect`
 */
export function refuseRemoved(options: object): void {
  const { prepared, namedMax, routing } = options as {
    readonly prepared?: unknown;
    readonly namedMax?: unknown;
    readonly routing?: unknown;
  };
  if (prepared === "named" || namedMax !== undefined) removedNamed();
  if (routing !== undefined) removedRouting();
}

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
