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
import type {
  DriverCapabilities,
  DriverPool,
  DriverStats,
  DriverTimeouts,
} from "../contracts/driver.js";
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

// One `import()` per module: Bun can run the callbacks of two out of order.
let connectionUrlModule: Promise<typeof import("./connection-url.js")> | undefined;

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
/** Old connect keys and the name that replaced each one. */
const OLD_CONNECT: Readonly<Record<string, string>> = { hookm: "observe" };

const BASE = [
  "schema",
  "listen",
  "session",
  "readOnly",
  "writeSql",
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
  "observe",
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
  closedKeys("connect()", given, accepted, undefined, OLD_CONNECT);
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
  if (given.observe !== undefined) {
    if (!Array.isArray(given.observe)) {
      refuseValue(
        "connect()",
        "the option `observe`",
        given.observe,
        "Pass an array of observers.",
      );
    }
    for (const item of given.observe) {
      const hook = objectOf(
        item,
        "connect({ observe })",
        "one hook",
        "Pass { onNotice, onTransaction, onError }.",
      );
      closedKeys("connect({ observe })", hook, HOOKS);
      for (const key of HOOKS) {
        if (hook[key] !== undefined && typeof hook[key] !== "function") {
          refuseValue(
            "connect({ observe })",
            `the option \`${key}\``,
            hook[key],
            "Pass a function.",
          );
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
 * Drops `dataDir` and `role` that a topology passes into every driver's `open`.
 *
 * postgres.js, node-postgres, and Bun.sql refuse a key they do not take.
 * `dataDir` belongs to PGlite and `role` belongs to routing.
 *
 * @param config - The object about to be checked and opened
 * @returns The same object when those keys are absent
 */
export function poolOpenConfig<T extends object>(config: T): T {
  if (!("dataDir" in config) && !("role" in config)) return config;
  const next = { ...(config as Record<string, unknown>) };
  delete next.dataDir;
  delete next.role;
  return next as T;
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
 * A pool with no mark is a test double and stays. A marked pool from another entry is refused, and so is `ssl` on a pool.
 *
 * @param driver - `pg`, `postgres`, `bun`, `neon`, or `pglite`
 * @param target - The first argument of `connect`
 * @param ssl - `connect({ ssl })`
 * @throws OKM1120 for a foreign pool or for `ssl` on a pool
 */
export function assertOwnPool(driver: string, target: unknown, ssl: unknown): void {
  if (!isPool(target)) return;
  const mark = (target as Record<symbol, unknown>)[Symbol.for("okm.driver.entry")];
  if (typeof mark === "string" && mark !== driver)
    refuseValue("connect()", "its target", target, TARGET_FIX);
  if (ssl !== undefined) invalidOption("ssl belongs to open().", "Pass ssl to open().");
}

/**
 * Reports whether a URL or an `ssl` value needs the TLS module.
 *
 * A postgres URL with no query and no comma, and an {@link Ssl} member, does not.
 *
 * @param url - Connection target, when it is a string
 * @param ssl - `ssl` from `connect`, `open`, a replica, or `listen`
 * @returns `true` when the URL parser has to load
 */
export function connectionNeedsWork(url: string | undefined, ssl: unknown): boolean {
  if (ssl !== undefined && (typeof ssl !== "object" || ssl === null || !("~ssl" in ssl)))
    return true;
  if (url === undefined) return false;
  return url.includes("?") || url.includes(",") || !/^postgres(ql)?:\/\//i.test(url);
}

/**
 * Reports whether `connect` has to load the URL parser before the pool opens.
 *
 * The parser loads when `ssl` is an object, `listen` is given, a URL has a query,
 * a replica carries `ssl`, or `driver` hides a TLS key.
 *
 * @param target - First argument of `connect`
 * @param options - `ssl`, `listen`, and `driver` from the call
 * @returns `true` when the lazy module has to run
 */
export function targetNeedsParser(
  target: unknown,
  options: { readonly listen?: unknown; readonly ssl?: unknown; readonly driver?: unknown },
): boolean {
  if (options.listen !== undefined || driverHidesTls(options.driver)) return true;
  if (connectionNeedsWork(typeof target === "string" ? target : undefined, options.ssl))
    return true;
  if (typeof target !== "object" || target === null) return false;
  const record = target as { readonly primary?: unknown; readonly replicas?: unknown };
  if (typeof record.primary === "string" && connectionNeedsWork(record.primary, options.ssl)) {
    return true;
  }
  if (!Array.isArray(record.replicas)) return false;
  for (const replica of record.replicas) {
    if (typeof replica === "string" && connectionNeedsWork(replica, options.ssl)) return true;
    if (typeof replica === "object" && replica !== null) {
      const endpoint = replica as { readonly url?: unknown; readonly ssl?: unknown };
      const url = typeof endpoint.url === "string" ? endpoint.url : undefined;
      if (connectionNeedsWork(url, endpoint.ssl ?? options.ssl)) return true;
    }
  }
  return false;
}

/**
 * Loads the URL parser through a specifier a bundler can see.
 *
 * A missing chunk is OKM1120. The caller never sees `MODULE_NOT_FOUND`.
 *
 * @returns The parser module
 */
export function loadConnectionUrl(): Promise<typeof import("./connection-url.js")> {
  return (connectionUrlModule ??= import("./connection-url.js")).then(
    (mod) => mod,
    (error: unknown) => {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
      if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
        throw new OkmError("OKM1120", "The connection URL parser is not in this bundle.", {
          cause: error,
          fix: { summary: "Bundle the dynamic import of the URL parser with the connect entry." },
        });
      }
      throw error;
    },
  );
}

const IDLE_STATS: DriverStats = { size: 0, idle: 0, inflight: 0, waiting: 0 };
const FORWARDED = ["execute", "batch", "reserve", "listen", "outcome"] as const;
/** Only the postgres.js pool describes a statement, so only its waiting pool carries `describe`. */
const FORWARDED_POSTGRES = [
  "execute",
  "batch",
  "reserve",
  "listen",
  "outcome",
  "describe",
] as const;

/** A pool method the client calls, forwarded once the real pool exists. */
type Forwarded = (...args: unknown[]) => unknown;

/**
 * Returns a pool whose calls wait until `ready` opens the real one.
 *
 * `connect` stays synchronous. The URL parser loads on the first call, and on
 * `connected`. `close` settles when that parser refuses, because no pool was
 * opened. A bundler follows the dynamic import inside `ready`.
 *
 * @param ready - The real pool, after the parser has run
 * @param capabilities - The driver's declared capabilities
 * @param kind - Listen socket kind: 1 postgres.js, 2 node-postgres, 4 Bun.sql
 * @returns A pool the client can hold before the parser finishes
 */
export function deferPool(
  ready: Promise<DriverPool>,
  capabilities: DriverCapabilities,
  kind: 1 | 2 | 4,
): DriverPool {
  let inner: DriverPool | undefined;
  const settled = ready.then((pool) => {
    inner = pool;
    return pool;
  });
  settled.catch(() => undefined);
  const pool: Record<string, unknown> = {
    capabilities,
    async *stream(text: string, params: readonly string[] | undefined) {
      const opened = await settled;
      yield* opened.stream!(text, params);
    },
    cancel() {
      if (inner !== undefined) inner.cancel?.();
      else void settled.then((opened) => opened.cancel?.());
    },
    stats: () => (inner === undefined ? IDLE_STATS : inner.stats()),
    close: (graceMs?: number) =>
      settled.then(
        (opened) => (opened as { close(graceMs?: number): Promise<void> }).close(graceMs),
        () => undefined,
      ),
  };
  for (const name of kind === 1 ? FORWARDED_POSTGRES : FORWARDED) {
    pool[name] = (...args: unknown[]) =>
      settled.then((opened) => (opened[name] as Forwarded)(...args));
  }
  Object.defineProperty(pool, Symbol.for("okm.w"), { value: kind });
  Object.defineProperty(pool, Symbol.for("okm.driver.entry"), {
    value: kind === 1 ? "postgres" : kind === 2 ? "pg" : "bun",
  });
  return pool as unknown as DriverPool;
}

/** Which pooled driver is opening. */
type PooledDriver = "pg" | "postgres" | "bun";

/** Listen socket kind: 1 postgres.js, 2 node-postgres, 4 Bun.sql. */
type PooledKind = 1 | 2 | 4;

/** Options the shared parser branch reads. The driver's own fields pass through. */
type DeferredOptions = {
  readonly schema: unknown;
  readonly listen?: unknown;
  readonly ssl?: unknown;
  readonly prepared?: unknown;
  readonly driver?: unknown;
  readonly searchPath?: string;
  readonly catalogDir?: string;
};

/** Search path, resolved when the parser runs. */
type ResolvePath = (options: {
  readonly searchPath?: string | undefined;
  readonly catalogDir?: string | undefined;
}) => string | undefined;

/** Adapter `open`, past URL parsing. */
type OpenPool = (config: Record<string, unknown>) => DriverPool;

/** Bun marks the waiting pool and the pool the parser opens. */
type MarkPool = (pool: DriverPool, outer: boolean) => void;

/** `createClient`. The cast at the call site is erased. */
type CreateClient = (schema: unknown, pool: DriverPool, session: object, owned: boolean) => unknown;

/**
 * Session fields for a constant {@link Ssl} and a URL with no query.
 *
 * A plain URL copies itself onto `listenUrl`. `ssl` is mapped with {@link sslFor},
 * because this path does not load the parser.
 *
 * @param driver - Which listen socket will open
 * @param options - The connect options
 * @param target - URL, pool, or topology
 * @param ssl - `connect({ ssl })`, an {@link Ssl} member or absent
 * @returns Options plus the listen URL, and native TLS when `ssl` is set
 */
export function plainSession(
  driver: PooledDriver,
  options: object,
  target: unknown,
  ssl: unknown,
): object {
  const endpoint = stringPrimary(target) ?? target;
  if (typeof endpoint !== "string") return options;
  if (ssl === undefined) return { ...options, targetUrl: endpoint, listenUrl: endpoint };
  return {
    ...options,
    targetUrl: endpoint,
    listenUrl: endpoint,
    listenTls: { url: endpoint, ssl: nativeSsl(driver, ssl) },
  };
}

/**
 * The one parser branch for postgres.js, node-postgres, and Bun.sql.
 *
 * A string URL returns a client now. The pool waits for the parser. A topology
 * returns the promise the parser's topology helper returns.
 *
 * @param driver - Which client is opening
 * @param kind - Listen socket kind
 * @param target - URL, pool, or topology
 * @param options - The connect options
 * @param capabilities - The driver's declared capabilities
 * @param openPool - The adapter opener, past URL parsing
 * @param open - The driver's `open`, which a topology calls per endpoint
 * @param resolvePath - Search path, read when the parser runs
 * @param create - `createClient`
 * @param mark - Bun marks the wrapper and the opened pool
 * @returns The client, or a promise of one for a topology
 */
export function connectDeferred(
  driver: PooledDriver,
  kind: PooledKind,
  target: unknown,
  options: DeferredOptions,
  capabilities: DriverCapabilities,
  openPool: OpenPool,
  open: (config: never) => unknown,
  resolvePath: ResolvePath,
  create: CreateClient,
  mark?: MarkPool,
): unknown {
  if (isTopology(target)) {
    return loadConnectionUrl().then((mod) => mod.finishTopology(driver, target, options, open));
  }
  const box = listenSeed(options.listen, options.ssl, target);
  const pool = deferPool(
    loadConnectionUrl().then((mod) => {
      const opened = mod.openParsed(
        driver,
        target,
        options,
        resolvePath(options),
        box,
        (config) => {
          const next = openPool(config);
          mark?.(next, false);
          return next;
        },
      );
      return opened;
    }),
    capabilities,
    kind,
  );
  mark?.(pool, true);
  return create(options.schema, pool, slowSession(options, target, box), !isPool(target));
}

/**
 * Opens a pool after the URL parser runs, and returns the waiting pool now.
 *
 * @param driver - Which client is opening
 * @param kind - Listen socket kind
 * @param config - What `open` was given
 * @param capabilities - The driver's declared capabilities
 * @param openPool - The adapter opener
 * @param mark - Bun marks the wrapper and the opened pool
 * @returns A pool whose calls wait for the parser
 */
export function openDeferred(
  driver: PooledDriver,
  kind: PooledKind,
  config: { readonly url: string; readonly ssl?: SslOption },
  capabilities: DriverCapabilities,
  openPool: OpenPool,
  mark?: MarkPool,
): DriverPool {
  const pool = deferPool(
    loadConnectionUrl().then((mod) => {
      const opened = mod.openPrepared(driver, config, openPool);
      mark?.(opened, false);
      return opened;
    }),
    capabilities,
    kind,
  );
  mark?.(pool, true);
  return pool;
}

function nativeSsl(driver: PooledDriver, ssl: unknown): unknown {
  if (driver === "pg") return sslFor("pg", ssl as SslMode);
  if (driver === "bun") return sslFor("bun", ssl as SslMode);
  return sslFor("postgres", ssl as SslMode);
}

function stringPrimary(target: unknown): string | undefined {
  if (typeof target !== "object" || target === null || !("primary" in target)) return undefined;
  const primary = (target as { readonly primary?: unknown }).primary;
  return typeof primary === "string" ? primary : undefined;
}

/** A TLS key in `driver` is refused by the parser, so the gate loads it. */
function driverHidesTls(driver: unknown): boolean {
  if (typeof driver !== "object" || driver === null) return false;
  const record = driver as Record<string, unknown>;
  return (
    record.ssl !== undefined ||
    record.tls !== undefined ||
    record.channelBinding !== undefined ||
    record.channel_binding !== undefined
  );
}

/**
 * The listen URL and the still-unmapped `ssl`.
 *
 * The parser replaces `ssl` with the native value. A plain connect never calls this.
 */
function listenSeed(
  listen: unknown,
  connectSsl: unknown,
  target: unknown,
): { url: string; ssl?: unknown } | undefined {
  let url: string | undefined;
  let own: unknown;
  if (typeof listen === "string") url = listen;
  else if (typeof listen === "object" && listen !== null) {
    const record = listen as { readonly url?: unknown; readonly ssl?: unknown };
    if (typeof record.url === "string") url = record.url;
    if ("ssl" in record) own = record.ssl;
  }
  if (url === undefined && typeof target === "string") url = target;
  if (url === undefined) return undefined;
  const ssl = own !== undefined ? own : connectSsl;
  return ssl === undefined ? { url } : { url, ssl };
}

function slowSession(
  options: object,
  target: unknown,
  box: { readonly url: string; readonly ssl?: unknown } | undefined,
): object {
  const url = typeof target === "string" ? target : undefined;
  if (box === undefined)
    return url === undefined ? options : { ...options, targetUrl: url, listenUrl: url };
  return {
    ...options,
    ...(url !== undefined ? { targetUrl: url } : {}),
    listenUrl: box.url,
    listenTls: box,
  };
}
