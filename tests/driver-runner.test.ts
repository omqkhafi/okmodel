import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, expect } from "bun:test";

import { failedCases } from "../src/tooling/driver-report.js";
import { driverRunnerPath } from "../src/tooling/driver-test.js";
import { CommandFinished } from "../src/tooling/cli/outcome.js";
import { schemaFor, schemaProblems } from "../src/tooling/cli/schema.js";
import { run } from "../src/tooling/migrate/commands.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "okm-driver-runner-"));
  roots.push(root);
  return root;
}

function buildRunner(root: string): string {
  const entry = join(import.meta.dir, "..", "packages", "harness", "src", "driver-run.ts");
  const built = Bun.spawnSync({
    cmd: [
      "bun",
      "build",
      entry,
      "--outdir",
      root,
      "--format",
      "esm",
      "--target",
      "node",
      "--splitting",
      "--chunk-naming=shared/[hash].js",
      "--external",
      "postgres",
      "--external",
      "@electric-sql/pglite",
      "--external",
      "pg",
      "--external",
      "bun",
      "--external",
      "@neondatabase/serverless",
    ],
    cwd: join(import.meta.dir, ".."),
  });
  expect(built.exitCode).toBe(0);
  return join(root, "driver-run.js");
}

test("a shared chunk finds driver-run.js under dist/tooling", () => {
  const root = scratch();
  const shared = join(root, "dist", "shared");
  const tooling = join(root, "dist", "tooling");
  mkdirSync(shared, { recursive: true });
  mkdirSync(tooling, { recursive: true });
  writeFileSync(join(tooling, "driver-run.js"), "");
  expect(driverRunnerPath(shared)).toBe(join(tooling, "driver-run.js"));
});

test("a file beside the module is the runner when the source tree is absent", () => {
  const here = scratch();
  writeFileSync(join(here, "driver-run.js"), "");
  expect(driverRunnerPath(here)).toBe(join(here, "driver-run.js"));
});

test("the packed bun driver loads its chunk and maps the pool config", () => {
  const outfile = buildRunner(scratch());
  const built = readFileSync(outfile, "utf8");
  const source = readFileSync(
    join(import.meta.dir, "..", "packages", "harness", "src", "driver-run.ts"),
    "utf8",
  );
  const branch = source.slice(
    source.indexOf('typeof Bun === "undefined"'),
    source.indexOf("function networked"),
  );
  const specs = [...built.matchAll(/import\("(\.\/shared\/[^"]+\.js)"\)/g)].map(
    (match) => match[1] ?? "",
  );
  expect(built.includes('from "bun"')).toBe(false);
  expect(specs.length).toBeGreaterThan(0);
  for (const spec of specs) expect(existsSync(join(outfile, "..", spec))).toBe(true);
  const shared = join(outfile, "..", "shared");
  const bunChunk = readdirSync(shared).find((name) =>
    readFileSync(join(shared, name), "utf8").includes('from "bun"'),
  );
  expect(bunChunk).toBeTruthy();
  expect(branch).toContain("url: config.url ?? url");
  expect(branch).toContain("searchPath: config.schema");
  expect(branch).toContain("timeouts: config.timeouts");
});

test("the packed runner does not statically import bun", () => {
  const outfile = buildRunner(scratch());
  expect(readFileSync(outfile, "utf8").includes('from "bun"')).toBe(false);
});

// The runner is its own bundle: no `catalog-compile.js` sits beside its chunks.
test("the packed runner passes every case on PGlite", () => {
  // Under node_modules, so the externals of the bundle resolve.
  const cache = join(import.meta.dir, "..", "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(join(cache, "okm-driver-runner-"));
  roots.push(root);
  const ran = Bun.spawnSync({ cmd: [process.execPath, buildRunner(root), "pglite"], cwd: root });
  const report = ran.stdout.toString();
  expect(failedCases(report)).toEqual([]);
  expect(ran.exitCode, ran.stderr.toString()).toBe(0);
  expect(report).toContain("\tpass\t");
}, 180_000);

/** A driver module whose `open` and `connect` throw, so every case fails with the same text. */
function brokenDriver(): string {
  const driver = join(scratch(), "broken-driver.js");
  writeFileSync(
    driver,
    [
      "export default {",
      '  name: "broken",',
      "  memory: true,",
      '  capabilities: { transactions: "none", stream: false, listen: false, cancel: false },',
      '  open() { throw new Error("broken on purpose"); },',
      '  connect() { throw new Error("broken on purpose"); },',
      "};",
      "",
    ].join("\n"),
  );
  return driver;
}

test("okm driver test prints the report when a case fails", async () => {
  let out = "";
  const failure = await run(["driver", "test", brokenDriver()], {
    stdout: (text) => {
      out += text;
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(String(failure)).toContain("conformance case(s) failed");
  expect(out).toContain("driver broken\n");
  expect(failedCases(out)[0]).toEndWith(": broken on purpose");
}, 120_000);

test("okm driver test --json lists the failed cases and still fails", async () => {
  let out = "";
  const failure = await run(["driver", "test", brokenDriver(), "--json"], {
    stdout: (text) => {
      out += text;
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(CommandFinished);
  expect(failure instanceof CommandFinished ? failure.exitCode : 0).not.toBe(0);
  const envelope: {
    ok: boolean;
    exit: number;
    data: { text: string; failed: string[] };
    errors: { summary: string }[];
  } = JSON.parse(out);
  expect(envelope.ok).toBe(false);
  expect(envelope.exit).not.toBe(0);
  expect(envelope.errors[0]?.summary).toContain("conformance case(s) failed");
  expect(envelope.data.text).toContain("driver broken\n");
  expect(envelope.data.failed.length).toBeGreaterThan(0);
  expect(envelope.data.failed).toEqual(failedCases(envelope.data.text));
  expect(envelope.data.failed[0]).toEndWith(": broken on purpose");
  expect(schemaProblems(schemaFor("driver test"), envelope.data)).toEqual([]);
}, 120_000);

test("a source checkout prefers driver-run.ts", () => {
  const root = scratch();
  const here = join(root, "src", "tooling");
  const source = join(root, "packages", "harness", "src", "driver-run.ts");
  mkdirSync(here, { recursive: true });
  mkdirSync(join(root, "packages", "harness", "src"), { recursive: true });
  writeFileSync(source, "");
  writeFileSync(join(here, "driver-run.js"), "");
  expect(driverRunnerPath(here)).toBe(source);
});
