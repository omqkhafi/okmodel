/**
 * A grant on a type applies for every kind of type: enum, domain, composite, range, multirange.
 *
 * Each variant is the closed loop with the docs roles: a table that uses the type and has rows at
 * v1, then a v2 that grants `USAGE` on the type to the `app` role. The loop runs `generate init`,
 * `migrate apply`, `seed`, `generate`, `migrate apply`, `check`, and `migrate verify`. `pull` does
 * not write grants, so the pulled-project steps are left out by the loop and the test pulls
 * separately and reads that the type is written.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, pullDatabase } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Variant = {
  readonly kind: string;
  /** The type as written. `grants` is the option text, or empty at v1. */
  readonly column: (grants: string) => string;
  /** The column's value for the seeded row. */
  readonly seed: string;
  /** Type names the app role holds `USAGE` on, read from `typacl`. */
  readonly granted: readonly string[];
  /** What the pulled schema writes for the type. */
  readonly pulled: RegExp;
  /** The type the app role has to be able to use, whatever `typacl` says. */
  readonly usable?: string;
};

const GRANTS = 'grants: { app: "read" }';

const VARIANTS: readonly Variant[] = [
  {
    kind: "enum",
    column: (grants) =>
      `t.enum("status", ["open", "closed"]${grants === "" ? "" : `, { ${grants} }`})`,
    seed: "'open'",
    granted: ["status"],
    pulled: /t\.enum\("status"/,
  },
  {
    kind: "domain",
    column: (grants) =>
      `t.domain("code", t.text(), sql\`length(VALUE) > 0\`${grants === "" ? "" : `, { ${grants} }`})`,
    seed: "'abc'",
    granted: ["code"],
    pulled: /t\.domain\("code"/,
  },
  {
    kind: "composite",
    column: (grants) =>
      `composite("address", { street: t.text() }${grants === "" ? "" : `, { ${grants} }`})`,
    seed: "row('Main St')::address",
    granted: ["address"],
    pulled: /composite\("address"/,
  },
  {
    kind: "range",
    column: (grants) =>
      `rangeType("span", { subtype: t.integer()${grants === "" ? "" : `, ${grants}`} })`,
    seed: "span(1, 5)",
    granted: ["span"],
    pulled: /rangeType\("span"/,
  },
  {
    // PostgreSQL 16 and later refuse a grant on the multirange itself and tell the caller to
    // set the privileges of the range type, so the range's grant is the one that is planned.
    kind: "multirange",
    column: (grants) =>
      `rangeType("span", { subtype: t.integer(), multirangeName: "spans"${grants === "" ? "" : `, ${grants}`} })`,
    seed: "span(1, 5)",
    granted: ["span"],
    pulled: /multirangeName: "spans"/,
    usable: "spans",
  },
];

function program(variant: Variant, granted: boolean): string {
  const typeImport =
    variant.kind === "composite"
      ? 'import { composite } from "okmodel/pg/composite";\n'
      : variant.kind === "range" || variant.kind === "multirange"
        ? 'import { rangeType } from "okmodel/pg/range";\n'
        : "";
  return `import { schema, sql, table, t } from "okmodel/pg";
${typeImport}
const things = table("things", { id: t.integer().primaryKey(), kind: ${variant.column(granted ? GRANTS : "")} });
export default schema({ tables: [things] });
`;
}

/** Who holds `USAGE` on which type of the public schema. */
async function usage(url: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe(`
      select t.typname as name
      from pg_type t
      join pg_namespace n on n.oid = t.typnamespace
      cross join lateral aclexplode(t.typacl) as a
      join pg_roles r on r.oid = a.grantee
      where n.nspname = 'public' and r.rolname = 'okm_docs_app' and a.privilege_type = 'USAGE'
      order by 1`);
    return rows.map((row) => String(row.name));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

for (const variant of VARIANTS) {
  postgresTest(
    gate,
    `grant on a ${variant.kind} type applies, checks ok, and the type pulls back`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(program(variant, false), database.url, {
          roles: true,
          evolve: {
            seed: [`insert into things (id, kind) values (1, ${variant.seed})`],
            next: program(variant, true),
          },
        });
        if (outcome.kind !== "passed") {
          throw new Error(
            `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
          );
        }
        expect(await usage(database.url)).toEqual([...variant.granted].sort());
        if (variant.usable !== undefined) {
          const sql = openPostgres(database.url);
          try {
            const [row] = await sql.unsafe(
              `select has_type_privilege('okm_docs_app', '${variant.usable}', 'USAGE') as ok`,
            );
            expect(row?.ok).toBe(true);
          } finally {
            await sql.end({ timeout: 5 });
          }
        }
        const pulled = await pullDatabase(database.url);
        expect(pulled.status, pulled.out).toBe(0);
        expect(Object.values(pulled.files).join("\n")).toMatch(variant.pulled);
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
