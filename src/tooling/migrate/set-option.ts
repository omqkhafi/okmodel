/**
 * Membership that lets the connecting role act as another role.
 */

import type { DriverConnection } from "../../contracts/driver.js";
import { quoteIdent } from "../../dialects/pg/quote.js";

/**
 * Grants the connecting role membership that can `SET ROLE` to `role`.
 *
 * Superusers skip the grant. A role that is already `current_user` skips it.
 * On Postgres 16+ the grant uses `WITH SET TRUE`. On Postgres 15 and earlier
 * `CREATE ROLE` leaves no membership, so a plain `GRANT` is enough.
 *
 * @param connection - Reserved connection or pool, before `SET ROLE`
 * @param role - Role to assume
 */
export async function ensureSetOption(
  connection: Pick<DriverConnection, "execute">,
  role: string,
): Promise<void> {
  const who = await connection.execute(
    "select current_user, rolsuper from pg_roles where rolname = current_user",
  );
  const current = who.rows[0]?.[0];
  if (typeof current !== "string" || current === role) return;
  if (truthy(who.rows[0]?.[1])) return;
  const version = await connection.execute("show server_version_num");
  const versionNum = Number(version.rows[0]?.[0] ?? 0);
  // `pg_auth_members.set_option` and `GRANT … WITH SET` are Postgres 16+.
  if (Number.isFinite(versionNum) && versionNum >= 160_000) {
    const option = await connection.execute(
      `select am.set_option
         from pg_auth_members am
         join pg_roles r on r.oid = am.roleid
         join pg_roles m on m.oid = am.member
        where r.rolname = $1 and m.rolname = $2`,
      [role, current],
    );
    if (truthy(option.rows[0]?.[0])) return;
    await connection.execute(`grant ${quoteIdent(role)} to ${quoteIdent(current)} with set true`);
    return;
  }
  const member = await connection.execute("select pg_has_role($1, $2, 'MEMBER')", [current, role]);
  if (truthy(member.rows[0]?.[0])) return;
  await connection.execute(`grant ${quoteIdent(role)} to ${quoteIdent(current)}`);
}

function truthy(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}
