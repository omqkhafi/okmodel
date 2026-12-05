/**
 * `guarded()` before `okmodel/calls` was imported, and after.
 *
 * The slot is process wide, so each case runs in a fresh process that never saw
 * the other. The cases print one JSON line.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";

const src = join(repoRoot(), "src");

const PROGRAM = (installed: boolean): string => `
${installed ? `import "${src}/runtime/calls.js";` : ""}
import { open } from "${src}/adapters/pg/pglite.js";
import { schema, table, text, id } from "${src}/dialects/pg/index.js";
import { connect } from "${src}/runtime/pg/pglite.js";

const things = table("things", { id: id({ default: "none" }), name: text() });
const app = schema({ casing: "snake", tables: [things] });
const db = await connect(await open(), { schema: app });
await db.connected;
try {
  db.guarded(() => undefined);
  console.log(JSON.stringify({ threw: false }));
} catch (error) {
  const e = error as { code?: string; message?: string };
  console.log(JSON.stringify({ threw: true, code: e.code, message: e.message }));
}
process.exit(0);
`;

async function run(installed: boolean): Promise<Record<string, unknown>> {
  const child = Bun.spawn(["bun", "-e", PROGRAM(installed)], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  const line = out.trim().split("\n").pop() ?? "";
  if (line === "") throw new Error(`no output: ${err}`);
  return JSON.parse(line) as Record<string, unknown>;
}

test("guarded() before okmodel/calls is OKM1121 and names the import", async () => {
  const out = await run(false);
  expect(out["threw"]).toBe(true);
  expect(out["code"]).toBe("OKM1121");
  expect(out["message"]).toContain("okmodel/calls");
}, 60_000);

test("guarded() after okmodel/calls is imported returns a client", async () => {
  expect((await run(true))["threw"]).toBe(false);
}, 60_000);
