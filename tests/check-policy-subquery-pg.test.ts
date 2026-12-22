/**
 * `okm check` after apply reads no difference for an authored policy with a subquery.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { migrateProject } from "./migrate-project.js";

const gate = await loadPostgresGate();

function program(policies: string): string {
  return `import { schema, sql, t, table } from "okmodel/pg";
import "okmodel/policy";

const members = table("members", { id: t.integer().primaryKey(), team: t.integer(), login: t.text(), role: t.text(), level: t.enum("level", ["low", "high"]) });
const grants = table("grants", { id: t.integer().primaryKey(), team: t.integer() }, { namespace: "audit" });
const docs = table(
  "docs",
  { id: t.integer().primaryKey(), team: t.integer(), title: t.text(), level: t.enum("level", ["low", "high"]) },
  {
    policies: () => ({
${policies}
    }),
  },
);

export default schema({ tables: [members, grants, docs] });
`;
}

const POLICIES: Record<string, string> = {
  correlated: `read: { for: "select", to: "public", using: sql\`exists (select 1 from members m where m.team = docs.team and m.login = 'ada')\` },`,
  listed: `read: { for: "select", to: "public", using: sql\`team in (select team from members where login = 'ada')\` },`,
  elsewhere: `read: { for: "select", to: "public", using: sql\`exists (select 1 from audit.grants g where g.team = docs.team)\` },`,
  written: `add: { for: "insert", to: "public", check: sql\`exists (select 1 from members m where m.team = docs.team and m.role = 'admin')\` },`,
  unqualified: `read: { for: "select", to: "public", using: sql\`exists (select 1 from members m where m.team = team and m.id > 0)\` },`,
  enumerated: `read: { for: "select", to: "public", using: sql\`exists (select 1 from members m where m.level = docs.level and docs.level = 'high')\` },`,
  self: `read: { for: "select", to: "public", using: sql\`title <> '' and exists (select 1 from members m where m.team = docs.team)\` },`,
};

for (const [name, policy] of Object.entries(POLICIES)) {
  postgresTest(
    gate,
    `okm check passes after apply: ${name} subquery policy`,
    async () => {
      const database = await createIsolatedDatabase();
      const project = migrateProject(database.url);
      try {
        project.schema(program(policy));
        await project.cli("generate", "init");
        await project.cli("migrate", "apply");
        expect(await project.cli("check")).not.toContain("OKM1122");
        // A policy that does differ is still reported.
        await project.query(
          `alter policy ${name === "written" ? "add on docs with check" : "read on docs using"} (team = 0)`,
        );
        await expect(project.cli("check")).rejects.toThrow(/differs from the schema/);
      } finally {
        project.remove();
        await database.close();
      }
    },
    90_000,
  );
}
