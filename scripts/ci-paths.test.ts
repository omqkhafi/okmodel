/**
 * Path filters that decide which optional jobs a pull request runs.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ciPlan,
  docsCodeRelevant,
  docsLoopRelevant,
  floorDrivers,
  examplesRelevant,
  lifecycleRelevant,
  postgres18Relevant,
  packContractRelevant,
  siteTestsRelevant,
  DOCS_CODE_INPUTS,
  DOGFOOD_PATHS,
  EVERYTHING,
  LIFECYCLE_FILES,
  POOLER_FILES,
  RULED,
  STARTS_NOTHING,
  listed,
  planReport,
  type CiPlan,
} from "./ci-paths.js";
import { lockedVersion } from "./ci-manifest.js";
import { importClosure } from "./docs-loop-cache.js";
import { postgresSuiteFiles, suiteIgnoreFlags } from "./ci-postgres-shards.js";
import { discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";
import { suitesFor } from "./perf-suites.js";
import { SITE_READS, siteReadProblems } from "./site-reads.js";

test("dialects, adapters, migrate, and runtime paths run Postgres 18", () => {
  expect(postgres18Relevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(postgres18Relevant(["src/runtime/client.ts", "docs/github.md"])).toBe(true);
  expect(postgres18Relevant(["src/tooling/migrate/apply.ts"])).toBe(true);
  expect(postgres18Relevant(["src/adapters/pg/bunsql.ts"])).toBe(true);
  expect(postgres18Relevant(["docs/github.md"])).toBe(false);
  expect(postgres18Relevant([])).toBe(false);
});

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
  expect(examplesRelevant(["src/dialects/pg/ddl.ts"])).toBe(true);
  expect(examplesRelevant(["site/content/docs/frameworks/nextjs.mdx"])).toBe(true);
  expect(examplesRelevant(["scripts/examples-test.ts"])).toBe(true);
  expect(examplesRelevant(["site/content/docs/start/installation.mdx"])).toBe(false);
  expect(examplesRelevant(["docs/github.md"])).toBe(false);
  expect(examplesRelevant([])).toBe(false);
});

test("packed paths, src, and scripts run the pack contract", () => {
  expect(packContractRelevant(["src/runtime/client.ts"])).toBe(true);
  expect(packContractRelevant(["scripts/pack-contract.ts"])).toBe(true);
  expect(packContractRelevant(["package.json"])).toBe(false);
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
  expect(packContractRelevant(["changelog.md"])).toBe(false);
  expect(packContractRelevant(["docs/decisions/notes.md"])).toBe(false);
  expect(packContractRelevant(["site/README.md"])).toBe(false);
  expect(packContractRelevant(["site/package.json"])).toBe(false);
  expect(packContractRelevant(["tests/fixtures/pack-contract.snap.json"])).toBe(false);
  expect(packContractRelevant([])).toBe(false);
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
  // The manifests are read by content, not by name.
  expect(docsLoopRelevant(["package.json", "bun.lock"])).toBe(false);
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

/** The jobs a plan starts, in the names CI shows. */
function jobs(plan: CiPlan): string[] {
  const floors = JSON.parse(plan.floors) as { driver: string; version: string }[];
  return [
    ...(plan.postgres ? ["suite"] : []),
    ...floors.map((item) => `floor ${item.driver} ${item.version}`),
    ...(plan.lifecycle ? ["lifecycle"] : []),
    ...(plan.site ? ["site"] : []),
    ...(plan.docscode ? ["docs code"] : []),
    ...(plan.examples ? ["examples"] : []),
    ...(plan.pooler ? ["pooler"] : []),
    ...(plan.pack ? ["pack"] : []),
    ...(plan.docsloop ? ["docs loop"] : []),
    ...(plan.pgfiles === "" ? [] : plan.pgfiles.split(",").map((file) => `changed ${file}`)),
  ];
}

const RELEASE = [
  "README.md",
  "changelog.md",
  "package.json",
  "site/lib/generated/docs-constants.ts",
];
const EVERY_FLOOR = ["floor postgres latest", "floor pg 8.16.0", "floor neon 1.2.1"];

/** Real diffs, as path lists, and the jobs each one starts. */
const PULL_REQUESTS: readonly [string, readonly string[], readonly string[]][] = [
  ["#953 release", RELEASE, ["site", "pack"]],
  [
    "#954 one fixed Postgres test",
    [
      "tests/bunsql-named-oids-pg.test.ts",
      "tests/read-only-pg.test.ts",
      "tests/signed-session.test-d.ts",
    ],
    ["changed tests/bunsql-named-oids-pg.test.ts", "changed tests/read-only-pg.test.ts"],
  ],
  ["#960 changelog", ["changelog.md"], ["site"]],
  ["the README alone", ["README.md"], ["site", "pack"]],
  ["a docs page alone", ["docs/github.md"], ["site", "pack"]],
  ["a decision alone", ["docs/decisions/notes.md"], ["site"]],
  ["a CLI schema alone", ["schemas/cli-1/error.json"], ["site", "pack"]],
  [
    "#961 one Postgres test",
    ["tests/bun-stream-evict-pg.test.ts"],
    ["changed tests/bun-stream-evict-pg.test.ts"],
  ],
  [
    "#965 one Postgres test",
    ["tests/close-dead-peer-pg.test.ts"],
    ["changed tests/close-dead-peer-pg.test.ts"],
  ],
  [
    "#966 deploy script",
    [
      ".github/workflows/deploy-vercel.yml",
      "docs/release.md",
      "scripts/deploy-ref.ts",
      "tests/checks.test.ts",
      "tests/release-gate.test.ts",
    ],
    // It reads the Postgres gate, so it is a file the suite deals.
    ["site", "pack", "changed tests/release-gate.test.ts"],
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
    ["suite", "lifecycle", "site", "docs code", "examples", "pack"],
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
    ["suite", ...EVERY_FLOOR, "site", "docs code", "examples", "pack"],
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
    ["suite", ...EVERY_FLOOR, "lifecycle", "site", "docs code", "examples", "pack"],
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
  expect(plan((value) => ({ ...value, files: ["dist"] }))).toEqual(["pack"]);
  expect(plan((value) => ({ ...value, bin: {} }))).toEqual(["pack"]);
  expect(plan((value) => ({ ...value, exports: {} }))).toEqual(["site", "docs code", "pack"]);
  expect(
    plan((value) => ({ ...value, peerDependencies: { ...value.peerDependencies, pg: "^8.17.0" } })),
  ).toEqual(["floor pg 8.16.0", "floor pg latest"]);
  const everything = ciPlan(["package.json"], {
    manifests: manifest((value) => ({ ...(value as Manifest), scripts: {} })),
    latest: LATEST,
  });
  expect(everything).toMatchObject({ postgres: true, lifecycle: true, site: true, pack: true });
  // Content that cannot be read starts everything.
  expect(ciPlan(["package.json"]).postgres).toBe(true);
});

test("another locked driver runs the suite and its floors, another dependency everything", () => {
  const before = read("bun.lock");
  const lock = (from: string, to: string) =>
    ciPlan(["bun.lock"], {
      manifests: { "bun.lock": { before, after: before.replace(from, to) } },
      latest: LATEST,
    });
  const locked = lockedVersion(before, "pg")!;
  const pg = lock(`"pg@${locked}"`, '"pg@8.99.0"');
  expect(pg.postgres).toBe(true);
  expect(pg.lifecycle).toBe(false);
  expect(jobs(pg)).toEqual(["suite", "floor pg 8.16.0", "floor pg latest"]);
  const other = lock('"oxfmt@', '"oxfmt-next@');
  expect(other).toMatchObject({ postgres: true, lifecycle: true, site: true, examples: true });
});

test("a floor at the locked version stays when no suite runs it", () => {
  const plan = ciPlan(["packages/harness/src/tx-suite.ts"], { latest: LATEST });
  expect(plan.postgres).toBe(false);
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
    "floor postgres latest",
    "floor pg 8.16.0",
    "floor pg latest",
    "floor neon 1.2.1",
    "floor neon latest",
  ]);
});

test("a changed Postgres test runs on the job that can run it", () => {
  const composition = "tests/composition/composition-pg.test.ts";
  expect(ciPlan([composition]).pgfiles).toBe(composition);
  // Lifecycle runs its two files with its own settings. The other files of the folder do not.
  const lifecycle = ciPlan(LIFECYCLE_FILES);
  expect(lifecycle).toMatchObject({ lifecycle: true, pgfiles: "" });
  for (const file of POOLER_FILES) {
    expect(ciPlan([file]), file).toMatchObject({ pooler: true, pgfiles: "", postgres: false });
  }
  const workflow = read(".github/workflows/postgres-suite.yml");
  for (const file of POOLER_FILES) expect(workflow).toContain(file);
  const ci = read(".github/workflows/ci.yml");
  for (const file of LIFECYCLE_FILES) expect(ci).toContain(file);
});

test("a path on no list starts everything", () => {
  for (const path of ["new-tool.config.ts", ".github/workflows/new.yml", "tsconfig.json"]) {
    expect(ciPlan([path]), path).toMatchObject({
      postgres: true,
      lifecycle: true,
      site: true,
      examples: true,
      pack: true,
    });
  }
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
    "suite / 18",
    "floor / *",
    "changed postgres / 18",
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

test("the files the suite runs are ignored by test / changed", () => {
  const root = repoRoot();
  const files = discoverTestFiles(root);
  const flags = suiteIgnoreFlags(root, files);
  expect(flags).toContain("--path-ignore-patterns=site/**");
  for (const file of postgresSuiteFiles(root, files)) {
    expect(flags).toContain(`--path-ignore-patterns=${file}`);
  }
  expect(read(".github/workflows/ci.yml")).toContain("--ignore-flags");
});
