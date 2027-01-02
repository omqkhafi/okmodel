/**
 * `writeSql()`: one write the operator typed, run as the session.
 *
 * The text is the body of a CTE in a statement with a bound parameter. The parameter forces the
 * extended protocol, so the server parses one command. The outer select reads the full count, at
 * most `limit` rows, and the column names. A write in a CTE runs to its end whatever the outer
 * `limit` is.
 *
 * The unit is `begin`, the prelude of every scoped unit, the statement, the deferred constraints,
 * and a check that the text left the role and the settings as the prelude sent them. Then it commits,
 * or rolls back for a preview, and for a count that is not the one `expect` names.
 * See decision:writesql-runs-one-typed-in-write-as-the-session.
 *
 * This module is a lazy chunk. A client that never calls `writeSql` does not load it.
 */

import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
} from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { refuseValue } from "../../contracts/option.js";
import { bare, settleCall, type Session } from "../client.js";
import { commitAndClear } from "../commit-clear.js";
import type { QueryCarrier } from "../observe-types.js";
import { vetRaw } from "../raw.js";
import { setCalls, unitSettings, type Setting, type Tenant } from "../tenancy/scope-pool.js";
import { markSent, runWrite, settingNames } from "../tx.js";
import type { WriteSqlResult } from "../types.js";
import { readLimit, readOptions, sendUnit, vetUnscoped } from "./operator-sql.js";
import { readWrite, refuseWrite } from "./write-text.js";

const OPTIONS_FIX = 'Pass { reason: "why this write runs", preview, limit, expect }.';

/** The first server whose `MERGE` has a `RETURNING`, and that takes one in a CTE. */
const MERGE_RETURNING = 170_000;

/**
 * Runs one write and returns what it changed.
 *
 * @param held - The client's session
 * @param text - One `INSERT`, `UPDATE`, `DELETE`, or `MERGE`
 * @param options - `{ reason, preview, limit, expect }`. `reason` is required
 * @param required - Throws OKM1709 when the client skipped a required `with()`
 * @returns The command, the row count, and the returned rows as wire text
 * @throws OKM1714 for a text that is not one write, that could change or did change the context, or
 *   that changed another count than `expect`
 */
export async function writeSql(
  held: object,
  text: unknown,
  options: unknown,
  required: (() => never) | undefined,
): Promise<WriteSqlResult> {
  const session = held as Session;
  if (session.readOnly !== undefined) throw session.readOnly.refused("writeSql");
  if (session.writeSql !== true) {
    throw new OkmError("OKM1120", "writeSql() needs a client opened for it.", {
      fix: { summary: "Pass writeSql: true to connect()." },
    });
  }
  if (session.tx !== undefined) {
    throw new OkmError("OKM1120", "writeSql() runs a unit of its own, not inside tx().", {
      fix: { summary: "Call writeSql() on the client, outside the callback." },
    });
  }
  const { reason, preview, limit, expect } = readCall(options);
  vetRaw(session, reason, "writeSql()");
  const tenant = vetTenancy(session);
  const write = readWrite(text);
  required?.();
  await session.connected;
  // Before the unit holds a connection: the check may need one of its own.
  await session.verifyRole?.();
  const inner = bare(session.pool);
  if (inner.reserve === undefined) {
    throw new OkmError("OKM1111", "writeSql() needs a driver that can reserve a connection.", {
      fix: { summary: "Use a Postgres driver that supports interactive transactions." },
    });
  }
  const unit = async (run: ExecuteOptions | undefined): Promise<ExecuteResult> => {
    const conn = await inner.reserve!();
    let open = true;
    let committing = false;
    try {
      if (write.command === "merge") await vetMerge(conn);
      const settings = unitSettings(tenant, session.settings, session.role, session.signer);
      const result = await runUnit(conn, wrapped(write, limit), settings, run);
      if (expect !== undefined && result.reported !== expect) refuseCount(expect, result.reported!);
      if (!preview) {
        committing = true;
        await commitAndClear(conn);
        open = false;
      }
      return result;
    } catch (error) {
      // A connection lost before COMMIT was sent wrote nothing. One lost after it may have.
      if (committing) markSent(error);
      throw error;
    } finally {
      if (open) await conn.execute("rollback").catch(() => undefined);
      await conn.release();
    }
  };
  try {
    // The observers see the operator's text and one transaction, as for a batch.
    const results = await runWrite(
      { ...session, pool: { ...inner, batch: async (_, run) => [await unit(run)] } as DriverPool },
      [{ text: write.body }],
      { route: "primary" },
      true,
      [
        {
          table: null,
          op: "raw",
          tenant: null,
          settings: settingNames(session.settings),
          source: "raw",
          tag: `trusted: ${reason}`,
          ...(write.returning ? { returning: true } : {}),
          ...(preview ? { preview } : {}),
        },
      ],
    );
    const decode = (): WriteSqlResult => {
      const [first] = results as readonly [ExecuteResult];
      const affected = first.reported ?? 0;
      const names = first.rows[0]?.[1];
      return {
        command: write.command,
        affected,
        committed: !preview,
        columns: typeof names === "string" ? (JSON.parse(names) as string[]) : [],
        rows: (write.returning
          ? first.rows.slice(0, Math.min(limit, affected)).map((row) => row.slice(2))
          : []) as WriteSqlResult["rows"],
        truncated: write.returning && affected > limit,
      };
    };
    if (session.q === undefined) return decode();
    const { finishObserved } = await (session.q as QueryCarrier)["~query"]();
    return finishObserved(session, [results], decode);
  } catch (error) {
    // Awaited, so the rejection is held here and not returned from the block.
    return await settleCall(session, error);
  }
}

/** The options, checked. The reason is trimmed, as `trusted()` trims it. */
function readCall(options: unknown): {
  readonly reason: string;
  readonly preview: boolean;
  readonly limit: number;
  readonly expect: number | undefined;
} {
  readOptions("writeSql()", options, ["reason", "preview", "limit", "expect"], OPTIONS_FIX);
  const { reason, preview, expect } = options as {
    readonly reason?: unknown;
    readonly preview?: unknown;
    readonly expect?: unknown;
  };
  if (typeof reason !== "string" || reason.trim() === "") {
    refuseValue("writeSql()", "the option `reason`", reason, OPTIONS_FIX);
  }
  if (preview !== undefined && typeof preview !== "boolean") {
    refuseValue("writeSql()", "the option `preview`", preview, "Pass true or false.");
  }
  if (expect !== undefined) {
    if (!Number.isSafeInteger(expect) || (expect as number) < 0) {
      refuseValue("writeSql()", "the option `expect`", expect, "Pass a whole number from 0 up.");
    }
    if (preview === true) {
      throw new OkmError("OKM1120", "writeSql() takes expect or preview: true, not both.", {
        fix: { summary: "Preview first, then pass its affected as expect without preview." },
      });
    }
  }
  return {
    reason: reason.trim(),
    preview: preview === true,
    limit: readLimit("writeSql()", options),
    expect: expect as number | undefined,
  };
}

/** Refuses a write that changed another count than the caller saw. The caller rolls back. */
function refuseCount(expected: number, affected: number): never {
  refuseWrite(
    "expect",
    `it changed ${String(affected)} ${affected === 1 ? "row" : "rows"}, and expect was ${String(expected)}.`,
    "Run it with preview: true again, look at the new count, and pass that as expect.",
    { expected: String(expected), affected: String(affected) },
    "Nothing was kept.",
  );
}

/**
 * Refuses a client whose tenant nothing would hold.
 *
 * @returns The tenant the database reads. Only `rlsTenancy` reads one
 */
function vetTenancy(session: Session): Tenant | undefined {
  const tenancy = session.schema.tenancy;
  if (tenancy === undefined) return undefined;
  const scope = session.scope as Tenant | undefined;
  const unscoped = scope !== undefined && "unscoped" in scope ? scope.unscoped : undefined;
  if (tenancy.strategy !== "rls") {
    vetUnscoped("writeSql()", "write", tenancy, unscoped);
    return undefined;
  }
  if (scope !== undefined && unscoped === undefined) return scope;
  throw new OkmError(
    "OKM1701",
    unscoped === undefined
      ? "writeSql() needs a tenant under row-level security."
      : "unscoped() cannot write under row-level security.",
    { fix: { summary: "Call writeSql() on for(), to write as one tenant." } },
  );
}

/** Refuses `MERGE` on a server that has no `RETURNING` for it, before the unit opens. */
async function vetMerge(conn: DriverConnection): Promise<void> {
  const { rows } = await conn.execute("select current_setting('server_version_num')");
  if (Number(rows[0]?.[0]) >= MERGE_RETURNING) return;
  refuseWrite(
    "server",
    "MERGE needs PostgreSQL 17 or later here.",
    "Write it as an INSERT ... ON CONFLICT, an UPDATE, or a DELETE.",
  );
}

/** The statement that is sent: column 0 is the count, column 1 the names, and the rest is the row. */
function wrapped(
  write: { readonly body: string; readonly returning: boolean },
  limit: number,
): Statement {
  const count = "(select count(*) as c from okm_w) okm_n";
  // A result carries no column names. One all-null row of the same shape, as JSON, does.
  const names =
    "(select json_agg(okm_k)::text from (select row_to_json(okm_h.*) as okm_j from (select okm_w.* from (select 1) okm_one left join okm_w on false) okm_h) okm_r, json_object_keys(okm_r.okm_j) okm_k)";
  return {
    text: write.returning
      ? `with okm_w as (\n${write.body}\n) select okm_n.c::text, ${names}, okm_w.* from ${count} left join okm_w on true where $1::boolean limit ${String(limit)}`
      : `with okm_w as (\n${write.body}\nreturning 1) select okm_n.c::text from ${count} where $1::boolean`,
    params: ["true"],
  };
}

/**
 * Sends the unit up to its end, and refuses to end it when the text changed who it runs as.
 *
 * The caller commits or rolls back.
 */
async function runUnit(
  conn: DriverConnection,
  statement: Statement,
  settings: readonly Setting[],
  options: ExecuteOptions | undefined,
): Promise<ExecuteResult> {
  const who = "session_user::text, current_user::text";
  const prelude: Statement = {
    // `write-text.ts` reads a backslash in a plain string as a character, so the server has to.
    text: `select ${[...setCalls(settings), "set_config('standard_conforming_strings', 'on', true)", who].join(", ")}`,
    params: settings.flat(),
  };
  const read = settings.map((_, at) => `pg_catalog.current_setting($${String(at + 1)}, true)`);
  const [, before, result, , after] = await sendUnit(
    conn,
    [
      { text: "begin" },
      prelude,
      statement,
      // A deferred constraint fails here, so a preview reports it too.
      { text: "set constraints all immediate" },
      { text: `select ${[...read, who].join(", ")}`, params: settings.map(([name]) => name) },
    ],
    prelude,
    options,
  );
  const [login, current] = before!.rows[0]!.slice(-2);
  const role = settings[0]?.[0] === "role" ? settings[0][1] : current;
  const names = [...settings.map(([name]) => name), "session_user", "current_user"];
  const sent = [...settings.map(([, value]) => value), login, role];
  const changed = names.find((_, at) => after!.rows[0]![at] !== sent[at]);
  if (changed !== undefined) {
    refuseWrite(
      "context",
      `${changed} was not what the session set when the statement ended.`,
      "A function or trigger the statement ran changed it. Have it put the value back, or set it with a SET clause on the function.",
    );
  }
  return { ...result!, reported: Number(result!.rows[0]?.[0]) };
}
