/**
 * An escape hatch that is a flag says it takes no reason (#14).
 *
 * `--allow-blocking`, `--allow-protected`, and `--allow-pooler` are booleans for one invocation.
 * A `-- okm-allow` comment and a call such as `unscoped()` take a person's written reason.
 */

import { expect, test } from "bun:test";

import { COMMANDS, flagsFor } from "../src/tooling/cli/spec.js";
import { renderErrorPage } from "../src/tooling/errors/page.js";
import { errorDoc } from "../src/tooling/errors/registry.js";

test("a flag hatch takes no reason and a comment hatch does", () => {
  const blocking = errorDoc("OKM1847")?.escapeHatches ?? [];
  expect(blocking.map((hatch) => [hatch.name, hatch.requiresHumanReason])).toEqual([
    ["--allow-blocking", false],
  ]);
  const comment = errorDoc("OKM1513")?.escapeHatches ?? [];
  expect(comment.map((hatch) => [hatch.name, hatch.requiresHumanReason])).toEqual([
    ["-- okm-allow", true],
  ]);
});

test("the page for a flag hatch does not ask for a written reason", () => {
  const page = renderErrorPage(errorDoc("OKM1847")!);
  expect(page).toContain("These hatches are flags for one invocation. They take no reason.");
  expect(page).toContain("A flag for one invocation. It takes no reason.");
  expect(page).not.toContain("human-written reason");
  const comment = renderErrorPage(errorDoc("OKM1513")!);
  expect(comment).toContain("Each hatch requires a human-written reason.");
});

test("the help text of --allow-blocking says it is a flag and not a reason", () => {
  const apply = COMMANDS.find((command) => command.id === "migrate apply");
  const spec = flagsFor(apply).find((flag) => flag.name === "allow-blocking");
  expect(spec?.hint).toContain("A flag, not a reason.");
  expect(spec?.type).toBe("boolean");
});
