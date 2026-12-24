/**
 * The signed session context: how a unit's settings are signed, and what the database is given.
 *
 * `set_config('okm.ctx', '<kid>.<hex signature>.<json>', true)` replaces one `set_config` per
 * setting. The kid names the key, the signature is HMAC-SHA-256 of the JSON text, and the JSON
 * holds the time, the tenant or the unscoped flag, and the settings by key. The database
 * verifies it with `okm_ctx()` before it reads anything.
 */

import { OkmError } from "../../contracts/error.js";
import { hex, hmacWithPads, keyId, pads, sha256 } from "./sha256.js";
import type { Setting, Tenant } from "../tenancy/scope-pool.js";

/** Smallest key, in bytes. A shorter secret is guessable offline from one signed context. */
export const MIN_KEY_BYTES = 32;

/** The `signed` option of `sessionSettings()` after it was read. */
export type SignedConfig = {
  /** Secrets, newest first. The first one signs. Every one is accepted by the database. */
  readonly keys: readonly string[];
  /** How far the time in a context may be from the database's clock, in milliseconds. */
  readonly maxAge: number;
};

/** One key as the database stores it. The secret itself is never stored. */
export type KeyRow = {
  readonly kid: string;
  /** The key xor `0x36`, one block. */
  readonly ikey: Uint8Array;
  /** The key xor `0x5c`, one block. */
  readonly okey: Uint8Array;
};

/** Signs the context of one unit. */
export type Signer = {
  /** Id of the key that signs. */
  readonly kid: string;
  /**
   * The value of `okm.ctx` for one unit.
   *
   * @param tenant - The unit's tenant, or its unscoped reason
   * @param settings - The unit's settings, by key. A list setting is JSON text
   * @param now - Milliseconds since the epoch. Defaults to the clock
   * @returns The signed context, or `''` when the unit has none
   */
  sign(tenant: Tenant | undefined, settings: readonly Setting[] | undefined, now?: number): string;
};

const encoder = new TextEncoder();

function badKey(message: string): never {
  throw new OkmError("OKM1709", message, {
    fix: {
      summary:
        "Give signed.keys at least one secret of 32 bytes or more, newest first. Check that the environment variable it reads is set.",
    },
  });
}

/**
 * The bytes of each key, after checking it.
 *
 * A key that is missing (undefined, not text, or an empty string) or shorter than 32 bytes is refused. The list is never empty:
 * a missing environment variable must not look like "no keys".
 *
 * @param keys - `signed.keys`
 * @returns One byte array per key
 */
export function keyBytes(keys: readonly unknown[]): readonly Uint8Array[] {
  if (keys.length === 0) badKey("signed.keys is empty.");
  return keys.map((key, at) => {
    if (typeof key !== "string" || key.length === 0) {
      badKey(
        `signed.keys[${at}] is missing: it is ${typeof key === "string" ? "empty" : key === undefined ? "undefined" : "not text"}. An environment variable it reads is probably unset.`,
      );
    }
    const bytes = encoder.encode(key);
    if (bytes.length < MIN_KEY_BYTES) {
      badKey(`signed.keys[${at}] is shorter than ${MIN_KEY_BYTES} bytes.`);
    }
    return bytes;
  });
}

/**
 * The rows `okm migrate apply` and `okm push` write to `okm_session_keys`.
 *
 * @param keys - `signed.keys`
 * @returns A row per distinct key
 */
export function keyRows(keys: readonly unknown[]): readonly KeyRow[] {
  const rows = new Map<string, KeyRow>();
  for (const bytes of keyBytes(keys)) {
    const kid = keyId(bytes);
    if (!rows.has(kid)) rows.set(kid, { kid, ...pads(bytes) });
  }
  return [...rows.values()];
}

/** JSON text with every non-ASCII character escaped, so the signed bytes are the same everywhere. */
function ascii(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Builds the signer of a session.
 *
 * @param config - Keys and maxAge
 * @param lists - Setting keys whose value is a list. Their wire text is JSON
 * @returns The signer. It signs with the first key
 */
export function createSigner(config: SignedConfig, lists: ReadonlySet<string>): Signer {
  const [first] = keyBytes(config.keys);
  const kid = keyId(first as Uint8Array);
  const padded = pads(first as Uint8Array);
  return {
    kid,
    sign(tenant, settings, now = Date.now()) {
      if (tenant === undefined && (settings === undefined || settings.length === 0)) return "";
      const context: Record<string, unknown> = { ts: now };
      if (tenant !== undefined) {
        // The `okm_ctx_unscoped()` getter in `signed-catalog.ts` looks for the text this prints,
        // `"unscoped":true`, before it pays for the signature. Change both together.
        if ("unscoped" in tenant) context.unscoped = true;
        else context.tenant = tenant.value;
      }
      if (settings !== undefined && settings.length > 0) {
        const values: Record<string, unknown> = {};
        for (const [name, wire] of settings) {
          values[name] = lists.has(name) ? JSON.parse(wire) : wire;
        }
        context.s = values;
      }
      const body = ascii(context);
      const signature = hex(hmacWithPads(padded, encoder.encode(body)));
      return `${kid}.${signature}.${body}`;
    },
  };
}

/** The id `sha256` gives a key, for a test and for the key sync. */
export { keyId, sha256 };
