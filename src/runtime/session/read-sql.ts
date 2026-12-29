/**
 * `readSql()` on a read-only client: one statement the operator typed.
 *
 * The statement is a subquery of a `NO SCROLL` cursor, declared with a bound parameter. The
 * parameter forces the extended protocol, so the server parses one command and refuses a second
 * one: with the simple protocol `select 1; commit; insert ...` would run all three. The unit is
 * `READ ONLY`, runs as the session role with its settings, and ends in `ROLLBACK`.
 *
 * A column or composite tenancy filters in the client, which cannot filter a text. There the
 * statement runs only on `unscoped(reason)`, which asked for every tenant.
 * See decision:a-read-only-client-runs-every-unit-read-only.
 *
 * This module is a lazy chunk. A client that never calls `readSql` does not load it.
 */

import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { ReadSqlResult } from "../types.js";
import { firstWord } from "../../dialects/sql-scan.js";
import { bare, settleCall, type Session } from "../client.js";
import { unitRunner } from "../commit-clear.js";
import { runSafety, safetyInstalled } from "../safety-hook.js";
import { refuseHatch } from "../tenancy/refuse.js";
import { mapScopeError, preludeOf, type Tenant } from "../tenancy/scope-pool.js";
import { ReadOnlyRoleError } from "./read-only-check.js";

const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 100_000;

/** `syntax_error`, `feature_not_supported`, and `read_only_sql_transaction`. */
const REFUSED = new Set(["42601", "0A000", "25006"]);

/** The commands `writeSql()` runs. */
const WRITES = new Set(["insert", "update", "delete", "merge"]);

/**
 * Runs one read statement and returns its cells as wire text.
 *
 * @param held - The client's session
 * @param text - One `SELECT`, `WITH`, `VALUES`, or `TABLE` statement
 * @param options - `{ limit }`, 1000 rows when absent
 * @param required - Throws OKM1709 when the client skipped a required `with()`
 * @returns Column names, rows, and whether the limit cut them
 * @throws OKM1702 on a column or composite tenancy when the client is not `unscoped(reason)`
 * @throws OKM1703 on a column or composite tenancy with a table declared `unscoped: false`
 */
export async function readSql(
  held: object,
  text: unknown,
  options: unknown,
  required: (() => never) | undefined,
): Promise<ReadSqlResult> {
  const session = held as Session;
  const readOnly = session.readOnly;
  if (readOnly === undefined) {
    throw new OkmError("OKM1120", "readSql() needs a read-only client.", {
      fix: { summary: "Pass readOnly to connect()." },
    });
  }
  if (session.tx !== undefined) {
    throw new OkmError("OKM1120", "readSql() runs a unit of its own, not inside tx().", {
      fix: { summary: "Call readSql() on the client, outside the callback." },
    });
  }
  const tenancy = session.schema.tenancy;
  const rls = tenancy?.strategy === "rls";
  const scope = session.scope as Tenant | undefined;
  const unscoped = scope !== undefined && "unscoped" in scope ? scope.unscoped : undefined;
  if (tenancy !== undefined && !rls) {
    if (unscoped === undefined) {
      throw new OkmError(
        "OKM1702",
        "readSql() runs typed-in SQL, which cannot be held to one tenant.",
        {
          fix: {
            summary:
              "Call readSql() on unscoped(reason) to read every tenant, or use rlsTenancy, so the database filters the statement.",
          },
        },
      );
    }
    refuseClosed(tenancy);
  }
  const body = readText(text);
  const limit = readLimit(options);
  required?.();
  // Where a typed read records the reason. A guard already saw it on the call's scope.
  if (unscoped !== undefined && safetyInstalled()) {
    runSafety([], [{ name: "unscoped", reason: unscoped }]);
  }
  await session.connected;
  const inner = bare(session.pool) as DriverPool & { okmEnsure?: () => Promise<void> };
  await inner.okmEnsure?.();
  if ((await readOnly.load()).remote()) throw new ReadOnlyRoleError("remote", "", "primary");
  const timeout = session.timeouts?.statement;
  const run = timeout === undefined ? undefined : { timeout };
  const prelude = preludeOf(
    // Only rlsTenancy reads the tenant in the database.
    rls ? scope : undefined,
    session.settings,
    session.role,
    session.signer,
  );
  const conn = await inner.reserve!();
  try {
    const bound: readonly WireValue[] = ["true"];
    const statements: readonly Statement[] = [
      { text: "begin read only" },
      prelude,
      {
        text: `declare okm_read_sql no scroll cursor for select * from (\n${body}\n) okm_q where $1::boolean`,
        params: bound,
      },
      { text: `fetch forward ${String(limit + 1)} from okm_read_sql` },
      // A result carries no column names. One all-null row of the same shape, as JSON, does.
      {
        text: `select okm_k from (select row_to_json(okm_h.*) as okm_j from (select okm_q.* from (select 1) okm_one left join (\n${body}\n) okm_q on false) okm_h where $1::boolean) okm_r, json_object_keys(okm_r.okm_j) okm_k`,
        params: bound,
      },
    ];
    const [, , , fetched, named] = await send(conn, statements, prelude, run);
    if (fetched === undefined || named === undefined)
      throw new Error("readSql: a result is missing");
    return {
      columns: named.rows.map((row) => String(row[0])),
      rows: fetched.rows.slice(0, limit) as ReadSqlResult["rows"],
      truncated: fetched.rows.length > limit,
    };
  } catch (error) {
    const sqlstate = (error as { sqlstate?: unknown }).sqlstate;
    if (typeof sqlstate === "string" && REFUSED.has(sqlstate)) {
      const command = firstWord(body);
      const write = WRITES.has(command);
      throw new OkmError("OKM1713", "readSql() refused the statement. Nothing was changed.", {
        kind: "forbidden",
        // A console reads `command` to offer the write.
        fields: { sqlstate, ...(write ? { command } : {}) },
        cause: error,
        fix: {
          summary: write
            ? `readSql() only reads. Run the ${command.toUpperCase()} with writeSql() on a client opened with writeSql: true.`
            : "Pass one SELECT, WITH, VALUES, or TABLE statement that only reads.",
        },
      });
    }
    // Awaited: the `finally` awaits, and until then nothing would hold this rejection.
    return await settleCall(session, error);
  } finally {
    await conn.execute("rollback").catch(() => undefined);
    // Release sends RESET ALL and pg_advisory_unlock_all().
    await conn.release();
  }
}

/**
 * A text names its own tables, so one table declared `unscoped: false` closes `readSql()` for the
 * schema. Under `rlsTenancy` the database holds that rule, and this is not called.
 */
function refuseClosed(tenancy: object): void {
  const [table] = (tenancy as { readonly closed?: ReadonlySet<string> }).closed ?? [];
  if (table === undefined) return;
  refuseHatch(
    `Table ${table} is declared unscoped: false, and readSql() could read it.`,
    "Read other tables with the table API, or use rlsTenancy, so the database holds the rule.",
    { hatch: "unscoped" },
    table,
  );
}

/**
 * Runs the unit's statements, in one round trip where the driver can. A refused prelude maps as it
 * does on every scoped unit. The caller rolls back.
 */
async function send(
  conn: DriverConnection,
  statements: readonly Statement[],
  prelude: Statement,
  options: ExecuteOptions | undefined,
): Promise<readonly ExecuteResult[]> {
  let failed = -1;
  try {
    const run = unitRunner(conn);
    if (run !== undefined) {
      return await run(statements, options, false, (index) => {
        failed = index;
      });
    }
    const results: ExecuteResult[] = [];
    for (const [index, statement] of statements.entries()) {
      failed = index;
      results.push(await conn.execute(statement.text, statement.params, options));
    }
    return results;
  } catch (error) {
    // Index 1 is the prelude, after `begin read only`.
    if (failed === 1) mapScopeError(prelude, error);
    throw error;
  }
}

/** The statement without its trailing semicolons, which a subquery cannot hold. */
function readText(text: unknown): string {
  if (typeof text !== "string" || text.trim() === "") {
    refuseValue("readSql()", "the statement", text, "Pass one SQL statement.");
  }
  return text.replace(/[\s;]+$/, "");
}

function readLimit(options: unknown): number {
  if (options === undefined) return DEFAULT_LIMIT;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue("readSql()", "the options", options, "Pass { limit }.");
  }
  closedKeys("readSql()", options, ["limit"]);
  const limit = (options as { readonly limit?: unknown }).limit;
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_LIMIT) {
    refuseValue("readSql()", "the option `limit`", limit, "Pass an integer from 1 to 100000.");
  }
  return limit as number;
}
