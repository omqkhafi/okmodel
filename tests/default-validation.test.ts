/**
 * A default the column cannot write as SQL is refused once, where defaults
 * compile, with the table and the column in the message. A `sql` default with
 * nothing in it is refused at `.default()`, as an empty check and an empty
 * domain check are.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, sql, table, t } from "../src/dialects/pg/index.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const root = repoRoot();

test("a bigint default is OKM1060 and names the table and the column", () => {
  const ledgers = table("ledgers", {
    id: t.integer().primaryKey(),
    total: t.bigint().default(0n as never),
  });
  let caught: unknown;
  try {
    void schema({ tables: [ledgers] }).catalog;
  } catch (error) {
    caught = error;
  }
  const refusal = OkmError.from(caught);
  expect(refusal.code).toBe("OKM1060");
  expect(refusal.message).toContain("ledgers.total has a default of type bigint, not SQL text.");
});

test("every command that reads the schema reports it instead of an internal TypeError", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-default-"));
  try {
    writeFileSync(
      join(dir, "schema.ts"),
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};\nexport const app = schema({ tables: [table("ledgers", { id: t.integer().primaryKey(), total: t.bigint().default(0n as never) })] });\n`,
    );
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations" });\n`,
    );
    for (const args of [
      ["generate", "init"],
      ["migrate", "plan", "init"],
      ["check"],
      ["doctor"],
      ["build"],
    ]) {
      const ran = okm(dir, args, { NO_COLOR: "1" });
      expect(ran.code, args.join(" ")).toBe(1);
      expect(ran.stderr, args.join(" ")).toContain("OKM1060");
      expect(ran.stderr, args.join(" ")).toContain("ledgers.total");
      expect(ran.stderr, args.join(" ")).not.toContain("is not a function");
      expect(ran.stderr, args.join(" ")).not.toContain("I did not expect this");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function refusalOf(run: () => unknown): OkmError | undefined {
  try {
    run();
  } catch (error) {
    return OkmError.from(error);
  }
  return undefined;
}

test("an empty or whitespace-only sql default is OKM1060 at the call", () => {
  for (const empty of [sql``, sql`  `, sql`\n\t`]) {
    const refusal = refusalOf(() => t.text().default(empty));
    expect(refusal?.code).toBe("OKM1060");
    expect(refusal?.message).toBe("A sql default is empty.");
  }
});

test("a sql default with an expression is stored as written", () => {
  const notes = table("notes", {
    id: t.integer().primaryKey(),
    title: t.text().default(sql` 'x' `),
  });
  const column = schema({ tables: [notes] }).catalog.objects.find(
    (object) => object.kind === "column" && object.identity.name === "title",
  );
  expect(column?.kind === "column" ? column.definition.defaultExpression : undefined).toBe(" 'x' ");
});

test("a whitespace-only check and domain check are refused like the empty ones", () => {
  for (const empty of [sql``, sql`  `]) {
    const check = refusalOf(() =>
      schema({
        tables: [
          table("notes", { id: t.integer().primaryKey() }, { checks: { filled: () => empty } }),
        ],
      }),
    );
    expect(check?.code).toBe("OKM1120");
    expect(check?.message).toContain("Check notes.filled");
    const domain = refusalOf(() => t.domain("pos", t.integer(), empty));
    expect(domain?.code).toBe("OKM1060");
    expect(domain?.message).toBe("domain check must be a non-empty expression.");
  }
});

test("okm generate reports the empty default instead of writing `default` with no value", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-default-"));
  try {
    writeFileSync(
      join(dir, "schema.ts"),
      `import { schema, sql, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};\nexport const app = schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: t.text().default(sql\`  \`) })] });\n`,
    );
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations" });\n`,
    );
    const ran = okm(dir, ["generate", "init"], { NO_COLOR: "1" });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("OKM1060: A sql default is empty.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
