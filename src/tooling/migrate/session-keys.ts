/**
 * Keeps `okm_session_keys` equal to the keys the schema lists.
 *
 * `sessionSettings({ signed: { keys } })` names the secrets. `okm migrate apply`, `provision()`,
 * and `okm push` store one row per key: the key id and the two pads the database needs to verify
 * a signature. The secret itself never reaches the database, the ledger, or the catalog hash. A
 * kid the list no longer names is deleted. To add a key: put it first, apply (or push, on a
 * database you can recreate), then deploy. To drop one, once no running client signs with it:
 * remove it, deploy, then apply or push. The database learns a key before any client signs with
 * it, and forgets it after the last one stops.
 */

import { OkmError } from "../../contracts/error.js";
import { quoteIdent, quoteLiteral } from "../../dialects/pg/quote.js";

/** One key as stored: its id and the pads. */
export type SessionKeyRow = {
  readonly kid: string;
  readonly ikey: Uint8Array;
  readonly okey: Uint8Array;
};

type Executor = { execute(sql: string, params?: readonly unknown[]): Promise<unknown> };

function bytea(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return `decode('${text}', 'hex')`;
}

/**
 * SQL that makes the key table hold exactly `rows`.
 *
 * @param schema - The catalog's namespace
 * @param rows - Every key the schema lists. An empty list throws: a missing environment variable must never delete keys
 * @returns Statements to run in one transaction
 */
export function sessionKeySql(schema: string, rows: readonly SessionKeyRow[]): readonly string[] {
  if (rows.length === 0) {
    throw new OkmError("OKM1709", "The signed session lists no keys.", {
      fix: {
        summary:
          "Set the key list of sessionSettings({ signed }). Apply and push never delete every key.",
      },
    });
  }
  const table = `${quoteIdent(schema)}.${quoteIdent("okm_session_keys")}`;
  const kids = rows.map((row) => quoteLiteral(row.kid)).join(", ");
  return [
    ...rows.map(
      (row) =>
        `insert into ${table} (kid, ikey, okey) values (${quoteLiteral(row.kid)}, ${bytea(row.ikey)}, ${bytea(row.okey)}) on conflict (kid) do update set ikey = excluded.ikey, okey = excluded.okey`,
    ),
    `delete from ${table} where kid not in (${kids})`,
  ];
}

/**
 * Writes the key rows in one transaction.
 *
 * @param connection - The apply or push connection, already running as the migration role
 * @param schema - The catalog's namespace
 * @param rows - From the schema's `session.keys()`. Undefined means the schema is not signed
 */
export async function syncSessionKeys(
  connection: Executor,
  schema: string,
  rows: readonly SessionKeyRow[] | undefined,
): Promise<void> {
  if (rows === undefined) return;
  const statements = sessionKeySql(schema, rows);
  await connection.execute("begin");
  try {
    for (const sql of statements) await connection.execute(sql);
    await connection.execute("commit");
  } catch (error) {
    await connection.execute("rollback").catch(() => undefined);
    throw error;
  }
}
