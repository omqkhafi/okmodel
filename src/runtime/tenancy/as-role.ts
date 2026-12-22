/**
 * One startup check statement, run as the session role.
 *
 * The RLS role check and the read-only client's check share it. It opens a transaction of its own,
 * so it never runs on a connection that holds a caller's transaction.
 */

import { OkmError } from "../../contracts/error.js";
import type { DriverPool } from "../../contracts/driver.js";
import { commitAndClear } from "../commit-clear.js";

/** The rows of one check statement. */
export type CheckRows = { readonly rows: readonly (readonly (string | null)[])[] };

/**
 * Runs `sql` under `SET LOCAL ROLE`, or as the login when there is no role.
 *
 * @param pool - A pool that is not inside a transaction when `role` is set
 * @param sql - One statement with no parameters
 * @param role - SQL role name
 * @returns The statement's rows
 * @throws OkmError OKM1923 when the login may not `SET ROLE`
 */
export async function executeAsRole(
  pool: DriverPool,
  sql: string,
  role: string | undefined,
): Promise<CheckRows> {
  if (role === undefined) return pool.execute(sql);
  if (pool.reserve !== undefined) {
    const conn = await pool.reserve();
    try {
      await conn.execute("begin");
      await conn.execute("select set_config('role', $1, true)", [role]);
      const result = await conn.execute(sql);
      await commitAndClear(conn);
      return result;
    } catch (error) {
      await conn.execute("rollback").catch(() => undefined);
      throw mapRoleRefusal(role, error);
    } finally {
      await conn.release();
    }
  }
  try {
    const results = await pool.batch([
      { text: "begin" },
      { text: "select set_config('role', $1, true)", params: [role] },
      { text: sql },
      { text: "commit" },
    ]);
    return results[2] ?? { rows: [] };
  } catch (error) {
    throw mapRoleRefusal(role, error);
  }
}

function mapRoleRefusal(role: string, error: unknown): unknown {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      code?: unknown;
      sqlstate?: unknown;
      message?: unknown;
    };
    const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
    const privilege =
      record.code === "42501" || record.sqlstate === "42501" || message.includes("42501");
    if (privilege && message.includes("set role")) {
      return new OkmError("OKM1923", `SET ROLE ${role} was refused.`, {
        kind: "forbidden",
        fix: {
          summary: "Grant the login role membership in that role before using it.",
        },
      });
    }
  }
  return error;
}
