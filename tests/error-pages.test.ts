/**
 * Per-code pages: bypass tokens, offline examples, and the database list.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { errorBody } from "../src/tooling/errors/body.js";
import { NEEDS_DATABASE, offlineExample, pageExample } from "../src/tooling/errors/examples.js";
import { proseProblems, renderErrorPage } from "../src/tooling/errors/page.js";
import { ERROR_DOCS } from "../src/tooling/errors/registry.js";
import { bypassTokensIn } from "../src/tooling/errors/shape.js";
import { errorsSchema, schemaProblems } from "../src/tooling/cli/schema.js";
import { repoRoot } from "../scripts/root.js";
import { renderErrorBodies } from "../scripts/error-bodies.js";
import { errorCodeRows } from "../site/lib/error-codes.js";
import { ERROR_FIXES } from "../site/lib/generated/error-fixes.js";

test("the 0.12 errors page names the removed and the new codes the registry has", () => {
  const page = readFileSync(join(repoRoot(), "site/content/docs/reference/errors.mdx"), "utf8");
  const line = page.split("\n").find((text) => text.startsWith("Changed in 0.12:")) ?? "";
  const [removed = "", added = ""] = line.split(" are removed,");
  const named = (text: string): string[] => text.match(/OKM\d{4}/g) ?? [];
  const registry = new Set(ERROR_DOCS.map((doc) => doc.code));
  expect(named(removed).length).toBeGreaterThan(0);
  expect(named(added).length).toBeGreaterThan(0);
  expect(named(removed).filter((code) => registry.has(code))).toEqual([]);
  expect(named(added).filter((code) => !registry.has(code))).toEqual([]);
  expect(line).not.toMatch(/\b(?:eight|nine|ten|eleven|twelve)\b/);
});

test("registry summary and fix name no bypass", () => {
  const hits: string[] = [];
  for (const doc of ERROR_DOCS) {
    for (const token of bypassTokensIn(doc.summary)) hits.push(`${doc.code} summary ${token}`);
    for (const token of bypassTokensIn(doc.fix)) hits.push(`${doc.code} fix ${token}`);
  }
  expect(hits).toEqual([]);
});

test("every code is an offline pair or needs a database", async () => {
  const database = [...NEEDS_DATABASE];
  const offline: string[] = [];
  const missing: string[] = [];
  for (const doc of ERROR_DOCS) {
    const buckets = [
      offlineExample(doc.code) !== undefined,
      (database as readonly string[]).includes(doc.code),
    ].filter(Boolean).length;
    if (buckets !== 1) missing.push(doc.code);
    if (offlineExample(doc.code) !== undefined) offline.push(doc.code);
  }
  expect(missing).toEqual([]);
  expect(database).toEqual([
    "OKM1520",
    "OKM1521",
    "OKM1522",
    "OKM1707",
    "OKM1708",
    "OKM1710",
    "OKM1711",
    "OKM1712",
    "OKM1713",
    "OKM1714",
    "OKM1801",
    "OKM1802",
    "OKM1803",
    "OKM1804",
    "OKM1806",
    "OKM1807",
    "OKM1808",
    "OKM1826",
    "OKM1811",
    "OKM1814",
    "OKM1821",
    "OKM1825",
    "OKM1547",
    "OKM1548",
    "OKM1549",
    "OKM1841",
    "OKM1842",
    "OKM1843",
    "OKM1844",
    "OKM1846",
    "OKM1847",
    "OKM1849",
    "OKM1851",
    "OKM1855",
    "OKM1856",
    "OKM1857",
    "OKM1858",
    "OKM1554",
    "OKM1555",
    "OKM1560",
    "OKM1901",
    "OKM1911",
    "OKM1913",
    "OKM1914",
    "OKM1915",
    "OKM1923",
    "OKM1926",
    "OKM2209",
    "OKM2210",
    "OKM1934",
    "OKM1935",
    "OKM1937",
    "OKM1943",
    "OKM1945",
    "OKM2131",
    "OKM1940",
    "OKM1951",
    "OKM1952",
    "OKM1954",
    "OKM1955",
    "OKM1956",
    "OKM1957",
    "OKM2212",
  ]);
  expect(offline.length + database.length).toBe(ERROR_DOCS.length);
  const failed: string[] = [];
  for (const code of offline) {
    const example = offlineExample(code);
    if (example === undefined) {
      failed.push(code);
      continue;
    }
    try {
      await example.check();
    } catch (error) {
      failed.push(error instanceof Error ? error.message : String(error));
    }
  }
  expect(failed).toEqual([]);
});

test("a database page uses the fixed sentence and prose stays unmarked", () => {
  for (const doc of ERROR_DOCS) {
    const example = pageExample(doc.code);
    const text = renderErrorPage(doc, example);
    expect(proseProblems(doc.code, text)).toEqual([]);
    expect(text.startsWith('---\nokmVersion: "0.10.0"\n')).toBe(true);
    expect(text).not.toContain("-next.");
    if ((NEEDS_DATABASE as readonly string[]).includes(doc.code)) {
      expect(text).toContain("Example: needs a database");
    }
  }
});

test("one error object per code matches the errors schema", () => {
  const schema = errorsSchema();
  for (const doc of ERROR_DOCS) {
    const body = errorBody(new OkmError(doc.code, doc.summary, { fix: { summary: doc.fix } }));
    expect(schemaProblems(schema, [body])).toEqual([]);
    expect(body.docs).toBe(`docs/errors/${doc.code}.md`);
    expect(bypassTokensIn(body.summary)).toEqual([]);
    expect(bypassTokensIn(body.fix)).toEqual([]);
  }
  const driver = errorBody(new OkmError("driver", "driver error", { kind: "driver" }));
  expect(Object.keys(driver)).toEqual([
    "code",
    "kind",
    "category",
    "summary",
    "fix",
    "retryable",
    "detail",
  ]);
  expect(driver.summary.includes("driver error")).toBe(false);
  expect(driver.detail?.text).toBe("driver error");
  expect(schemaProblems(schema, [driver])).toEqual([]);
  const snap = join(repoRoot(), "tests/fixtures/cli-error-bodies.snap.json");
  expect(renderErrorBodies()).toBe(readFileSync(snap, "utf8"));
});

test("the index and ERROR_FIXES name the kind an OkmError carries, and the three write-truth codes are not retried", () => {
  // The codes that pass another kind than their code maps to.
  const passed = new Map([
    ["OKM1522", "conflict"],
    ["OKM1825", "forbidden"],
    ["OKM1850", "forbidden"],
    ["OKM1851", "forbidden"],
    ["OKM1711", "forbidden"],
    ["OKM1712", "forbidden"],
    ["OKM1713", "forbidden"],
    ["OKM1714", "forbidden"],
  ]);
  for (const row of errorCodeRows()) {
    const thrown = new OkmError(row.code, row.summary);
    expect(row.kind, row.code).toBe(passed.get(row.code) ?? thrown.kind);
    expect(ERROR_FIXES.find((fix) => fix.code === row.code)?.kind, row.code).toBe(row.kind);
  }
  const kinds = Object.fromEntries(
    ["OKM1402", "OKM1403", "OKM1805", "OKM1849"].map((code) => {
      const error = new OkmError(code, code);
      return [code, [error.kind, error.retryable]];
    }),
  );
  expect(kinds).toEqual({
    OKM1402: ["outcome_unknown", false],
    OKM1403: ["outcome_unknown", false],
    OKM1805: ["unavailable", false],
    OKM1849: ["timeout", false],
  });
});
