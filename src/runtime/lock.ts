/**
 * Row locks on `find` (spec §15): `lock: Lock.update | Lock.share` and
 * `wait: Wait.nowait | Wait.skip`.
 *
 * A lock lives as long as its transaction, so it exists inside `tx()` only
 * (OKM1830 outside one). The lock clause is the end of the statement and names
 * the table alone (`for update of t`), so a to-one include does not lock the
 * related row. Loaded on the first `find` that names `lock` or `wait`.
 */

import { OkmError } from "../contracts/error.js";
import { closedValue } from "../contracts/option.js";
import { attachHttp, decodeRows, readCall, readHandle, type Mods, type Session } from "./client.js";
import { fail, type ArchiveView } from "./plan.js";

const LOCK_FIX = 'Pass Lock.update or Lock.share from "okmodel/pg/lock".';
const WAIT_FIX = 'Pass Wait.nowait or Wait.skip from "okmodel/pg/lock".';

/**
 * Builds the handle for one locking `find`.
 *
 * @param session - Client session. It must belong to a transaction
 * @param table - Table name
 * @param options - `find` options plus `lock` and `wait`
 * @param mods - `.all` reason and presets
 * @param view - Archive visibility
 * @returns A handle that resolves to the locked rows
 */
export function build(
  session: Session,
  table: string,
  options: object,
  mods: Mods,
  view: ArchiveView | undefined,
): Promise<unknown> & Record<string, unknown> {
  try {
    return plan(session, table, options, mods, view);
  } catch (error) {
    throw error instanceof OkmError ? attachHttp(session.http, error) : error;
  }
}

function plan(
  session: Session,
  table: string,
  options: object,
  mods: Mods,
  view: ArchiveView | undefined,
): Promise<unknown> & Record<string, unknown> {
  const { lock, wait, ...rest } = options as Record<string, unknown>;
  const forced = (session.pool as { forcedRoute?: string }).forcedRoute;
  if (rest.route === "replica" || forced === "replica") {
    throw new OkmError("OKM1840", "A locking read needs the primary.", {
      fix: {
        summary:
          "Run the operation on the primary. Writes, batch, locks, and tx() never go to a replica.",
      },
    });
  }
  if (rest.computed !== undefined) {
    fail(
      "OKM1120",
      "computed does not combine with a row lock.",
      "Read the computed values in a separate call, or drop the lock.",
    );
  }
  if (lock === "skip") {
    fail(
      "OKM1120",
      'lock: "skip" claims rows on update. A read uses Lock.update and Wait.skip.',
      "Pass wait: Wait.skip and limit on update. A read uses lock: Lock.update and wait: Wait.skip inside tx().",
    );
  }
  const mode = closedValue("find()", "lock", lock, "~lock", ["update", "share"], LOCK_FIX);
  const patience = closedValue("find()", "wait", wait, "~wait", ["nowait", "skip"], WAIT_FIX);
  if (patience !== undefined && mode === undefined) {
    fail(
      "OKM1120",
      "wait needs a lock.",
      'Pass lock: Lock.update or lock: Lock.share from "okmodel/pg/lock".',
    );
  }
  if (session.tx === undefined) {
    throw new OkmError("OKM1830", "A row lock needs a transaction. find was called outside tx().", {
      fix: { summary: "Move the find into tx(): the lock lasts until the transaction ends." },
    });
  }
  if (mode === undefined) {
    fail(
      "OKM1120",
      "wait needs a lock.",
      'Pass lock: Lock.update or lock: Lock.share from "okmodel/pg/lock".',
    );
  }
  const clause = ` for ${mode} of t${patience === undefined ? "" : patience === "skip" ? " skip locked" : " nowait"}`;
  const call = {
    ...readCall(
      "find",
      table,
      rest,
      mods.all,
      session.scope,
      session.schema.model[table],
      session.schema,
      view,
    ),
    ...(session.l !== undefined ? { limits: session.l } : {}),
    tail(sink: { text(value: string): void; mark(token: string): void }) {
      sink.text(clause);
      sink.mark(`lock:${clause}`);
    },
  };
  return readHandle(session, table, call, mods, (compiled, rows) =>
    decodeRows(compiled, rows, table),
  );
}
