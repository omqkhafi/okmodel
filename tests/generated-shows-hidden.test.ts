/**
 * OKM2137: a generated column that shows a `.hidden()` or `.sensitive()` column.
 *
 * A column handle is a certain read, whatever SQL surrounds it. A column written as text is not
 * seen. No roles and no server are needed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { and, caseWhen, col, lower, upper } from "../src/dialects/pg/expr/index.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { schemaAdvice } from "../src/tooling/migrate/schema-rules.js";
import { okm } from "./okm-run.js";

type Build = Parameters<ReturnType<typeof t.text>["generated"]>[0];
type Columns = Parameters<typeof table>[1];
type Ignore = { readonly rule: string; readonly target?: string; readonly reason: string };

function advice(columns: Columns, ignore: readonly Ignore[] = []) {
  const notes = table("notes", { id: t.integer().primaryKey(), ...columns });
  const built = schema({ tables: [notes] });
  const ran = schemaAdvice(built, [], { ignore });
  return { ...ran, found: ran.advice.filter((item) => item.code === "OKM2137") };
}

const reasons = (columns: Parameters<typeof advice>[0]): readonly string[] =>
  advice(columns).found.map((item) => item.reason);

const copy = (build: Build, options?: { readonly stored: false }) =>
  t.text().nullable().generated(build, options);

const upperSecret: Build = (c) => sql`upper(${c.secret!})`;

const HIDDEN =
  "notes.shout is generated from notes.secret, which is .hidden(), and does not carry the mark.";

test("a stored and a virtual copy of a hidden column warn and name both columns", () => {
  for (const options of [undefined, { stored: false } as const]) {
    const { found } = advice({ secret: t.text().hidden(), shout: copy(upperSecret, options) });
    expect(found).toMatchObject([
      { level: "warn", rule: "generated-shows-hidden", target: "notes.shout", reason: HIDDEN },
    ]);
  }
});

test("a column handle is a read whatever surrounds it", () => {
  const clean = fn("clean", {
    arguments: [{ name: "value", type: t.text() }],
    returns: t.text(),
    language: "sql",
    volatility: "immutable",
    body: sql`select value`,
  });
  const builds: Record<string, Build> = {
    "a function off the list": (c) => sql`my_own_clean(${c.secret!})`,
    "text beside it": (c) => sql`${c.secret!} || suffix`,
    "nested sql": (c) => sql`public.wrap(${sql`lower(${c.secret!})`})`,
    "an expression": (c) => upper(c.secret!) as never,
    "a col node": () => lower(col<string>("secret")),
    "a condition": (c) => caseWhen([[{ secret: "x" }, "yes"]], c.title!),
    "a condition inside and()": () => and([{ secret: "x" }]),
    "a where object": () => ({ secret: "x" }),
    "a typed call": (c) => clean(c.secret! as never) as never,
  };
  for (const [name, build] of Object.entries(builds)) {
    expect(
      reasons({ title: t.text(), secret: t.text().hidden(), shout: copy(build) }),
      name,
    ).toEqual([HIDDEN]);
  }
});

test("a sensitive source needs .sensitive() or .hidden() on the copy", () => {
  const source = () => t.text().sensitive();
  expect(reasons({ secret: source(), shout: copy(upperSecret) })).toEqual([
    "notes.shout is generated from notes.secret, which is .sensitive(), and does not carry the mark.",
  ]);
  for (const marked of [
    copy(upperSecret).sensitive(),
    copy(upperSecret).hidden(),
    t.text().sensitive().nullable().generated(upperSecret),
  ]) {
    expect(reasons({ secret: source(), shout: marked })).toEqual([]);
  }
});

test("a hidden source is not covered by .sensitive() on the copy", () => {
  expect(reasons({ secret: t.text().hidden(), shout: copy(upperSecret).sensitive() })).toEqual([
    HIDDEN,
  ]);
  expect(reasons({ secret: t.text().hidden(), shout: copy(upperSecret).hidden() })).toEqual([]);
  expect(
    reasons({
      secret: t.text().hidden({ filterable: true }),
      shout: copy(upperSecret).hidden({ filterable: true }),
    }),
  ).toEqual([]);
});

test("one finding names every marked source", () => {
  expect(
    reasons({
      secret: t.text().hidden().sensitive(),
      note: t.text().sensitive(),
      shout: copy((c) => sql`${c.secret!} || ${c.note!}`),
    }),
  ).toEqual([
    "notes.shout is generated from notes.secret, which is .hidden() and .sensitive(), and from " +
      "notes.note, which is .sensitive(), and does not carry the mark.",
  ]);
});

test("a generated tsvector is hidden by default and stays silent", () => {
  for (const source of [t.text().hidden(), t.text().sensitive()]) {
    expect(
      reasons({
        secret: source,
        search: t
          .tsvector()
          .nullable()
          .generated((c) => sql`to_tsvector('english', ${c.secret!})`),
      }),
    ).toEqual([]);
  }
});

test("a column written as text is not seen", () => {
  for (const build of [
    () => sql`upper(secret)`,
    () => sql`upper("secret")`,
    () => sql`upper(${"secret"})`,
  ]) {
    expect(reasons({ secret: t.text().hidden(), shout: copy(build) })).toEqual([]);
  }
});

test("an ignore with a reason covers a deliberate part", () => {
  const ran = advice(
    { card: t.text().sensitive(), last4: copy((c) => sql`right(${c.card!}, 4)`) },
    [{ rule: "generated-shows-hidden", target: "notes.last4", reason: "the last four digits" }],
  );
  expect(ran.found).toEqual([]);
  expect(ran.ignores).toMatchObject([{ status: "applied", reason: "the last four digits" }]);
});

test("okm check --lint-only reports it with no roles and no database", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "okm-generated-"));
  const from = (path: string) => JSON.stringify(join(repoRoot(), path));
  try {
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { schema, sql, table, t } from ${from("src/dialects/pg/index.ts")};`,
        'export const app = schema({ tables: [table("notes", {',
        "  id: t.integer().primaryKey(),",
        "  secret: t.text().hidden(),",
        "  shout: t.text().generated((c) => sql`upper(${c.secret})`),",
        "})] });",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      [
        `import { defineConfig } from ${from("src/tooling/migrate/index.ts")};`,
        'export default defineConfig({ schema: "./schema.ts" });',
        "",
      ].join("\n"),
    );
    const ran = await okm(cwd, ["check", "--lint-only"]);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain(`warn OKM2137 notes.shout: ${HIDDEN} -- fix: `);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
