/**
 * Reserved connections for the Neon WebSocket pool.
 *
 * Loaded on the first reserve or batch. A read does not use it.
 */

import type { PoolClient } from "@neondatabase/serverless";

import { isConnectionLost } from "../../contracts/connection.js";
import type { DriverConnection } from "../../contracts/driver.js";
import { DriverError } from "../error.js";
import { rejectClosed } from "../failure.js";
import { rejectCancelled } from "../failure.js";
import { runCall, type Watch } from "./call.js";
import { noTimeout } from "./no-inflight-timeout.js";
import { connectClient, releasedSignal, send, type HeldPool } from "./neon.js";
import { canSendUnit, sendUnit, unitResults } from "./pg-unit.js";
import { joinUnit, resetSession } from "./reserved.js";
import { WireSession, type WireQuery } from "./session.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let batchModule: Promise<typeof import("./batch.js")> | undefined;

/**
 * Checks out one client and clears it on release.
 *
 * A client whose connection is gone is destroyed on release, and nothing more
 * is sent to it. A checked-out client has no pool error listener, so one is
 * set here: without it a dropped socket is an uncaught `error` event.
 *
 * @param held - The pool and its counters
 * @returns A connection the caller must release
 */
export async function checkout(held: HeldPool): Promise<DriverConnection> {
  const { pool, counters, names, isClosed } = held;
  if (isClosed()) return rejectClosed();
  const client = await connectClient(pool, held.acquireMs, counters);
  counters.reserved += 1;
  let lost = false;
  const onError = (): void => {
    lost = true;
  };
  const events = client as unknown as {
    on(event: "error", listener: () => void): void;
    removeListener(event: "error", listener: () => void): void;
  };
  events.on("error", onError);
  const local = new Set<WireQuery>();
  const guardLost = (pending: WireQuery): WireQuery =>
    pending.catch((error: unknown) => {
      if (isConnectionLost(error) || lost) {
        lost = true;
        if (isConnectionLost(error)) throw error;
        throw Object.assign(new DriverError("CONNECTION_CLOSED", { cause: error }), {
          code: "CONNECTION_CLOSED",
        });
      }
      throw error;
    }) as WireQuery;
  const session = new WireSession(
    (text, params) => guardLost(send(client, text, params, names)),
    held.notices,
    isClosed,
    false,
    () => {
      counters.reservedBusy += 1;
    },
    () => {
      counters.reservedBusy = Math.max(0, counters.reservedBusy - 1);
    },
    local,
  );
  const guard = <T>(run: () => Promise<T>): Promise<T> => (lost ? rejectClosed() : run());
  let released = false;
  // Set when a read unit already cleared the session. Any later statement clears it.
  let cleaned = false;
  const cleared = (): void => {
    session.abandon();
    cleaned = true;
  };
  const connection: DriverConnection = {
    execute: (text, params, options) => {
      cleaned = false;
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      const next = releasedSignal(options);
      if (next === null) return rejectCancelled();
      const signal = options?.signal;
      return guard(() => {
        const again = signal?.aborted === true ? null : next;
        if (again === null) return rejectCancelled();
        return runCall(isClosed(), again, (watch) => session.query(text, params, watch));
      });
    },
    batch: (statements, options) => {
      cleaned = false;
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      const first = releasedSignal(options);
      if (first === null) return rejectCancelled();
      return guard(() =>
        runCall(isClosed(), first, async (watch: Watch | undefined) => {
          if (releasedSignal(options) === null) return rejectCancelled();
          const { runAtomicBatch } = await (batchModule ??= import("./batch.js"));
          if (releasedSignal(options) === null) return rejectCancelled();
          return runAtomicBatch(session, statements, watch);
        }),
      );
    },
    async release() {
      if (released) return;
      released = true;
      try {
        if (!lost && !cleaned) await reset(session, client, held.searchPath);
      } catch {
        // A reset failure after COMMIT must not fail the call. Destroy the
        // client; the statement or commit result already returned.
        lost = true;
      } finally {
        counters.reserved = Math.max(0, counters.reserved - 1);
        events.removeListener("error", onError);
        client.release(lost);
      }
    },
  };
  if (canSendUnit(client)) {
    joinUnit(
      connection,
      held.searchPath,
      (statements, options, failed, last) => {
        cleaned = false;
        const refused = noTimeout(options);
        if (refused !== undefined) return refused;
        const next = releasedSignal(options);
        if (next === null) return rejectCancelled();
        return guard(() =>
          runCall(isClosed(), next, (watch) =>
            session.run(
              () => guardLost(sendUnit(client, statements, failed)),
              watch,
              "begin",
              (value, notices) => unitResults(value, notices, last),
            ),
          ),
        );
      },
      cleared,
    );
  }
  return connection;
}

async function reset(
  session: WireSession,
  client: PoolClient,
  searchPath: string | undefined,
): Promise<void> {
  await resetSession(session.depth(), (text) => client.query(text), searchPath);
}
