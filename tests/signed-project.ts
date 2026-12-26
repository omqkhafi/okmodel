/**
 * A signed-session project for the Postgres proofs of `okm push` and fleet apply: one `notes`
 * table under row-level tenancy, and a client that signs with one key.
 */

import { schema, table, t } from "../src/dialects/pg/index.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";

export const OLD = "old-signing-key-0123456789abcdefghij";
export const NEW = "new-signing-key-0123456789abcdefghij";
export const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

/** The schema file of the project. `extra` adds a column, so a push has a step. */
export function program(keys: readonly string[], extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: ${JSON.stringify(keys)} } });
const notes = table("notes", { id: t.integer().primaryKey(), body: t.text()${extra} });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), session, tables: [notes] });
`;
}

type Notes = {
  readonly notes: {
    insert(row: { id: number; body: string }): Promise<unknown>;
    count(): Promise<number>;
  };
};

/** Runs `body` on a scoped client that signs with `key`, the first of its list. */
export async function signedWith(
  url: string,
  key: string,
  body: (scoped: Notes) => Promise<void>,
  titled = false,
): Promise<void> {
  const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: [key] } });
  const app = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    // The same columns the project pushed: the client checks the stored catalog hash.
    tables: [
      table("notes", {
        id: t.integer().primaryKey(),
        body: t.text(),
        ...(titled ? { title: t.text().nullable() } : {}),
      }),
    ],
  });
  const db = connect(open({ url, max: 1 }), { schema: app, session });
  const root = db as unknown as {
    with(settings: object): { for(scope: object): Notes };
    close(): Promise<void>;
  };
  try {
    await body(root.with({ kind: "user" }).for({ tenantId: TENANT }));
  } finally {
    await root.close();
  }
}

export const kids = (keys: readonly string[]): string[] =>
  keyRows(keys)
    .map((row) => row.kid)
    .toSorted((a, b) => a.localeCompare(b));
