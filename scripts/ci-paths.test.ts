/**
 * Path filters that decide which optional jobs a pull request runs.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  compositionRelevant,
  docsLoopRelevant,
  examplesRelevant,
  lifecycleRelevant,
  postgres18Relevant,
  postgresFullRunReason,
  postgresOutputs,
  packContractRelevant,
  siteTestsRelevant,
} from "./ci-paths.js";
import { POSTGRES_SHARDS } from "./ci-postgres-shards.js";
import { suitesFor } from "./perf-suites.js";
import { repoRoot } from "./root.js";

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
  expect(docsLoopRelevant(["site/content/docs/queries/transactions.mdx"], [])).toBe(true);
  expect(docsLoopRelevant(["site/content/docs/start/cheat-sheet.mdx", "docs/github.md"], [])).toBe(
    true,
  );
});

test("the loop, what it imports, and the CLI and packages it runs start the docs loop", () => {
  expect(docsLoopRelevant(["tests/docs-examples-pg.test.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["tests/closed-loop.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["site/lib/handbook-fences.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["scripts/docs-loop-cache.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["packages/harness/src/postgres.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["src/tooling/cli.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["src/tooling/describe/render.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["src/contracts/error.ts"], [])).toBe(true);
  expect(docsLoopRelevant(["package.json"], [])).toBe(true);
  expect(docsLoopRelevant(["bun.lock"], [])).toBe(true);
});

test("a path the loop does not read leaves the docs loop off", () => {
  expect(docsLoopRelevant(["docs/github.md"], [])).toBe(false);
  expect(docsLoopRelevant(["docs/decisions/notes.md"], [])).toBe(false);
  expect(docsLoopRelevant(["site/lib/hero-derived.json"], [])).toBe(false);
  expect(docsLoopRelevant(["site/content/blog/post.mdx"], [])).toBe(false);
  expect(docsLoopRelevant(["examples/express/src/server.ts"], [])).toBe(false);
  expect(docsLoopRelevant(["tests/lifecycle/lifecycle-pg.test.ts"], [])).toBe(false);
  expect(docsLoopRelevant(["scripts/ci-paths.ts"], [])).toBe(false);
  expect(docsLoopRelevant([".github/workflows/ci.yml"], [])).toBe(false);
  expect(docsLoopRelevant(["srcs/other.ts", "packages/harnessed/x.ts"], [])).toBe(false);
  expect(docsLoopRelevant([], [])).toBe(false);
});

test("a selection that holds the docs loop does not run it twice", () => {
  const suite = ["tests/docs-examples-pg.test.ts"];
  expect(docsLoopRelevant(["src/dialects/pg/ddl.ts"], suite)).toBe(false);
  expect(docsLoopRelevant(["site/content/docs/queries/transactions.mdx"], suite)).toBe(false);
  expect(docsLoopRelevant(["src/dialects/pg/ddl.ts"], ["tests/a-pg.test.ts"])).toBe(true);
});

test("what the import graph cannot see runs the whole Postgres suite", () => {
  for (const path of [
    "packages/harness/src/postgres.ts",
    "packages/harness/docker/compose.yml",
    "packages/harness/package.json",
    "tests/fixtures/api-surface.json",
    "tests/helpers/tls-lab.ts",
    "package.json",
    "bun.lock",
    ".bun-version",
    "bunfig.toml",
    "tsconfig.json",
    "tsconfig.build.json",
    "packages/reference-app/tsconfig.json",
    ".github/workflows/postgres-suite.yml",
    ".github/actions/postgres-up/action.yml",
    "scripts/postgres-suite.ts",
    "scripts/ci-postgres-select.ts",
  ]) {
    expect(postgresFullRunReason(path), path).toBeDefined();
  }
  for (const path of [
    "src/runtime/client.ts",
    "tests/named-collision-pg.test.ts",
    "tests/fixtures/ci-timings/postgres.json",
    "site/package.json",
    "scripts/size.ts",
    "docs/github.md",
  ]) {
    expect(postgresFullRunReason(path), path).toBeUndefined();
  }
});

test("the suite job gets the selection, only the shards it needs, and none for nothing", () => {
  const root = repoRoot();
  const none = postgresOutputs(root, ["LICENSE"], { files: [], total: 3, full: undefined });
  expect(none).toEqual({ postgres: false, files: "", shards: [], drivers: false });

  const one = postgresOutputs(root, ["tests/a-pg.test.ts"], {
    files: ["tests/a-pg.test.ts"],
    total: 3,
    full: undefined,
  });
  expect(one).toEqual({
    postgres: true,
    files: '["tests/a-pg.test.ts"]',
    shards: ["s1"],
    drivers: false,
  });
  const pooler = { files: ["tests/pooler-proof-pg.test.ts"], total: 3, full: undefined };
  expect(postgresOutputs(root, ["tests/pooler-proof-pg.test.ts"], pooler).drivers).toBe(true);
  const runtime = { files: ["tests/a-pg.test.ts"], total: 3, full: undefined };
  expect(postgresOutputs(root, ["src/runtime/client.ts"], runtime).drivers).toBe(true);

  const full = postgresOutputs(root, ["bun.lock"], {
    files: ["tests/a-pg.test.ts"],
    total: 1,
    full: "bun.lock changed",
  });
  expect(full).toEqual({
    postgres: true,
    files: "",
    shards: [...POSTGRES_SHARDS],
    drivers: true,
  });
});

test("the push to main runs the whole Postgres 18 suite, outside the gate", () => {
  const yaml = readFileSync(join(repoRoot(), ".github/workflows/postgres-main.yml"), "utf8");
  const parsed = Bun.YAML.parse(yaml) as {
    on: Record<string, unknown>;
    jobs: { suite: { uses: string; with: Record<string, string> } };
  };
  expect(parsed.on).toEqual({ push: { branches: ["main"] } });
  expect(parsed.jobs.suite.uses).toBe("./.github/workflows/postgres-suite.yml");
  expect(parsed.jobs.suite.with).toEqual({ versions: '["18"]' });
});

test("a hot path of PERF.md selects its bench suites and nothing else does", () => {
  expect(suitesFor(["src/dialects/pg/keys.ts"])).toEqual(["uuid-codec"]);
  expect(suitesFor(["src/runtime/client.ts", "docs/github.md"])).toEqual(["derive"]);
  // The suites are chosen by path, so a change to docs, scripts, or tests alone runs none.
  expect(suitesFor(["PERF.md", "scripts/ci-paths.ts", "tests/package.entry-cost.test.ts"])).toEqual(
    [],
  );
});
