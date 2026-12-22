/**
 * The signed-session key table, read from a target before deploy.
 *
 * The runtime refuses a session role that can reach `okm_session_keys` (OKM1710) on its first
 * scoped statement. `okm doctor --production` and `okm check` run the same catalog read as the
 * login role of the target URL, so the grant or the membership shows before a deploy. Both read
 * the facts with the statement text the runtime uses and decide with the same functions.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import {
  SessionKeyError,
  sessionKeyFacts,
  sessionKeyReason,
  sessionKeyColumns,
  sessionKeyJoin,
  type SessionKeyFacts,
  keyTableRef,
} from "../../runtime/session/key-guard.js";
import { KEY_TABLE } from "../../runtime/session/signed-catalog.js";
import type { StatementRunner } from "./server-requirements.js";

/**
 * The key table of a signed session, where the catalog places it.
 *
 * @param catalog - The built schema's catalog, placed
 * @returns The quoted name, or `undefined` for a schema that is not a signed session
 */
export function signedKeyTable(catalog: Catalog): string | undefined {
  for (const object of catalog.objects) {
    if (object.kind !== "table" || object.identity.name !== KEY_TABLE) continue;
    const namespace = object.identity.namespace;
    if (namespace.form === "static") return keyTableRef(namespace.name);
  }
  return undefined;
}

/**
 * Reads the key table facts for the login role of this connection.
 *
 * @param runner - Any connection to the target
 * @param table - From {@link signedKeyTable}
 * @returns The facts, or `undefined` when the role is not visible in `pg_roles`
 */
export async function readSessionKeyFacts(
  runner: StatementRunner,
  table: string,
): Promise<SessionKeyFacts | undefined> {
  const result = await runner.execute(
    `select true::text${sessionKeyColumns("r")} from pg_roles r${sessionKeyJoin(table)} where r.rolname = session_user`,
  );
  const row = result.rows[0] as readonly (string | null)[] | undefined;
  return row === undefined ? undefined : sessionKeyFacts(row, 1, table);
}

/**
 * Throws OKM1710 when the login role can reach the keys.
 *
 * The owner of the table is the migration role, which a target URL for `okm check` normally is,
 * and a table that is not there yet is a target that has not been applied. Neither is refused here.
 *
 * @param facts - From {@link readSessionKeyFacts}
 * @throws SessionKeyError OKM1710 for `readable`, `writable`, and `member`
 */
export function assertTargetKeys(facts: SessionKeyFacts | undefined): void {
  if (facts === undefined) return;
  const reason = sessionKeyReason(facts);
  if (reason === "readable" || reason === "writable" || reason === "member") {
    throw new SessionKeyError(reason, facts);
  }
}
