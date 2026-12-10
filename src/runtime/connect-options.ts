/**
 * What `connect` takes (OKM1120).
 *
 * Every driver's `connect` calls {@link checkConnect} first, so an option the call does not take
 * is one refusal with one text, before a pool opens. The accepted names are the shared keys plus
 * the driver's own list. A library option okmodel does not model goes in `driver` and is passed
 * through. A key the driver cannot use is refused, with a did-you-mean when a name is close.
 * See decision:connect-closes-its-keys-per-driver. {@link isTopology} and {@link isPool} read the
 * first argument: a pool, or the value `topology()` returned.
 */

import { OkmError } from "../contracts/error.js";
import type { DriverPool, DriverTimeouts } from "../contracts/driver.js";
import type { TopologyFeature } from "../contracts/feature.js";
import {
  closedKeys,
  closedValue,
  namedMode,
  readTag,
  refuseOption,
  refuseValue,
  requireDuration,
} from "../contracts/option.js";

/**
 * TLS for `connect({ ssl })` on postgres.js, node-postgres, and Bun.sql.
 *
 * The member means the same thing on every driver. `require` encrypts and does not verify the
 * certificate. `verifyCa` checks the certificate and not the host name. `verifyFull` checks both.
 * `disable` leaves the connection in the clear. A driver that cannot do one of these refuses it.
 */
export const Ssl = {
  /** Do not use TLS. */
  disable: Object.freeze({ "~ssl": "disable" as const }),
  /**
   * Encrypt, and do not verify the server certificate.
   *
   * node-postgres is given `rejectUnauthorized: false`, because its string `require` verifies.
   */
  require: Object.freeze({ "~ssl": "require" as const }),
  /** Encrypt, verify the certificate against a trusted CA, and skip the host name. */
  verifyCa: Object.freeze({ "~ssl": "verify-ca" as const }),
  /** Encrypt, verify the certificate, and check the host name. */
  verifyFull: Object.freeze({ "~ssl": "verify-full" as const }),
};
Object.freeze(Ssl);

/** One member of {@link Ssl}. */
export type SslMode = (typeof Ssl)[keyof typeof Ssl];

const SSL_WORDS = ["disable", "require", "verify-ca", "verify-full"] as const;
const SSL_FIX =
  'Pass Ssl.disable, Ssl.require, Ssl.verifyCa, or Ssl.verifyFull from "okmodel/pg/postgresjs", "okmodel/pg/pg", or "okmodel/pg/bun".';

/** What node-postgres should receive for one {@link Ssl} member. */
export type NodeSsl =
  | boolean
  | {
      readonly rejectUnauthorized: boolean;
      readonly checkServerIdentity?: () => undefined;
    };

/** What postgres.js should receive for one {@link Ssl} member. */
export type PostgresSsl =
  | "disable"
  | "require"
  | "verify-full"
  | { readonly checkServerIdentity: () => undefined };

/** What Bun.sql should receive for one {@link Ssl} member. */
export type BunSsl = "disable" | "require" | "verify-ca" | "verify-full";

/**
 * Maps one {@link Ssl} member to the value that driver already understands.
 *
 * @param driver - Which pool will open
 * @param value - `connect({ ssl })`
 * @returns The driver's TLS option
 */
export function sslFor(driver: "pg", value: SslMode): NodeSsl;
export function sslFor(driver: "postgres", value: SslMode): PostgresSsl;
export function sslFor(driver: "bun", value: SslMode): BunSsl;
export function sslFor(
  driver: "pg" | "postgres" | "bun",
  value: SslMode,
): NodeSsl | PostgresSsl | BunSsl {
  const mode = readTag(value, "~ssl", SSL_WORDS);
  if (mode === undefined) {
    return refuseValue("connect()", "the option `ssl`", value, SSL_FIX);
  }
  if (driver === "bun") return mode;
  if (driver === "pg") {
    if (mode === "disable") return false;
    if (mode === "require") return { rejectUnauthorized: false };
    if (mode === "verify-ca") {
      return { rejectUnauthorized: true, checkServerIdentity: () => undefined };
    }
    return true;
  }
  if (mode === "disable") return "disable";
  if (mode === "require") return "require";
  if (mode === "verify-ca") return { checkServerIdentity: () => undefined };
  return "verify-full";
}

/** The options every driver's `connect` takes, with the two a topology adds. */
const BASE = [
  "schema",
  "listenUrl",
  "session",
  "catalog",
  "catalogDir",
  "logger",
  "errors",
  "http",
  "includeValues",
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

/** The driver options of Neon. `mode` is refused; the transport is `Neon.http` or `Neon.ws`. */
export const NEON = ["transport", "max", "idleTimeout", "prepared", "searchPath"];

const TIMEOUT_KEYS = ["acquire", "statement", "transaction", "idleInTransaction"] as const;

/** The driver options of PGlite. It has no pool, so `max` is not one of them. */
export const LITE = ["searchPath"];

/** Keys from {@link BASE} that PGlite cannot use. */
export const LITE_ABSENT = ["listenUrl"];

const GENERATORS = ["uuidv4", "uuidv7", "okid"];
const HOOKS = ["onNotice", "onTransaction", "onError"];

/** Names that stopped being connect options. Each is a value or a function the app imports now. */
const CLOSED = ["namedMax", "routing"];

/**
 * Refuses a connect option this driver does not take, and a value an option does not read.
 *
 * @param options - What the app passed to `connect`
 * @param own - The driver's own option names, listed in the accepted set the error prints
 * @param absent - Shared keys this driver cannot use, such as `listenUrl` on PGlite
 * @throws OKM1120 for a name that is not an option, or a value an option does not take
 */
export function checkConnect(
  options: unknown,
  own: readonly string[],
  absent: readonly string[] = [],
): void {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new OkmError("OKM1120", "connect() needs an options object that names a schema.", {
      fix: { summary: "Pass connect(target, { schema })." },
    });
  }
  const accepted = [...BASE, ...own, "driver"].filter((key) => !absent.includes(key));
  const given = options as Record<string, unknown>;
  if (given.idleTimeoutMs !== undefined) {
    refuseOption("connect()", "idleTimeoutMs", [...BASE, ...own]);
  }
  for (const key of CLOSED) {
    if (given[key] !== undefined) {
      refuseOption("connect()", key, accepted, `\`${key}\` is not a connect option any more.`);
    }
  }
  // Named before the closed set, so the fix is specific instead of a bare key list.
  if (given.ssl !== undefined && !own.includes("ssl")) {
    refuseOption("connect()", "ssl", [...BASE, ...own], "PGlite and Neon do not take ssl.");
  }
  if (given.prepared !== undefined && !own.includes("prepared")) {
    // decision:one-spelling-per-idea-and-no-silent-form — a driver that never
    // reads `prepared` (PGlite) cannot name statements. The capability table has
    // no named-statement flag; naming is this option, and LITE does not list it.
    if ((given.prepared as { readonly "~feature"?: unknown } | null)?.["~feature"] === "named") {
      refuseValue(
        "connect()",
        "the option `prepared`",
        given.prepared,
        "This driver cannot name statements. Leave prepared out.",
      );
    }
    refuseOption("connect()", "prepared", accepted);
  }
  closedKeys("connect()", given, accepted);
  if (given.schema === undefined) {
    throw new OkmError("OKM1120", "connect() needs a schema.", {
      fix: { summary: "Pass connect(target, { schema })." },
    });
  }
  if (typeof given.schema !== "object" || given.schema === null) {
    refuseValue(
      "connect()",
      "the option `schema`",
      given.schema,
      "Pass the value schema() returns.",
    );
  }
  if (own.includes("ssl")) {
    closedValue("connect()", "ssl", given.ssl, "~ssl", SSL_WORDS, SSL_FIX);
  }
  if (own.includes("prepared")) {
    namedMode(given.prepared, "connect()");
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
  if (errors !== undefined) {
    const record = objectOf(
      errors,
      "connect()",
      "the option `errors`",
      "Pass { http, includeValues }.",
    );
    closedKeys("connect({ errors })", record, ["http", "includeValues"]);
    if (record.includeValues !== undefined && typeof record.includeValues !== "boolean") {
      refuseValue(
        "connect({ errors })",
        "the option `includeValues`",
        record.includeValues,
        "Pass true or false.",
      );
    }
  }
  readRest(given, own);
}

/** The values of the options every driver shares, and the numbers a driver owns. */
function readRest(given: Record<string, unknown>, own: readonly string[]): void {
  if (given.requireMeta !== undefined && typeof given.requireMeta !== "boolean") {
    refuseValue("connect()", "the option `requireMeta`", given.requireMeta, "Pass true or false.");
  }
  // `createClient` reads these at the top level as well as under `errors`.
  if (given.includeValues !== undefined && typeof given.includeValues !== "boolean") {
    refuseValue(
      "connect()",
      "the option `includeValues`",
      given.includeValues,
      "Pass true or false.",
    );
  }
  if (given.http !== undefined) {
    objectOf(
      given.http,
      "connect()",
      "the option `http`",
      "Pass status overrides, such as { unavailable: 503 }.",
    );
  }
  if (given.signal !== undefined && !(given.signal instanceof AbortSignal)) {
    refuseValue("connect()", "the option `signal`", given.signal, "Pass an AbortSignal.");
  }
  if (given.listenUrl !== undefined && typeof given.listenUrl !== "string") {
    refuseValue("connect()", "the option `listenUrl`", given.listenUrl, "Pass a Postgres URL.");
  }
  if (given.searchPath !== undefined && typeof given.searchPath !== "string") {
    refuseValue("connect()", "the option `searchPath`", given.searchPath, "Pass a search path.");
  }
  if (given.warnings !== undefined && typeof given.warnings !== "function") {
    refuseValue(
      "connect()",
      "the option `warnings`",
      given.warnings,
      'Pass what warnings() from "okmodel/warnings" returns.',
    );
  }
  if (given.driver !== undefined) {
    objectOf(
      given.driver,
      "connect()",
      "the option `driver`",
      "Pass the library options okmodel does not model, such as { prepare: false }.",
    );
  }
  if (given.hookm !== undefined) {
    if (!Array.isArray(given.hookm)) {
      refuseValue(
        "connect()",
        "the option `hookm`",
        given.hookm,
        "Pass an array of { onNotice, onTransaction, onError }.",
      );
    }
    for (const item of given.hookm) {
      const hook = objectOf(
        item,
        "connect({ hookm })",
        "one hook",
        "Pass { onNotice, onTransaction, onError }.",
      );
      closedKeys("connect({ hookm })", hook, HOOKS);
      for (const key of HOOKS) {
        if (hook[key] !== undefined && typeof hook[key] !== "function") {
          refuseValue("connect({ hookm })", `the option \`${key}\``, hook[key], "Pass a function.");
        }
      }
    }
  }
  if (given.generators !== undefined) {
    const generators = objectOf(
      given.generators,
      "connect()",
      "the option `generators`",
      "Pass { uuidv4, uuidv7, okid }.",
    );
    closedKeys("connect({ generators })", generators, GENERATORS);
    for (const key of GENERATORS) {
      if (generators[key] !== undefined && typeof generators[key] !== "function") {
        refuseValue(
          "connect({ generators })",
          `the option \`${key}\``,
          generators[key],
          "Pass a function that returns one id.",
        );
      }
    }
  }
  if (own.includes("max") && given.max !== undefined) {
    if (typeof given.max !== "number" || !Number.isInteger(given.max) || given.max < 1) {
      refuseValue("connect()", "the option `max`", given.max, "Pass an integer of 1 or more.");
    }
  }
}

/** A plain object, or OKM1120. */
function objectOf(
  value: unknown,
  where: string,
  what: string,
  fix: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue(where, what, value, fix);
  }
  return value as Record<string, unknown>;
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
