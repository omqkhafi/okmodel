/**
 * The link gate for the homepage hero. Each scenario's `href` is a handbook
 * section, and its `anchor` is an identifier the shown program uses. The
 * section must show that anchor in a code fence, so following the link lands
 * on the program the reader just saw.
 */

import { expect, test } from "bun:test";

import { heroSpecs, shownProgram } from "./hero";
import { codeFences, fenceShows, handbookSection, headingSlug } from "./hero-links";

test("a heading id drops punctuation and keeps the hyphens a spaced flag leaves", () => {
  expect(headingSlug("doctor --production")).toBe("doctor---production");
  expect(headingSlug("migrate verify")).toBe("migrate-verify");
  expect(headingSlug('pull [feature="tooling.pull"]')).toBe("pull");
});

test("a section runs from its heading to the next heading of the same level", () => {
  const section = handbookSection("/docs/reference/cli/check#doctor---production");
  expect(section).toBeDefined();
  expect(section).toContain("doctor --production");
  expect(section).not.toContain("### doctor --bundle");
  expect(handbookSection("/docs/reference/cli/check#no-such-heading")).toBeUndefined();
  expect(handbookSection("/docs/no/such/page")).toBeUndefined();
});

test("a fence in a section is found, and prose around it is not a fence", () => {
  const section = "intro mentions okm check\n\n```sh\nbunx okm doctor\n```\n";
  expect(codeFences(section)).toEqual(["bunx okm doctor"]);
  expect(fenceShows(section, "okm doctor")).toBe(true);
  expect(fenceShows(section, "okm check")).toBe(false);
});

for (const spec of heroSpecs()) {
  test(`${spec.id}: the linked section shows the anchor in a code fence`, () => {
    const section = handbookSection(spec.href);
    expect(section, `${spec.href} is not a handbook section`).toBeDefined();
    expect(fenceShows(section!, spec.anchor), `${spec.href} has no fence that contains ${spec.anchor}`).toBe(true);
  });

  test(`${spec.id}: the anchor is in the program the hero shows`, () => {
    expect(shownProgram(spec), spec.anchor).toContain(spec.anchor);
  });
}

test("the gate fails when the example is removed from a real section", () => {
  const spec = heroSpecs().find((item) => item.id === "doctorProduction");
  expect(spec).toBeDefined();
  const section = handbookSection(spec!.href)!;
  // Control: the real section passes.
  expect(fenceShows(section, spec!.anchor)).toBe(true);
  // The same section with every fence that holds the anchor taken out, in memory only.
  const without = section.replace(/```[^\n]*\n[\s\S]*?```/g, (fence) =>
    fence.includes(spec!.anchor) ? "" : fence,
  );
  expect(without).not.toBe(section);
  expect(fenceShows(without, spec!.anchor)).toBe(false);
  // Prose that still names the anchor does not rescue it.
  expect(without).toContain(spec!.anchor);
});
