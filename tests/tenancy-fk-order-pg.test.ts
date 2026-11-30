/**
 * An explicit foreign key to a unique constraint that tenancy widened is created after it.
 *
 * Each tenancy (column, composite, and row-level security) is the closed loop with rows at v1 and a
 * v2 that adds the unique constraint on `zaccounts.code` and a foreign key from
 * `ainvoices.accountCode` to it. The table that holds the foreign key sorts first by name, so a
 * plan that orders constraints by table name would build the foreign key before its unique. Tenancy widens the unique to the key plus `code` and the foreign key
 * to the key plus `accountCode`, and the plan has to create the unique first.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Variant = {
  readonly title: string;
  readonly import: string;
  readonly tenancy: string;
  /** The key columns, as the database names them. */
  readonly keys: readonly string[];
  /** Values for the key columns of the seeded rows. */
  readonly seed: readonly string[];
};

const VARIANTS: readonly Variant[] = [
  {
    title: "columnTenancy",
    import: 'import { columnTenancy } from "okmodel/tenancy";',
    tenancy: 'columnTenancy({ key: "tenantId", type: "uuid" })',
    keys: ["tenantId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'"],
  },
  {
    title: "compositeTenancy",
    import: 'import { compositeTenancy } from "okmodel/tenancy";',
    tenancy: 'compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" })',
    keys: ["orgId", "teamId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'", "'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22'"],
  },
  {
    title: "rlsTenancy",
    import: 'import { rlsTenancy } from "okmodel/tenancy";',
    tenancy: 'rlsTenancy({ key: "tenantId", type: "uuid" })',
    keys: ["tenantId"],
    seed: ["'01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21'"],
  },
];

/** `unique` puts the unique constraint on `zaccounts.code`. `linked` adds the foreign key to it. */
function program(variant: Variant, unique: boolean, linked: boolean): string {
  return `import { schema, table, t } from "okmodel/pg";
${variant.import}

const zaccounts = table("zaccounts", {
  id: t.uuid().primaryKey(),
  code: t.text()${unique ? ".unique()" : ""},
});
const ainvoices = table("ainvoices", {
  id: t.uuid().primaryKey(),
  accountCode: t.text()${linked ? '.references("zaccounts", { columns: ["code"] })' : ""},
});

export default schema({ tenancy: ${variant.tenancy}, tables: [zaccounts, ainvoices] });
`;
}

type Scenario = {
  readonly title: string;
  /** The schema at the first apply. */
  readonly first: (variant: Variant) => string;
  /** The schema at v2, when the loop evolves. */
  readonly next?: (variant: Variant) => string;
  /** The steps the CLI protects that the v2 migration has. */
  readonly allow?: readonly string[];
};

const SCENARIOS: readonly Scenario[] = [
  {
    title: "created together in the first migration",
    first: (variant) => program(variant, true, true),
  },
  {
    title: "the unique and the foreign key added together at v2",
    first: (variant) => program(variant, false, false),
    next: (variant) => program(variant, true, true),
    allow: ["OKM1528", "OKM1532"],
  },
  {
    title: "the foreign key added at v2 to a unique that exists",
    first: (variant) => program(variant, true, false),
    next: (variant) => program(variant, true, true),
    allow: ["OKM1532"],
  },
];

for (const variant of VARIANTS) {
  for (const scenario of SCENARIOS) {
    postgresTest(
      gate,
      `${variant.title}, ${scenario.title}: the foreign key to the widened unique applies, checks ok, and pulls back`,
      async () => {
        const database = await createIsolatedDatabase();
        try {
          const keyColumns = variant.keys.map((key) => `"${key}"`).join(", ");
          const outcome = await closedLoop(scenario.first(variant), database.url, {
            baseline: true,
            ...(scenario.next === undefined
              ? {}
              : {
                  evolve: {
                    seed: [
                      `insert into zaccounts (id, ${keyColumns}, code) values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c31', ${variant.seed.join(", ")}, 'a-1')`,
                      `insert into ainvoices (id, ${keyColumns}, "accountCode") values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c32', ${variant.seed.join(", ")}, 'a-1')`,
                    ],
                    next: scenario.next(variant),
                    // The unique and the foreign key are built on tables that have rows.
                    generate: (scenario.allow ?? []).flatMap((code) => [
                      "--allow",
                      `${code}=the seeded rows are distinct and all have an account`,
                    ]),
                  },
                }),
          });
          if (outcome.kind !== "passed") {
            throw new Error(
              `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
            );
          }
          const sql = openPostgres(database.url);
          try {
            const rows = await sql.unsafe(
              "select conname, contype, pg_get_constraintdef(oid) as def from pg_constraint where conrelid in ('zaccounts'::regclass, 'ainvoices'::regclass) and contype in ('u', 'f') order by conname",
            );
            const unique = rows.find((row) => row.contype === "u");
            expect(String(unique?.def)).toContain("code");
            for (const key of variant.keys) expect(String(unique?.def)).toContain(key);
            const foreign = rows.find((row) => row.contype === "f");
            expect(String(foreign?.def)).toContain("FOREIGN KEY");
            for (const key of variant.keys) expect(String(foreign?.def)).toContain(key);
          } finally {
            await sql.end({ timeout: 5 });
          }
          const files = Object.values(outcome.pulled).join("\n");
          if (variant.title === "rlsTenancy") {
            // Pull writes `rlsTenancy` back, and the foreign key is the one the author wrote.
            expect(files).toContain("rlsTenancy");
            expect(files).toContain('.references("zaccounts", { columns: ["code"] })');
          } else {
            // The other two are written with the key columns the tenancy added.
            expect(files).toMatch(/references: \{ table: "zaccounts", columns: \[[^\]]*"code"/);
            for (const key of variant.keys) expect(files).toContain(`"${key}"`);
          }
        } finally {
          await database.close();
        }
      },
      240_000,
    );
  }
}
