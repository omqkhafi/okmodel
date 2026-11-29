/**
 * The quickstart docs and the guide (`docs/guide.md`) are the commands this test runs.
 *
 * A fence that drifts from what the test requires fails here. The project is
 * a fresh install of the packed tarball. The guide is the full walkthrough, so its fences
 * run too. `REQUIRE_DOCKER=1` runs those paths on the topology and skips the
 * in-process server, which the check job already runs.
 */

import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { compareLsn } from "../packages/harness/src/lsn.js";
import { primaryUrl, replicaUrl, type ReplicaName } from "../packages/harness/src/topology.js";
import { docsConstants } from "../scripts/docs-support.js";
import { repoRoot } from "../scripts/root.js";
import { CHECK_REPLAY_LIMIT } from "../src/tooling/migrate/check.js";
import {
  command,
  fenceFileName,
  listenPostgres,
  markdownFences,
  pack,
  removeProject,
  shellCommands,
  tempProject,
  type MarkdownFence,
} from "./doc-run.js";

const DOCS_FILES = ["okmodel.config.ts", "schema.ts", "run.ts"] as const;
const README_FILES = ["okmodel.config.ts", "schema.ts", "db.ts"] as const;
/** Labeled README modules the quickstart project can run without the notes database. */
const README_EXAMPLES = [
  "column-tenancy.ts",
  "composite-tenancy.ts",
  "path-tenancy.ts",
  "global-tenancy.ts",
  "rls-tenancy.ts",
  "tenant-views.ts",
  "owner.ts",
  "roles.ts",
  "page.ts",
] as const;
const UUID_LITERAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const root = repoRoot();
const gate = await loadPostgresGate();
let tarballPath: string | undefined;

afterAll(() => {
  if (tarballPath !== undefined) rmSync(tarballPath, { force: true });
});

if (process.env.REQUIRE_DOCKER !== "1") {
  test("quickstart docs and the guide run from the packed tarball", async () => {
    const tarball = sharedTarball();
    const docs = await listenPostgres();
    try {
      await runDocs(tarball, docs.url);
    } finally {
      await docs.close();
    }
    const push = await listenPostgres();
    const apply = await listenPostgres();
    const reference = await listenPostgres();
    const readme = await listenPostgres();
    try {
      await runReadme(tarball, push.url, apply.url, reference.url, false);
      await runReadmeQuickstart(tarball, readme.url);
    } finally {
      await push.close();
      await apply.close();
      await reference.close();
      await readme.close();
    }
  }, 480_000);
}

postgresTest(
  gate,
  "quickstart docs and the guide run on postgres",
  async () => {
    const tarball = sharedTarball();
    await withIsolatedDatabases(async (urls) => {
      await runDocs(tarball, urls.docs);
      await runReadme(tarball, urls.push, urls.apply, urls.reference, true);
      await runReadmeQuickstart(tarball, urls.readme);
    });
  },
  480_000,
);

test("the topology example in the guide is the docs sample", () => {
  const readme = fenceSource(join(root, "docs/guide.md"), "replicas.ts");
  const docs = fenceSource(join(root, "tests/fixtures/readme-examples.md"), "replicas.ts");
  expect(docs).toBe(readme);
  expect(readme).toContain("onRoute");
  expect(readme).toContain('route: "primary"');
  expect(readme).toContain('route: "replica"');
  expect(readme).toContain('db.using("replica")');
  expect(readme).toContain('consistency: "session"');
  expect(readme).toContain('consistency: "eventual"');
  expect(readme).toContain('select: "weighted"');
  expect(readme).toContain("await db.close()");
});

test("okmodel/testing imports from the packed tarball", async () => {
  const tarball = sharedTarball();
  await withProject(
    tarball,
    new Map([["run.ts", TESTING_SCRIPT]]),
    ["bun add okmodel", "bun add @electric-sql/pglite"],
    async (dir) => {
      await command(dir, ["bun", "run.ts"]);
    },
  );
}, 180_000);

const TESTING_SCRIPT = `import { id, schema, table, text } from "okmodel/pg";
import { open } from "okmodel/pg/pglite";
import { testing } from "okmodel/testing";

const notes = table("notes", { id: id({ default: "none" }), title: text() });
const app = schema({ tables: [notes] });
const harness = await testing(app, { driver: open(), seed: 1 });
const factories = harness.factories({
  notes: (x) => ({ title: x.words(2) }),
});
await harness.expectQueries(1, () => factories.notes.create());
const rows = await harness.db.notes.find({ limit: 5 });
if (rows.length !== 1) throw new Error("expected one note");
await harness.close();
`;

/**
 * Packs the repository once for every test in this file.
 *
 * @returns Absolute path of the tarball
 */
function sharedTarball(): string {
  const given = process.env.OKMODEL_TARBALL;
  if (given !== undefined && given.length > 0) {
    if (!existsSync(given)) throw new Error(`OKMODEL_TARBALL is missing: ${given}`);
    return given;
  }
  if (!existsSync(join(root, "dist", "okm.js"))) {
    throw new Error("dist/okm.js is missing. bun run build writes it.");
  }
  tarballPath ??= pack(root);
  return tarballPath;
}

/**
 * Runs `docs/quickstart.md` against one empty database.
 *
 * @param tarball - Packed package
 * @param url - Postgres URL
 */
async function runDocs(tarball: string, url: string): Promise<void> {
  const path = join(root, "docs/quickstart.md");
  const markdown = readFileSync(path, "utf8");
  expect(markdown).toContain("t.identity()");
  expect(markdown).toContain("PostgreSQL 17");
  expect(markdown).toContain("await using");
  expect(markdown).toContain("db.close()");
  if (UUID_LITERAL.test(markdown)) throw new Error(`${path} hard-codes a UUID`);
  const fences = markdownFences(markdown);
  for (const fence of fences) {
    if (fence.lang === "ts" && fenceFileName(fence.label) === undefined) {
      throw new Error(`${path} has a TypeScript fence with no file name: ${fence.label}`);
    }
  }
  const commands = fences
    .filter((fence) => fence.lang === "sh")
    .flatMap((fence) => shellCommands(fence.code));
  expect(commands).toContain("bunx okm build");
  expect(commands).toContain("bunx okm generate init");
  expect(commands).toContain("bunx okm migrate apply");
  if (commands.some((line) => line.includes(".sql"))) {
    throw new Error(`${path} applies SQL by hand`);
  }
  const files = typescriptFiles(fences, DOCS_FILES, path);
  const installs = commands.filter((line) => line.startsWith("bun add "));
  const rest = commands.filter((line) => !line.startsWith("bun add "));
  await withProject(tarball, files, installs, async (dir) => {
    for (const line of rest) await command(dir, line.split(/\s+/), { DATABASE_URL: url });
    await command(dir, ["bun", "run.ts"], { DATABASE_URL: url });
  });
}

/**
 * Runs the README quickstart: a bare `t.id()`, generate, apply, and the query.
 *
 * The install fence is `bun add okmodel`. The sample client is postgres.js,
 * so the test also installs `postgres`.
 *
 * @param tarball - Packed package
 * @param url - Postgres URL
 */
async function runReadmeQuickstart(tarball: string, url: string): Promise<void> {
  const path = join(root, "README.md");
  const fences = markdownFences(readFileSync(path, "utf8"));
  const files = typescriptFiles(
    fences,
    ["schema.ts", "okmodel.config.ts", "db.ts", "query.ts"],
    path,
  );
  const schema = files.get("schema.ts") ?? "";
  if (!schema.includes("id: t.id()"))
    throw new Error("README quickstart does not use a bare t.id()");
  if (schema.includes("t.identity()")) throw new Error("README quickstart still uses t.identity()");
  const commands = fences
    .filter((fence) => fence.lang === "sh")
    .flatMap((fence) => shellCommands(fence.code));
  const migrate = commands.filter(
    (line) => line.startsWith("bunx okm generate") || line.startsWith("bunx okm migrate apply"),
  );
  if (!migrate.some((line) => line === "bunx okm generate init")) {
    throw new Error("README quickstart does not run okm generate init");
  }
  if (!migrate.some((line) => line === "bunx okm migrate apply")) {
    throw new Error("README quickstart does not run okm migrate apply");
  }
  await withProject(tarball, files, ["bun add okmodel", "bun add postgres"], async (dir) => {
    for (const line of migrate) await command(dir, line.split(/\s+/), { DATABASE_URL: url });
    const printed = await command(dir, ["bun", "query.ts"], { DATABASE_URL: url });
    const [id, title] = printed.trim().split("\n");
    expect(id).toMatch(UUID_LITERAL);
    expect(title).toBe("Hello OKModel");
  });
}

/**
 * Runs the guide's push path and its generate-then-apply path on two databases.
 *
 * Push has to run before generate. Generate writes a catalog snapshot, and a
 * later push diffs against that snapshot and applies nothing.
 *
 * @param tarball - Packed package
 * @param pushUrl - Empty database for `okm push`
 * @param applyUrl - Empty database for `okm migrate apply`
 * @param referenceUrl - Empty database for the reference-table example
 * @param replay - Run `okm migrate check` after the backfill. The in-process
 * server does not replay history into a scratch schema the way Postgres does.
 */
async function runReadme(
  tarball: string,
  pushUrl: string,
  applyUrl: string,
  referenceUrl: string,
  replay: boolean,
): Promise<void> {
  const path = join(root, "docs/guide.md");
  const markdown = readFileSync(path, "utf8");
  expect(markdown).toContain('t.identity({ as: "number" })');
  expect(markdown).toContain(docsConstants().supportPhrase);
  expect(markdown).toContain("await using");
  if (markdown.includes("db.connected")) {
    throw new Error("docs/guide.md awaits db.connected. Every call already waits for it.");
  }
  const fences = markdownFences(markdown);
  const commands = fences
    .filter((fence) => fence.lang === "sh")
    .flatMap((fence) => shellCommands(fence.code));
  if (commands.some((line) => line.split(/\s+/).includes("build") && line.includes("okm"))) {
    throw new Error("docs/guide.md quickstart runs okm build. generate writes .okm.");
  }
  const files = typescriptFiles(fences, README_FILES, path);
  const script = readmeScript(fences);
  files.set("run.ts", script);
  let generated = false;
  const installs: string[] = [];
  const push: string[] = [];
  const migrate: string[] = [];
  const seed: string[] = [];
  for (const line of commands) {
    if (line.startsWith("bun add ")) {
      installs.push(line);
      continue;
    }
    if (line.startsWith("bunx okm push")) {
      if (generated) {
        throw new Error(
          "docs/guide.md runs okm generate before okm push, so push would see no changes.",
        );
      }
      push.push(line);
      continue;
    }
    if (line.startsWith("bunx okm generate")) {
      if (line.split(/\s+/).length < 4) {
        throw new Error("docs/guide.md runs okm generate without a migration name.");
      }
      generated = true;
      migrate.push(line);
      continue;
    }
    if (line.startsWith("bunx okm migrate apply")) {
      migrate.push(line);
      continue;
    }
    if (line.startsWith("bunx okm seed ")) {
      seed.push(line);
      continue;
    }
    throw new Error(`docs/guide.md has a shell command the test does not run: ${line}`);
  }
  if (installs.length === 0) throw new Error("docs/guide.md has no install command");
  if (push.length !== 1) throw new Error("docs/guide.md must run okm push once");
  if (!migrate.some((line) => line.startsWith("bunx okm generate"))) {
    throw new Error("docs/guide.md does not run okm generate");
  }
  if (!migrate.some((line) => line.startsWith("bunx okm migrate apply"))) {
    throw new Error("docs/guide.md does not run okm migrate apply");
  }
  if (seed.length !== 1) throw new Error("docs/guide.md must run okm seed once");
  const backfill = fences.find(
    (fence) => fence.lang === "sql" && fence.code.includes("-- backfill"),
  );
  if (backfill === undefined) throw new Error("docs/guide.md has no backfill step");
  const recipe = fences.find(
    (fence) => fence.lang === "yaml" && fence.code.includes("bunx okm migrate check"),
  );
  if (recipe === undefined) throw new Error("docs/guide.md has no migrate check recipe");
  const reference = files.get("reference.ts");
  const config = files.get("okmodel.config.ts");
  const factory = files.get("factory.ts");
  if (reference === undefined || config === undefined || factory === undefined) {
    throw new Error("docs/guide.md is missing reference.ts, okmodel.config.ts, or factory.ts");
  }
  await withProject(tarball, files, installs, async (dir) => {
    const checked = await command(dir, ["bunx", "okm", "check"], { DATABASE_URL: pushUrl });
    expect(checked.trim()).toBe("ok");
    await command(dir, ["bun", "factory.ts"]);
    for (const file of README_EXAMPLES) {
      await command(dir, ["bun", file], { DATABASE_URL: pushUrl });
    }
    for (const line of push) await command(dir, line.split(/\s+/), { DATABASE_URL: pushUrl });
    if (replay) {
      await waitForReplicas(pushUrl);
      await command(dir, ["bun", "replicas.ts"], {
        DATABASE_URL: pushUrl,
        REPLICA_URL: databaseOnReplica(pushUrl, "a"),
        REPLICA_URL_WEST: databaseOnReplica(pushUrl, "b"),
      });
    }
    await command(dir, ["bun", "run.ts"], { DATABASE_URL: pushUrl });
    await command(dir, ["bun", "script.ts"], { DATABASE_URL: pushUrl });
    for (const line of migrate) await command(dir, line.split(/\s+/), { DATABASE_URL: applyUrl });
    await command(dir, ["bun", "run.ts"], { DATABASE_URL: applyUrl });
    await command(dir, ["bun", "script.ts"], { DATABASE_URL: applyUrl });
    for (const line of seed) await command(dir, line.split(/\s+/), { DATABASE_URL: applyUrl });
    placeBackfill(dir, backfill.code);
    await command(dir, ["bunx", "okm", "migrate", "apply"], { DATABASE_URL: applyUrl });
    if (replay) {
      const history = await command(dir, ["bunx", "okm", "migrate", "check"], {
        DATABASE_URL: applyUrl,
      });
      expect(history.trim()).toBe(`ok 2 migrations\n${CHECK_REPLAY_LIMIT}`);
    }
  });
  const postgresInstall = installs.filter((line) => line.includes("postgres"));
  await withProject(
    tarball,
    new Map([
      ["schema.ts", reference],
      ["okmodel.config.ts", config],
    ]),
    postgresInstall,
    async (dir) => {
      await command(dir, ["bunx", "okm", "generate", "init"], { DATABASE_URL: referenceUrl });
      const applied = await command(dir, ["bunx", "okm", "migrate", "apply"], {
        DATABASE_URL: referenceUrl,
      });
      expect(applied).toContain("provisioned@");
      const sql = openPostgres(referenceUrl);
      try {
        const rows = await sql<{ label: string }[]>`
          select label from roles where code = 'admin'
        `;
        expect(rows[0]?.label).toBe("Admin");
      } finally {
        await sql.end({ timeout: 5 });
      }
    },
  );
}

/**
 * Writes the README backfill step as the next migration.
 *
 * The catalog is copied from the file generate already wrote. The step does
 * not change the catalog.
 *
 * @param dir - Project directory
 * @param sql - The README SQL fence
 */
function placeBackfill(dir: string, sql: string): void {
  const directory = join(dir, "migrations");
  const catalogs = readdirSync(directory)
    .filter((file) => file.endsWith(".catalog.json"))
    .sort();
  const last = catalogs.at(-1);
  if (last === undefined) throw new Error("README apply produced no catalog");
  const body = sql.endsWith("\n") ? sql : `${sql}\n`;
  writeFileSync(join(directory, "0002_fill.sql"), body);
  writeFileSync(join(directory, "0002_fill.catalog.json"), readFileSync(join(directory, last)));
}

/**
 * Writes the project, installs each `bun add` line, and runs `body`.
 *
 * @param tarball - Packed package, substituted for the `okmodel` argument
 * @param files - Project sources, including `run.ts`
 * @param installs - `bun add` lines
 * @param body - Commands to run after install
 */
async function withProject(
  tarball: string,
  files: Map<string, string>,
  installs: readonly string[],
  body: (dir: string) => Promise<void>,
): Promise<void> {
  if (!installs.some((line) => line.split(/\s+/).includes("okmodel"))) {
    throw new Error("install command does not add okmodel");
  }
  if (installs.some((line) => line.includes(".sql"))) {
    throw new Error("a quickstart applies SQL by hand");
  }
  const dir = tempProject("okm-quickstart-");
  try {
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "okm-quickstart", private: true, type: "module" })}\n`,
    );
    for (const [name, source] of files) writeFileSync(join(dir, name), source);
    for (const line of installs) {
      await command(
        dir,
        line.split(/\s+/).map((part) => (part === "okmodel" ? tarball : part)),
      );
    }
    await body(dir);
  } finally {
    removeProject(dir);
  }
}

/**
 * File-labeled TypeScript fences.
 *
 * @param fences - Fences in source order
 * @param required - Names the document must define
 * @param path - Document path, for the error
 * @returns Sources keyed by file name
 */
function fenceSource(path: string, file: string): string {
  const fence = markdownFences(readFileSync(path, "utf8")).find(
    (item) => item.lang === "ts" && fenceFileName(item.label) === file,
  );
  if (fence === undefined) throw new Error(`${path} has no ${file} fence`);
  return fence.code;
}

/**
 * Waits until both standbys have replayed the primary's insert position.
 *
 * @param databaseUrl - Primary URL of the database the example reads
 */
async function waitForReplicas(databaseUrl: string): Promise<void> {
  const primary = openPostgres(databaseUrl);
  try {
    const rows = await primary<{ lsn: string }[]>`
      select pg_current_wal_insert_lsn()::text as lsn
    `;
    const lsn = rows[0]?.lsn;
    if (lsn === undefined) throw new Error("primary did not return an insert LSN");
    for (const name of ["a", "b"] as const) {
      const sql = openPostgres(databaseOnReplica(databaseUrl, name));
      const deadline = Date.now() + 20_000;
      try {
        for (;;) {
          const seen = await sql<{ lsn: string | null }[]>`
            select pg_last_wal_replay_lsn()::text as lsn
          `;
          const value = seen[0]?.lsn;
          if (value !== null && value !== undefined && compareLsn(value, lsn) >= 0) break;
          if (Date.now() > deadline) throw new Error(`replica ${name} did not replay ${lsn}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  } finally {
    await primary.end({ timeout: 5 });
  }
}

/**
 * The same database on one published standby port.
 *
 * @param databaseUrl - Primary URL, including the database name
 * @param name - Standby `a` or `b`
 * @returns A `postgres://` URL
 */
function databaseOnReplica(databaseUrl: string, name: ReplicaName): string {
  const replica = new URL(replicaUrl(name));
  replica.pathname = new URL(databaseUrl).pathname;
  return replica.href.replace(/\/$/, "");
}

function typescriptFiles(
  fences: readonly MarkdownFence[],
  required: readonly string[],
  path: string,
): Map<string, string> {
  const files = new Map<string, string>();
  for (const fence of fences) {
    if (fence.lang !== "ts") continue;
    const name = fenceFileName(fence.label);
    if (name === undefined) continue;
    files.set(name, fence.code);
  }
  for (const name of required) {
    if (!files.has(name)) throw new Error(`${path} does not define ${name}`);
  }
  return files;
}

/**
 * README usage fences, in order, as one `run.ts`.
 *
 * The loader's first schema export is the default export. `okm check` accepts
 * that module. Ids are identity values the insert returns, and `db.close()`
 * is only the last block.
 *
 * @param fences - README fences
 * @returns The script the test runs
 */
function readmeScript(fences: readonly MarkdownFence[]): string {
  const usage: string[] = [];
  const labeled: string[] = [];
  for (const fence of fences) {
    if (fence.lang !== "ts") continue;
    const name = fenceFileName(fence.label);
    if (name === undefined) usage.push(fence.code);
    else labeled.push(fence.code);
  }
  if (usage.length === 0) throw new Error("docs/guide.md has no usage blocks");
  const script = usage.join("\n");
  const sources = [...labeled, script].join("\n");
  if (UUID_LITERAL.test(sources)) throw new Error("docs/guide.md hard-codes a UUID");
  if (sources.includes("crypto.randomUUID()")) {
    throw new Error("docs/guide.md supplies ids with crypto.randomUUID()");
  }
  if (!sources.includes("t.identity()")) throw new Error("docs/guide.md does not use t.identity()");
  if (sources.includes("t.id()")) throw new Error("docs/guide.md mentions t.id()");
  if (!sources.includes("t.bigint()")) {
    throw new Error("docs/guide.md foreign key is not t.bigint()");
  }
  if (!script.includes('db.authors.insert({ name: "Ada" })')) {
    throw new Error("docs/guide.md does not insert an author by name");
  }
  if (!script.includes("include:")) throw new Error("docs/guide.md find has no include");
  if (!script.includes("safe(")) throw new Error("docs/guide.md does not call safe");
  if (!script.includes("OkmError")) throw new Error("docs/guide.md does not use OkmError");
  if (!script.includes("note.id")) throw new Error("docs/guide.md does not query note.id");
  if (!sources.includes("export default schema(")) {
    throw new Error("docs/guide.md schema is not a default export");
  }
  if (!sources.includes('import schema from "./schema.ts"')) {
    throw new Error("docs/guide.md does not import the default schema");
  }
  if (!sources.includes("connect(url, { schema })")) {
    throw new Error("docs/guide.md does not pass the default schema to connect");
  }
  const last = usage.at(-1) ?? "";
  if (!last.includes("db.close()"))
    throw new Error("docs/guide.md does not close in the last block");
  if (usage.slice(0, -1).some((block) => block.includes("db.close()"))) {
    throw new Error("docs/guide.md closes the client outside the short script");
  }
  return script;
}

/**
 * Creates one empty database per role and drops them afterwards.
 *
 * @param fn - Receives a URL for the docs, push, and apply paths
 * @returns Whatever `fn` returns
 */
async function withIsolatedDatabases(
  fn: (urls: {
    readonly docs: string;
    readonly push: string;
    readonly apply: string;
    readonly reference: string;
    readonly readme: string;
  }) => Promise<void>,
): Promise<void> {
  const admin = openPostgres();
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const names = {
    docs: `okm_qs_${id}_d`,
    push: `okm_qs_${id}_p`,
    apply: `okm_qs_${id}_a`,
    reference: `okm_qs_${id}_r`,
    readme: `okm_qs_${id}_m`,
  } as const;
  const created: string[] = [];
  try {
    for (const name of Object.values(names)) {
      await admin.unsafe(`create database ${name}`);
      created.push(name);
    }
    const urlFor = (name: string): string => {
      const url = new URL(primaryUrl());
      url.pathname = `/${name}`;
      return url.href.replace(/\/$/, "");
    };
    await fn({
      docs: urlFor(names.docs),
      push: urlFor(names.push),
      apply: urlFor(names.apply),
      reference: urlFor(names.reference),
      readme: urlFor(names.readme),
    });
  } finally {
    for (const name of created.reverse()) {
      await admin.unsafe(`drop database if exists ${name} with (force)`);
    }
    await admin.end({ timeout: 5 });
  }
}
