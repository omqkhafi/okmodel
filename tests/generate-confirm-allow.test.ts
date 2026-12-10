import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { weakAllowReason } from "../src/tooling/migrate/allows.js";
import {
  DEFAULT_ALLOW_REASON,
  terminalConfirm,
  type PlannedAllow,
} from "../src/tooling/migrate/confirm-allow.js";
import { generateProject } from "../src/tooling/migrate/project.js";

const root = join(import.meta.dir, "..");
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));

let first = "";
let cwd = "";

// Bun keeps a module per path, so the changed schema lives in a second project.
beforeEach(async () => {
  first = project(["email: t.text()", "uname: t.text().nullable()"]);
  await generateProject(first, "init", []);
  cwd = project(["email: t.text()"]);
  cpSync(join(first, "migrations"), join(cwd, "migrations"), { recursive: true });
});

afterEach(() => {
  rmSync(first, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function project(columns: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-confirm-allow-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts" });\n`,
  );
  writeFileSync(
    join(dir, "schema.ts"),
    [
      `import { schema, table, t } from ${pg};`,
      `const users = table("users", { ${columns.join(", ")} });`,
      "export const app = schema({ tables: [users] });",
      "",
    ].join("\n"),
  );
  return dir;
}

test("a confirmed drop writes the override above the statement and lints clean", async () => {
  const seen: PlannedAllow[][] = [];
  const written = await generateProject(cwd, "remove", [], (items) => {
    seen.push([...items]);
    return Promise.resolve("uname is no longer read");
  });
  expect(seen).toEqual([
    [
      {
        step: 1,
        code: "OKM1512",
        sql: 'alter table "public"."users" drop column "uname"',
        effect: "Dropping a column destroys its values.",
        reason: "drops a column",
        fix: "Stop reading the column in an expand migration, then drop it in a later contract.",
        lock: "ACCESS EXCLUSIVE",
      },
    ],
  ]);
  if (written === undefined) throw new Error("generate wrote nothing");
  expect(written.findings.filter((item) => item.severity === "error")).toEqual([]);
  expect(readFileSync(written.path, "utf8")).toContain(
    '-- okm-allow OKM1512: uname is no longer read\nalter table "public"."users" drop column "uname";',
  );
});

test("a declined drop writes no migration and refuses with OKM1510", async () => {
  let caught: unknown;
  try {
    await generateProject(cwd, "remove", [], () => Promise.resolve(undefined));
  } catch (error) {
    caught = error;
  }
  expect(OkmError.from(caught).code).toBe("OKM1510");
  expect(existsSync(join(cwd, "migrations", "0002_remove.sql"))).toBe(false);
  expect(existsSync(join(cwd, "migrations", "0002_remove.catalog.json"))).toBe(false);
});

test("without a terminal and without --allow, generate refuses and writes nothing", async () => {
  let caught: unknown;
  try {
    await generateProject(cwd, "remove", []);
  } catch (error) {
    caught = error;
  }
  const refusal = OkmError.from(caught);
  expect(refusal.code).toBe("OKM1510");
  expect(refusal.message).toContain("Nothing was written.");
  expect(refusal.fix?.summary).toContain('okm generate remove --allow OKM1512="<reason>"');
  expect(existsSync(join(cwd, "migrations", "0002_remove.sql"))).toBe(false);
  expect(existsSync(join(cwd, "migrations", "0002_remove.catalog.json"))).toBe(false);
});

test("--allow writes the override above the statement and the file lints clean", async () => {
  const written = await generateProject(cwd, "remove", [], undefined, {
    allows: ["OKM1512=uname is no longer read"],
  });
  if (written === undefined) throw new Error("generate wrote nothing");
  expect(written.findings.filter((item) => item.severity === "error")).toEqual([]);
  expect(readFileSync(written.path, "utf8")).toContain(
    '-- okm-allow OKM1512: uname is no longer read\nalter table "public"."users" drop column "uname";',
  );
});

test("--allow for a code no step triggered refuses and writes nothing", async () => {
  let caught: unknown;
  try {
    await generateProject(cwd, "remove", [], undefined, {
      allows: ["OKM1512=uname is no longer read", "OKM1528=not in this migration"],
    });
  } catch (error) {
    caught = error;
  }
  const refusal = OkmError.from(caught);
  expect(refusal.code).toBe("OKM1510");
  expect(refusal.message).toContain("--allow OKM1528 matches no step");
  expect(existsSync(join(cwd, "migrations", "0002_remove.sql"))).toBe(false);
});

test("--allow given twice for one code refuses", async () => {
  let caught: unknown;
  try {
    await generateProject(cwd, "remove", [], undefined, {
      allows: ["OKM1512=first reason here", "OKM1512=second reason here"],
    });
  } catch (error) {
    caught = error;
  }
  expect(OkmError.from(caught).message).toContain("--allow OKM1512 is given twice");
});

test("the refusal prints the flags to run again, with every flag the run had", async () => {
  let caught: unknown;
  try {
    await generateProject(cwd, "remove it", ["users.uname.a=b"], undefined, {
      renames: ["users.x=y"],
    });
  } catch (error) {
    caught = error;
  }
  expect(OkmError.from(caught).fix?.summary).toContain(
    "okm generate 'remove it' --replace users.uname.a=b --rename users.x=y --allow OKM1512=\"<reason>\"",
  );
});

test("terminal confirm: no declines, an empty reason uses the default", async () => {
  const items: PlannedAllow[] = [
    {
      step: 1,
      code: "OKM1519",
      sql: "alter table t rename column c to d",
      effect: "Renaming a column breaks queries that still use the old name.",
      reason: "renames a column",
      fix: "Add the new column, backfill, and switch readers before dropping the old name.",
      lock: "ACCESS EXCLUSIVE",
    },
  ];
  const answers = (...lines: string[]) => {
    const queue = [...lines];
    return (): Promise<string> => Promise.resolve(queue.shift() ?? "");
  };
  let listed = "";
  const write = (text: string): void => {
    listed += text;
  };
  expect(await terminalConfirm(answers("n"), write)(items)).toBeUndefined();
  expect(await terminalConfirm(answers(""), write)(items)).toBeUndefined();
  expect(await terminalConfirm(answers("Y", ""), write)(items)).toBe(DEFAULT_ALLOW_REASON);
  expect(await terminalConfirm(answers("yes", "column moved to profiles"), write)(items)).toBe(
    "column moved to profiles",
  );
  expect(listed).toContain("step 1 OKM1519: alter table t rename column c to d");
  expect(listed).toContain(
    "Renaming a column breaks queries that still use the old name. Lock: ACCESS EXCLUSIVE.",
  );
  expect(weakAllowReason(DEFAULT_ALLOW_REASON, "OKM1519")).toBeUndefined();
});
