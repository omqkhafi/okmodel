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
  invalidOption,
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

/** PEM text, or the same bytes. Never a file path. */
export type SslMaterial = string | Uint8Array;

/**
 * A client certificate and its key, or neither.
 *
 * `passphrase` belongs with the key.
 */
type SslPair =
  | {
      readonly cert?: undefined;
      readonly key?: undefined;
      readonly passphrase?: undefined;
    }
  | {
      readonly cert: SslMaterial;
      readonly key: SslMaterial;
      readonly passphrase?: string;
    };

/**
 * TLS material for one connection.
 *
 * `ca` belongs with `verifyCa` or `verifyFull`. `cert` and `key` are a pair.
 * `passphrase` belongs with `key`. A file path is not a member of this type.
 */
export type SslConfig =
  | ({
      readonly mode: typeof Ssl.disable;
      readonly ca?: undefined;
    } & SslPair)
  | ({
      readonly mode: typeof Ssl.require;
      readonly ca?: undefined;
    } & SslPair)
  | ({
      readonly mode: typeof Ssl.verifyCa | typeof Ssl.verifyFull;
      readonly ca?: SslMaterial;
    } & SslPair);

/** An {@link Ssl} member, or {@link SslConfig}. */
export type SslOption = SslMode | SslConfig;

const SSL_WORDS = ["disable", "require", "verify-ca", "verify-full"] as const;
const SSL_FIX =
  'Pass Ssl.disable, Ssl.require, Ssl.verifyCa, or Ssl.verifyFull, or { mode, ca, cert, key, passphrase }. Ssl is exported from "okmodel/pg/postgresjs", "okmodel/pg/pg", and "okmodel/pg/bun".';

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
  "listen",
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
export const LITE_ABSENT = ["listen"];

const GENERATORS = ["uuidv4", "uuidv7", "okid"];
const HOOKS = ["onNotice", "onTransaction", "onError"];

/** Names that stopped being connect options. Each is a value or a function the app imports now. */
const CLOSED = ["namedMax", "routing"];

/**
 * Refuses a connect option this driver does not take, and a value an option does not read.
 *
 * @param options - What the app passed to `connect`
 * @param own - The driver's own option names, listed in the accepted set the error prints
 * @param absent - Shared keys this driver cannot use, such as `listen` on PGlite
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
  // Named before the closed set, so the fix is the new option rather than a bare key list.
  if (given.listenUrl !== undefined) {
    refuseOption("connect()", "listenUrl", accepted, "Use `listen`.");
  }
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
  if (
    own.includes("ssl") &&
    given.ssl !== undefined &&
    readTag(given.ssl, "~ssl", SSL_WORDS) === undefined
  ) {
    if (typeof given.ssl !== "object" || given.ssl === null || Array.isArray(given.ssl)) {
      refuseValue("connect()", "the option `ssl`", given.ssl, SSL_FIX);
    }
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
  if (given.listen !== undefined) readListen(given.listen);
  if (given.driver !== undefined && typeof given.driver === "object" && given.driver !== null) {
    const driver = given.driver as Record<string, unknown>;
    for (const key of ["ssl", "tls", "channelBinding", "channel_binding"] as const) {
      if (driver[key] !== undefined) {
        invalidOption(
          `connect({ driver }) does not accept \`${key}\`.`,
          "Use `ssl`. A TLS key in driver is not passed through.",
        );
      }
    }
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

/** `listen` is a URL, or `{ url, ssl }`. */
function readListen(value: unknown): void {
  if (typeof value === "string") {
    if (value.length === 0) {
      refuseValue(
        "connect()",
        "the option `listen`",
        value,
        "Pass a Postgres URL, or { url, ssl }.",
      );
    }
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue("connect()", "the option `listen`", value, "Pass a Postgres URL, or { url, ssl }.");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "url" && key !== "ssl") {
      refuseOption("connect({ listen })", key, ["url", "ssl"]);
    }
  }
  if (typeof record.url !== "string" || record.url.length === 0) {
    refuseValue("connect({ listen })", "the option `url`", record.url, "Pass a Postgres URL.");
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
  return refuseValue("connect()", "its target", target, TARGET_FIX);
}

const TARGET_FIX =
  'Pass a URL, a pool, or topology({ primary, replicas }) from "okmodel/pg/topology".';

/**
 * Refuses a pool this driver entry did not open, and `ssl` on a pool.
 *
 * A pool with no mark is a test double and stays.
 *
 * @param driver - `pg`, `postgres`, `bun`, `neon`, or `pglite`
 * @param target - The first argument of `connect`
 * @param ssl - `connect({ ssl })`
 * @throws OKM1120 for a foreign pool or for `ssl` on a pool
 */
export function assertOwnPool(driver: string, target: unknown, ssl: unknown): void {
  if (!isPool(target)) return;
  const mark = (target as Record<symbol, unknown>)[Symbol.for("okm.driver.entry")];
  if (typeof mark === "string" && mark !== driver) {
    refuseValue("connect()", "its target", target, TARGET_FIX);
  }
  if (ssl !== undefined) {
    invalidOption(
      "connect() does not take ssl on a pool. ssl belongs to open().",
      "Pass ssl to open(), then connect the pool.",
    );
  }
}

/**
 * Reports whether a URL or an `ssl` value needs the TLS module.
 *
 * A postgres URL with no query and no comma, and an {@link Ssl} member, does not.
 *
 * @param url - Connection target, when it is a string
 * @param ssl - `ssl` from `connect`, `open`, a replica, or `listen`
 * @returns `true` when {@link mapConnection} has to load the module
 */
export function connectionNeedsWork(url: string | undefined, ssl: unknown): boolean {
  if (ssl !== undefined && (typeof ssl !== "object" || ssl === null || !("~ssl" in ssl)))
    return true;
  if (url === undefined) return false;
  return url.includes("?") || url.includes(",") || !/^postgres(ql)?:\/\//i.test(url);
}

/**
 * Loads the URL parser without a `node:` import.
 *
 * `process.getBuiltinModule` is synchronous on Node 22.18 and on Bun. There is
 * no module specifier, so a bundle that never calls this does not read `node:module`.
 *
 * @param caller - `import.meta.url` of the file that is calling
 * @param relative - Path from `caller` to `connection-url.js`
 * @returns The parser module
 */
function loadConnection(
  caller: string,
  relative: string,
): {
  prepareConnection(
    url: string,
    driver: "pg" | "postgres" | "bun",
    own: SslOption | undefined,
    fallback: SslOption | undefined,
  ): {
    readonly wire: string;
    readonly ssl?: unknown;
    readonly channelBinding?: "disable" | "prefer" | "require";
  };
} {
  const builtin = (
    globalThis as {
      process?: {
        getBuiltinModule?: (id: string) => {
          createRequire?: (from: string) => (id: string) => {
            prepareConnection: (
              url: string,
              driver: "pg" | "postgres" | "bun",
              own: SslOption | undefined,
              fallback: SslOption | undefined,
            ) => {
              readonly wire: string;
              readonly ssl?: unknown;
              readonly channelBinding?: "disable" | "prefer" | "require";
            };
          };
        };
      };
    }
  ).process?.getBuiltinModule?.("node:module");
  const create = builtin?.createRequire;
  if (typeof create !== "function") {
    throw new OkmError("OKM1120", "A connection URL with a query needs Node's module loader.", {
      fix: { summary: "Connect without a query, or run on Node or Bun." },
    });
  }
  return create(caller)(relative);
}

/**
 * Maps a URL and `ssl` to the native options a driver opens.
 *
 * A constant {@link Ssl} and a URL with no query stay on {@link sslFor}. Every
 * other form loads `connection-url.ts`.
 *
 * @param caller - `import.meta.url` of the file that is calling
 * @param driver - Which pool will open
 * @param url - Connection URL
 * @param ssl - Winning `ssl`
 * @param relative - Path from `caller` to `connection-url.js`
 * @returns The URL the driver opens, and native TLS options
 */
export function mapConnection(
  caller: string,
  driver: "pg" | "postgres" | "bun",
  url: string,
  ssl: unknown,
  relative = "../connection-url.js",
): {
  readonly url: string;
  readonly ssl?: unknown;
  readonly channelBinding?: "disable" | "prefer" | "require";
} {
  if (!connectionNeedsWork(url, ssl)) {
    return ssl === undefined ? { url } : { url, ssl: nativeSsl(driver, ssl as SslMode) };
  }
  const loaded = loadConnection(caller, relative);
  const prepared = loaded.prepareConnection(url, driver, ssl as SslOption | undefined, undefined);
  return {
    url: prepared.wire,
    ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
    ...(prepared.channelBinding !== undefined ? { channelBinding: prepared.channelBinding } : {}),
  };
}

/**
 * The listen socket's original URL and its native TLS.
 *
 * The stored URL is the one pooler detection reads. The socket opens the
 * mapped URL, with TLS parameters removed.
 *
 * @param caller - `import.meta.url` of the connect entry
 * @param driver - Which listen connection will open
 * @param listen - `connect({ listen })`
 * @param connectSsl - `connect({ ssl })`
 * @param target - The connect target, used when `listen` is absent
 * @returns Fields for the client session
 */
export function listenFields(
  caller: string,
  driver: "pg" | "postgres" | "bun",
  listen: unknown,
  connectSsl: unknown,
  target: unknown,
): {
  readonly listenUrl?: string;
  readonly listenTls?: {
    readonly url: string;
    readonly ssl?: unknown;
    readonly channelBinding?: "disable" | "prefer" | "require";
  };
} {
  const chosen = listenChoice(listen, target);
  if (chosen === undefined) return {};
  const mapped = mapConnection(caller, driver, chosen.url, chosen.ssl ?? connectSsl);
  const tls =
    mapped.ssl !== undefined || mapped.channelBinding !== undefined || mapped.url !== chosen.url;
  return {
    listenUrl: chosen.url,
    ...(tls
      ? {
          listenTls: {
            url: mapped.url,
            ...(mapped.ssl !== undefined ? { ssl: mapped.ssl } : {}),
            ...(mapped.channelBinding !== undefined
              ? { channelBinding: mapped.channelBinding }
              : {}),
          },
        }
      : {}),
  };
}

function listenChoice(
  listen: unknown,
  target: unknown,
): { readonly url: string; readonly ssl?: unknown } | undefined {
  if (typeof listen === "string") return { url: listen };
  if (typeof listen === "object" && listen !== null && "url" in listen) {
    const record = listen as { readonly url?: unknown; readonly ssl?: unknown };
    if (typeof record.url === "string") {
      return record.ssl === undefined ? { url: record.url } : { url: record.url, ssl: record.ssl };
    }
  }
  return typeof target === "string" ? { url: target } : undefined;
}

function nativeSsl(driver: "pg" | "postgres" | "bun", value: SslMode): unknown {
  if (driver === "pg") return sslFor("pg", value);
  if (driver === "postgres") return sslFor("postgres", value);
  return sslFor("bun", value);
}
