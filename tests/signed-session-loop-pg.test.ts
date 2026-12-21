/**
 * A signed-session schema through the closed loop: generate, apply (which syncs the keys),
 * check, verify, pull, and an evolution that moves a policy.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

const KEY = "k".repeat(40);

function program(extra: string): string {
  return `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings(
  { principal: { type: "text" }, kind: { type: "text" } },
  { signed: { keys: [${JSON.stringify(KEY)}], maxAge: "30s" }, hatches: { by: "kind", unscoped: ["system"] } },
);

const payments = table("payments", { id: t.id({ supplied: true }), amount: t.integer()${extra} });

export default schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  session,
  tables: [payments],
});
`;
}

postgresTest(
  gate,
  "signed session: closed loop applies, syncs keys, checks, replays",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(program(""), database.url, {
        baseline: false,
        evolve: { next: program(", note: t.text().nullable()") },
      });
      if (outcome.kind !== "passed") {
        throw new Error(
          `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : JSON.stringify(outcome)}`,
        );
      }
      const sql = openPostgres(database.url);
      try {
        const keys = await sql.unsafe("select kid from okm_session_keys");
        expect(keys.length).toBe(1);
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

/** The vault-shaped policies: own plus shared rows on a `global()` table, written with `tenancy.tenant`. */
function vault(signed: boolean): string {
  const session = signed
    ? `const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: [${JSON.stringify(KEY)}] } });`
    : "";
  return `import { schema, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";
import { or } from "okmodel/expr";
import { sessionSettings } from "okmodel/session";
${session}
const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });

const secrets = table("secrets", { id: t.integer().primaryKey(), name: t.text() });
const kinds = table(
  "kinds",
  { id: t.integer().primaryKey(), tenantId: t.uuid().nullable(), name: t.text() },
  {
    tenancy: global("shared"),
    policies: () => ({
      read: { for: "select", to: "public", using: or([{ tenantId: tenancy.tenant }, { tenantId: null }]) },
      write: { for: "all", to: "public", using: { tenantId: tenancy.tenant } },
    }),
  },
);

export default schema({ tenancy, ${signed ? "session, " : ""}tables: [secrets, kinds] });
`;
}

for (const signed of [true, false]) {
  postgresTest(
    gate,
    `tenancy.tenant in a ${signed ? "signed" : "plain"} schema passes the closed loop`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(vault(signed), database.url, { baseline: false });
        if (outcome.kind !== "passed") {
          throw new Error(
            `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : JSON.stringify(outcome)}`,
          );
        }
        const sql = openPostgres(database.url);
        try {
          const rows = await sql.unsafe(
            "select polname, pg_get_expr(polqual, polrelid) as qual from pg_policy where polrelid = 'kinds'::regclass order by polname",
          );
          const text = rows.map((row) => row.qual).join("\n");
          expect(text).toContain(signed ? "okm_ctx_tenant()" : "current_setting('app.tenant'");
          expect(text).toContain("SELECT");
        } finally {
          await sql.end({ timeout: 5 });
        }
      } finally {
        await database.close();
      }
    },
    300_000,
  );
}
