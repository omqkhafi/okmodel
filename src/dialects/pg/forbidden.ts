/**
 * Reads a PostgreSQL 42501 refusal: which kind of refusal it is, which policy
 * and table it names, and whether the policy that refused is a SELECT policy.
 *
 * `mapPostgresError` stays synchronous. The one catalog lookup lives here and
 * runs from the runtime, once per policy and pool, only for a write refused by
 * a named policy (decision:sqlstate-42501-is-a-typed-forbidden-error-with-a-reason).
 */

import type { ForbiddenReason } from "../../contracts/error.js";
import type { DriverPool } from "../../contracts/driver.js";

/** What the message of a 42501 says. */
export type ForbiddenMessage = {
  /** `privilege` is a missing grant. `policy` is a row-level security check. */
  readonly reason: Extract<ForbiddenReason, "privilege" | "policy">;
  /** Policy name, when PostgreSQL named one. A permissive check has none. */
  readonly policy?: string;
  /** Table, view, sequence, schema, or function the message names. */
  readonly object?: string;
  /** Set for a policy refusal and for a privilege on a table, view, or sequence. */
  readonly table?: string;
};

const POLICY =
  /^new row violates row-level security policy(?: "(.*)")?(?: \((?:USING|WITH CHECK) expression\))? for table "(.*)"$/s;
const PRIVILEGE = /^permission denied for (table|view|sequence|schema|function) (.+)$/s;

/**
 * Parses the message of a 42501.
 *
 * The server does not escape a name in these messages, so a quote inside a
 * name is read from the fixed text around it: the policy ends at `" for table "`
 * and the table is everything up to the closing quote.
 *
 * @param message - The server message
 * @returns The parts, or `undefined` for a 42501 this module has no words for
 */
export function parseForbidden(message: string): ForbiddenMessage | undefined {
  const policy = POLICY.exec(message);
  if (policy !== null) {
    const [, name, table] = policy;
    return {
      reason: "policy",
      ...(name !== undefined && name.length > 0 ? { policy: name } : {}),
      ...(table !== undefined ? { table, object: table } : {}),
    };
  }
  const privilege = PRIVILEGE.exec(message);
  if (privilege !== null) {
    const [, kind, object] = privilege;
    return {
      reason: "privilege",
      ...(object !== undefined ? { object } : {}),
      ...(object !== undefined && kind !== "schema" && kind !== "function"
        ? { table: object }
        : {}),
    };
  }
  return undefined;
}

const COMMANDS = new WeakMap<DriverPool, Map<string, string>>();

const LOOKUP = `select p.polcmd::text
  from pg_catalog.pg_policy p
  join pg_catalog.pg_class c on c.oid = p.polrelid
 where p.polname = $1 and c.relname = $2
 order by p.polcmd::text`;

/**
 * The command of a named policy, `select` or another.
 *
 * Reads `pg_policy` by policy and table name, once per pool and pair. A lookup
 * that fails, or a name that two schemas share with different commands, is
 * `undefined`, and the caller keeps the plain `policy` reason.
 *
 * @param pool - The pool the failed call ran on
 * @param policy - Policy name from the message
 * @param table - Table name from the message
 * @returns `"select"` when every match is a SELECT policy, `"other"` when none is, else `undefined`
 */
export async function policyCommand(
  pool: DriverPool,
  policy: string,
  table: string,
): Promise<"select" | "other" | undefined> {
  const key = `${table}\u0000${policy}`;
  let cache = COMMANDS.get(pool);
  if (cache === undefined) {
    cache = new Map();
    COMMANDS.set(pool, cache);
  }
  const hit = cache.get(key);
  if (hit !== undefined) return hit as "select" | "other";
  try {
    const { rows } = await pool.execute(LOOKUP, [policy, table]);
    const found = rows.map((row) => row[0]);
    if (found.length === 0) return undefined;
    // `r` is a SELECT policy. `*`, `a`, `w`, and `d` are not.
    const answer = found.every((cmd) => cmd === "r")
      ? "select"
      : found.some((cmd) => cmd === "r")
        ? undefined
        : "other";
    if (answer !== undefined) cache.set(key, answer);
    return answer;
  } catch {
    return undefined;
  }
}
