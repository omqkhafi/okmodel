/**
 * A policy that calls a declared function, when the config renames its role. No database.
 *
 * The config's role names go into a copy of the policy. The copy once left out `calls`, so the
 * stored catalog had another startup hash than the schema, and the planner did not know that
 * the policy needs the function.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { startupHash } from "../src/contracts/catalog/document.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { runOkm } from "./okm-run.js";

const root = repoRoot();
const source = (path: string): string => JSON.stringify(join(root, "src", path));

const CALLS = '{ using: can(ident("id")) }';
const PLAIN = "{ using: { id: 1 } }";

/** `using` is the policy's clause. The function is declared only when a policy calls it. */
function schemaText(using: string): string {
  return `import { ident, schema, sql, t, table } from ${source("dialects/pg/index.ts")};
import { fn } from ${source("dialects/pg/fn/index.ts")};
import ${source("dialects/pg/policy.ts")};
const can = fn("can", { arguments: [{ name: "id", type: t.integer() }], returns: t.boolean(), language: "sql", volatility: "stable", body: sql\`select true\` });
export default schema({ tables: [
  table("notes", { id: t.integer().primaryKey() }, { policies: () => ({ own: { to: "app", for: "select", ...${using} } }) }),
], functions: [${using === CALLS ? "can" : ""}] });
`;
}

async function inProject(
  body: (project: {
    write: (using: string) => Promise<Catalog>;
    okm: (...args: string[]) => Promise<void>;
    read: (suffix: string) => string;
    /** Rewrites the newest file that ends in `suffix`. */
    edit: (suffix: string, change: (text: string) => string) => void;
    hash: () => string;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "okm-policy-calls-"));
  const migrations = join(dir, "migrations");
  const newest = (suffix: string): string =>
    join(
      migrations,
      readdirSync(migrations)
        .filter((entry) => entry.endsWith(suffix))
        .sort()
        .at(-1) ?? suffix,
    );
  let version = 0;
  try {
    mkdirSync(migrations);
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", roles: { migration: { name: "mig" }, app: { name: "okm_x_app" } } });
`,
    );
    await body({
      async write(using) {
        writeFileSync(join(dir, "schema.ts"), schemaText(using));
        version += 1;
        const built = (await import(`${join(dir, "schema.ts")}?v=${String(version)}`)) as {
          default: { catalog: Catalog };
        };
        return built.default.catalog;
      },
      async okm(...args) {
        const ran = await runOkm(dir, args);
        expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
      },
      read: (suffix) => readFileSync(newest(suffix), "utf8"),
      edit(suffix, change) {
        const text = readFileSync(newest(suffix), "utf8");
        const next = change(text);
        expect(next).not.toBe(text);
        writeFileSync(newest(suffix), next);
      },
      hash: () => readFileSync(join(dir, ".okm/catalog.hash"), "utf8").trim(),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a renamed role keeps the calls of a policy, and the startup hash is the schema's", async () => {
  await inProject(async ({ write, okm, read, hash }) => {
    const catalog = await write(CALLS);
    await okm("generate", "init");
    expect(read(".catalog.json")).toContain('"calls":[{');
    expect(read(".sql")).toContain('to "okm_x_app"');
    await okm("build");
    expect(hash()).toBe(startupHash(catalog));
  });
});

test("a policy that starts to call a function is changed after the function is created", async () => {
  await inProject(async ({ write, okm, read }) => {
    await write(PLAIN);
    await okm("generate", "init");
    await write(CALLS);
    await okm("generate", "called");
    const text = read(".sql");
    const made = text.indexOf("create function");
    const changed = text.search(/^(?:alter|create) policy/m);
    expect(made).toBeGreaterThanOrEqual(0);
    expect(changed).toBeGreaterThan(made);
  });
});

test("a snapshot that lost the calls gets one migration with no SQL", async () => {
  await inProject(async ({ write, okm, read, edit }) => {
    await write(CALLS);
    await okm("generate", "init");
    edit(".catalog.json", (text) => text.replace(/"calls":\[\{.*?\}\],/s, ""));
    expect(read(".catalog.json")).not.toContain('"calls"');
    await okm("generate", "repair");
    expect(read(".catalog.json")).toContain('"calls":[{');
    expect(read(".sql")).not.toMatch(/^(?:alter|create|drop) /m);
  });
});
