/**
 * Path filters that decide which optional jobs a pull request runs.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ciPlan,
  docsCodeRelevant,
  docsLoopPages,
  floorDrivers,
  examplesRelevant,
  packRelevant,
  siteTestsRelevant,
  DOCS_CODE_INPUTS,
  DOGFOOD_PATHS,
  EVERYTHING,
  FULL_LABEL,
  LIFECYCLE_FILES,
  POOLER_FILES,
  RULED,
  STARTS_NOTHING,
  listed,
  planReport,
  type CiPlan,
  type PgJob,
  type TestJob,
} from "./ci-paths.js";
import { lockedVersion } from "./ci-manifest.js";
import { importClosure } from "./docs-loop-cache.js";
import { repoRoot } from "./root.js";
import { suitesFor } from "./perf-suites.js";
import { SITE_READS, siteReadProblems } from "./site-reads.js";

test("the site and every root file the site tests read run the site tests", () => {
  for (const path of [
    "site/lib/hero-derived.json",
    "README.md",
    "changelog.md",
    "docs/errors/OKM1510.md",
    "docs/decisions/notes.md",
    "schemas/cli-1/error.json",
    "skills/okmodel/SKILL.md",
    "src/runtime/client.ts",
    "src/adapters/pg/postgresjs.ts",
    "scripts/docs-reference.ts",
  ]) {
    expect(siteTestsRelevant([path]), path).toBe(true);
  }
  expect(siteTestsRelevant(["scripts/ci-paths.ts", "tests/checks.test.ts", "LICENSE"])).toBe(false);
  expect(siteTestsRelevant([])).toBe(false);
});

test("docs code runs for what its type check reads", () => {
  expect(docsCodeRelevant(["src/runtime/client.ts"])).toBe(true);
  expect(docsCodeRelevant(["site/content/docs/schema/views.mdx"])).toBe(true);
  for (const path of ["changelog.md", "README.md", "docs/github.md", "site/lib/hero.ts"]) {
    expect(docsCodeRelevant([path]), path).toBe(false);
  }
  const root = repoRoot();
  for (const file of importClosure(root, ["site/scripts/docs-code.site-test.ts"])) {
    const path = file.slice(root.length + 1);
    expect(listed(DOCS_CODE_INPUTS, path), path).toBe(true);
  }
});

test("the site read list fails on a read it does not have, and on one nothing makes", () => {
  const all = SITE_READS.map((entry) => entry.replace(/\/$/, ""));
  expect(siteReadProblems(all, true)).toEqual([]);
  expect(siteReadProblems([...all, "tests/fixtures/new.json"], true)).toEqual([
    "tests/fixtures/new.json: read by the site tests and not in SITE_READS (scripts/site-reads.ts)",
  ]);
  expect(siteReadProblems(all.slice(1), true)).toEqual([
    "README.md: in SITE_READS (scripts/site-reads.ts) and no site test reads it",
  ]);
  expect(siteReadProblems(all.slice(1), false)).toEqual([]);
  // The run checks the list only when `bun run test` preloads the recorder, and first.
  expect(read("site/package.json")).toContain(
    "bun test --preload ./lib/site-reads-preload.ts --preload",
  );
  // Every entry is a path the plan reads, so none of them starts nothing.
  for (const entry of SITE_READS) expect(listed(STARTS_NOTHING, entry), entry).toBe(false);
});

test("examples, runtime, dialects, and Frameworks pages run the examples job", () => {
  expect(examplesRelevant(["examples/express/src/server.ts"])).toBe(true);
  expect(examplesRelevant(["src/runtime/client.ts"])).toBe(true);
  // A change to DDL moves no example: the planner's own tests hold it.
  expect(examplesRelevant(["src/dialects/pg/ddl.ts"])).toBe(false);
  expect(examplesRelevant(["site/content/docs/frameworks/nextjs.mdx"])).toBe(true);
  expect(examplesRelevant(["scripts/examples-test.ts"])).toBe(true);
  expect(examplesRelevant(["site/content/docs/start/installation.mdx"])).toBe(false);
  expect(examplesRelevant(["docs/github.md"])).toBe(false);
  expect(examplesRelevant([])).toBe(false);
});

test("the build, the bin, and what okm driver test loads run the packed tarball", () => {
  for (const path of [
    "scripts/write-bin-wrappers.ts",
    "scripts/packed-check.ts",
    "tsconfig.build.json",
    "packages/harness/src/driver-run.ts",
    "src/tooling/cli.ts",
  ]) {
    expect(packRelevant([path]), path).toBe(true);
  }
  expect(packRelevant(["src/runtime/client.ts", "docs/github.md", "README.md"])).toBe(false);
});

test("the docs loop takes the changed pages, and every page when the loop itself changed", () => {
  const root = repoRoot();
  const page = "site/content/docs/schema/views.mdx";
  expect(docsLoopPages(root, [page, "docs/github.md"])).toEqual(["schema/views.mdx"]);
  expect(docsLoopPages(root, ["docs/github.md", "src/runtime/client.ts"])).toEqual([]);
  for (const path of [
    "tests/docs-examples-pg.test.ts",
    "tests/closed-loop.ts",
    "site/lib/handbook-fences.ts",
    "scripts/docs-loop-cache.ts",
  ]) {
    expect(docsLoopPages(root, [page, path]), path).toBeUndefined();
  }
  expect(ciPlan(["tests/closed-loop.ts"])).toMatchObject({
    docsloop: true,
    docspages: "",
    docsshards: '["1/2","2/2"]',
  });
  expect(ciPlan([page])).toMatchObject({ docspages: "schema/views.mdx", docsshards: '["1/1"]' });
  expect(ciPlan(["docs/github.md"])).toMatchObject({ docsloop: false, docsshards: "[]" });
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
  const root = repoRoot();
  const of = (path: string): string[] => [...floorDrivers(root, [path])].sort();
  const all = ["neon", "pg", "pglite", "postgres"];
  expect(of("src/adapters/pg/postgresjs.ts")).toEqual(["postgres"]);
  expect(of("src/adapters/pg/neon-http.ts")).toEqual(["neon"]);
  expect(of("src/adapters/pg/pg-unit.ts")).toEqual(["neon", "pg"]);
  expect(of("src/adapters/pg/bunsql-extra.ts")).toEqual([]);
  expect(of("src/adapters/capabilities.ts")).toEqual(all);
  expect(of("src/adapters/pg/deleted.ts")).toEqual(all);
  expect(of("packages/harness/src/tx-suite.ts")).toEqual(["pg", "pglite", "postgres"]);
  expect(of("packages/harness/docker/compose.yaml")).toEqual(all);
  expect(of("scripts/ci-driver-floor.ts")).toEqual(all);
  expect(of(".github/workflows/postgres-suite.yml")).toEqual(all);
  expect(of("src/runtime/client.ts")).toEqual([]);
  expect(of("site/content/docs/schema/views.mdx")).toEqual([]);
});

const json = (value: unknown): string => JSON.stringify(value);
const read = (path: string): string => readFileSync(join(repoRoot(), path), "utf8");

/** `package.json` as it is, and with `change` applied to it. */
function manifest(change: (value: Record<string, never>) => object) {
  const before = read("package.json");
  return { "package.json": { before, after: json(change(JSON.parse(before))) } };
}

/** The newest releases on the day this was written, so the table does not ask the registry. */
const LATEST = {
  postgres: "4.3.0",
  pg: lockedVersion(read("bun.lock"), "pg")!,
  "@neondatabase/serverless": lockedVersion(read("bun.lock"), "@neondatabase/serverless")!,
};

const pgFilesOf = (plan: CiPlan): string[] =>
  (JSON.parse(plan.pgjobs) as PgJob[]).flatMap((job) => job.files.split(","));
const testFilesOf = (plan: CiPlan): string[] =>
  (JSON.parse(plan.testjobs) as TestJob[]).flatMap((job) => job.files.split(","));

/** The jobs a plan starts, in the names CI shows. */
function jobs(plan: CiPlan): string[] {
  const floors = JSON.parse(plan.floors) as { driver: string; version: string }[];
  return [
    ...(plan.full ? ["suite"] : []),
    ...(plan.pgjobs === "[]" ? [] : ["postgres"]),
    ...floors.map((item) => `floor ${item.driver} ${item.version}`),
    ...(plan.lifecycle ? ["lifecycle"] : []),
    ...(plan.site ? ["site"] : []),
    ...(plan.docscode ? ["docs code"] : []),
    ...(plan.examples ? ["examples"] : []),
    ...(plan.pooler ? ["pooler"] : []),
    ...(plan.pack ? ["pack"] : []),
    ...(plan.docsloop ? ["docs loop"] : []),
  ];
}

const RELEASE = [
  "README.md",
  "changelog.md",
  "package.json",
  "site/lib/generated/docs-constants.ts",
];
/** The floors of a diff that touches every adapter: no suite runs the locked versions. */
const LOCKED_FLOORS = [
  "floor postgres 4.2.0",
  "floor postgres latest",
  "floor pg 8.16.0",
  "floor pg latest",
  "floor neon 1.2.1",
  "floor neon latest",
];

/** Real diffs, as path lists, and the jobs each one starts. */
const PULL_REQUESTS: readonly [string, readonly string[], readonly string[]][] = [
  ["#953 release", RELEASE, ["site"]],
  [
    "#954 one fixed Postgres test",
    [
      "tests/bunsql-named-oids-pg.test.ts",
      "tests/read-only-pg.test.ts",
      "tests/signed-session.test-d.ts",
    ],
    ["postgres"],
  ],
  ["#960 changelog", ["changelog.md"], ["site"]],
  ["the README alone", ["README.md"], ["site"]],
  ["a docs page alone", ["docs/github.md"], ["site"]],
  ["a decision alone", ["docs/decisions/notes.md"], ["site"]],
  ["a CLI schema alone", ["schemas/cli-1/error.json"], ["postgres", "site"]],
  ["#961 one Postgres test", ["tests/bun-stream-evict-pg.test.ts"], ["postgres"]],
  ["#965 one Postgres test", ["tests/close-dead-peer-pg.test.ts"], ["postgres"]],
  [
    "#966 deploy script",
    [
      ".github/workflows/deploy-vercel.yml",
      "docs/release.md",
      "scripts/deploy-ref.ts",
      "tests/checks.test.ts",
      "tests/release-gate.test.ts",
    ],
    ["postgres", "site"],
  ],
  [
    "#931 dialects and migrate",
    [
      "docs/decisions/role-usage-follows-grants-and-memberof-names-keys.md",
      "site/content/docs/reference/config-roles.mdx",
      "site/lib/generated/error-fixes.ts",
      "src/dialects/pg/introspect.ts",
      "src/runtime/warnings/catalog.ts",
      "src/tooling/migrate/roles-cmd.ts",
      "tests/access-pg.test.ts",
      "tests/roles-config.test.ts",
    ],
    ["postgres", "site", "docs code", "pooler", "docs loop"],
  ],
  [
    "#951 adapters and runtime",
    [
      "docs/decisions/a-scoped-read-is-one-round-trip.md",
      "src/adapters/pg/neon-extra.ts",
      "src/adapters/pg/nodepostgres.ts",
      "src/adapters/pg/pg-unit.ts",
      "src/adapters/pg/postgres-extra.ts",
      "src/runtime/topology.ts",
      "tests/fixtures/wire-counts.json",
      "tests/read-unit-pg.test.ts",
    ],
    ["postgres", ...LOCKED_FLOORS, "site", "docs code", "examples", "docs loop"],
  ],
  [
    "#959 adapters, harness, and pages",
    [
      "packages/harness/src/neon-local.ts",
      "scripts/docs-pack.ts",
      "site/content/docs/operate/connect.mdx",
      "src/adapters/lazy-errors.ts",
      "src/adapters/pg/bunsql.ts",
      "src/adapters/pg/neon.ts",
      "src/adapters/pg/postgresjs.ts",
      "src/dialects/pg/errors.ts",
      "src/runtime/client.ts",
      "tests/close-dead-peer-pg.test.ts",
    ],
    [
      "postgres",
      ...LOCKED_FLOORS,
      "floor pglite 0.6.1",
      "site",
      "docs code",
      "examples",
      "pack",
      "docs loop",
    ],
  ],
];

test("each of these pull requests starts these jobs", () => {
  const bumped = manifest((value) => ({ ...(value as object), version: "99.0.0" }));
  for (const [name, paths, expected] of PULL_REQUESTS) {
    const plan = ciPlan(paths, { manifests: bumped, latest: LATEST });
    expect(jobs(plan), name).toEqual([...expected]);
  }
});

test("package.json and bun.lock start what their content changes", () => {
  type Manifest = Record<string, Record<string, string>>;
  const plan = (change: (value: Manifest) => object) =>
    jobs(ciPlan(["package.json"], { manifests: manifest(change), latest: LATEST }));
  for (const key of ["version", "description", "license"]) {
    expect(
      plan((value) => ({ ...value, [key]: "99.0.0" })),
      key,
    ).toEqual(["site"]);
  }
  expect(plan((value) => ({ ...value, keywords: [] }))).toEqual([]);
  expect(plan((value) => ({ ...value, files: ["dist"] }))).toEqual(["postgres", "pack"]);
  expect(plan((value) => ({ ...value, bin: {} }))).toEqual(["postgres", "pack"]);
  expect(plan((value) => ({ ...value, exports: {} }))).toEqual([
    "postgres",
    "site",
    "docs code",
    "pack",
  ]);
  expect(
    plan((value) => ({ ...value, peerDependencies: { ...value.peerDependencies, pg: "^8.17.0" } })),
  ).toEqual(["floor pg 8.16.0", "floor pg latest"]);
  const everything = ciPlan(["package.json"], {
    manifests: manifest((value) => ({ ...(value as Manifest), scripts: {} })),
    latest: LATEST,
  });
  expect(everything).toMatchObject({ lifecycle: true, site: true, pack: true, pooler: true });
  // Content that cannot be read starts every job.
  expect(ciPlan(["package.json"])).toMatchObject({ lifecycle: true, pooler: true, pack: true });
});

test("another locked driver runs its area and floors, another dependency every job", () => {
  const before = read("bun.lock");
  const lock = (from: string, to: string) =>
    ciPlan(["bun.lock"], {
      manifests: { "bun.lock": { before, after: before.replace(from, to) } },
      latest: LATEST,
    });
  const locked = lockedVersion(before, "pg")!;
  const pg = lock(`"pg@${locked}"`, '"pg@8.99.0"');
  expect(pg).toMatchObject({ full: false, lifecycle: false });
  expect(pgFilesOf(pg).length).toBeGreaterThan(0);
  expect(jobs(pg).filter((job) => job.startsWith("floor"))).toEqual([
    "floor pg 8.16.0",
    "floor pg latest",
  ]);
  const other = lock('"oxfmt@', '"oxfmt-next@');
  expect(other).toMatchObject({ full: false, lifecycle: true, site: true, examples: true });
});

test("a floor at the locked version stays when no suite runs it", () => {
  const plan = ciPlan(["packages/harness/src/tx-suite.ts"], { latest: LATEST });
  expect(plan.full).toBe(false);
  expect(jobs(plan).filter((job) => job.startsWith("floor"))).toEqual([
    "floor postgres 4.2.0",
    "floor postgres latest",
    "floor pg 8.16.0",
    "floor pg latest",
    "floor pglite 0.6.1",
  ]);
});

test("a registry that does not answer keeps every latest floor", () => {
  const plan = ciPlan(["src/adapters/capabilities.ts"]);
  expect(jobs(plan).filter((job) => job.startsWith("floor"))).toEqual([
    "floor postgres 4.2.0",
    "floor postgres latest",
    "floor pg 8.16.0",
    "floor pg latest",
    "floor neon 1.2.1",
    "floor neon latest",
    "floor pglite 0.6.1",
  ]);
});

test("a changed Postgres test runs on the job that can run it", () => {
  const composition = "tests/composition/composition-pg.test.ts";
  expect(pgFilesOf(ciPlan([composition]))).toEqual([composition]);
  // Lifecycle runs its two files with its own settings. The other files of the folder do not.
  const lifecycle = ciPlan(LIFECYCLE_FILES);
  expect(lifecycle).toMatchObject({ lifecycle: true, pgjobs: "[]" });
  for (const file of POOLER_FILES) {
    expect(ciPlan([file]), file).toMatchObject({ pooler: true, pgjobs: "[]", full: false });
  }
  const workflow = read(".github/workflows/postgres-suite.yml");
  for (const file of POOLER_FILES) expect(workflow).toContain(file);
  const ci = read(".github/workflows/ci.yml");
  for (const file of LIFECYCLE_FILES) expect(ci).toContain(file);
});

test("a path on no list starts every job once, on the core", () => {
  for (const path of ["new-tool.config.ts", ".github/workflows/new.yml", "tsconfig.json"]) {
    const plan = ciPlan([path]);
    expect(plan, path).toMatchObject({
      full: false,
      lifecycle: true,
      site: true,
      examples: true,
      pack: true,
      pooler: true,
      docsloop: true,
      floors: "[]",
    });
    expect(testFilesOf(plan).length + pgFilesOf(plan).length, path).toBeGreaterThan(0);
  }
});

test("the full label runs the suite, every floor, and every test file", () => {
  const report = planReport(["src/runtime/client.ts"], { labels: [FULL_LABEL], latest: LATEST });
  expect(report.plan).toMatchObject({
    full: true,
    lifecycle: true,
    pooler: true,
    pack: true,
    pgjobs: "[]",
    docsloop: false,
  });
  expect(report.rows.map((row) => row.name)).toContain("full");
  expect(jobs(report.plan).filter((job) => job.startsWith("floor")).length).toBeGreaterThanOrEqual(
    3,
  );
});

test("a selected file runs in one job", () => {
  const plan = ciPlan(["src/runtime/client.ts", "src/dialects/pg/table.ts"]);
  const all = [...testFilesOf(plan), ...pgFilesOf(plan)];
  expect(new Set(testFilesOf(plan)).size).toBe(testFilesOf(plan).length);
  expect(new Set(pgFilesOf(plan)).size).toBe(pgFilesOf(plan).length);
  expect(all.length).toBeGreaterThan(20);
});

test("every tracked top-level path is on one list", () => {
  const tracked = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repoRoot() })
    .stdout.toString()
    .split("\0")
    .filter((path) => path !== "");
  const lists = [STARTS_NOTHING, RULED, EVERYTHING];
  // Under `.github/` each file has its own entry, so a new one starts everything until it gets one.
  const names = new Set(
    tracked.map((path) =>
      path.startsWith(".github/") || !path.includes("/") ? path : `${path.split("/")[0]}/`,
    ),
  );
  for (const name of names) {
    const holding = lists.filter((list) =>
      name.endsWith("/") ? list.includes(name) : listed(list, name),
    );
    expect(holding.length, name).toBe(1);
  }
});

test("the dogfood workflow starts for the paths the plan says it does", () => {
  const workflow = Bun.YAML.parse(read(".github/workflows/github-action.yml")) as {
    on: { pull_request: { paths: string[] } };
  };
  expect(workflow.on.pull_request.paths).toEqual([...DOGFOOD_PATHS]);
});

test("the site tests and docs code run in the gate and not in the Site workflow", () => {
  const site = Bun.YAML.parse(read(".github/workflows/site.yml")) as { jobs: object };
  expect(Object.keys(site.jobs)).toEqual(["content", "types", "build"]);
});

test("every skipped job has one line that says why", () => {
  const { skipped } = planReport(["AGENTS.md"]);
  expect(skipped.map((line) => line.slice(0, line.indexOf(":")))).toEqual([
    "areas",
    "suite / 18 (every shard)",
    "test / selected",
    "postgres / 18",
    "floor / *",
    "lifecycle / 18",
    "site / tests",
    "docs code",
    "framework examples",
    "pooler / 18",
    "package / tarball",
    "docs loop / 18",
    "perf / bench",
    "dogfood / migrate plan",
  ]);
});
