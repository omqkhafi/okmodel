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
  SESSION_KEY_COLUMNS,
  SESSION_KEY_JOIN,
  type SessionKeyFacts,
} from "../../runtime/session/key-guard.js";
import { KEY_TABLE } from "../../runtime/session/signed-catalog.js";
import type { StatementRunner } from "./server-requirements.js";

/**
 * Whether the schema is a signed session: its catalog holds the key table.
 *
 * @param catalog - The built schema's catalog
 */
export function isSignedCatalog(catalog: Catalog): boolean {
  return catalog.objects.some(
    (object) => object.kind === "table" && object.identity.name === KEY_TABLE,
  );
}

/**
 * Reads the key table facts for the login role of this connection.
 *
 * @param runner - Any connection to the target
 * @returns The facts, or `undefined` when the role is not visible in `pg_roles`
 */
export async function readSessionKeyFacts(
  runner: StatementRunner,
): Promise<SessionKeyFacts | undefined> {
  const result = await runner.execute(
    `select true::text${SESSION_KEY_COLUMNS} from pg_roles r${SESSION_KEY_JOIN} where r.rolname = session_user`,
  );
  const row = result.rows[0] as readonly (string | null)[] | undefined;
  return row === undefined ? undefined : sessionKeyFacts(row, 1);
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
