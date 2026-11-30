/**
 * Fence scan shared by the docs runner and the browser Run button.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { RUN_FENCES } from "../scripts/docs-run/examples.js";
import {
  hasRunFlag,
  insertRunFlag,
  isCompleteSchema,
  markedRunFences,
  pushableSchemas,
  stripRunMarkup,
} from "../site/lib/handbook-fences.js";

const docs = join(import.meta.dir, "../site/content/docs");

test("a bare run flag is not a file name", () => {
  expect(hasRunFlag(' title="schema.ts" run')).toBe(true);
  expect(hasRunFlag(' title="schema.ts" run="schema-the-schema-schema-ts-0"')).toBe(false);
  expect(hasRunFlag(' title="run.ts"')).toBe(false);
  expect(
    isCompleteSchema(
      'import { schema } from "okmodel/pg";\nexport default schema({ tables: [] });\n',
    ),
  ).toBe(true);
  expect(isCompleteSchema("const notes = schema({\n  tables: [],\n});\n")).toBe(false);
  expect(
    isCompleteSchema('import { schema } from "./local";\nexport default schema({ tables: [] });\n'),
  ).toBe(false);
});

test("strip removes the flag and leaves the sample", () => {
  const source = [
    '```ts title="run.ts"',
    "const run = 1;",
    "```",
    '```ts title="schema.ts" run',
    "export default schema({ tables: [] });",
    "```",
    '```ts title="schema.ts" run="schema-the-schema-schema-ts-0"',
    "export default schema({ tables: [] });",
    "```",
  ].join("\n");
  const stripped = stripRunMarkup(source);
  expect(stripped).toContain('```ts title="run.ts"');
  expect(stripped).toContain("const run = 1;");
  const fences = stripped.split("\n").filter((line) => line.startsWith("```"));
  expect(fences.join("\n")).not.toContain(" run");
  expect(fences.join("\n")).not.toContain('run="');
  expect(pushableSchemas(source)).toHaveLength(2);
});

test("insert marks only the chosen fence", () => {
  const source = [
    '```ts title="schema.ts"',
    "export default schema({ tables: [] });",
    "```",
    '```ts title="schema.ts"',
    "export default schema({ tables: [] });",
    "```",
  ].join("\n");
  const once = insertRunFlag(source, "schema.ts", 0);
  expect(once.startsWith('```ts title="schema.ts" run\n')).toBe(true);
  expect(once.slice(once.indexOf("\n```") + 4)).not.toContain(" run");
  expect(insertRunFlag(once, "schema.ts", 0)).toBe(once);
});

test("the handbook marks the twelve schema examples and no others", () => {
  const found: { page: string; title: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!name.endsWith(".mdx")) continue;
      const page = path.slice(docs.length + 1);
      const text = readFileSync(path, "utf8");
      const marked = markedRunFences(text, page);
      for (const fence of marked) found.push({ page, title: fence.title });
      const stripped = stripRunMarkup(text);
      for (const line of stripped.split("\n")) {
        if (!line.startsWith("```")) continue;
        expect(line, page).not.toContain('run="');
        expect(hasRunFlag(line), page).toBe(false);
      }
    }
  };
  walk(docs);
  const expected = RUN_FENCES.map((fence) => ({ page: fence.page, title: fence.title })).sort(
    (left, right) => (left.page < right.page ? -1 : left.page > right.page ? 1 : 0),
  );
  expect(found).toEqual(expected);
  expect(found).toHaveLength(12);
});

test("a program that exports its schema and connects inside a function is a complete schema", () => {
  const head =
    'import { connect } from "okmodel/pg/postgresjs";\nimport { schema } from "okmodel/pg";\n';
  const exported = `${head}export const app = schema({ tables: [] });\nexport async function run(url: string) {\n  await using db = connect(url, { schema: app });\n}\n`;
  expect(isCompleteSchema(exported)).toBe(true);
  const topLevel = `${head}export const app = schema({ tables: [] });\nawait using db = connect(process.env.DATABASE_URL!, { schema: app });\n`;
  expect(isCompleteSchema(topLevel)).toBe(false);
  const unexported = `${head}const app = schema({ tables: [] });\nexport async function run(url: string) {\n  await using db = connect(url, { schema: app });\n}\n`;
  expect(isCompleteSchema(unexported)).toBe(false);
});
