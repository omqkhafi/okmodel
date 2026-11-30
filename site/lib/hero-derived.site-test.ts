/**
 * The hero shows what the library produced for each schema edit, not prose.
 * This runs the real `okm generate` and `okm build` again and fails when
 * `hero-derived.json` is not what they print now. A command scenario runs the
 * real CLI against PGlite behind a socket.
 * Regenerate with `bun site/scripts/hero-derived.ts --write`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { findingsFromCli, generateHeroDerived, normalizeCli } from "../scripts/hero-derived";
import { heroSpecs } from "./hero";
import { siteRoot } from "./repo";

const checkedIn: unknown = JSON.parse(
  readFileSync(join(siteRoot(), "lib/hero-derived.json"), "utf8"),
);

test("generate findings come from stdout and from the OKM1510 line", () => {
  const stdout = [
    "migrations/0002_unique_name.sql",
    "warning OKM1538 step 3: widens a column -- fix: Rewrite in place.",
    "",
  ].join("\n");
  const stderr = [
    "error OKM1510: error OKM1528 step 1: builds a unique or primary key -- fix: Deduplicate the rows first.",
    "error OKM1511 step 2: drops a table -- fix: Stop reading the table in an expand migration.",
    "okm migrate apply will refuse until it is fixed. -- okm-allow OKM15xx: reason",
    "config: /tmp/okmodel.config.ts",
    "",
  ].join("\n");
  expect(findingsFromCli(stdout, stderr)).toEqual([
    {
      severity: "warning",
      code: "OKM1538",
      step: 3,
      message: "widens a column",
      fix: "Rewrite in place.",
    },
    {
      severity: "error",
      code: "OKM1528",
      step: 1,
      message: "builds a unique or primary key",
      fix: "Deduplicate the rows first.",
    },
    {
      severity: "error",
      code: "OKM1511",
      step: 2,
      message: "drops a table",
      fix: "Stop reading the table in an expand migration.",
    },
  ]);
  expect(findingsFromCli("", stderr).some((item) => item.code === "OKM1510")).toBe(false);
});

test("hero-derived.json is what the library produces now", async () => {
  expect(await generateHeroDerived()).toEqual(checkedIn as Awaited<ReturnType<typeof generateHeroDerived>>);
}, 300_000);

test("command output is cleaned of the scratch directory and the formatter notice only", () => {
  const output = [
    "notice: oxfmt missing or failed; wrote unformatted files. Executable not found in $PATH: \"oxfmt\"",
    "pulled 2 tables",
    "config: /tmp/okm-hero-AbC123/okmodel.config.ts",
    "",
  ].join("\n");
  expect(normalizeCli(output, "/tmp/okm-hero-AbC123")).toBe(
    "pulled 2 tables\nconfig: ./okmodel.config.ts",
  );
});

test("the checked-in file has one entry per scenario, in walk order", () => {
  const { scenarios } = checkedIn as Awaited<ReturnType<typeof generateHeroDerived>>;
  expect(scenarios.map((scenario) => scenario.id)).toEqual(heroSpecs().map((spec) => spec.id));
  expect(scenarios.map((scenario) => scenario.kind)).toEqual(heroSpecs().map((spec) => spec.kind));
});

/** Output each kind of scenario must have, one test per scenario. */
for (const spec of heroSpecs()) {
  test(`scenario ${spec.id} has the output a ${spec.kind} scenario shows`, () => {
    const { scenarios } = checkedIn as Awaited<ReturnType<typeof generateHeroDerived>>;
    const scenario = scenarios.find((item) => item.id === spec.id);
    expect(scenario, spec.id).toBeDefined();
    if (scenario === undefined) return;
    expect(scenario.kind).toBe(spec.kind);
    if (scenario.kind === "migrate") {
      expect(scenario.diff.some((row) => row.mark === "add" || row.mark === "del"), "diff").toBe(true);
      expect(scenario.plan.steps.length, "plan").toBeGreaterThan(0);
      for (const step of scenario.plan.steps) expect(step.sql.length, "step sql").toBeGreaterThan(0);
    } else if (scenario.kind === "query") {
      expect(scenario.code.some((row) => row.mark === "hot"), "code").toBe(true);
      expect(scenario.result.text.length, "result").toBeGreaterThan(0);
      if (scenario.error !== null && scenario.sql.text.length === 0) {
        expect(scenario.error.code, "error code").toMatch(/^OKM\d+$/);
        expect(scenario.error.fix.length, "error fix").toBeGreaterThan(0);
        expect(scenario.result.text, "error in result").toContain(scenario.error.code);
      } else {
        expect(scenario.sql.text.length, "sql").toBeGreaterThan(0);
        if (scenario.error === null) {
          expect(scenario.rules.length, "rules").toBeGreaterThan(0);
        } else {
          expect(scenario.error.code, "error code").toMatch(/^OKM\d+$/);
        }
      }
    } else {
      expect(scenario.start.rows.length, "start").toBeGreaterThan(0);
      expect(scenario.runs.length, "runs").toBe(spec.kind === "cli" ? spec.commands.length : 0);
      for (const run of scenario.runs) {
        expect(run.output.length, `output of ${run.command}`).toBeGreaterThan(0);
        // An absolute path or a scratch directory means a run was not cleaned.
        expect(run.output, run.command).not.toMatch(/\/tmp\/|okm-hero-/);
      }
      expect(scenario.written.length, "written").toBe(spec.kind === "cli" ? (spec.show ?? []).length : 0);
      for (const file of scenario.written) expect(file.text.length, file.path).toBeGreaterThan(0);
    }
  });
}
