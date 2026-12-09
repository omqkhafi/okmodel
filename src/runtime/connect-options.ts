/**
 * What `connect` takes (OKM1120).
 *
 * Every driver's `connect` calls {@link checkConnect} first, so an option the call does not take
 * is one refusal with one text, before a pool opens. The drivers also take their own options at
 * the top level; a key the driver reads and this file does not name is left alone, so a typo in a
 * driver's own option is not refused here. {@link isTopology} and {@link isPool} read the first
 * argument: a pool, or the value `topology()` returned.
 */

import { OkmError } from "../contracts/error.js";
import type { DriverPool, DriverTimeouts } from "../contracts/driver.js";
import type { TopologyFeature } from "../contracts/feature.js";
import {
  closedKeys,
  namedMode,
  refuseOption,
  refuseValue,
  requireDuration,
} from "../contracts/option.js";

/** The options every driver's `connect` takes, with the two a topology adds. */
const BASE = [
  "schema",
  "listenUrl",
  "session",
  "catalog",
  "catalogDir",
  "logger",
  "errors",
  "requireMeta",
  "generators",
  "signal",
  "timeout",
  "timeouts",
  "hookm",
  "tx",
  "onWrite",
  "warnings",
  "onQuery",
  "limits",
  "onRoute",
  "replicaState",
];

/** The driver options of postgres.js, node-postgres, and Bun.sql. */
export const POOLED = ["max", "idleTimeout", "prepared", "searchPath", "ssl"];

/** The driver options of Neon. */
export const NEON = ["mode", "max", "idleTimeout", "prepared", "searchPath"];

const TIMEOUT_KEYS = ["acquire", "statement", "transaction", "idleInTransaction"] as const;

/** The driver options of PGlite. */
export const LITE = ["max", "searchPath"];

/** Names that stopped being connect options. Each is a value or a function the app imports now. */
const CLOSED = ["namedMax", "routing"];

/**
 * Refuses the connect options this version does not take, and the values it does not read.
 *
 * @param options - What the app passed to `connect`
 * @param own - The driver's own option names, listed in the accepted set the error prints
 * @throws OKM1120 for a name that is no longer an option, or a value an option does not take
 */
export function checkConnect(options: unknown, own: readonly string[]): void {
  if (typeof options !== "object" || options === null) {
    throw new OkmError("OKM1120", "connect() needs an options object that names a schema.", {
      fix: { summary: "Pass connect(target, { schema })." },
    });
  }
  const given = options as Record<string, unknown>;
  if (given.idleTimeoutMs !== undefined) {
    refuseOption("connect()", "idleTimeoutMs", [...BASE, ...own]);
  }
  for (const key of CLOSED) {
    if (given[key] !== undefined) refuseOption("connect()", key, [...BASE, ...own]);
  }
  const named = namedMode(given.prepared, "connect()");
  // decision:one-spelling-per-idea-and-no-silent-form — a driver that never
  // reads `prepared` (PGlite) cannot name statements. The capability table has
  // no named-statement flag; naming is this option, and LITE does not list it.
  if (named !== undefined && !own.includes("prepared")) {
    refuseValue(
      "connect()",
      "the option `prepared`",
      given.prepared,
      "This driver cannot name statements. Leave prepared out.",
    );
  }
  const { onWrite, onQuery, session, errors } = given;
  if (onWrite !== undefined && !has(onWrite, "~emit")) {
    refuseValue(
      "connect()",
      "the option `onWrite`",
      onWrite,
      'Pass what writeObserver() from "okmodel/observe" returns.',
    );
  }
  if (onQuery !== undefined && !has(onQuery, "~query")) {
    refuseValue(
      "connect()",
      "the option `onQuery`",
      onQuery,
      'Pass what queryObserver() from "okmodel/observe" returns.',
    );
  }
  if (session !== undefined && typeof (session as { hook?: unknown } | null)?.hook !== "function") {
    refuseValue(
      "connect()",
      "the option `session`",
      session,
      'Pass what sessionSettings() from "okmodel/session" returns.',
    );
  }
  closedKeys("connect({ errors })", errors, ["http", "includeValues"]);
}

/**
 * Durations `connect` reads, as milliseconds.
 *
 * `startup` is `timeout`, and it bounds only the startup check. `idleTimeoutMs` is `idleTimeout`.
 * `timeouts` is each ceiling. A missing option stays `undefined`.
 *
 * @param options - What the app passed to `connect`
 * @returns The numbers a pool and the startup check use
 */
export function poolConfig(options: object): {
  readonly startup: number | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly timeouts: DriverTimeouts | undefined;
} {
  const value = options as Record<string, unknown>;
  const startup =
    value.timeout === undefined
      ? undefined
      : requireDuration(value.timeout, "connect()", "timeout");
  const idleTimeoutMs =
    value.idleTimeout === undefined
      ? undefined
      : requireDuration(value.idleTimeout, "connect()", "idleTimeout");
  if (value.timeouts === undefined) return { startup, idleTimeoutMs, timeouts: undefined };
  closedKeys("connect({ timeouts })", value.timeouts, TIMEOUT_KEYS);
  const record = value.timeouts as Record<string, unknown>;
  const timeouts: {
    acquire?: number;
    statement?: number;
    transaction?: number;
    idleInTransaction?: number;
  } = {};
  for (const key of TIMEOUT_KEYS) {
    if (record[key] !== undefined) {
      timeouts[key] = requireDuration(record[key], "connect({ timeouts })", key);
    }
  }
  return { startup, idleTimeoutMs, timeouts };
}

/** An observer is a function that carries the mark its helper put on it. */
function has(value: unknown, mark: string): boolean {
  return (
    (typeof value === "function" || (typeof value === "object" && value !== null)) && mark in value
  );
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
 * @throws OKM1120 for an object that is neither a pool nor a topology value
 */
export function isTopology(target: unknown): target is TopologyFeature {
  if (typeof target !== "object" || target === null || isPool(target)) return false;
  if ((target as { readonly "~feature"?: unknown })["~feature"] === "topology") return true;
  return refuseValue(
    "connect()",
    "its target",
    target,
    'Pass a URL, a pool, or topology({ primary, replicas }) from "okmodel/pg/topology".',
  );
}
