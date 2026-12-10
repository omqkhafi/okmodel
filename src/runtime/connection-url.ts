/**
 * One meaning for `ssl` and for the TLS parameters in a connection URL.
 *
 * A dynamic `import()` loads this module when `ssl` is an object, a target
 * carries `ssl`, `listen` is given, or the URL has a query or more than one
 * host. The constant `Ssl` path stays in `sslFor`. See
 * decision:tls-and-the-connection-url-mean-one-thing.
 */

import type { DriverPool } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { invalidOption, refuseOption, refuseValue, readTag } from "../contracts/option.js";
import {
  isPool,
  poolConfig,
  Ssl,
  sslFor,
  type SslMode,
  type SslOption,
} from "./connect-options.js";

/** Which client will open the URL. Neon never receives a native `ssl`. */
export type WireDriver = "pg" | "postgres" | "bun" | "neon-ws" | "neon-http";

/** `channel_binding` after it has been checked. */
export type ChannelBinding = "disable" | "prefer" | "require";

/** What the driver should open, with TLS parameters taken off the URL. */
export type PreparedConnection = {
  /** The URL the caller passed. Pooler detection reads this, including `pgbouncer`. */
  readonly url: string;
  /** The URL the driver opens. TLS parameters and `pgbouncer` are gone. */
  readonly wire: string;
  /** Native TLS option for that driver. Absent on Neon, and when nothing asked for TLS. */
  readonly ssl?: unknown;
  /** Passed to the driver as its own channel-binding option. Absent when the URL has none. */
  readonly channelBinding?: ChannelBinding;
};

const MODES = ["disable", "require", "verify-ca", "verify-full"] as const;
type Mode = (typeof MODES)[number];

const ACCEPTED = "application_name, channel_binding, host, options, sslmode, sslrootcert";
const SSL_FIX =
  'Pass Ssl.disable, Ssl.require, Ssl.verifyCa, or Ssl.verifyFull, or { mode, ca, cert, key, passphrase }. Ssl is exported from "okmodel/pg/postgresjs", "okmodel/pg/pg", and "okmodel/pg/bun".';

const KNOWN: Readonly<Record<string, string>> = {
  connect_timeout:
    "Remove connect_timeout. node-postgres waits for a connection with timeouts.acquire. postgres.js and Bun.sql open the socket with their own 5 second limit, which is not acquire.",
  target_session_attrs: "One URL holds one host; list nodes in replicas.",
  schema: "Pass the schema option to connect(). A URL schema parameter is not read.",
  require_auth: "require_auth is not supported.",
  sslnegotiation: "sslnegotiation is not supported.",
  uselibpqcompat: "Remove uselibpqcompat. sslmode has one meaning here.",
  sslMode: "Use sslmode.",
  channelBinding: "Use channel_binding.",
  sslcert: "Pass ssl: { mode, cert, key, passphrase }.",
  sslkey: "Pass ssl: { mode, cert, key, passphrase }.",
  sslpassword: "Pass ssl: { mode, cert, key, passphrase }.",
};

/**
 * Reads `url` and the two `ssl` values and returns what the driver should open.
 *
 * The target's own `ssl` wins, then `connect`'s `ssl`, then TLS parameters in
 * the URL, then the driver and its environment. The URL is still checked when
 * an option wins, so an unknown parameter is refused rather than ignored.
 *
 * @param url - A `postgres://` URL, or a string that is not one
 * @param driver - Which client will open it
 * @param own - `ssl` on this target: `listen`, a replica, or `open`
 * @param fallback - `connect({ ssl })`, used when `own` is absent
 * @returns The original URL, the URL to open, and native TLS options
 * @throws OKM1120 when a parameter, a value, or `ssl` is not one this driver accepts
 */
export function prepareConnection(
  url: string,
  driver: WireDriver,
  own: SslOption | undefined,
  fallback: SslOption | undefined,
): PreparedConnection {
  const parsed = oneHost(url);
  const winning = readSsl(own ?? fallback, "ssl");
  const query = readQuery(parsed, driver, winning !== undefined);
  if (driver === "neon-http" || driver === "neon-ws") {
    if (own !== undefined || fallback !== undefined) refuse("Neon does not take ssl.", NEON_SSL);
    return {
      url,
      wire: finish(url, parsed, query.drop),
      ...(query.channelBinding !== undefined ? { channelBinding: query.channelBinding } : {}),
    };
  }
  const mode = winning?.mode ?? query.mode;
  const ssl = mode === undefined ? undefined : toNative(driver, { ...winning, mode });
  return {
    url,
    wire: finish(url, parsed, query.drop),
    ...(ssl !== undefined ? { ssl } : {}),
    ...(query.channelBinding !== undefined ? { channelBinding: query.channelBinding } : {}),
  };
}

/**
 * Checks a migrate URL and returns the string postgres.js should open.
 *
 * `pgbouncer` is removed. `sslrootcert=system` stays, because postgres.js
 * already treats it as verify-full on the system store and does not read a
 * file. A parameter this list does not accept is refused before the driver
 * sees it.
 *
 * @param url - The target URL, before a driver opens it
 * @param application - `application_name` to add when the URL has none
 * @returns The URL postgres.js opens
 * @throws OKM1120 for a parameter or TLS value the list does not accept
 */
export function rewriteDriverUrl(url: string, application?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    if (/(?:^|[ ?&])host=/i.test(url)) {
      refuse(
        "A keyword connection string is not a URL okmodel opens.",
        "One URL holds one host; list nodes in replicas.",
      );
    }
    return url;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return url;
  oneHost(url);
  readQuery(parsed, "postgres", false);
  const hint = parsed.searchParams.has("pgbouncer");
  const name = application !== undefined && !parsed.searchParams.has("application_name");
  if (!hint && !name) return url;
  parsed.searchParams.delete("pgbouncer");
  if (name) parsed.searchParams.set("application_name", application);
  return parsed.searchParams.size === 0 ? stripQuery(parsed) : parsed.toString();
}

const NEON_SSL =
  "Remove ssl. The session behind Neon has TLS off, and the client hop is https or wss. An IP address fails: Neon needs the host name for SNI.";

type Material = string | Uint8Array;

type SslFields = {
  readonly mode: Mode;
  readonly ca?: Material;
  readonly cert?: Material;
  readonly key?: Material;
  readonly passphrase?: string;
};

type QueryRead = {
  readonly mode: Mode | undefined;
  readonly channelBinding: ChannelBinding | undefined;
  readonly drop: readonly string[];
};

function oneHost(url: string): URL {
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    refuse(
      "A keyword connection string is not a URL okmodel opens.",
      "One URL holds one host; list nodes in replicas.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    refuse("The connection URL could not be parsed.", "Pass one postgres:// URL.");
  }
  if (parsed.hostname.includes(",")) {
    refuse("This URL names more than one host.", "One URL holds one host; list nodes in replicas.");
  }
  return parsed;
}

function readQuery(parsed: URL, driver: WireDriver, optionWins: boolean): QueryRead {
  const neon = driver === "neon-http" || driver === "neon-ws";
  let mode: Mode | undefined;
  let channelBinding: ChannelBinding | undefined;
  let root = false;
  const drop = ["pgbouncer", "sslmode", "sslrootcert", "channel_binding"];
  for (const [key, value] of parsed.searchParams) {
    if (key === "pgbouncer" || key === "application_name" || key === "options") {
      if (key === "application_name" || key === "options") {
        if (driver === "neon-http") {
          refuse(
            `Neon.http does not use ${key}.`,
            "Remove it, or use Neon.ws. A pooled endpoint can still refuse options itself.",
          );
        }
      }
      continue;
    }
    if (key === "host") {
      if (value.includes(",")) {
        refuse(
          "This URL names more than one host.",
          "One URL holds one host; list nodes in replicas.",
        );
      }
      continue;
    }
    if (key === "sslmode") {
      mode = readMode(value);
      if (neon && mode === "disable") {
        refuse(
          "Neon does not take sslmode=disable.",
          "Use require, verify-ca, or verify-full. They have no effect on the Neon hop.",
        );
      }
      continue;
    }
    if (key === "sslrootcert") {
      if (value !== "system" || neon) {
        refuse(
          "sslrootcert is not a file okmodel reads.",
          neon
            ? "Remove sslrootcert. Neon does not take a CA from the URL."
            : "Pass ssl: { mode, ca }. sslrootcert=system is the only URL form, and only with verify-full or on its own.",
        );
      }
      root = true;
      continue;
    }
    if (key === "channel_binding") {
      channelBinding = readBinding(value, driver);
      continue;
    }
    if (key === "sslcert" || key === "sslkey" || key === "sslpassword") {
      refuse(
        `The URL parameter ${key} is not accepted.`,
        `Pass ssl: { mode, cert, key, passphrase }.`,
      );
    }
    const known = KNOWN[key];
    refuse(
      `The URL parameter ${key} is not accepted.`,
      known === undefined
        ? `Accepted URL parameters: ${ACCEPTED}.`
        : `${known} Accepted URL parameters: ${ACCEPTED}.`,
    );
  }
  if (root) {
    if (mode !== undefined && mode !== "verify-full") {
      refuse(
        "sslrootcert=system is verify-full on the system store.",
        "Use sslmode=verify-full, or omit sslmode. Any other mode is ssl: { mode, ca }.",
      );
    }
    mode = "verify-full";
  }
  if (optionWins) mode = undefined;
  if (neon) {
    // Accepted, and not applied. The driver ignores every URL key.
    return { mode: undefined, channelBinding: undefined, drop };
  }
  // node-postgres cannot require channel binding. prefer is its explicit option.
  if (driver === "pg" && channelBinding === "disable") channelBinding = undefined;
  return { mode, channelBinding, drop };
}

function readMode(value: string): Mode {
  const mode = value.toLowerCase();
  if (mode === "disable" || mode === "require" || mode === "verify-ca" || mode === "verify-full") {
    return mode;
  }
  refuse(
    `sslmode=${value} is not accepted.`,
    "Use disable, require, verify-ca, or verify-full. allow and prefer connect in the clear on some drivers and verify the certificate on others.",
  );
}

function readBinding(value: string, driver: WireDriver): ChannelBinding {
  const binding = value.toLowerCase();
  if (binding !== "disable" && binding !== "prefer" && binding !== "require") {
    refuse(`channel_binding=${value} is not accepted.`, "Use disable, prefer, or require.");
  }
  if (driver === "pg" && binding !== "disable") {
    refuse(
      binding === "require"
        ? "node-postgres does not enforce channel_binding=require."
        : "node-postgres channel_binding=prefer could not be shown to send SCRAM-SHA-256-PLUS.",
      "Use sslmode=verify-full, or a driver that enforces channel binding.",
    );
  }
  return binding;
}

function readSsl(value: SslOption | undefined, where: string): SslFields | undefined {
  if (value === undefined) return undefined;
  const tagged = readTag(value, "~ssl", MODES);
  if (tagged !== undefined) return { mode: tagged };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse(`${where} does not accept that value.`, SSL_FIX);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "mode" && key !== "ca" && key !== "cert" && key !== "key" && key !== "passphrase") {
      refuse(`ssl does not accept \`${key}\`.`, "Accepted keys: mode, ca, cert, key, passphrase.");
    }
  }
  const mode = readTag(record.mode, "~ssl", MODES);
  if (mode === undefined) refuse("ssl.mode is not an Ssl value.", SSL_FIX);
  const ca = pem(record.ca, "ca");
  const cert = pem(record.cert, "cert");
  const key = pem(record.key, "key");
  const passphrase = record.passphrase;
  if (passphrase !== undefined && typeof passphrase !== "string") {
    refuse("ssl.passphrase must be a string.", "Pass the key's passphrase as a string.");
  }
  if (ca !== undefined && (mode === "disable" || mode === "require")) {
    refuse(
      "ca does not belong with this mode.",
      "Use Ssl.verifyCa or Ssl.verifyFull, as ssl: { mode, ca }.",
    );
  }
  if ((cert !== undefined || key !== undefined) && mode === "disable") {
    refuse(
      "A client certificate does not belong with Ssl.disable.",
      "Use Ssl.require, Ssl.verifyCa, or Ssl.verifyFull.",
    );
  }
  if ((cert === undefined) !== (key === undefined)) {
    refuse("cert and key are a pair.", "Pass both cert and key, as PEM text or bytes.");
  }
  if (passphrase !== undefined && key === undefined) {
    refuse("passphrase belongs with key.", "Pass key and passphrase together.");
  }
  return {
    mode,
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(typeof passphrase === "string" ? { passphrase } : {}),
  };
}

function pem(value: unknown, name: string): Material | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if (!value.includes("-----BEGIN")) {
      refuse(`ssl.${name} is not PEM.`, "Pass the PEM text or bytes, not a file path.");
    }
    return value;
  }
  if (value instanceof Uint8Array) return value;
  refuse(`ssl.${name} is not PEM.`, "Pass the PEM text or bytes, not a file path.");
}

/** Node's check succeeds when the function returns `undefined`. One function, reused. */
function skipServerName(): undefined {
  return undefined;
}

function toNative(
  driver: "pg" | "postgres" | "bun",
  fields: { readonly mode: Mode } & Partial<SslFields>,
): unknown {
  const material = fields.ca !== undefined || fields.cert !== undefined || fields.key !== undefined;
  if (!material && fields.passphrase === undefined)
    return nativeConstant(driver, constant(fields.mode));
  const creds: {
    ca?: Material;
    cert?: Material;
    key?: Material;
    passphrase?: string;
    rejectUnauthorized?: boolean;
    checkServerIdentity?: () => undefined;
  } = {};
  if (fields.ca !== undefined) creds.ca = fields.ca;
  if (fields.cert !== undefined) creds.cert = fields.cert;
  if (fields.key !== undefined) creds.key = fields.key;
  if (fields.passphrase !== undefined) creds.passphrase = fields.passphrase;
  if (fields.mode === "require") creds.rejectUnauthorized = false;
  if (fields.mode === "verify-ca") creds.checkServerIdentity = skipServerName;
  if (driver === "pg" && fields.mode === "verify-full") creds.rejectUnauthorized = true;
  if (driver === "pg" && fields.mode === "verify-ca") creds.rejectUnauthorized = true;
  return creds;
}

function nativeConstant(driver: "pg" | "postgres" | "bun", value: SslMode): unknown {
  if (driver === "pg") return sslFor("pg", value);
  if (driver === "postgres") return sslFor("postgres", value);
  return sslFor("bun", value);
}

function constant(mode: Mode): SslMode {
  if (mode === "disable") return Ssl.disable;
  if (mode === "require") return Ssl.require;
  if (mode === "verify-ca") return Ssl.verifyCa;
  return Ssl.verifyFull;
}

function finish(original: string, parsed: URL, drop: readonly string[]): string {
  let changed = false;
  for (const key of drop) {
    if (parsed.searchParams.has(key)) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }
  if (!changed) return original;
  return parsed.searchParams.size === 0 ? stripQuery(parsed) : parsed.toString();
}

/** `parsed.toString()` keeps a trailing `?` when the query is empty. The driver should not see it. */
function stripQuery(parsed: URL): string {
  parsed.search = "";
  const text = parsed.toString();
  return text.endsWith("?") ? text.slice(0, -1) : text;
}

function refuse(message: string, fix: string): never {
  throw new OkmError("OKM1120", message, { fix: { summary: fix } });
}

/**
 * Refuses a `listen` value this option does not take, and a TLS key hidden in `driver`.
 *
 * Loaded with the URL parser. A constant `Ssl` and a URL with no query never call it.
 *
 * @param options - `listen`, `ssl`, and `driver` from `connect`
 */
export function assertConnectTls(options: {
  readonly listen?: unknown;
  readonly driver?: unknown;
}): void {
  if (options.listen !== undefined) readListen(options.listen);
  if (typeof options.driver !== "object" || options.driver === null) return;
  const driver = options.driver as Record<string, unknown>;
  for (const key of ["ssl", "tls", "channelBinding", "channel_binding"] as const) {
    if (driver[key] !== undefined) {
      invalidOption(
        `connect({ driver }) does not accept \`${key}\`.`,
        "Use `ssl`. A TLS key in driver is not passed through.",
      );
    }
  }
}

/**
 * Opens the pool after the URL and `listen` have been mapped.
 *
 * The listen box is updated in place, so a socket opened before this returns
 * still sees the mapped URL once the assignment lands.
 *
 * @param driver - Which client is opening
 * @param target - URL or an existing pool
 * @param options - The connect options the pool and the listen socket read
 * @param searchPath - The path the pool starts in, already resolved
 * @param box - Mutable listen target, when there is a URL to listen on
 * @param open - The driver's pool opener, already past URL parsing
 * @returns The pool `connect` holds
 */
export function openParsed(
  driver: "pg" | "postgres" | "bun",
  target: unknown,
  options: {
    readonly listen?: unknown;
    readonly ssl?: unknown;
    readonly max?: number;
    readonly idleTimeout?: unknown;
    readonly timeouts?: unknown;
    readonly prepared?: unknown;
    readonly driver?: unknown;
  },
  searchPath: string | undefined,
  box: { url: string; ssl?: unknown; channelBinding?: ChannelBinding } | undefined,
  open: (config: Record<string, unknown>) => DriverPool,
): DriverPool {
  assertConnectTls(options);
  const listen = listenFields(driver, options.listen, options.ssl, target);
  if (box !== undefined && listen.listenTls !== undefined) {
    box.url = listen.listenTls.url;
    if (listen.listenTls.ssl !== undefined) box.ssl = listen.listenTls.ssl;
    if (listen.listenTls.channelBinding !== undefined) {
      box.channelBinding = listen.listenTls.channelBinding;
    }
  }
  if (isPool(target)) return target as DriverPool;
  const prepared = prepareConnection(
    target as string,
    driver,
    options.ssl as SslOption | undefined,
    undefined,
  );
  const bounds = poolConfig(options);
  return open({
    url: prepared.wire,
    max: options.max,
    idleTimeoutMs: bounds.idleTimeoutMs,
    timeouts: bounds.timeouts,
    prepared: options.prepared,
    searchPath,
    ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
    ...(driver !== "pg" && prepared.channelBinding !== undefined
      ? { channelBinding: prepared.channelBinding }
      : {}),
    ...(options.driver !== undefined ? { driver: options.driver } : {}),
  });
}

/**
 * Opens one pool from a URL that has a query or an `ssl` object.
 *
 * @param driver - Which client is opening
 * @param config - What `open` was given. `ssl` is read here and not passed through
 * @param open - The adapter opener
 * @returns The driver's pool
 */
export function openPrepared(
  driver: "pg" | "postgres" | "bun",
  config: { readonly url: string; readonly ssl?: SslOption },
  open: (config: Record<string, unknown>) => DriverPool,
): DriverPool {
  const prepared = prepareConnection(config.url, driver, config.ssl, undefined);
  const { ssl: _ssl, ...rest } = config;
  return open({
    ...rest,
    url: prepared.wire,
    ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
    ...(driver !== "pg" && prepared.channelBinding !== undefined
      ? { channelBinding: prepared.channelBinding }
      : {}),
  });
}

/**
 * Session for a topology whose URL or `ssl` needs the parser.
 *
 * @param driver - Which listen socket will open
 * @param target - The topology value
 * @param options - `listen`, `ssl`, and `driver` from `connect`
 * @param open - The driver's `open`
 * @returns The promise the topology returns
 */
export function finishTopology(
  driver: "pg" | "postgres" | "bun",
  target: {
    readonly primary?: unknown;
    connect(session: object, open: (config: never) => unknown): unknown;
  },
  options: { readonly listen?: unknown; readonly ssl?: unknown; readonly driver?: unknown },
  open: (config: never) => unknown,
): unknown {
  assertConnectTls(options);
  const primary = typeof target.primary === "string" ? target.primary : undefined;
  const listen = listenFields(driver, options.listen, options.ssl, primary ?? target);
  return target.connect(
    {
      ...options,
      ...(primary !== undefined ? { targetUrl: primary } : {}),
      ...(listen.listenUrl !== undefined ? { listenUrl: listen.listenUrl } : {}),
      ...(listen.listenTls !== undefined ? { listenTls: listen.listenTls } : {}),
    },
    open,
  );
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
    if (key !== "url" && key !== "ssl") refuseOption("connect({ listen })", key, ["url", "ssl"]);
  }
  if (typeof record.url !== "string" || record.url.length === 0) {
    refuseValue("connect({ listen })", "the option `url`", record.url, "Pass a Postgres URL.");
  }
}

/**
 * The listen socket's original URL and its native TLS.
 *
 * The stored URL is the one pooler detection reads. The socket opens the mapped URL.
 *
 * @param driver - Which listen connection will open
 * @param listen - `connect({ listen })`
 * @param connectSsl - `connect({ ssl })`
 * @param target - The connect target, used when `listen` is absent
 * @returns Fields for the client session
 */
export function listenFields(
  driver: "pg" | "postgres" | "bun",
  listen: unknown,
  connectSsl: unknown,
  target: unknown,
): {
  readonly listenUrl?: string;
  readonly listenTls?: {
    readonly url: string;
    readonly ssl?: unknown;
    readonly channelBinding?: ChannelBinding;
  };
} {
  const chosen = listenChoice(listen, target);
  if (chosen === undefined) return {};
  const prepared = prepareConnection(
    chosen.url,
    driver,
    chosen.ssl as SslOption | undefined,
    chosen.ssl === undefined ? (connectSsl as SslOption | undefined) : undefined,
  );
  const tls =
    prepared.ssl !== undefined ||
    prepared.channelBinding !== undefined ||
    prepared.wire !== chosen.url;
  return {
    listenUrl: chosen.url,
    ...(tls
      ? {
          listenTls: {
            url: prepared.wire,
            ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
            ...(prepared.channelBinding !== undefined
              ? { channelBinding: prepared.channelBinding }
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
