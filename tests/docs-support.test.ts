/**
 * Generated support data matches the registry, the quoted sentences, and the
 * frontmatter lint.
 */

import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { POSTGRES_VERSIONS } from "../packages/harness/src/version.js";
import { POSTGRES_FLOOR } from "../src/dialects/pg/floor.js";
import { POSTGRES_FEATURES } from "../src/tooling/capabilities/postgres.js";
import {
  frontmatterFieldProblems,
  sinceWithinNextMinor,
  handbookProblems,
  isOneSentence,
  unmappedFeatureProblems,
  unmappedFeatures,
} from "../scripts/docs-frontmatter.js";
import {
  EXPORT_INDEX_BEGIN,
  EXPORT_INDEX_END,
  cliDocumentationProblems,
  exportGaps,
  exportRecords,
  referenceProblems,
  summaryCitationProblems,
  spellingSeen,
  withoutExportIndex,
} from "../scripts/docs-reference.js";
import { checkReadmeSupport } from "../scripts/readme-check.js";
import {
  DRIVERS,
  RUNTIMES,
  docsConstants,
  docsOnlyRule,
  docsSupportProblems,
  engineRule,
  engines,
  featureRules,
  manifestProblems,
  readmeConstantsBlock,
  readmeDriverTable,
  readmeRuntimeTable,
  readmeSupportTable,
  TESTED_MATRIX_MAJORS,
} from "../scripts/docs-support.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();

test("the generated modules equal the registry", () => {
  expect(docsSupportProblems(root)).toEqual([]);
  expect(Object.keys(featureRules())).toEqual(Object.keys(POSTGRES_FEATURES));
  const constants = docsConstants(root);
  const temporal = POSTGRES_FEATURES["temporal.keys"];
  const newest = constants.testedMajors[constants.testedMajors.length - 1];
  if (temporal?.since === undefined || newest === undefined) {
    throw new Error("temporal.keys is missing");
  }
  expect(constants.postgresFloor).toBe(POSTGRES_FLOOR);
  expect(constants.testedMajors.map(String).join(",")).toBe([...POSTGRES_VERSIONS].join(","));
  expect(featureRules()["temporal.keys"]?.label).toBe(`${temporal.since}+`);
  expect(featureRules()["temporal.keys"]?.line).toBe(
    `PostgreSQL ${temporal.since}+, tested ${String(POSTGRES_FLOOR)} to ${String(newest)}, native since ${temporal.since}`,
  );
  expect(featureRules()["column.generated"]?.kind).toBe("any");
  expect(featureRules()["constraint.exclusion"]?.label).toBe("any");
  expect(constants.featureCount).toBe(Object.keys(POSTGRES_FEATURES).length);
});

test("a since and a max are a range, and a refusal is none", () => {
  const engine = engines().postgres;
  if (engine === undefined) throw new Error("postgres missing");
  const range = engineRule(engine, {
    support: "native",
    since: "16",
    max: "18",
  });
  expect(range.kind).toBe("range");
  expect(range.label).toBe("16–18");
  expect(range.versions.length).toBeGreaterThan(0);
  for (const row of range.versions) {
    expect(row.available, String(row.version)).toBe(row.version >= 16 && row.version <= 18);
  }
  const refused = engineRule(engine, { support: "refused" });
  expect(refused.kind).toBe("none");
  expect(refused.line).toBe("PostgreSQL none");
  const emulated = engineRule(engine, { support: "emulated" });
  expect(emulated.kind).toBe("bundled");
  expect(emulated.label).toBe("bundled");
  const docsOnly = docsOnlyRule(engine);
  const newest = docsConstants(root).testedMajors.at(-1);
  if (newest === undefined) throw new Error("tested majors are empty");
  expect(docsOnly.docsOnly).toBe(true);
  expect(docsOnly.line).toBe(
    `PostgreSQL ${String(POSTGRES_FLOOR)}+, tested ${String(POSTGRES_FLOOR)} to ${String(newest)}, docs only, no proof`,
  );
  expect(TESTED_MATRIX_MAJORS).toEqual([15, 16, 17, 18, 19]);
  expect(readmeSupportTable()).not.toContain("full matrix");
});

test("the README blocks match the generator", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  expect(checkReadmeSupport(readme)).toEqual([]);
  expect(readme).toContain(readmeConstantsBlock());
  expect(readme).toContain(readmeSupportTable());
});

function manifest(): Record<string, Record<string, string>> {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >;
}

test("the runtime table lists PostgreSQL, every runtime, and Deno as not supported", () => {
  const table = readmeRuntimeTable();
  const rows = table.split("\n");
  expect(rows[0]).toContain("Engine or runtime");
  expect(rows[2]).toMatch(/^\| PostgreSQL\s+\| 15\+\s+\| 15 to 19\s+\|$/);
  for (const row of RUNTIMES) expect(table, row.name).toContain(row.name);
  const deno = rows.find((row) => row.startsWith("| Deno"));
  expect(deno).toContain("[not supported](https://okm.omqkhafi.dev/docs/start/why-okmodel)");
  expect(deno).toContain("not run");
  expect(new Set(rows.map((row) => row.length)).size).toBe(1);
});

test("the driver table lists the five drivers by import path", () => {
  const table = readmeDriverTable();
  expect(DRIVERS.map((row) => row.import)).toEqual([
    "okmodel/pg/postgresjs",
    "okmodel/pg/pg",
    "okmodel/pg/bun",
    "okmodel/pg/pglite",
    "okmodel/pg/neon",
  ]);
  for (const row of DRIVERS) expect(table, row.name).toContain(`\`${row.import}\``);
  expect(readmeSupportTable()).toBe(`${readmeRuntimeTable()}\n\n${table}`);
  expect(new Set(table.split("\n").map((row) => row.length)).size).toBe(1);
});

test("a minimum that differs from engines or a peer range fails the check", () => {
  expect(manifestProblems(manifest())).toEqual([]);
  const bun = manifest();
  bun.engines = { ...bun.engines, bun: ">=1.5.0" };
  expect(manifestProblems(bun)).toEqual([
    "docs-support: Bun minimum 1.4.4+ is not the package.json floor 1.5.0+",
    "docs-support: Bun.sql minimum Bun 1.4.4+ is not the package.json floor 1.5.0+",
  ]);
  const node = manifest();
  node.engines = { ...node.engines, node: ">=24.0" };
  expect(manifestProblems(node)).toEqual([
    "docs-support: Node.js minimum 22.18+ is not the package.json floor 24.0+",
  ]);
  const peer = manifest();
  peer.peerDependencies = { ...peer.peerDependencies, pg: "^8.17.0" };
  expect(manifestProblems(peer)).toEqual([
    "docs-support: node-postgres minimum 8.16.0 is not the package.json floor 8.17.0",
  ]);
  expect(manifestProblems({ engines: {}, peerDependencies: {} })).toContain(
    "docs-support: postgres.js has no floor in package.json",
  );
});

test("the README names the engines in the owner's order and the old paragraph is gone", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const planned = readme.slice(readme.indexOf("Planned, engines first"));
  const order = ["MySQL", "MariaDB", "SQLite"].map((name) => planned.indexOf(`- [ ] ${name}`));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(readme).not.toContain("are the oldest versions of those runtimes");
  expect(readme).not.toContain("refuses an older Bun with OKM1947");
  expect(readme).toContain("Only PostgreSQL ships today.");
});

test("every handbook page is in the contract and every registry key is mapped", () => {
  expect(unmappedFeatures(root)).toEqual([]);
  expect(handbookProblems(root)).toEqual([]);
  expect(referenceProblems(root)).toEqual([]);
});

test("a seeded unmapped key, a page without since, and a fake export fail by name", () => {
  expect(unmappedFeatureProblems(["no.such.feature"])).toEqual([
    "docs-frontmatter: unmapped feature no.such.feature",
  ]);
  const keys = new Set(Object.keys(POSTGRES_FEATURES));
  const missingSince = frontmatterFieldProblems(
    {
      title: "Bookings",
      summary: "Two bookings of one resource cannot overlap.",
      status: "stable",
    },
    "guides/bookings.mdx",
    keys,
  );
  expect(missingSince).toContain("guides/bookings.mdx: since must be an okmodel version");
  expect(exportGaps([{ subpath: "okmodel/pg", name: "NotARealExport", kind: "stable" }])).toEqual([
    "docs-reference: okmodel/pg does not document NotARealExport",
  ]);
});

test("a public summary does not cite a decision or a spec section", () => {
  const cited = summaryCitationProblems([
    {
      subpath: "okmodel",
      name: "CATALOG_CODES",
      kind: "stable",
      summary: "Catalog failures that have a code in spec section 21 or D128.",
    },
  ]);
  expect(cited).toEqual([
    "docs-reference: okmodel CATALOG_CODES summary cites an internal reference",
  ]);
  const records = exportRecords(root);
  const live = records.find((item) => item.name === "CATALOG_CODES");
  expect(live?.summary).toBe("Catalog failures that have a stable OKM code.");
  expect(summaryCitationProblems(records)).toEqual([]);
});

test("a real TSDoc summary is required when no handwritten page names the export", () => {
  const file = join(root, "src/contracts/error.ts");
  const original = readFileSync(file, "utf8");
  const stripped = original.replace("/** A catalog error code. */\n", "");
  expect(stripped).not.toBe(original);
  writeFileSync(file, stripped);
  try {
    expect(exportGaps(exportRecords(root))).toContain(
      "docs-reference: okmodel does not document CatalogCode",
    );
  } finally {
    writeFileSync(file, original);
  }
  expect(exportGaps(exportRecords(root))).not.toContain(
    "docs-reference: okmodel does not document CatalogCode",
  );
});

test("a name that lives only in the generated index does not document the export", () => {
  const records = exportRecords(root);
  const target = records.find(
    (item) => item.subpath === "okmodel/pg" && item.name === "ReferenceOptions",
  );
  expect(target?.summary).toBe(
    "Actions, match, deferrable, and the comment accepted by a column `references` call.",
  );
  expect(target?.page).toBeUndefined();
  const page = readFileSync(join(root, "site/content/docs/reference/package-exports.mdx"), "utf8");
  const start = page.indexOf(EXPORT_INDEX_BEGIN);
  const end = page.indexOf(EXPORT_INDEX_END);
  expect(page.slice(start, end)).toContain("ReferenceOptions");
  expect(withoutExportIndex(page)).not.toMatch(/\bReferenceOptions\b/);
  const dropped = records.map((item) =>
    item.subpath === "okmodel/pg" && item.name === "ReferenceOptions"
      ? { subpath: item.subpath, name: item.name, kind: item.kind }
      : item,
  );
  expect(exportGaps(dropped)).toEqual([
    "docs-reference: okmodel/pg does not document ReferenceOptions",
  ]);
});

test("a short flag inside a longer token does not document the flag", () => {
  expect(spellingSeen("--verbose", "-v")).toBe(false);
  expect(spellingSeen("-check", "-c")).toBe(false);
  expect(spellingSeen("pass `-v` for the stack", "-v")).toBe(true);
  expect(cliDocumentationProblems("global -check")).toContain(
    "docs-reference: CLI pages do not document global --config",
  );
});

test("a broken summary or an unknown key fails", () => {
  const keys = new Set(Object.keys(POSTGRES_FEATURES));
  expect(
    isOneSentence("A missing value is filled from nullable through a generated expression."),
  ).toBe(true);
  expect(isOneSentence("Two sentences. Here.")).toBe(false);
  const valid = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "A missing value is filled from nullable through a generated expression.",
      since: "0.10",
      status: "stable",
    },
    "schema/defaults.mdx",
    keys,
  );
  expect(valid).toEqual([]);
  const broken = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "Not one sentence. Really.",
      since: "soon",
      status: "nope",
    },
    "new.mdx",
    keys,
  );
  expect(broken.length).toBeGreaterThan(0);
  const unknown = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "A missing value is filled from nullable through a generated expression.",
      since: "0.10",
      status: "stable",
      feature: "no.such",
    },
    "new.mdx",
    keys,
  );
  expect(unknown).toContain("new.mdx: feature no.such is not a registry key");
  const nextMinor = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "A missing value is filled from nullable through a generated expression.",
      since: "0.11",
      status: "stable",
    },
    "schema/defaults.mdx",
    keys,
    "0.10.6",
  );
  expect(nextMinor).toEqual([]);
  expect(sinceWithinNextMinor("0.11", "0.10.6")).toBe(true);
  expect(sinceWithinNextMinor("0.10.6", "0.10.6")).toBe(true);
  expect(sinceWithinNextMinor("0.12", "0.10.6")).toBe(false);
  const malformed = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "A missing value is filled from nullable through a generated expression.",
      since: "soon",
      status: "stable",
    },
    "schema/defaults.mdx",
    keys,
    "0.10.6",
  );
  expect(malformed).toContain("schema/defaults.mdx: since must be an okmodel version");
  const ahead = frontmatterFieldProblems(
    {
      title: "Defaults",
      summary: "A missing value is filled from nullable through a generated expression.",
      since: "0.12",
      status: "stable",
    },
    "schema/defaults.mdx",
    keys,
    "0.10.6",
  );
  expect(ahead).toContain("schema/defaults.mdx: since must be this minor or the next one");
});

test("pilot registry keys stay mapped", () => {
  const unmapped = unmappedFeatures(root);
  for (const key of [
    "column.generated",
    "constraint.exclusion",
    "temporal.keys",
    "migrate.fleet",
    "migrate.fleet.canary",
    "migrate.fleet.ensureHead",
    "watch.wake",
    "watch.liveRead",
    "watch.signal",
    "watch.until",
    "watch.feed",
  ]) {
    expect(unmapped, key).not.toContain(key);
  }
});
