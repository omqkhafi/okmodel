/**
 * Retired codes stay out of the registry and out of src, and the feature each one guarded
 * still fails with the code that is thrown (D183).
 *
 * - OKM1110, a feature needs a newer engine than `requires` allows. An explicit `uuidv7()`
 *   database default fails as OKM1812 when the schema is built (OKM1802 when the server is
 *   older than `requires`). A bare `t.id()` stores `gen_random_uuid()`.
 * - OKM1191, a multi-statement read inside READ COMMITTED. Every read is one statement
 *   (`snapshot-reads.test.ts`), so the single-statement plan always exists.
 * - OKM1051, a foreign key into a table-strategy archivable table, had no raising path.
 *
 * OKM1702 is thrown: a raw write on a scoped tenant table, and a raw read that
 * does not select the primary key with `ident` (`ops/lane.ts`, D268).
 */

import { uuidv7 } from "../src/runtime/ids/index.js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { id, schema, table, text } from "../src/dialects/pg/index.js";
import { OkmError } from "../src/contracts/error.js";

/** Source files under a directory, recursively. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

const RETIRED = ["OKM1051", "OKM1110", "OKM1191"];

test("OKM1051, OKM1110, and OKM1191 are not in the registry or anywhere in src", () => {
  const found: string[] = [];
  for (const file of sources("src")) {
    if (file.endsWith("contracts/error.ts")) continue;
    const content = readFileSync(file, "utf8");
    for (const code of RETIRED) {
      if (content.includes(`"${code}"`)) found.push(`${file}: ${code}`);
    }
  }
  expect(found).toEqual([]);
  const registry = readFileSync("src/tooling/errors/registry.ts", "utf8");
  for (const code of RETIRED) expect(registry).not.toContain(`code: "${code}"`);
  expect(registry).toContain('code: "OKM1702"');
});

test("an explicit uuidv7() fails as OKM1812 at schema build, not OKM1110", () => {
  const users = table("users", { id: id({ default: uuidv7 }), name: text() });
  let caught: unknown;
  try {
    schema({ requires: { postgres: ">=17" }, tables: [users] });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OkmError);
  expect((caught as OkmError).code).toBe("OKM1812");
  expect(() =>
    schema({
      requires: { postgres: ">=17" },
      tables: [table("users", { id: id(), name: text() })],
    }),
  ).not.toThrow();
  expect(() => schema({ requires: { postgres: ">=18" }, tables: [users] })).not.toThrow();
});
