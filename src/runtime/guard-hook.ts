/**
 * Slot the client calls when a guard exists.
 *
 * Empty until `okmodel/calls` installs the guard code. A client nobody guarded
 * pays for this file and for the `session.guard?.` checks, and not for the
 * `callKinds` table, the wrapping, or the refusal bookkeeping.
 */

import type { CallGuard } from "../contracts/calls.js";
import { OkmError } from "../contracts/error.js";

/** What `okmodel/calls` installs. */
export type GuardKit = {
  /** Joins a new guard to the client's own, and refuses one that is not a function. */
  readonly join: (before: CallGuard | undefined, next: unknown) => CallGuard;
  /** Puts the client's own methods behind the guard. */
  readonly client: (
    client: Record<string | symbol, unknown>,
    guard: CallGuard,
    refuse: (error: unknown) => unknown,
  ) => void;
  /** Puts a table handle's methods behind the guard. */
  readonly table: (
    api: Record<string, unknown>,
    table: string,
    guard: CallGuard,
    presets: object | undefined,
    refuse: (error: unknown) => unknown,
  ) => void;
  /** Whether this guard approved or refused the handle. */
  readonly made: (handle: unknown, guard: CallGuard) => boolean;
  /** Whether a guard threw this error. */
  readonly refused: (error: unknown) => boolean;
};

let kit: GuardKit | undefined;

/**
 * Installs the guard code. Called by `okmodel/calls`.
 *
 * @param next - The guard code
 */
export function installGuardKit(next: GuardKit): void {
  kit = next;
}

/**
 * The installed guard code.
 *
 * @returns The kit
 * @throws OkmError `OKM1121` when `okmodel/calls` was never imported
 */
export function guardKit(): GuardKit {
  if (kit === undefined) {
    throw new OkmError("OKM1121", "guarded() needs okmodel/calls, and nothing imported it.", {
      fix: { summary: 'Add import "okmodel/calls" once, where the app starts.' },
    });
  }
  return kit;
}

/**
 * Whether a guard threw this error. `false` while nothing is installed.
 *
 * @param error - A caught value
 * @returns `true` for an error object a guard threw
 */
export function isRefusal(error: unknown): boolean {
  return kit?.refused(error) === true;
}
