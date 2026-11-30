import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { FLOOR_PHRASE, SUPPORT_PHRASE } from "./generated/docs-constants";
import { applyEdits, HERO_BASE_SCHEMA, HERO_CONTRACT, HERO_GROUPS, HERO_SCENARIOS, heroSpecs } from "./hero";
import { HERO_QUERIES } from "./hero-queries";
import { homepageMarkdownBody } from "./home-markdown";
import { absoluteDocsUrl, markdownPathForHref } from "./markdown-url";
import { repoRoot } from "./repo";

test("every scenario edit matches its base schema exactly once", () => {
  for (const spec of HERO_SCENARIOS) {
    const edited = applyEdits(spec);
    expect(edited, spec.id).not.toBe(spec.base ?? HERO_BASE_SCHEMA);
  }
});

test("scenario ids and migration names are unique", () => {
  const specs = heroSpecs();
  expect(new Set(specs.map((spec) => spec.id)).size).toBe(specs.length);
  expect(new Set(HERO_SCENARIOS.map((spec) => spec.name)).size).toBe(HERO_SCENARIOS.length);
});

test("the hero has eight groups, in this order", () => {
  expect(HERO_GROUPS.map((group) => group.label)).toEqual([
    "Safe by default",
    "Read",
    "Migrate safely",
    "Model",
    "Tenancy and access",
    "Postgres native",
    "Production",
    "Adopt",
  ]);
});

test("every group has scenarios, and every scenario sits in exactly one group", () => {
  const listed = HERO_GROUPS.flatMap((group) => [...group.ids]);
  expect(new Set(listed).size).toBe(listed.length);
  expect(heroSpecs().map((spec) => spec.id)).toEqual(listed);
  for (const group of HERO_GROUPS) expect(group.ids.length, group.id).toBeGreaterThan(0);
  for (const spec of heroSpecs()) expect(HERO_GROUPS.some((group) => (group.ids as readonly string[]).includes(spec.id)), spec.id).toBe(true);
});

test("every scenario has a one-sentence problem and a one-sentence note", () => {
  for (const spec of heroSpecs()) {
    for (const [name, text] of [["problem", spec.problem], ["note", spec.note]] as const) {
      expect(text.trim(), `${spec.id} ${name}`).toBe(text);
      expect(text.length, `${spec.id} ${name}`).toBeGreaterThan(20);
      // One sentence: no full stop inside the line, and the problem ends with one.
      expect(text.replace(/\.$/, ""), `${spec.id} ${name}`).not.toMatch(/\. /);
    }
    expect(spec.problem.endsWith("."), `${spec.id} problem`).toBe(true);
  }
});

test("a query scenario shows lines that are in the schema it runs", () => {
  for (const spec of HERO_QUERIES) {
    if (spec.limits === undefined) {
      expect(spec.schema.includes(spec.model), spec.id).toBe(true);
    } else {
      expect(spec.model, spec.id).toContain("limits:");
      expect(spec.limits.find, spec.id).toBeGreaterThan(0);
    }
    expect(spec.schema, spec.id).toContain("const app =");
  }
});

test("the base schema is a default-exported schema", () => {
  expect(HERO_BASE_SCHEMA).toContain("export default schema(");
});

test("the contract cells repeat claims the README makes", () => {
  const readme = readFileSync(join(repoRoot(), "README.md"), "utf8");
  expect(HERO_CONTRACT).toContain(FLOOR_PHRASE);
  expect(readme).toContain(SUPPORT_PHRASE);
  expect(readme).toContain("Apache-2.0");
});

test("the markdown twin of the home page lists every group, problem, and handbook section", () => {
  const body = homepageMarkdownBody();
  for (const group of HERO_GROUPS) expect(body, group.id).toContain(`### ${group.label}`);
  for (const spec of heroSpecs()) {
    expect(body, spec.id).toContain(spec.problem);
    expect(body, spec.id).toContain(absoluteDocsUrl(markdownPathForHref(spec.href)));
  }
});
