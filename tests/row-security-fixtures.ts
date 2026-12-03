/**
 * The schemas the row-security parity tests share.
 *
 * Each variant is one `notes` table. Its program is source text, so the same
 * file goes through `okm generate init` and `okm migrate apply` and is also
 * imported by `testing()`. `expected` is what a real apply stores.
 */

import { join } from "node:path";

import type { DriverPool } from "../src/contracts/driver.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();

/** The two flags `pg_class` stores for a table. */
export type RowSecurityFlags = { readonly enabled: boolean; readonly forced: boolean };

/** One schema and the flags a real `okm migrate apply` leaves on `notes`. */
export type RowSecurityVariant = {
  readonly title: string;
  /** Source of the table options after the columns, or `undefined` for none. */
  readonly options: string | undefined;
  /** Source of the schema-level tenancy line, or `undefined` for none. */
  readonly tenancy?: string;
  readonly expected: RowSecurityFlags;
};

const READ_POLICY =
  'policies: () => ({ read: { for: "select", to: "public", using: { hidden: false } } })';

/** Every way a table ends up with row security on, forced, or off. */
export const ROW_SECURITY_VARIANTS: readonly RowSecurityVariant[] = [
  {
    title: "no rls option and no policy",
    options: undefined,
    expected: { enabled: false, forced: false },
  },
  {
    title: "policies without rlsTenancy",
    options: READ_POLICY,
    expected: { enabled: true, forced: false },
  },
  {
    title: "policies and rls: { force: true }",
    options: `${READ_POLICY}, rls: { force: true }`,
    expected: { enabled: true, forced: true },
  },
  {
    title: "policies and rls: false",
    options: `${READ_POLICY}, rls: false`,
    expected: { enabled: false, forced: false },
  },
  {
    title: "rls: true and no policy",
    options: "rls: true",
    expected: { enabled: true, forced: false },
  },
  {
    title: "rls: { enable: true, force: true } and no policy",
    options: "rls: { enable: true, force: true }",
    expected: { enabled: true, forced: true },
  },
  {
    title: "rls: { enable: false, force: true } and no policy",
    options: "rls: { enable: false, force: true }",
    expected: { enabled: false, forced: true },
  },
  {
    title: "rlsTenancy",
    options: undefined,
    tenancy: 'rlsTenancy({ key: "tenantId", type: "uuid" })',
    expected: { enabled: true, forced: true },
  },
];

/**
 * The text of a schema module for one variant.
 *
 * @param variant - The variant to write
 * @returns Module source that exports the schema as `default`
 */
export function programFor(variant: RowSecurityVariant): string {
  const path = (file: string): string => JSON.stringify(join(root, file));
  const options = variant.options === undefined ? "" : `, { ${variant.options} }`;
  const tenancy = variant.tenancy === undefined ? "" : `  tenancy: ${variant.tenancy},\n`;
  return [
    `import { boolean, id, schema, table, text } from ${path("src/dialects/pg/index.ts")};`,
    `import ${path("src/dialects/pg/policy.ts")};`,
    `import { rlsTenancy } from ${path("src/runtime/tenancy/index.ts")};`,
    `void rlsTenancy;`,
    `const notes = table("notes", { id: id({ default: "none" }), title: text(), hidden: boolean().default(false) }${options});`,
    "export default schema({",
    '  casing: "snake",',
    `${tenancy}  tables: [notes],`,
    "});",
    "",
  ].join("\n");
}

/**
 * Rows of `notes` that a role without `BYPASSRLS` can see.
 *
 * The harness user is a superuser and sees every row whatever the table says.
 * This creates the role, reads inside one transaction as that role, and drops it.
 *
 * @param pool - The pool `testing()` applied the schema on
 * @returns The titles the role sees, sorted
 */
export async function visibleTitles(pool: DriverPool): Promise<readonly string[]> {
  // A role is cluster-wide on a real server, so each probe names its own.
  const role = `okm_rls_probe_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await pool.execute(`create role ${role}`);
  try {
    await pool.execute(`grant select on notes to ${role}`);
    const results = await pool.batch([
      { text: `set local role ${role}` },
      { text: "select title from notes order by title" },
    ]);
    const rows = results[1]?.rows ?? [];
    return rows.map((row) => String(row[0]));
  } finally {
    await pool.execute(`revoke all on notes from ${role}`);
    await pool.execute(`drop role ${role}`);
  }
}

/**
 * The two flags a pool's database stores for `public.notes`.
 *
 * @param pool - A pool on the database to read
 * @returns `relrowsecurity` and `relforcerowsecurity`
 */
export async function rowSecurityFlags(pool: DriverPool): Promise<RowSecurityFlags> {
  const result = await pool.execute(
    "select relrowsecurity::text, relforcerowsecurity::text from pg_class where oid = 'public.notes'::regclass",
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("public.notes is missing");
  return { enabled: row[0] === "true", forced: row[1] === "true" };
}
