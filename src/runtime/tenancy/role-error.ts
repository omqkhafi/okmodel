/**
 * OKM1707. The role row-level security would not bind, for the RLS check and the read-only client.
 */

import { OkmError } from "../../contracts/error.js";

/** Why {@link RlsRoleError} refused the role. */
export type RlsRoleReason = "owner" | "superuser" | "bypassrls";

const ROLE_MESSAGE: Readonly<Record<RlsRoleReason, string>> = {
  owner:
    "The connected role owns the tenant tables, so it can turn row-level security off or change the policies. FORCE ROW LEVEL SECURITY applies the policies to an owner, and the owner can still undo it.",
  superuser: "The connected role is a superuser, so row-level security would not apply.",
  bypassrls: "The connected role has BYPASSRLS, so row-level security would not apply.",
};

const ROLE_FIX =
  "Connect as a role that is not the table owner, a superuser, or BYPASSRLS. Grant that role the table privileges it needs and keep the owner for migrations.";

/**
 * OKM1707. The role would not be subject to the policies.
 *
 * `reason` says which check failed. Superuser wins over `BYPASSRLS`, which
 * wins over table owner.
 */
export class RlsRoleError extends OkmError {
  readonly reason: RlsRoleReason;

  /**
   * @param reason - Which privilege bypassed row-level security
   * @param endpoint - Endpoint that answered the check. The message names it
   */
  constructor(reason: RlsRoleReason, endpoint?: string) {
    const named =
      endpoint === undefined
        ? ROLE_MESSAGE[reason]
        : `${ROLE_MESSAGE[reason]} Endpoint ${endpoint}.`;
    super("OKM1707", named, {
      fix: { summary: ROLE_FIX },
    });
    this.name = "OkmError";
    this.reason = reason;
  }
}
