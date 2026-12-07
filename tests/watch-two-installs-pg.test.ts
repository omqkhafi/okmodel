/**
 * `watch()` values from two installed copies of the package.
 *
 * A project can load the package twice: a monorepo with a second install, or a shared
 * schema package that carries its own copy. Each copy makes its own `objects` function, and the
 * core once deduplicated by that function, so both ran and the second set of triggers failed
 * with OKM1023. The second copy here is a real unpacked tree of `src` in a temporary folder,
 * loaded by the CLI as a separate module graph.
 */

import { expect } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Two tables, each watched with the `watch()` of a different install. */
function source(copy: string): string {
  return `import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { watch as watchOfTheOtherCopy } from ${JSON.stringify(join(copy, "runtime/pg/watch.ts"))};

const orders = table("orders", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() });
const products = table(
  "products",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watchOfTheOtherCopy({ feed: { keep: "7d" } }) },
);

export default schema({ tables: [orders, products] });
`;
}

async function triggers(url: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(
      `select count(*)::text as n from pg_trigger where tgname like 'okm_watch_%' and not tgisinternal`,
    )) as unknown as { n: string }[];
    return rows[0]?.n ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "watch() from two installed copies: generate, push and check make one trigger set per table",
  async () => {
    const copy = mkdtempSync(join(tmpdir(), "okm-second-install-"));
    const database = await createIsolatedDatabase();
    try {
      cpSync(join(repoRoot(), "src"), copy, { recursive: true });
      await withLoopProject(database.url, source(copy), async (project) => {
        const generated = await project.run("generate", "init");
        expect(generated.out).not.toContain("OKM1023");
        expect(generated.status, generated.out).toBe(0);
        const pushed = await project.run("push");
        expect(pushed.out).not.toContain("OKM1023");
        expect(pushed.status, pushed.out).toBe(0);
        const checked = await project.run("check");
        expect(checked.status, checked.out).toBe(0);
        expect((await project.run("push")).out).toContain("no changes");
      });
      // Four statement triggers on orders, and four on products with its feed.
      expect(await triggers(database.url)).toBe("8");
    } finally {
      await database.close();
      rmSync(copy, { recursive: true, force: true });
    }
  },
  120_000,
);
