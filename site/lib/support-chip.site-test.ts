/**
 * The chip shows Postgres. A minimum stays on the pill. `any` does not.
 * The markdown line is the same rule.
 */

import { createElement } from "react";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SupportChipView } from "../components/support-chip";
import { annotateFeatureMarkdown, chipForAttributes } from "./feature-heading";
import { FEATURE_RULES } from "./generated/feature-rules";
import { getPageSourceMarkdown } from "./page-markdown";
import { source } from "./source";

function chipMarkup(rule: NonNullable<(typeof FEATURE_RULES)["column.generated"]>, open: boolean): string {
  return renderToStaticMarkup(createElement(SupportChipView, { rule, open }));
}

test("the markdown line equals the chip rule", () => {
  const generated = FEATURE_RULES["column.generated"];
  const temporal = FEATURE_RULES["temporal.keys"];
  if (generated === undefined || temporal === undefined) throw new Error("pilot rules missing");
  const body = annotateFeatureMarkdown(
    ['### Generated [feature="column.generated"]', "", "Stored.", "", "```ts", '### Generated [feature="column.generated"]', "```"].join(
      "\n",
    ),
  );
  expect(body).toContain("### Generated\n\nStored.");
  expect(body).not.toContain(generated.line);
  expect(body).toContain('```ts\n### Generated [feature="column.generated"]\n```');
  const markup = chipMarkup(generated, false);
  expect(markup).toContain(">Postgres<");
  expect(markup).not.toContain("Postgres any");
  expect(markup).toContain('aria-expanded="false"');
  expect(markup).not.toContain('role="tooltip"');
  const open = chipMarkup(temporal, true);
  expect(open).toContain('role="tooltip"');
  expect(open).toContain(temporal.label);
  expect(open).toContain(">15<");
  expect(open).toContain(">18<");
  expect(open).toContain(">19<");
  expect(open).toContain(">yes<");
  expect(open).toContain(">no<");
  expect(open).toContain(">tested<");
  expect(open).toContain(">not tested<");
  expect(open).toContain(temporal.line);
  // Every generated version row has an empty note today, so the table has no Note column and no info button.
  expect(open).not.toContain(">Note<");
  expect(open).not.toContain("Note for");
  const docsOnly = chipForAttributes({ engines: "postgres" });
  expect(docsOnly?.docsOnly).toBe(true);
  expect(docsOnly?.line).toContain("docs only, no proof");
  expect(docsOnly?.label).toBe("15+");
});

test("pilot pages publish the chip line in markdown and in search", async () => {
  const generated = FEATURE_RULES["column.generated"];
  const exclusion = FEATURE_RULES["constraint.exclusion"];
  const temporal = FEATURE_RULES["temporal.keys"];
  if (generated === undefined || exclusion === undefined || temporal === undefined) {
    throw new Error("pilot rules missing");
  }
  const defaults = source.getPage(["schema", "defaults"]);
  const ranges = source.getPage(["schema", "range-types"]);
  if (defaults === undefined || ranges === undefined) throw new Error("pilot pages missing");
  const defaultsMd = await getPageSourceMarkdown(defaults);
  const rangesMd = await getPageSourceMarkdown(ranges);
  expect(defaultsMd).not.toContain(generated.line);
  expect(defaultsMd).not.toContain("[feature=");
  expect(rangesMd).not.toContain(exclusion.line);
  expect(rangesMd).toContain(temporal.line);
  expect(JSON.stringify(defaults.data.structuredData)).not.toContain(generated.line);
  expect(JSON.stringify(ranges.data.structuredData)).toContain(temporal.line);
});

const NOTED = {
  engine: "postgres",
  kind: "min",
  label: "16+",
  line: "PostgreSQL 16 and later, tested 18",
  docsOnly: false,
  tested: [18],
  min: 16,
  versions: [
    { version: 15, available: false, tested: false, note: "" },
    { version: 16, available: true, tested: false, note: "Needs the pg_stat_io view." },
    { version: 17, available: true, tested: false, note: "" },
    { version: 18, available: true, tested: true, note: "" },
  ],
} as const;

test("a version row with a note shows an info button, and the note opens inline under that row", () => {
  const closed = chipMarkup(NOTED, true);
  expect(closed).not.toContain(">Note<");
  expect(closed).toContain('aria-label="Note for PostgreSQL 16"');
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).not.toContain("Note for PostgreSQL 15");
  expect(closed).not.toContain("Note for PostgreSQL 17");
  expect(closed).not.toContain("Needs the pg_stat_io view.");
  const shown = renderToStaticMarkup(createElement(SupportChipView, { rule: NOTED, open: true, openNote: 16 }));
  expect(shown).toContain("Needs the pg_stat_io view.");
  expect(shown).toContain('aria-expanded="true"');
  // The note is a row of the same table, under its version, and never a second tooltip.
  expect(shown.match(/role="tooltip"/g)).toHaveLength(1);
  const row16 = shown.indexOf(">16<");
  const note = shown.indexOf("Needs the pg_stat_io view.");
  const row17 = shown.indexOf(">17<");
  expect(row16).toBeGreaterThan(-1);
  expect(note).toBeGreaterThan(row16);
  expect(note).toBeLessThan(row17);
  expect(shown).toContain('colSpan="3"');
});

test("the note button is a real button and keyboard reachable", () => {
  const markup = chipMarkup(NOTED, true);
  const button = /<button[^>]*aria-label="Note for PostgreSQL 16"[^>]*>/.exec(markup)?.[0] ?? "";
  expect(button).toContain('type="button"');
  expect(button).not.toContain("tabindex");
  expect(button).not.toContain("aria-hidden");
});
