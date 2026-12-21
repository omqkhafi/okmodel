/**
 * The startup check of a signed session: the session role must not be able to read or write the signing keys.
 *
 * `okm_session_keys` holds the two pads of every key. Anyone who can read a row can sign a context
 * for any tenant, and anyone who can write one can sign with a key of their own. The migration role
 * owns the table and nobody else has a grant on it, so the check refuses a session role that can
 * SELECT, INSERT, UPDATE, DELETE, or TRUNCATE it (a grant to the role, to PUBLIC, or through a role
 * it inherits) or that is a member of the owner. It runs once per pool, inside the statement that
 * already checks the role, so a signed schema pays no extra round trip and an unsigned one pays
 * nothing.
 */

import { OkmError } from "../../contracts/error.js";
import { quoteIdent, quoteLiteral } from "../../dialects/pg/quote.js";
import { KEY_TABLE_REF } from "./signed-catalog.js";

/** Why {@link SessionKeyError} refused. */
export type SessionKeyReason = "missing" | "readable" | "writable" | "owner" | "member";

/** What the catalog says about the key table and the session role. */
export type SessionKeyFacts = {
  readonly role: string;
  readonly missing: boolean;
  /** `has_table_privilege(role, table, 'select')`. True for a grant to the role, to PUBLIC, or inherited. */
  readonly canSelect: boolean;
  /** The write privileges the role holds, such as `insert, update`. Empty when it holds none. */
  readonly writes: string;
  readonly owns: boolean;
  /** `pg_has_role(role, owner, 'usage')` when the role is not the owner. */
  readonly member: boolean;
  readonly ownerName: string;
};

const WRITE_PRIVILEGES = ["insert", "update", "delete", "truncate"];

/** The held write privileges as one list, so the message names what to revoke. */
const WRITES_COLUMN = `concat_ws(', ', ${WRITE_PRIVILEGES.map(
  (name) => `case when has_table_privilege(r.oid, okm_kt.oid, '${name}') then '${name}' end`,
).join(", ")})`;

/** The join the columns read. `r` is the role row of the check. */
export const SESSION_KEY_JOIN = ` left join pg_class okm_kt on okm_kt.oid = to_regclass(${quoteLiteral(KEY_TABLE_REF)})`;

/** The columns of {@link SessionKeyFacts}, in order. */
export const SESSION_KEY_COLUMNS = `, r.rolname, (okm_kt.oid is null)::text, coalesce(has_table_privilege(r.oid, okm_kt.oid, 'select'), false)::text, coalesce(r.oid = okm_kt.relowner, false)::text, coalesce(r.oid <> okm_kt.relowner and pg_has_role(r.oid, okm_kt.relowner, 'usage'), false)::text, coalesce(pg_get_userbyid(okm_kt.relowner), ''), ${WRITES_COLUMN}`;

/**
 * Reads the facts back from a row of the role check.
 *
 * @param row - The row, as the statement returned it
 * @param at - Index of the first column {@link SESSION_KEY_COLUMNS} added
 */
export function sessionKeyFacts(row: readonly (string | null)[], at: number): SessionKeyFacts {
  return {
    role: row[at] ?? "",
    missing: row[at + 1] === "true",
    canSelect: row[at + 2] === "true",
    owns: row[at + 3] === "true",
    member: row[at + 4] === "true",
    ownerName: row[at + 5] ?? "",
    writes: row[at + 6] ?? "",
  };
}

/** The first reason these facts refuse, or `undefined`. */
export function sessionKeyReason(facts: SessionKeyFacts): SessionKeyReason | undefined {
  if (facts.missing) return "missing";
  if (facts.owns) return "owner";
  if (facts.member) return "member";
  if (facts.canSelect) return "readable";
  if (facts.writes !== "") return "writable";
  return undefined;
}

/**
 * The message and the fix for one reason.
 *
 * @param reason - From {@link sessionKeyReason}
 * @param facts - The facts it came from
 */
export function sessionKeyText(
  reason: SessionKeyReason,
  facts: SessionKeyFacts,
): { readonly message: string; readonly fix: string } {
  const role = quoteIdent(facts.role);
  const owner = quoteIdent(facts.ownerName);
  switch (reason) {
    case "missing":
      return {
        message: `The signed session needs the key table ${KEY_TABLE_REF}, and it does not exist.`,
        fix: "Run okm migrate apply. It creates the key table and writes the keys listed in signed.keys.",
      };
    case "readable":
      return {
        message: `The session role ${role} can read ${KEY_TABLE_REF}, the table of signing keys. A role that reads it can sign a context for any tenant.`,
        fix: `Remove the grant: revoke select on ${KEY_TABLE_REF} from ${role}, and from public or from the role ${role} inherits it through. The table stays owned by the migration role with no grants.`,
      };
    case "writable":
      return {
        message: `The session role ${role} has ${facts.writes} on ${KEY_TABLE_REF}, the table of signing keys. A role that writes it can add a key of its own and sign a context for any tenant.`,
        fix: `Remove the grant: revoke ${facts.writes} on ${KEY_TABLE_REF} from ${role}, and from public or from the role ${role} inherits it through. The table stays owned by the migration role with no grants.`,
      };
    case "owner":
      return {
        message: `The session role ${role} owns ${KEY_TABLE_REF}, the table of signing keys, so it can read and rewrite every key.`,
        fix: "Connect the app as a role that is not the migration role. Keep the owner for okm migrate apply.",
      };
    case "member":
      return {
        message: `The session role ${role} is a member of ${owner}, which owns ${KEY_TABLE_REF}, the table of signing keys. A member can read every key.`,
        fix: `Remove the membership: revoke ${owner} from ${role}. Keep the migration role out of the app role's memberships.`,
      };
  }
}

/**
 * OKM1710. A signed session's role can reach the signing keys, or the key table is not there.
 *
 * `reason` says which. The message names the role and the table, and the fix names the grant or the
 * membership to remove.
 */
export class SessionKeyError extends OkmError {
  readonly reason: SessionKeyReason;

  /**
   * @param reason - Which check failed
   * @param facts - The catalog facts the message names
   * @param endpoint - Endpoint that answered. The message names it
   */
  constructor(reason: SessionKeyReason, facts: SessionKeyFacts, endpoint?: string) {
    const text = sessionKeyText(reason, facts);
    super(
      "OKM1710",
      endpoint === undefined ? text.message : `${text.message} Endpoint ${endpoint}.`,
      { fix: { summary: text.fix } },
    );
    this.name = "OkmError";
    this.reason = reason;
  }
}

/**
 * Throws when the facts refuse.
 *
 * @param facts - From {@link sessionKeyFacts}
 * @param endpoint - Endpoint that answered
 * @throws SessionKeyError OKM1710
 */
export function assertSessionKeys(facts: SessionKeyFacts, endpoint: string): void {
  const reason = sessionKeyReason(facts);
  if (reason !== undefined) throw new SessionKeyError(reason, facts, endpoint);
}
