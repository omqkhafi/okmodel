/**
 * `runOkm` stands in for the bin, so these hold it to the bin: the same failure
 * prints the same text and exit code, and a later command reads an edited file.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { runOkm } from "./okm-run.js";

const root = repoRoot();
const source = (path: string): string => JSON.stringify(join(root, path));

async function inTemp(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "okm-run-"));
  try {
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${source("src/tooling/migrate/index.ts")};\n` +
        'export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: "postgres://okm@127.0.0.1:1/okm" });\n',
    );
    writeFileSync(
      join(dir, "schema.ts"),
      `import { schema } from ${source("src/dialects/pg/index.ts")};\n` +
        'import { orders } from "./orders.ts";\nexport default schema({ tables: [orders] });\n',
    );
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeOrders(dir: string, column: string): void {
  writeFileSync(
    join(dir, "orders.ts"),
    `import { table, t } from ${source("src/dialects/pg/index.ts")};\n` +
      `export const orders = table("orders", { id: t.identity(), ${column}: t.text() });\n`,
  );
}

test("a command reads an imported schema file as it is now", async () => {
  await inTemp(async (dir) => {
    writeOrders(dir, "firstNote");
    expect((await runOkm(dir, ["generate", "init"])).status).toBe(0);
    expect((await runOkm(dir, ["generate"])).out).toContain("no changes");
    writeOrders(dir, "secondNote");
    const edited = await runOkm(dir, ["migrate", "plan", "next", "--json"]);
    expect(edited.out).toContain("secondNote");
  });
});

test.each([
  [["migrate", "nonsense"]],
  [["generate", "--json", "--nonsense"]],
  [["check", "--lint-only"]],
  [["migrate", "status"]],
])("a failing okm %j gives the bin's text and exit code", async (argv) => {
  await inTemp(async (dir) => {
    // `orders.ts` is missing, so a command that loads the schema fails too.
    const env = { ...process.env, NO_COLOR: "1" };
    const bin = spawnSync("bun", [join(root, "src/tooling/cli.ts"), ...argv], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    const ran = await runOkm(dir, argv, env);
    expect(ran.status).not.toBe(0);
    // A schema load names the file with a time, to read it fresh on each call.
    const timeless = (text: string): string => text.replaceAll(/\?okm=\d+/g, "");
    const fromBin = `${bin.stderr}\n${bin.stdout}`.trim();
    expect({ status: ran.status, out: timeless(ran.out) }).toEqual({
      status: bin.status ?? -1,
      out: timeless(fromBin),
    });
  });
});
