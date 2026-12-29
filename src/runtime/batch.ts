/**
 * Public `batch` (spec §15, batch contract).
 *
 * Plans each operation, joins their statements, and runs them as one atomic
 * unit on the primary. Results come back in the order given. A failure rolls
 * everything back and the error carries `batchIndex`, the failing operation,
 * or `null` when the commit failed. Inside `tx()` the unit is a savepoint, so
 * the transaction survives. Loaded the first time a batch is awaited.
 */

import type { ExecuteOptions, ExecuteResult, Statement } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { settleCall, withHttp, type Session } from "./client.js";
import { fail, isRecord, rejectKeys } from "./plan.js";
import { refuseUncancellableTimeout } from "./inflight.js";
import { ownPool, runWrite, settingNames, writeCall } from "./tx.js";
import { statementObserve, type PreparedWrite } from "./write.js";
import type { QueryCarrier } from "./observe-types.js";

/** A write handle, as `batch` reads it: it can plan itself without running. */
type Op = {
  readonly "~plan"?: () => Promise<PreparedWrite>;
  readonly "~refresh"?: true;
  /** The client the write was made on. A scoped one carries its tenant on its own pool. */
  readonly "~session"?: { readonly scope?: unknown; readonly pool: unknown };
};

/**
 * Runs write handles as one atomic unit.
 *
 * @param session - Client session
 * @param ops - Write handles: `insert`, `update`, `delete`, `archive`. A `restore`, a write with `expect`, a versioned update on `db.batch`, or `refresh()` is OKM1121 (D183, D239)
 * @param options - `signal` and `timeout` for the whole batch
 * @param replica - Set when the call was forced onto a replica. A batch needs the primary (OKM1840)
 * @returns One result per operation, in order
 */
export async function batch(
  session: Session,
  ops: unknown,
  options: object | undefined,
  replica: true | undefined,
): Promise<readonly unknown[]> {
  try {
    if (session.readOnly !== undefined) throw session.readOnly.refused("batch");
    if (replica !== undefined) {
      throw new OkmError(
        "OKM1840",
        "batch() needs the primary. A replica route is not allowed on a batch.",
        withHttp(session.http, {
          fix: { summary: 'Run the batch on the primary. Drop route("replica").' },
        }),
      );
    }
    if (!Array.isArray(ops)) {
      fail(
        "OKM1121",
        "batch expects a list of write operations.",
        "Pass an array of writes: db.batch([db.users.insert(row), db.users.delete({ where })]).",
      );
    }
    const record = options ?? {};
    if (!isRecord(record)) {
      fail(
        "OKM1121",
        "batch options must be an object.",
        'Pass { timeout: "5s" }, or leave the options out.',
      );
    }
    rejectKeys(record, ["signal", "timeout"], "batch");
    const call = writeCall(record, "batch()");
    await refuseUncancellableTimeout(session.pool, call?.timeout);
    for (const op of ops as readonly Op[]) {
      if (typeof op === "object" && op !== null && op["~refresh"] === true) {
        fail(
          "OKM1121",
          "batch does not take refresh(). Await refresh() on its own. It is one statement and cannot share the batch.",
          "Remove refresh() from the list and await it on its own.",
        );
      }
    }
    const prepared: PreparedWrite[] = [];
    const list = ops as readonly Op[];
    for (let index = 0; index < list.length; index += 1) {
      const op = list[index];
      const plan = typeof op === "object" && op !== null ? op["~plan"] : undefined;
      if (plan === undefined) {
        fail(
          "OKM1121",
          "batch takes write operations: insert, update, delete, and archive. Pass them without awaiting.",
          "Pass the handles themselves, such as db.users.insert(row), and do not await them.",
        );
      }
      if (
        session.guard !== undefined &&
        session.guard.decided.get(op as object) !== session.guard
      ) {
        fail(
          "OKM1121",
          `batch operation ${String(index)} was not made on this guarded client, so its guard never saw it.`,
          "Make each operation on the client you call batch on, for example ro.users.insert(...), then pass them to ro.batch([...]).",
        );
      }
      const made = typeof op === "object" && op !== null ? op["~session"] : undefined;
      if (session.tx === undefined && made?.scope !== undefined && made.pool !== session.pool) {
        throw scopedElsewhere(session, index);
      }
      let item: PreparedWrite;
      try {
        item = await plan();
      } catch (error) {
        throw stampValidation(error, index);
      }
      if (item.checked === "parent") {
        throw new OkmError(
          "OKM1705",
          "batch does not take an update that sets a path column. The parent is checked in the statement, and a batch cannot report that after it commits. Use update({ where, set }) inside tx().",
          { fix: { summary: "Use update({ where, set }) inside tx()." } },
        );
      }
      if (item.checked === "tree") {
        fail(
          "OKM1121",
          "batch does not take an update that sets a tree parent. The cycle is checked in the statement, and a batch cannot report that after it commits. Use update({ where, set }) inside tx().",
          "Run this update inside tx(), where the cycle check can report.",
        );
      }
      if (item.checked === "version") {
        if (session.tx === undefined) {
          fail(
            "OKM1121",
            "db.batch does not take an update that checks version: a stale version is judged after the statement ran, and a batch cannot report that after it commits. Use update({ where, set, version }) inside tx(), or batch inside tx().",
            "Run the versioned update inside tx(), or call batch from inside tx().",
          );
        }
      } else if (item.checked !== undefined) {
        fail(
          "OKM1121",
          item.checked === "restore"
            ? "batch does not take restore: it is refused while its parent is archived, and a batch cannot report that after it commits. Use tx()."
            : "batch does not take a write with expect: the count is checked after the statement ran, and a batch cannot report that after it commits. Use tx().",
          item.checked === "restore"
            ? "Run restore inside tx()."
            : "Run the write with expect inside tx(), or remove expect.",
        );
      }
      prepared.push(item);
    }
    return await run(session, prepared, call);
  } catch (error) {
    if (session.guard?.decided.has(error as object)) throw error;
    return settleCall(session, error);
  }
}

/**
 * A scoped write whose tenant this batch's connection does not carry (OKM2131).
 *
 * Row-level security reads the tenant from the connection the scoped client
 * sets up. A root batch runs on the root's connection, so the write would
 * reach the database without it. Raised before anything is sent.
 */
function scopedElsewhere(session: Session, index: number): OkmError {
  return new OkmError(
    "OKM2131",
    `batch operation ${String(index)} belongs to a scoped client and this batch is not on that scope. Its tenant would not reach the database, and row-level security would refuse the write.`,
    withHttp(session.http, {
      kind: "invalid",
      batchIndex: index,
      fix: {
        summary:
          "Put each scope's writes in scope.batch([...]), for example db.for({ tenantId }).batch([...]).",
      },
    }),
  );
}

async function run(
  session: Session,
  prepared: readonly PreparedWrite[],
  call: ExecuteOptions | undefined,
): Promise<readonly unknown[]> {
  await session.connected;
  const statements: Statement[] = [];
  const starts: number[] = [];
  for (const item of prepared) {
    starts.push(statements.length);
    statements.push(...item.statements);
  }
  if (statements.length === 0) return prepared.map((item) => item.finish([]));
  // One refused operation refuses the batch, before any statement is sent.
  const pool = ownPool(
    session.pool,
    prepared.flatMap((item) => item.writes),
  );
  const send = pool === session.pool ? session : { ...session, pool };
  const watching = session.o !== undefined || session.q !== undefined;
  const names = settingNames(session.settings);
  const observe = watching
    ? prepared.flatMap((item) => statementObserve(true, item) ?? rawObserve(item, names))
    : undefined;
  if (session.q !== undefined && wantsQueryParams(session.q)) {
    const { rememberSecrets } = await (session.q as QueryCarrier)["~query"]();
    rememberSecrets(statements, session.schema, session.scope, inputsOf(prepared));
  }
  let results;
  try {
    results = await runWrite(send, statements, call, true, observe);
  } catch (error) {
    throw at(error, starts);
  }
  const extra = await recover(send, prepared, results, starts, call, names);
  const decode = (): readonly unknown[] =>
    prepared.map((item, index) => {
      const from = starts[index] ?? 0;
      const slice = results.slice(from, from + item.statements.length);
      const more = extra.found.get(index);
      return item.finish(more === undefined ? slice : slice.concat(more));
    });
  if (session.q === undefined) return decode();
  const { finishObserved } = await (session.q as QueryCarrier)["~query"]();
  const groups = extra.ran === undefined ? [results] : [results, extra.ran];
  return finishObserved(session, groups, decode);
}

async function recover(
  session: Session,
  prepared: readonly PreparedWrite[],
  results: readonly ExecuteResult[],
  starts: readonly number[],
  call: ExecuteOptions | undefined,
  names: readonly string[],
): Promise<{
  readonly found: Map<number, readonly ExecuteResult[]>;
  readonly ran?: readonly ExecuteResult[];
}> {
  const pending: { readonly index: number; readonly statements: readonly Statement[] }[] = [];
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index];
    if (item?.follow === undefined) continue;
    const from = starts[index] ?? 0;
    const more = item.follow(results.slice(from, from + item.statements.length));
    if (more.length === 0) continue;
    pending.push({ index, statements: more });
  }
  const found = new Map<number, readonly ExecuteResult[]>();
  if (pending.length === 0) return { found };
  const flat: Statement[] = [];
  const extraStarts: number[] = [];
  for (const item of pending) {
    extraStarts.push(flat.length);
    flat.push(...item.statements);
  }
  let ran: readonly ExecuteResult[];
  const watching = session.o !== undefined || session.q !== undefined;
  const observe = watching
    ? pending.flatMap((item) => {
        const base = prepared[item.index]?.observe;
        if (base === undefined) return rawStatements(item.statements, names);
        return item.statements.map((statement) =>
          /\breturning\b/i.test(statement.text) ? { ...base, returning: true } : base,
        );
      })
    : undefined;
  if (session.q !== undefined && wantsQueryParams(session.q)) {
    const { rememberSecrets } = await (session.q as QueryCarrier)["~query"]();
    rememberSecrets(flat, session.schema, session.scope, inputsOf(prepared));
  }
  try {
    ran = await runWrite(session, flat, call, true, observe);
  } catch (error) {
    throw mapExtra(error, pending, extraStarts);
  }
  for (let index = 0; index < pending.length; index += 1) {
    const item = pending[index];
    if (item === undefined) continue;
    const from = extraStarts[index] ?? 0;
    found.set(item.index, ran.slice(from, extraStarts[index + 1] ?? ran.length));
  }
  return { found, ran };
}

/** The caller input of every operation, so sensitive values are redacted from observed parameters. */
function inputsOf(prepared: readonly PreparedWrite[]): readonly unknown[] {
  return prepared.map((item) => item.input);
}

function wantsQueryParams(handler: object | undefined): boolean {
  return (handler as { observeParams?: boolean } | undefined)?.observeParams === true;
}

/**
 * Fallback metadata when a batched operation recorded none.
 *
 * @param item - Planned operation
 * @param names - Setting names from `db.with()`
 * @returns One raw meta per statement
 */
function rawObserve(item: PreparedWrite, names: readonly string[]): ReturnType<typeof rawMeta>[] {
  const meta = rawMeta(names);
  return item.statements.map(() => meta);
}

/**
 * Fallback metadata for follow-up statements that have no base meta.
 *
 * @param statements - Follow-up statements
 * @param names - Setting names from `db.with()`
 * @returns One raw meta per statement
 */
function rawStatements(
  statements: readonly Statement[],
  names: readonly string[],
): ReturnType<typeof rawMeta>[] {
  const meta = rawMeta(names);
  return statements.map(() => meta);
}

function rawMeta(names: readonly string[]) {
  return {
    table: null,
    op: "raw" as const,
    tenant: null,
    settings: names,
    source: "client" as const,
  };
}

function mapExtra(
  error: unknown,
  pending: readonly { readonly index: number }[],
  extraStarts: readonly number[],
): unknown {
  const failed = (error as { readonly batchIndex?: unknown } | null)?.batchIndex;
  const move = (error as { readonly at?: (index: number | null) => unknown } | null)?.at;
  if (typeof failed !== "number" || typeof move !== "function") return error;
  let slot = 0;
  while (slot + 1 < extraStarts.length && (extraStarts[slot + 1] ?? Infinity) <= failed) slot += 1;
  const op = pending[slot]?.index ?? slot;
  return op === failed ? error : move.call(error, op);
}

/** Turns the failing statement's index into the failing operation's index. */
function at(error: unknown, starts: readonly number[]): unknown {
  const failed = (error as { readonly batchIndex?: unknown } | null)?.batchIndex;
  const move = (error as { readonly at?: (index: number | null) => unknown } | null)?.at;
  if (typeof failed !== "number" || typeof move !== "function") return error;
  let index = 0;
  while (index + 1 < starts.length && (starts[index + 1] ?? Infinity) <= failed) index += 1;
  return index === failed ? error : move.call(error, index);
}

/**
 * Attaches `batchIndex` to a validation failure that happened while planning.
 *
 * Nothing has been sent yet, so the batch has not written. The index still
 * names the operation whose rules failed.
 *
 * @param error - Thrown while planning one operation
 * @param index - That operation's place in the batch
 * @returns The same error, or OKM1200 with `batchIndex` set
 */
function stampValidation(error: unknown, index: number): unknown {
  if (!(error instanceof OkmError) || error.code !== "OKM1200" || error.batchIndex !== null) {
    return error;
  }
  const stamped = new OkmError(error.code, error.message, {
    kind: error.kind,
    retryable: error.retryable,
    fix: error.fix,
    batchIndex: index,
    fieldReason: error.fieldReason,
    ...(error.table !== undefined ? { table: error.table } : {}),
    ...(error.columns.length > 0 ? { columns: error.columns } : {}),
    ...(error.constraint !== undefined ? { constraint: error.constraint } : {}),
    ...(error.sqlstate !== undefined ? { sqlstate: error.sqlstate } : {}),
    ...(error.issues !== undefined ? { issues: error.issues } : {}),
    ...(error.cause !== undefined ? { cause: error.cause } : {}),
  });
  if (typeof error.stack === "string") stamped.stack = error.stack;
  return stamped;
}
