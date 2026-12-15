/**
 * The SQL lexer stays in one file.
 *
 * A new function with one of these names, outside `sql-scan.ts`, is a second
 * reader. `sanitizeSql` in `observe-query.ts` is the exception prompt P owns.
 * Two `stripComments` helpers read TypeScript, not SQL, and are named here.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Function names of the shared lexer, plus the plpgsql helpers this change deleted. */
const NAMES = [
  "literalAt",
  "literalEnd",
  "stripComments",
  "lineCommentEnd",
  "blockComment",
  "dollarAt",
  "takeDollar",
  "takeQuoted",
  "takeIdent",
  "isEscapeString",
  "hasWord",
  "foldSqlWords",
  "qualifiedNameAt",
  "relationAt",
  "readAlterTableHead",
  "quoteEnd",
  "dollarTag",
  "lineEnd",
] as const;

/** TypeScript comment strippers. A third `stripComments` fails this test. */
const TYPESCRIPT_STRIP = new Set([
  "src/tooling/migrate/drizzle-casing.ts",
  "src/tooling/capabilities/titles.ts",
]);

const ROOT = join(import.meta.dir, "../src");

function filesIn(dir: string): readonly string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesIn(path));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}

test("a function that reads SQL quotes, comments, or dollar quotes lives in sql-scan.ts", () => {
  const offenders: string[] = [];
  for (const path of filesIn(ROOT)) {
    const relative = path.slice(ROOT.length + 1).replaceAll("\\", "/");
    if (relative === "dialects/sql-scan.ts") continue;
    if (relative === "runtime/observe-query.ts") continue;
    const text = readFileSync(path, "utf8");
    for (const name of NAMES) {
      if (!new RegExp(`function\\s+${name}\\s*\\(`).test(text)) continue;
      if (name === "stripComments" && TYPESCRIPT_STRIP.has(`src/${relative}`)) continue;
      offenders.push(`src/${relative} function ${name}`);
    }
  }
  expect(offenders).toEqual([]);
});
