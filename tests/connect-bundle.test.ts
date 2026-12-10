/**
 * A single-file bundle can open a URL that has a query.
 *
 * `createRequire` of a sibling parser throws MODULE_NOT_FOUND once the connect
 * entry is one file. The parser is a dynamic import, so Bun and esbuild inline it.
 * The same outfile is run on Bun and on Node. Port 1 never accepts a connection.
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const cache = join(root, ".cache/connect-bundle");
const source = readFileSync(new URL("./connect-bundle.entry.ts", import.meta.url), "utf8");
const drivers = ["postgresjs", "pg", "bun"] as const;
const modes = ["query", "ssl", "listen"] as const;
const runtimes = ["bun", "node"] as const;

/** Refusal text that exists only in the URL parser. Its presence means the import was inlined. */
const PARSER = "The URL parameter";

function entryFor(driver: (typeof drivers)[number]): string {
  const path = join(cache, `${driver}.entry.ts`);
  writeFileSync(
    path,
    source
      .replace("../src/runtime/pg/postgresjs.js", `../../src/runtime/pg/${driver}.js`)
      .replace("../src/dialects/pg/index.js", "../../src/dialects/pg/index.js"),
  );
  return path;
}

async function bundle(entry: string, target: "bun" | "node"): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entry],
    target,
    external: ["pg", "postgres", "bun"],
    splitting: false,
  });
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBe(1);
  return result.outputs[0]?.text() ?? "";
}

for (const runtime of runtimes) {
  for (const driver of drivers) {
    test(`${driver} query, ssl, and listen in a ${runtime} bundle`, async () => {
      mkdirSync(cache, { recursive: true });
      const outfile = join(cache, `${driver}-${runtime}.js`);
      const text = await bundle(entryFor(driver), runtime);
      writeFileSync(outfile, text);
      expect(text).toContain(PARSER);
      for (const mode of modes) {
        const ran = spawnSync(runtime, [outfile, mode], {
          cwd: root,
          encoding: "utf8",
          timeout: 15_000,
        });
        const output = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
        expect(output).not.toContain("connection-url");
        expect(output).not.toContain("parser is not in this bundle");
        if (runtime === "node" && driver === "bun") {
          expect(output).toContain("Cannot find package 'bun'");
          continue;
        }
        expect(output).not.toContain("MODULE_NOT_FOUND");
        expect(ran.status).toBe(0);
        expect(output).toContain("RESULT ");
        expect(output).not.toContain("RESULT connected");
      }
    }, 60_000);
  }
}
