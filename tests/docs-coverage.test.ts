/**
 * The handbook coverage table is generated from `POSTGRES_FEATURES`.
 *
 * The negative proofs edit the real page in memory: a stale cell, a removed row, and a feature that
 * the registry gained since the table was written.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  COVERAGE_PAGE,
  coveragePlaces,
  coverageProblems,
  proofTitles,
  renderCoverageBody,
  withCoverage,
} from "../scripts/docs-capabilities.js";
import { repoRoot } from "../scripts/root.js";
import { POSTGRES_FEATURES } from "../src/tooling/capabilities/index.js";

const root = repoRoot();
const page = readFileSync(join(root, COVERAGE_PAGE), "utf8");
const titles = proofTitles(root);

test("the committed coverage page matches the registry", () => {
  expect(coverageProblems(root, titles)).toEqual([]);
});

test("every registry key has a row and a handbook section", () => {
  const body = renderCoverageBody(root, POSTGRES_FEATURES, titles);
  const places = coveragePlaces(root);
  for (const key of Object.keys(POSTGRES_FEATURES)) {
    expect(body).toContain(`| \`${key}\` |`);
    expect(places.has(key), key).toBe(true);
  }
});

test("a native row names the PostgreSQL major it needs", () => {
  const body = renderCoverageBody(root, POSTGRES_FEATURES, titles);
  expect(body).toContain("| `type.uuidv7` | native | 18 |");
  expect(body).toContain("| `schema.core` | native | — |");
});

test("(a) a stale cell in the real page is a problem", () => {
  const stale = page.replace("| `type.uuidv7` | native | 18 |", "| `type.uuidv7` | native | 17 |");
  expect(stale).not.toBe(page);
  expect(stale).not.toBe(withCoverage(stale, renderCoverageBody(root, POSTGRES_FEATURES, titles)));
});

test("(b) a registry that gained a feature changes the table", () => {
  const registry = {
    ...POSTGRES_FEATURES,
    "schema.newFeature": { support: "native", proof: "proof:schema.newFeature" },
  } as const;
  const body = renderCoverageBody(root, registry, titles);
  expect(body).toContain("| `schema.newFeature` | unverified | — | — |");
  expect(page).not.toContain("schema.newFeature");
});

test("(c) a proof that is not a passing title reads unverified, never native", () => {
  const registry = { "schema.core": { support: "native", proof: "no such test title" } } as const;
  const body = renderCoverageBody(root, registry, titles);
  expect(body).toContain("| `schema.core` | unverified |");
  expect(body).not.toContain("| `schema.core` | native |");
});
