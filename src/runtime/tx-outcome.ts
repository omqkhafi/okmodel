/**
 * The `onLostCommit` option of `tx()` and `connect({ tx })`: reading it, and refusing it where it cannot work.
 *
 * Small on purpose: `connect` loads it. The questions to the server live in `tx-probe.ts`, which
 * loads the first time a COMMIT is lost under the option.
 */

import type { DriverPool } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { closedKeys, closedValue, refuseValue } from "../contracts/option.js";

/**
 * What a `tx()` does when its connection is lost after COMMIT was sent.
 *
 * `unknown` here is the policy that leaves the result unknown. The result word `unknown` is separate.
 */
export const LostCommit = {
  /**
   * Ask the primary whether the COMMIT landed.
   *
   * One extra round trip, and only for a transaction that wrote something. `committed` returns the
   * callback's result. `rolled_back` throws the failure the lost connection was. A transaction the
   * server cannot settle is still `outcome_unknown` (OKM1401).
   */
  resolve: Object.freeze({ "~lost": "resolve" as const }),
  /**
   * Leave a lost COMMIT as `outcome_unknown` (OKM1401).
   *
   * This is the default when the option is omitted. Pass it to turn off a connect default for one call.
   */
  unknown: Object.freeze({ "~lost": "unknown" as const }),
};
Object.freeze(LostCommit);

/** One member of {@link LostCommit}. */
export type LostCommitMode = (typeof LostCommit)[keyof typeof LostCommit];

const LOST_FIX =
  'Pass LostCommit.resolve or LostCommit.unknown. The connect entries export LostCommit, for example from "okmodel/pg/postgresjs".';

/** The key an adapter carries to name itself in a refusal. */
export const DRIVER_NAME = Symbol.for("okm.driver");

/**
 * Reads `connect({ tx })`.
 *
 * @param tx - The caller's `tx` option
 * @param pool - The pool the client reserves from
 * @returns `"resolve"` when every `tx()` resolves by default
 * @throws OkmError OKM1120 for a value that is not `{ onLostCommit }`; OKM1131 when the pool cannot resolve
 */
export function connectOutcome(tx: unknown, pool: DriverPool): "resolve" | undefined {
  if (tx === undefined) return undefined;
  if (typeof tx !== "object" || tx === null) {
    refuseValue(
      "connect()",
      "the option `tx`",
      tx,
      "Pass tx as an object: { onLostCommit: LostCommit.resolve }.",
    );
  }
  closedKeys(
    "connect({ tx })",
    tx,
    ["onLostCommit"],
    "outcome is now onLostCommit. Pass LostCommit.resolve or LostCommit.unknown.",
  );
  return outcomeOption(
    (tx as { readonly onLostCommit?: unknown }).onLostCommit,
    pool,
    "connect({ tx })",
  );
}

/**
 * Reads `onLostCommit` and refuses `LostCommit.resolve` on a pool that cannot ask the server.
 *
 * A pool can ask when it has `outcome`. An in-process driver has it and never needs it.
 *
 * @param value - The caller's `onLostCommit`
 * @param pool - The pool the transaction will reserve from
 * @param where - `connect({ tx })` or `tx()`, for the message
 * @returns `"resolve"`, or `undefined` for `LostCommit.unknown` and for absent
 * @throws OkmError OKM1120 for a value that is not a {@link LostCommit} member; OKM1131 when the pool cannot resolve
 */
export function outcomeOption(
  value: unknown,
  pool: DriverPool,
  where: "connect({ tx })" | "tx()",
): "resolve" | undefined {
  const mode = closedValue(where, "onLostCommit", value, "~lost", ["resolve", "unknown"], LOST_FIX);
  if (mode === undefined || mode === "unknown") return undefined;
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
    `${where} onLostCommit: LostCommit.resolve is not available on ${driver}. ${driver} has no way to ask the server whether a COMMIT landed after its connection was lost, so that case would stay outcome_unknown (OKM1401).`,
    {
      fix: {
        summary:
          "Leave onLostCommit out, and give the write an idempotency key. postgres.js, node-postgres, Bun.sql and PGlite take LostCommit.resolve.",
      },
    },
  );
}
