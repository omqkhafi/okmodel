/**
 * Public subpaths that act when imported, run from the packed tarball.
 *
 * `okmodel/seq`, `okmodel/event`, and `okmodel/policy` install a compiler, and
 * `okmodel/calls`, `okmodel/validate`, and `okmodel/pg/pg` register a hook, when a file imports them. The source
 * tests cannot see a bundler drop that work: the package declares `sideEffects`, and a bare
 * `import "okmodel/policy"` has no binding to keep. The packed manifest lists the built entries
 * that act on import (`scripts/strip-workspaces.ts`). Each test here installs the tarball into a
 * throwaway project with no repository links. The CLI cases write the first migration on Bun
 * and on Node. The bundle cases build a bare import and look for the install call.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { command, sharedTarball, withInstalledProject } from "./doc-run.js";

const root = repoRoot();

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: "postgres://okm:okm@127.0.0.1:1/okm",
});
`;

const SEQ_SCHEMA = `import { schema, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

const docNo = sequence("doc_no", { start: 1 });
const docs = table("docs", {
  id: t.identity(),
  team: t.text(),
  number: docNo.column({ scope: ["team"] }),
});
export const app = schema({ tables: [docs] });
`;

const EVENT_SCHEMA = `import { fn, trigger, eventTriggerType } from "okmodel/fn";
import { schema, sql } from "okmodel/pg";
import "okmodel/event";

const logIt = fn("log_ddl", {
  returns: eventTriggerType,
  language: "plpgsql",
  body: sql\`begin
  raise notice '%', tg_tag;
end\`,
});
const logDdl = trigger("log_ddl_end", {
  event: "ddl_command_end",
  tags: ["CREATE TABLE"],
  calls: logIt,
  enabled: "always",
});
export const app = schema({ tables: [], functions: [logIt], triggers: [logDdl] });
`;

const POLICY_SCHEMA = `import { schema, table, t } from "okmodel/pg";
import "okmodel/policy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings({ userId: { name: "app.user_id", type: "uuid" } });
const notes = table(
  "notes",
  { id: t.uuid().primaryKey(), ownerId: t.uuid() },
  { policies: () => ({ own: { using: { ownerId: session.handles.userId } } }) },
);
export const app = schema({ tables: [notes] });
`;

type Runtime = "bun" | "node";

/** Writes the first migration with the packed `okm` on one runtime and returns its SQL. */
async function firstMigration(schemaSource: string, runtime: Runtime): Promise<string> {
  const files = new Map([
    ["okmodel.config.ts", CONFIG],
    ["schema.ts", schemaSource],
  ]);
  let sql = "";
  await withInstalledProject(
    sharedTarball(root),
    files,
    ["bun add okmodel"],
    async (dir) => {
      const okm = join(dir, "node_modules", "okmodel", "dist", "okm.js");
      const argv = runtime === "bun" ? ["bun", "--bun", okm] : ["node", okm];
      await command(dir, [...argv, "generate", "init"]);
      sql = readFileSync(join(dir, "migrations", "0001_init.sql"), "utf8");
    },
    "okm-subpath-",
  );
  return sql;
}

/**
 * Bundles an import of one subpath the way an application bundler does.
 *
 * A bare import has no use of its own. `used` imports `connect` and reads it.
 */
async function bundleBareImport(subpath: string, used = false): Promise<string> {
  let text = "";
  await withInstalledProject(
    sharedTarball(root),
    new Map([
      [
        "entry.ts",
        used
          ? `import { connect } from "okmodel/${subpath}";\nconsole.log(connect);\n`
          : `import "okmodel/${subpath}";\n`,
      ],
    ]),
    ["bun add okmodel"],
    async (dir) => {
      const result = await Bun.build({
        entrypoints: [join(dir, "entry.ts")],
        target: "node",
        external: ["pg", "postgres", "bun", "@electric-sql/pglite", "@neondatabase/serverless"],
      });
      expect(result.success).toBe(true);
      text = (await Promise.all(result.outputs.map((output) => output.text()))).join("\n");
    },
    "okm-bundle-",
  );
  return text;
}

test("okmodel/seq writes a counter migration from the packed tarball on Bun", async () => {
  expect(await firstMigration(SEQ_SCHEMA, "bun")).toContain("doc_no");
}, 180_000);

test("okmodel/seq writes a counter migration from the packed tarball on Node", async () => {
  expect(await firstMigration(SEQ_SCHEMA, "node")).toContain("doc_no");
}, 180_000);

test("okmodel/event writes an event trigger from the packed tarball on Bun", async () => {
  expect(await firstMigration(EVENT_SCHEMA, "bun")).toContain("create event trigger");
}, 180_000);

test("okmodel/event writes an event trigger from the packed tarball on Node", async () => {
  expect(await firstMigration(EVENT_SCHEMA, "node")).toContain("create event trigger");
}, 180_000);

test("okmodel/policy writes a policy from the packed tarball on Bun", async () => {
  expect(await firstMigration(POLICY_SCHEMA, "bun")).toContain("create policy");
}, 180_000);

test("okmodel/policy writes a policy from the packed tarball on Node", async () => {
  expect(await firstMigration(POLICY_SCHEMA, "node")).toContain("create policy");
}, 180_000);

test("a bundled bare import of okmodel/seq keeps the series compiler", async () => {
  expect(await bundleBareImport("seq")).toContain("installSeriesCompiler(");
}, 180_000);

test("a bundled bare import of okmodel/event keeps the event compiler", async () => {
  expect(await bundleBareImport("event")).toContain("installEventCompiler(");
}, 180_000);

test("a bundled bare import of okmodel/policy keeps the policy compiler", async () => {
  expect(await bundleBareImport("policy")).toContain("installPolicyCompiler(");
}, 180_000);

test("a bundled bare import of okmodel/calls keeps the guard code", async () => {
  expect(await bundleBareImport("calls")).toContain("installGuardKit(");
}, 180_000);

test("a bundled bare import of okmodel/validate keeps the validation hook", async () => {
  expect(await bundleBareImport("validate")).toContain("addSchemaHook(attachValidation)");
}, 180_000);

test("a bundled bare import of okmodel/pg/pg keeps the listen driver", async () => {
  expect(await bundleBareImport("pg/pg")).toContain("registerListenDriver(2");
}, 180_000);

test("a bundle that uses okmodel/pg/bun keeps the listen driver", async () => {
  expect(await bundleBareImport("pg/bun", true)).toContain("armListen(4");
}, 180_000);
