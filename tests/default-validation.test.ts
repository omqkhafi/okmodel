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
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import "../src/dialects/pg/policy.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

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

test("every command that reads the schema reports it instead of an internal TypeError", async () => {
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
      const ran = await okm(dir, args, { NO_COLOR: "1" });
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

test("okm generate reports the empty default instead of writing `default` with no value", async () => {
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
    const ran = await okm(dir, ["generate", "init"], { NO_COLOR: "1" });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("OKM1060: A sql default is empty.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const EMPTY = [sql``, sql`  `, sql`\n\t`];

/** `schema()` and the first catalog read, where the lazy compilers run. */
function compiled(build: () => ReturnType<typeof schema>): void {
  void build().catalog;
}

test("an empty or whitespace-only sql fragment is OKM1060 at every site that takes one", () => {
  const columns = { id: t.integer().primaryKey(), title: t.text() };
  const notes = () => table("notes", columns);
  const sites: readonly (readonly [string, (empty: (typeof EMPTY)[number]) => void])[] = [
    [
      "A generated expression is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [
              table("notes", {
                id: t.integer().primaryKey(),
                slug: t.text().generated(() => empty),
              }),
            ],
          }),
        ),
    ],
    ["An index sql key is empty.", (empty) => index(empty)],
    [
      "An index where is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [
              table("notes", columns, {
                indexes: (handles) => [index(handles.title).where(empty)],
              }),
            ],
          }),
        ),
    ],
    [
      "Exclusion notes.noDouble where is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [
              table(
                "notes",
                { id: t.integer().primaryKey(), roomId: t.integer(), during: t.tstzrange() },
                {
                  exclusions: (columns) => ({
                    noDouble: {
                      on: [
                        [columns.roomId, "eq"],
                        [columns.during, "overlaps"],
                      ],
                      where: empty,
                    },
                  }),
                },
              ),
            ],
          }),
        ),
    ],
    [
      "Policy own on notes using is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [
              table("notes", columns, {
                policies: () => ({ own: { for: "select", using: empty } }),
              }),
            ],
          }),
        ),
    ],
    [
      "Policy own on notes check is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [
              table("notes", columns, {
                policies: () => ({ own: { for: "insert", check: empty } }),
              }),
            ],
          }),
        ),
    ],
    [
      "Trigger notes_when when is empty.",
      (empty) =>
        trigger("notes_when", {
          on: notes(),
          timing: "before",
          events: ["update"],
          level: "row",
          calls: fn("touch", {
            returns: triggerType,
            language: "plpgsql",
            body: sql`begin return new; end`,
            dependsOn: [notes()],
          }),
          when: empty,
        }),
    ],
    [
      "Function one body is empty.",
      (empty) => fn("one", { returns: t.integer(), language: "sql", body: empty }),
    ],
    [
      "Function one body is empty.",
      (empty) =>
        compiled(() =>
          schema({
            tables: [notes()],
            functions: [fn("one", { returns: t.integer(), language: "sql", body: () => empty })],
          }),
        ),
    ],
  ];
  for (const [message, run] of sites) {
    for (const empty of EMPTY) {
      const refusal = refusalOf(() => run(empty));
      expect(refusal?.code, message).toBe("OKM1060");
      expect(refusal?.message).toBe(message);
    }
  }
});

test("a sql fragment with an expression is still accepted everywhere an empty one is refused", () => {
  const live = sql` true `;
  const tasks = table(
    "tasks",
    { id: t.integer().primaryKey(), title: t.text(), slug: t.text().generated(() => sql`'x'`) },
    {
      indexes: (columns) => [index(sql`lower(title)`), index(columns.title).where(live)],
      policies: () => ({ own: { for: "select", using: live } }),
    },
  );
  const touch = fn("touch", {
    returns: triggerType,
    language: "plpgsql",
    body: sql`begin return new; end`,
    dependsOn: [tasks],
  });
  const only = trigger("tasks_when", {
    on: tasks,
    timing: "before",
    events: ["update"],
    level: "row",
    calls: touch,
    when: sql`OLD.title IS DISTINCT FROM NEW.title`,
  });
  expect(
    () => schema({ tables: [tasks], functions: [touch], triggers: [only] }).catalog,
  ).not.toThrow();
});
