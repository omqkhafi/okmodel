/**
 * Schemas in which a table, a function, or a view uses another, shared by the plan test and the
 * PostgreSQL test. Each one lists its functions and its tables in the order that used to fail.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Catalog } from "../src/contracts/catalog/types.js";
import type { testing } from "../src/tooling/testing/index.js";
import { linkPackage } from "./closed-loop.js";

type Built = Parameters<typeof testing>[1]["schema"] & { readonly catalog: Catalog };

/** The `schema()` a program exports, loaded in this process. */
export async function built(source: string): Promise<Built> {
  const home = mkdtempSync(join(tmpdir(), "okm-call-order-"));
  try {
    linkPackage(home);
    const file = join(home, "schema.ts");
    writeFileSync(file, HEAD + source);
    return ((await import(file)) as { default: Built }).default;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The imports of a program written to a file. */
export const HEAD = `import { ident, index, schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import "okmodel/policy";
import { view } from "okmodel/view";
`;

const MK = `const mk = fn("mk", { returns: t.text(), language: "sql", volatility: "volatile", body: sql\`begin atomic select 'x'::text; end\` });`;
const UP = `const up = fn("up", { arguments: [{ name: "v", type: t.text() }], returns: t.text(), language: "sql", volatility: "immutable", body: sql\`select upper(v)\` });`;
const FILLED = `const filled = fn("filled", { arguments: [{ name: "v", type: t.text() }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select length(v) > 0\` });`;
const VIEW = `const v = view("v", { tables: [d] }, (q) => q.d.find({ select: ["id"], limit: 10 }));`;
const TABLE = `const d = table("d", { id: t.identity(), k: t.text() });`;

/** The table with nothing that calls a function: what each case is added to and removed from. */
export const PLAIN = `${TABLE}
export default schema({ tables: [d] });`;

const using = (name: string, declared: string, column: string, options = ""): string =>
  `${declared}
const d = table("d", { id: t.identity(), k: ${column} }${options});
export default schema({ functions: [${name}], tables: [d] });`;

export type Case = {
  readonly source: string;
  /** Statements the plan must hold, each before the next. */
  readonly order: readonly string[];
};

const FUNCTION_FIRST = ["create function", 'create table "public"."d"'];

export const CASES: Readonly<Record<string, Case>> = {
  "a default": {
    source: using("mk", MK, "t.text().default(sql`${mk}()`)"),
    order: FUNCTION_FIRST,
  },
  "a default that calls a security definer function": {
    source: using(
      "mk",
      `const mk = fn("mk", { returns: t.text(), language: "sql", volatility: "volatile", security: "definer", searchPath: "pg_catalog", body: sql\`select 'x'::text\` });`,
      "t.text().default(sql`${mk}()`)",
    ),
    order: ["create function", "revoke execute on function", 'create table "public"."d"'],
  },
  "a check": {
    source: using(
      "filled",
      FILLED,
      "t.text()",
      ", { checks: { good: (c) => sql`${filled}(${c.k})` } }",
    ),
    // A check is a statement of its own, after the table.
    order: ["create function", 'add constraint "d_good_check"'],
  },
  "a generated column": {
    source: using("up", UP, "t.text(), u: t.text().generated((c) => sql`${up}(${c.k})`)"),
    order: FUNCTION_FIRST,
  },
  "a generated column with a typed call": {
    source: using("up", UP, 't.text(), u: t.text().generated(() => up(ident("k")))'),
    order: FUNCTION_FIRST,
  },
  "an index expression": {
    source: using("up", UP, "t.text()", ", { indexes: (c) => [index(sql`${up}(${c.k})`)] }"),
    order: ["create function", "create index"],
  },
  "an index expression with a typed call": {
    source: using("up", UP, "t.text()", ', { indexes: () => [index(up(ident("k")))] }'),
    order: ["create function", "create index"],
  },
  "an index predicate": {
    source: using(
      "filled",
      FILLED,
      "t.text()",
      ", { indexes: (c) => [index(c.k).where(sql`${filled}(${c.k})`)] }",
    ),
    order: ["create function", "create index"],
  },
  "a policy": {
    source: using(
      "filled",
      FILLED,
      "t.text()",
      ', { policies: () => ({ mine: { for: "select", to: "public", using: sql`${filled}(k)` } }) }',
    ),
    order: ["create function", "create policy"],
  },
  "a function body that reads a view": {
    source: `${TABLE}
${VIEW}
const n = fn("n", { returns: t.bigint(), language: "sql", volatility: "stable", body: sql\`begin atomic select count(*) from \${v}; end\` });
export default schema({ functions: [n], tables: [d], views: [v] });`,
    order: ['create table "public"."d"', "create view", "create function"],
  },
  "a function that names a view in dependsOn": {
    source: `${TABLE}
${VIEW}
const n = fn("n", { returns: t.bigint(), language: "sql", volatility: "stable", dependsOn: [v], body: sql\`select count(*) from v\` });
export default schema({ functions: [n], tables: [d], views: [v] });`,
    order: ['create table "public"."d"', "create view", "create function"],
  },
  "a table and a function that need each other, by a default": {
    source: `const latest = fn("latest", { returns: t.text(), language: "sql", volatility: "stable", body: (b) => b.sql\`begin atomic select coalesce(max(k), 'x') from \${d}; end\` });
const d = table("d", { id: t.identity(), k: t.text().default(sql\`\${latest}()\`) });
export default schema({ functions: [latest], tables: [d] });`,
    order: ['create table "public"."d"', "create function", 'alter column "k" set default'],
  },
  "a table and a function that need each other, by a generated column": {
    source: `const near = fn("near", { arguments: [{ name: "v", type: t.text() }], returns: t.text(), language: "sql", volatility: "immutable", body: (b) => b.sql\`begin atomic select coalesce(max(k), v) from \${d}; end\` });
const d = table("d", { id: t.identity(), k: t.text(), u: t.text().generated((c) => sql\`\${near}(\${c.k})\`) });
export default schema({ functions: [near], tables: [d] });`,
    order: ['create table "public"."d"', "create function", 'add column "u"'],
  },
};

/** The function reads the view, the view reads the column, and the column calls the function. */
export const CIRCLE = `const near = fn("near", { arguments: [{ name: "v", type: t.text() }], returns: t.text(), language: "sql", volatility: "immutable", body: (b) => b.sql\`begin atomic select coalesce(max(u), v) from \${w}; end\` });
const d = table("d", { id: t.identity(), k: t.text(), u: t.text().generated((c) => sql\`\${near}(\${c.k})\`) });
const w = view("w", { tables: [d] }, (q) => q.d.find({ select: ["u"], limit: 10 }));
export default schema({ functions: [near], tables: [d], views: [w] });`;
