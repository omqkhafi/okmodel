/**
 * Path filters that decide which optional jobs a pull request runs.
 */

import { expect, test } from "bun:test";

import {
  ciPlan,
  compositionRelevant,
  docsLoopRelevant,
  floorsRelevant,
  examplesRelevant,
  lifecycleRelevant,
  postgres18Relevant,
  packContractRelevant,
  siteTestsRelevant,
} from "./ci-paths.js";
import { suitesFor } from "./perf-suites.js";

test("dialects, adapters, migrate, and runtime paths run Postgres 18", () => {
  expect(postgres18Relevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(postgres18Relevant(["src/runtime/client.ts", "docs/github.md"])).toBe(true);
  expect(postgres18Relevant(["src/tooling/migrate/apply.ts"])).toBe(true);
  expect(postgres18Relevant(["src/adapters/pg/bunsql.ts"])).toBe(true);
  expect(postgres18Relevant(["docs/github.md"])).toBe(false);
  expect(postgres18Relevant([])).toBe(false);
});

test("tooling and dialects run the site tests", () => {
  expect(siteTestsRelevant(["src/tooling/migrate/commands.ts"])).toBe(true);
  expect(siteTestsRelevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(siteTestsRelevant(["src/tooling/cli.ts", "docs/github.md"])).toBe(true);
  expect(siteTestsRelevant(["src/runtime/client.ts"])).toBe(false);
  expect(siteTestsRelevant(["src/adapters/pg/postgresjs.ts"])).toBe(false);
  expect(siteTestsRelevant(["site/lib/hero-derived.json"])).toBe(false);
  expect(siteTestsRelevant(["docs/errors/OKM1510.md"])).toBe(false);
  expect(siteTestsRelevant([])).toBe(false);
});

test("examples, runtime, dialects, and Frameworks pages run the examples job", () => {
  expect(examplesRelevant(["examples/express/src/server.ts"])).toBe(true);
  expect(examplesRelevant(["src/runtime/client.ts"])).toBe(true);
  expect(examplesRelevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(examplesRelevant(["site/content/docs/frameworks/nextjs.mdx"])).toBe(true);
  expect(examplesRelevant(["scripts/examples-test.ts"])).toBe(true);
  expect(examplesRelevant(["site/content/docs/start/installation.mdx"])).toBe(false);
  expect(examplesRelevant(["docs/github.md"])).toBe(false);
  expect(examplesRelevant([])).toBe(false);
});

test("packed paths, src, scripts, and package.json run the pack contract", () => {
  expect(packContractRelevant(["src/runtime/client.ts"])).toBe(true);
  expect(packContractRelevant(["scripts/pack-contract.ts"])).toBe(true);
  expect(packContractRelevant(["package.json"])).toBe(true);
  expect(packContractRelevant(["packages/harness/src/driver-run.ts"])).toBe(true);
  expect(packContractRelevant(["tests/driver-runner.test.ts"])).toBe(false);
  expect(packContractRelevant(["src/dialects/pg/ddl.ts", "docs/github.md"])).toBe(true);
  expect(packContractRelevant(["docs/errors/OKM9999.md"])).toBe(true);
  expect(packContractRelevant(["docs/github.md"])).toBe(true);
  expect(packContractRelevant(["schemas/config.json"])).toBe(true);
  expect(packContractRelevant(["skills/okm/SKILL.md"])).toBe(true);
  expect(packContractRelevant(["README.md"])).toBe(true);
  expect(packContractRelevant(["LICENSE"])).toBe(true);
  expect(packContractRelevant(["LICENSE.md"])).toBe(true);
  expect(packContractRelevant(["readme.md"])).toBe(true);
  expect(packContractRelevant(["CHANGELOG.md"])).toBe(true);
  expect(packContractRelevant(["site/README.md"])).toBe(false);
  expect(packContractRelevant(["site/package.json"])).toBe(false);
  expect(packContractRelevant(["tests/fixtures/pack-contract.snap.json"])).toBe(false);
  expect(packContractRelevant([])).toBe(false);
});

test("dialects, runtime, and tests/composition run the composition cases", () => {
  expect(compositionRelevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(compositionRelevant(["src/runtime/client.ts"])).toBe(true);
  expect(compositionRelevant(["tests/composition/composition-pg.test.ts"])).toBe(true);
  expect(compositionRelevant(["src/tooling/migrate/apply.ts"])).toBe(false);
  expect(compositionRelevant(["docs/github.md"])).toBe(false);
  expect(compositionRelevant([])).toBe(false);
});

test("dialects, migrate, and tests/lifecycle run the lifecycle property", () => {
  expect(lifecycleRelevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(lifecycleRelevant(["src/tooling/migrate/apply.ts"])).toBe(true);
  expect(lifecycleRelevant(["tests/lifecycle/lifecycle-pg.test.ts"])).toBe(true);
  expect(lifecycleRelevant(["src/runtime/client.ts"])).toBe(false);
  expect(lifecycleRelevant(["docs/github.md"])).toBe(false);
  expect(lifecycleRelevant([])).toBe(false);
});

test("a handbook page starts the docs loop", () => {
  expect(docsLoopRelevant(["site/content/docs/queries/transactions.mdx"])).toBe(true);
  expect(docsLoopRelevant(["site/content/docs/start/cheat-sheet.mdx", "docs/github.md"])).toBe(
    true,
  );
});

test("the loop, what it imports, and the CLI and packages it runs start the docs loop", () => {
  expect(docsLoopRelevant(["tests/docs-examples-pg.test.ts"])).toBe(true);
  expect(docsLoopRelevant(["tests/closed-loop.ts"])).toBe(true);
  expect(docsLoopRelevant(["site/lib/handbook-fences.ts"])).toBe(true);
  expect(docsLoopRelevant(["scripts/docs-loop-cache.ts"])).toBe(true);
  expect(docsLoopRelevant(["packages/harness/src/postgres.ts"])).toBe(true);
  expect(docsLoopRelevant(["src/tooling/cli.ts"])).toBe(true);
  expect(docsLoopRelevant(["src/tooling/describe/render.ts"])).toBe(true);
  expect(docsLoopRelevant(["src/contracts/error.ts"])).toBe(true);
  expect(docsLoopRelevant(["package.json"])).toBe(true);
  expect(docsLoopRelevant(["bun.lock"])).toBe(true);
});

test("a path the loop does not read leaves the docs loop off", () => {
  expect(docsLoopRelevant(["docs/github.md"])).toBe(false);
  expect(docsLoopRelevant(["docs/decisions/notes.md"])).toBe(false);
  expect(docsLoopRelevant(["site/lib/hero-derived.json"])).toBe(false);
  expect(docsLoopRelevant(["site/content/blog/post.mdx"])).toBe(false);
  expect(docsLoopRelevant(["examples/express/src/server.ts"])).toBe(false);
  expect(docsLoopRelevant(["tests/lifecycle/lifecycle-pg.test.ts"])).toBe(false);
  expect(docsLoopRelevant(["scripts/ci-paths.ts"])).toBe(false);
  expect(docsLoopRelevant([".github/workflows/ci.yml"])).toBe(false);
  expect(docsLoopRelevant(["srcs/other.ts", "packages/harnessed/x.ts"])).toBe(false);
  expect(docsLoopRelevant([])).toBe(false);
});

test("a diff that runs the Postgres 18 suite does not run the docs loop twice", () => {
  expect(docsLoopRelevant(["src/dialects/pg/ddl.ts"])).toBe(false);
  expect(docsLoopRelevant(["src/adapters/pg/bunsql.ts"])).toBe(false);
  expect(
    docsLoopRelevant(["src/runtime/client.ts", "site/content/docs/queries/transactions.mdx"]),
  ).toBe(false);
  expect(docsLoopRelevant(["src/tooling/migrate/apply.ts", "tests/closed-loop.ts"])).toBe(false);
  expect(postgres18Relevant(["src/tooling/migrate/apply.ts", "tests/closed-loop.ts"])).toBe(true);
});

test("a hot path of PERF.md selects its bench suites and nothing else does", () => {
  expect(suitesFor(["src/dialects/pg/keys.ts"])).toEqual(["uuid-codec"]);
  expect(suitesFor(["src/runtime/client.ts", "docs/github.md"])).toEqual(["derive"]);
  // The suites are chosen by path, so a change to docs, scripts, or tests alone runs none.
  expect(suitesFor(["PERF.md", "scripts/ci-paths.ts", "tests/package.entry-cost.test.ts"])).toEqual(
    [],
  );
});

test("the driver floors run only for what a driver depends on", () => {
  for (const path of [
    "src/adapters/pg/bunsql.ts",
    "packages/harness/src/postgres.ts",
    "package.json",
    "bun.lock",
    "scripts/ci-driver-floor.ts",
    ".github/workflows/postgres-suite.yml",
  ]) {
    expect(floorsRelevant([path]), path).toBe(true);
  }
  expect(floorsRelevant(["src/runtime/client.ts", "src/dialects/pg/ddl.ts"])).toBe(false);
  expect(floorsRelevant(["site/content/docs/schema/views.mdx"])).toBe(false);
});

test("the docs loop is limited to the changed pages only when nothing else can move it", () => {
  const page = "site/content/docs/schema/views.mdx";
  expect(ciPlan([page, "docs/github.md"]).docspages).toBe("schema/views.mdx");
  expect(ciPlan([page, "src/runtime/client.ts"]).docspages).toBe("");
});

test("a change to what defines the suite runs the suite", () => {
  for (const path of [
    ".github/workflows/postgres-suite.yml",
    "scripts/postgres-suite.ts",
    "scripts/postgres-exclusions.ts",
    "scripts/postgres-serial-lane.ts",
    "scripts/ci-postgres-shards.ts",
  ]) {
    expect(postgres18Relevant([path]), path).toBe(true);
    expect(docsLoopRelevant([path, "site/content/docs/schema/views.mdx"]), path).toBe(false);
  }
});
