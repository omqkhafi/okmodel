/**
 * The error for a call made after `close()`.
 *
 * Its own module, so a client that never closes early does not load it.
 */

import { OkmError, type ErrorStatuses } from "./error.js";

/** The text of a driver error for a statement `close()` ended. SQLSTATE `08006`. */
export const CUT_MESSAGE = "close() ended the connection before a result arrived.";

/**
 * The error for a call made after `close()`, or ended by it: OKM1805.
 *
 * One code for every driver. The call was never sent and the database is not
 * down, so it is `unavailable` and never retryable.
 *
 * @param options - `fix` replaces the default sentence, `cause` is the driver error, `http` the statuses from `connect()`
 * @returns The error, not thrown
 */
export function closedClient(options?: {
  readonly fix?: string;
  readonly cause?: unknown;
  readonly http?: ErrorStatuses | undefined;
}): OkmError {
  const cut = (options?.cause as { message?: unknown } | undefined)?.message === CUT_MESSAGE;
  return new OkmError(
    "OKM1805",
    cut
      ? `The client is closed. ${CUT_MESSAGE}`
      : "The client is closed. close() already ran, so this call was not sent.",
    {
      kind: "unavailable",
      fix: {
        summary:
          options?.fix ?? "Open a new client with connect(), or move close() after the last call.",
      },
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
      ...(options?.http !== undefined ? { http: options.http } : {}),
    },
  );
}
