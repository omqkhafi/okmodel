/**
 * The typed validation surface is `validators(app)` and nothing else.
 *
 * No module augmentation exists, so importing `okmodel/validate` changes no
 * other type: the schema value is `BuiltSchema` and a table handle has none of
 * the 0.11 members. Each program is compiled on its own to prove that.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
// Inside node_modules so the program resolves `@types/bun` the way the repository does.
const cache = join(root, "node_modules", ".cache");
mkdirSync(cache, { recursive: true });
const scratch = mkdtempSync(join(cache, "okm-validate-surface-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function spec(dir: string, entry: string): string {
  const path = relative(dir, join(root, "src", `${entry}.ts`)).replaceAll("\\", "/");
  return (path.startsWith(".") ? path : `./${path}`).replace(/\.ts$/, ".js");
}

function compile(name: string, body: (specifier: (entry: string) => string) => string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "probe.ts"),
    body((entry) => spec(dir, entry)),
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        verbatimModuleSyntax: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2023",
        skipLibCheck: true,
        noEmit: true,
        types: ["bun"],
      },
      files: ["probe.ts"],
    }),
  );
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const proc = Bun.spawnSync(["bunx", "tsc", "--noEmit", "--pretty", "false", "-p", dir], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return `${proc.exitCode === 0 ? "ok" : "error"}\n${proc.stdout.toString()}${proc.stderr.toString()}`;
}

const tables = (pg: string): string => `
import { schema, table, t } from "${pg}";
const tasks = table("tasks", { id: t.uuid(), title: t.text() });
const plain = table("notes", { id: t.uuid(), body: t.text() });
export const app = schema({ tables: [tasks, plain] });
`;

const members = `
  // @ts-expect-error insert.validate moved to validators(app)
  db.tasks.insert.validate({ id: "a", title: "b" });
  // @ts-expect-error insert.check moved to validators(app)
  db.tasks.insert.check({});
  // @ts-expect-error insert.pick moved to validators(app)
  db.tasks.insert.pick("title");
  // @ts-expect-error insert.omit moved to validators(app)
  db.tasks.insert.omit("title");
  // @ts-expect-error the Standard Schema member moved to validators(app)
  db.tasks.insert["~standard"];
  // @ts-expect-error update.validate moved to validators(app)
  db.tasks.update.validate({ title: "x" });
`;

test("without the import, the members are not on the table type", () => {
  const output = compile(
    "without",
    (s) => `${tables(s("dialects/pg/index"))}
import type { Connected } from "${s("runtime/types")}";

export function use(db: Connected<typeof app>) {${members}}
`,
  );
  expect(output).toBe("ok\n");
});

test("with the import, the members are still not on the table type", () => {
  const output = compile(
    "with-import",
    (s) => `import { v } from "${s("runtime/validate/index")}";
import { schema, table, t } from "${s("dialects/pg/index")}";
import type { Connected } from "${s("runtime/types")}";
const tasks = table("tasks", { id: t.uuid(), title: t.text().validate([v.trim()]) });
export const app = schema({ tables: [tasks] });

export function use(db: Connected<typeof app>) {${members}}
`,
  );
  expect(output).toBe("ok\n");
});

test("the schema value type is BuiltSchema itself, with or without the import", () => {
  const output = compile(
    "plain-type",
    (s) => `import { expectTypeOf } from "expect-type";
import { v } from "${s("runtime/validate/index")}";
import { schema, table, t } from "${s("dialects/pg/index")}";
import type { BuiltSchema } from "${s("dialects/pg/index")}";

const tasks = table("tasks", { id: t.uuid(), title: t.text().validate([v.trim()]) });
const notes = table("notes", { id: t.uuid(), body: t.text() });
const app = schema({ tables: [tasks, notes] });

expectTypeOf(app).toEqualTypeOf<BuiltSchema<readonly [typeof tasks, typeof notes]>>();
// @ts-expect-error input is gone: use validators(app)
app.input;
// @ts-expect-error output is gone: use validators(app)
app.output;
`,
  );
  expect(output).toBe("ok\n");
});

test("validators(app) types one entry per table, with or without a rule", () => {
  const output = compile(
    "validators",
    (s) => `import { validators } from "${s("runtime/validate/index")}";
${tables(s("dialects/pg/index"))}

const shapes = validators(app);
export const body = shapes.tasks.insert;
export const patch = shapes.tasks.update;
export const row = shapes.notes.row;
export const filters = shapes.notes.filters({ allow: { body: ["eq"] } });
// @ts-expect-error a table that is not in the schema has no entry
shapes.nope;
`,
  );
  expect(output).toBe("ok\n");
});

test("the removed options are compile errors", () => {
  const output = compile(
    "removed",
    (s) => `import { schema, table, t } from "${s("dialects/pg/index")}";
// @ts-expect-error validation is gone: a table validates when it declares a rule
const a = table("a", { id: t.uuid() }, { validation: true });
// @ts-expect-error the validate section is a list of row rules now
const b = table("b", { id: t.uuid(), title: t.text() }, { validate: { title: [] } });
// @ts-expect-error validation is gone from schema()
export const app = schema({ tables: [a, b], validation: true });
`,
  );
  expect(output).toBe("ok\n");
});
