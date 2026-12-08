/**
 * The `outcome` option of `tx()` and `connect({ tx })`: reading it, and refusing it where it cannot work.
 *
 * Small on purpose: `connect` loads it. The questions to the server live in `tx-probe.ts`, which
 * loads the first time a COMMIT is lost under the option.
 */

import type { DriverPool } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";

/** What a `tx()` does when its connection is lost after COMMIT was sent. */
export type TxOutcomeMode = "unknown" | "resolve";

/** The key an adapter carries to name itself in a refusal. */
export const DRIVER_NAME = Symbol.for("okm.driver");

/**
 * Reads `connect({ tx })`.
 *
 * @param tx - The caller's `tx` option
 * @param pool - The pool the client reserves from
 * @returns `"resolve"` when every `tx()` resolves by default
 * @throws OkmError OKM1120 for a value that is not `{ outcome }`; OKM1131 when the pool cannot resolve
 */
export function connectOutcome(tx: unknown, pool: DriverPool): "resolve" | undefined {
  if (tx === undefined) return undefined;
  if (typeof tx !== "object" || tx === null) {
    throw new OkmError("OKM1120", "connect({ tx }) must be an object: { outcome }.");
  }
  const extra = Object.keys(tx).find((key) => key !== "outcome");
  if (extra !== undefined) {
    throw new OkmError(
      "OKM1120",
      `Option ${extra} is not accepted by connect({ tx }). Accepted options: outcome.`,
    );
  }
  return outcomeOption((tx as { readonly outcome?: unknown }).outcome, pool, "connect({ tx })");
}

/**
 * Reads `outcome` and refuses `"resolve"` on a pool that cannot ask the server.
 *
 * A pool can ask when it has `outcome`. An in-process driver has it and never needs it.
 *
 * @param value - The caller's `outcome`
 * @param pool - The pool the transaction will reserve from
 * @param where - `connect({ tx })` or `tx()`, for the message
 * @returns `"resolve"`, or `undefined` for `"unknown"` and for absent
 * @throws OkmError OKM1120 for a value that is not `"unknown"` or `"resolve"`; OKM1131 when the pool cannot resolve
 */
export function outcomeOption(
  value: unknown,
  pool: DriverPool,
  where: "connect({ tx })" | "tx()",
): "resolve" | undefined {
  if (value === undefined || value === "unknown") return undefined;
  if (value !== "resolve") {
    throw new OkmError("OKM1120", `${where} outcome must be "unknown" or "resolve".`);
  }
  if (typeof pool.outcome === "function") return "resolve";
  const driver = (pool as unknown as Record<symbol, unknown>)[DRIVER_NAME];
  throw cannotResolve(typeof driver === "string" ? driver : "this driver", where);
}

/**
 * The refusal for a driver that has no way to ask the server.
 *
 * @param driver - Name of the driver, for the message
 * @param where - `connect({ tx })` or `tx()`
 * @returns OKM1131
 */
export function cannotResolve(
  driver: string,
  where: "connect({ tx })" | "tx()" = "connect({ tx })",
): OkmError {
  return new OkmError(
    "OKM1131",
    `${where} outcome: "resolve" is not available on ${driver}. ${driver} has no way to ask the server whether a COMMIT landed after its connection was lost, so that case would stay outcome_unknown (OKM1401).`,
    {
      fix: {
        summary:
          'Leave outcome out, and give the write an idempotency key. postgres.js, node-postgres, Bun.sql and PGlite take outcome: "resolve".',
      },
    },
  );
}
