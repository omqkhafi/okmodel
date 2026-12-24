/**
 * Learning-path, cheat-sheet, and schema examples on a real Postgres.
 *
 * Stdout is the handbook fence. Every complete `schema()` program on a
 * handbook page runs the closed loop: `generate init`, `migrate apply`,
 * `check`, `migrate verify`, then `pull` into an empty directory and `check`
 * on that project. A fence without `schema()` stays type-checked by the docs
 * code check. A fence that has `schema()` and is not a program is skipped
 * and counted with its reason. A refusal whose OKM code the page names is
 * a pass before the first apply, so a floor such as OKM1812 is asserted on
 * an old major. A program that needs an extension the topology image lacks
 * is skipped and counted. The gate without Docker skips the file.
 *
 * A complete program may own two output fences on its page: a text fence titled
 * `<program>.plan.out` shows `okm migrate plan` and one titled `<program>.check.out` shows
 * `okm check`, both run on the empty database before the first apply. Each is compared with the
 * real output. `OKM_DOCS_PAGE=schema/indexes.mdx,schema/views.mdx` runs only those pages.
 * The programs run in `OKM_DOCS_WORKERS` processes (default: the CPU count, up to 4).
 * `OKM_DOCS_SHARD=1/2` runs every second program (`scripts/docs-shard.ts`), and the other tests of
 * this file run on shard 1 only. Unset runs everything.
 *
 * A program that passed is not run again while nothing that can change its result has changed:
 * `scripts/docs-loop-cache.ts` keys a pass on the program, its output fences, the code, the server,
 * and Bun. `OKM_DOCS_CACHE=0` and `CI` turn it off. `OKM_DOCS_FAILED=1` runs only the programs that
 * failed last time, which also run first on any run. A full pass before a push is `OKM_DOCS_CACHE=0`.
 *
 * A text fence titled `<program>.out` has to be printed by the program: an exported runner with a
 * `console.log`, so that output is compared and cannot be typed by hand.
 *
 * A program fence with a bare `roles` flag (```` ```ts title="x.ts" roles ````) runs with the docs roles
 * and its grants are applied; `pull` does not write grants, so the pulled-project steps are left out.
 *
 * A shell fence titled `<name>.sh` whose lines are `okm` commands, and a text fence titled
 * `<name>.sh.out`, run in the project the nearest complete program above them applied; the
 * output is compared. A `defineConfig` snippet with no `schema()` is written as
 * `okmodel.config.ts` and has to pass `okm migrate status`, or print the text fence titled
 * `<snippet>.out`, such as `roles.config.out` for `roles.config.ts`.
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { ensurePgvector, pgvectorImage } from "../packages/harness/src/pgvector-install.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { postgresVersionFromEnv } from "../packages/harness/src/version.js";
import { openDocsLoopCache } from "../scripts/docs-loop-cache.js";
import {
  docsPrograms,
  handbookPages,
  parseDocsPages,
  parseDocsShard,
  shardOf,
  type DocsProgram,
} from "../scripts/docs-shard.js";
import { packageSourceImports } from "../scripts/handbook-imports.js";
import {
  capturedOutputs,
  cliFences,
  fragmentReason,
  handbookFences,
  orphanedOutputs,
  rewritePackageImports,
  shownOutput,
} from "../site/lib/handbook-fences.js";
import { closedLoop, withProject } from "./closed-loop.js";
import { outputFence, programId, runProgram, type ProgramResult } from "./docs-program.js";
import { runOkmStreams, type RanStreams } from "./okm-run.js";

const root = join(import.meta.dir, "..");
const docs = join(root, "site/content/docs");
const gate = await loadPostgresGate();

const imports = packageSourceImports(root);
const only = parseDocsPages(process.env.OKM_DOCS_PAGE);
const shard = parseDocsShard(process.env.OKM_DOCS_SHARD);

/** The tests that are not dealt by program. Only shard 1 runs them. */
const wholeFileTest: typeof postgresTest = (...args) => {
  if (shard === undefined || shard.index === 1) postgresTest(...args);
};

let pgvectorProof: ReturnType<typeof ensurePgvector> | undefined;

/** The `pgvector/pgvector` server the proof tests use, started on first need. */
function pgvectorServer(): ReturnType<typeof ensurePgvector> {
  pgvectorProof ??= ensurePgvector();
  return pgvectorProof;
}

wholeFileTest(
  gate,
  "the learning path and the cheat sheet match the handbook output",
  async () => {
    const query = readFileSync(join(docs, "start/first-query.mdx"), "utf8");
    await runPush(query, "query.ts", "query.out", "push.out");
    const sheet = readFileSync(join(docs, "start/cheat-sheet.mdx"), "utf8");
    await runPush(sheet, "calls.ts", "calls.out");
    await runProduction(readFileSync(join(docs, "start/production.mdx"), "utf8"));
    const rows = readFileSync(join(docs, "schema/required-rows.mdx"), "utf8");
    await runPush(rows, "rows.ts", "rows.out");
  },
  90_000,
);

postgresTest(
  gate,
  "every complete schema program on a handbook page runs the closed loop",
  async () => {
    const extensions = new Map<string, number>();
    const unexpected: string[] = [];
    const refusals: string[] = [];
    const fragments = new Map<string, number>();
    for (const file of handbookPages(docs, only)) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(docs.length + 1);
      for (const title of orphanedOutputs(text)) unexpected.push(`${rel} ${title} has no program`);
      for (const fence of handbookFences(text)) {
        const reason = fragmentReason(fence.body);
        if (reason !== undefined) fragments.set(reason, (fragments.get(reason) ?? 0) + 1);
      }
    }
    const samples = docsPrograms(docs, only);
    const dealt = shardOf(samples, shard);
    const major = postgresVersionFromEnv();
    const cache = await openDocsLoopCache({
      root,
      major,
      serverVersion: async () => {
        const sql = openPostgres();
        try {
          return String((await sql.unsafe("show server_version"))[0]?.server_version);
        } finally {
          await sql.end({ timeout: 5 });
        }
      },
    });
    const byId = new Map(dealt.map((sample) => [programId(sample), sample]));
    const queue = cache.arrange([...byId.keys()]);
    let passed = 0;
    let failures = 0;
    let cached = 0;
    let ran = 0;
    let compared = 0;
    let shown = 0;
    let refused = 0;
    let onPgvector = 0;
    const keys = new Map<string, string>();
    const todo: string[] = [];
    for (const id of queue) {
      const sample = byId.get(id) as DocsProgram;
      const key = cache.key([
        sample.title,
        sample.body,
        String(sample.roles),
        outputFence(sample.text, sample.title) ?? "",
        ...capturedOutputs(sample.text, sample.title).flatMap((output) => [
          output.title,
          output.argv.join(" "),
          output.expected,
        ]),
      ]);
      keys.set(id, key);
      if (cache.hit(id, key, pgvectorImage())) cached += 1;
      else todo.push(id);
    }
    const judge = (id: string, result: ProgramResult, image: string | null): void => {
      const sample = byId.get(id) as DocsProgram;
      shown += result.shown;
      ran += result.ran;
      compared += result.compared;
      if (result.kind === "refused") {
        refused += 1;
        refusals.push(`${sample.rel} ${sample.title} ${result.code ?? ""}`);
      }
      if (result.extension !== undefined) {
        extensions.set(result.extension, (extensions.get(result.extension) ?? 0) + 1);
      }
      unexpected.push(...result.problems);
      if (result.problems.length > 0) {
        failures += 1;
        cache.fail(id);
      } else if (result.kind === "passed") {
        passed += 1;
        cache.pass(id, keys.get(id) ?? "", image);
      } else cache.forget(id);
    };
    // The topology image has no pgvector. A program that needs it runs again here, on the proof
    // image, after the workers: one process starts that container.
    const needPgvector: { readonly id: string; readonly first: ProgramResult }[] = [];
    await runWorkers(todo, (id, result) => {
      if (result.kind === "refused" && result.code === "OKM1811") {
        needPgvector.push({ id, first: result });
      } else judge(id, result, null);
    });
    for (const { id, first } of needPgvector) {
      const proof = await pgvectorServer();
      if (!proof.ok) {
        judge(id, first, null);
        continue;
      }
      const second = await runProgram(byId.get(id) as DocsProgram, proof.url);
      if (second.kind === "passed") onPgvector += 1;
      judge(id, second, second.kind === "passed" ? pgvectorImage() : null);
    }
    const skipped = (counts: ReadonlyMap<string, number>): string =>
      [...counts.entries()].map(([name, count]) => `${name}=${String(count)}`).join(", ") || "none";
    // Pruning needs every page: a run of some pages must keep what it did not look at.
    const full = only === undefined && shard === undefined;
    cache.finish(full && !cache.failedOnly ? new Set(samples.map(programId)) : undefined);
    console.log(
      `docs schema examples${shard === undefined ? "" : ` shard ${String(shard.index)}/${String(shard.count)}`}: closed loop on ${String(queue.length)} of ${String(samples.length)} complete programs${cache.failedOnly ? " (only the programs that failed last time)" : ""}: passed ${String(passed)} failed ${String(failures)} (exported function run ${String(ran)}, output compared ${String(compared)}, plan and check output compared ${String(shown)}) passed on the pgvector image ${String(onPgvector)} cached ${String(cached)}${cache.enabled ? "" : " (cache off)"} refused ${String(refused)} (${refusals.join("; ")}) skipped for a missing extension ${skipped(extensions)}; fragments skipped ${skipped(fragments)}`,
    );
    expect(unexpected).toEqual([]);
    // Only a full run has a floor: a few pages, or a third of them, can have no program.
    if (!full) return;
    expect(samples.length).toBeGreaterThan(0);
    if (!cache.failedOnly) expect(passed + cached).toBeGreaterThan(5);
  },
  1_800_000,
);

const TRIVIAL_SCHEMA = `import { schema, table, t } from "okmodel/pg";

export default schema({ tables: [table("notes", { id: t.identity() })] });
`;

wholeFileTest(
  gate,
  "every command fence with an output runs against the program above it and prints that output",
  async () => {
    const problems: string[] = [];
    let ran = 0;
    for (const file of handbookPages(docs, only)) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(docs.length + 1);
      for (const fence of cliFences(text)) {
        const database = await createIsolatedDatabase();
        try {
          const program = fence.program?.body ?? TRIVIAL_SCHEMA;
          const outcome = await closedLoop(program, database.url, {
            documented: () => false,
            ...(fence.program?.roles === true ? { roles: true } : {}),
            after: fence.commands,
          });
          if (outcome.kind !== "passed") {
            problems.push(
              `${rel} ${fence.title}: the program above does not run (${outcome.kind})`,
            );
            continue;
          }
          ran += 1;
          const printed = fence.commands
            .map((argv) =>
              shownOutput(outcome.outputs[`after ${argv.join(" ")}`] ?? "", fence.title),
            )
            .join("\n\n");
          if (printed !== fence.expected.trim()) {
            problems.push(
              `${rel} ${fence.title}.out printed ${JSON.stringify(printed)}, the page shows ${JSON.stringify(fence.expected.trim())}`,
            );
          }
        } finally {
          await database.close();
        }
      }
    }
    console.log(`docs command fences: ran ${String(ran)}`);
    expect(problems).toEqual([]);
  },
  600_000,
);

wholeFileTest(
  gate,
  "every defineConfig snippet on a handbook page loads, and prints what the page shows",
  async () => {
    const problems: string[] = [];
    let loaded = 0;
    for (const file of handbookPages(docs, only)) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(docs.length + 1);
      for (const fence of handbookFences(text)) {
        if (!fence.body.includes("defineConfig(") || fence.body.includes("schema(")) continue;
        if (fence.meta.includes("no-check=")) continue;
        const database = await createIsolatedDatabase();
        try {
          const schemaPath = /schema:\s*"\.\/([^"]+)"/.exec(fence.body)?.[1] ?? "schema.ts";
          const files = { [schemaPath]: TRIVIAL_SCHEMA, "okmodel.config.ts": fence.body };
          const ran = await withProject(database.url, files, (project) =>
            project.run(["migrate", "status"]),
          );
          loaded += 1;
          const expected = outputFence(text, fence.title.replace(/\.ts$/, ".ts"))?.trim();
          const printed = shownOutput(ran.out, fence.title);
          if (expected !== undefined) {
            if (printed !== expected) {
              problems.push(
                `${rel} ${fence.title}.out printed ${JSON.stringify(printed)}, the page shows ${JSON.stringify(expected)}`,
              );
            }
          } else if (ran.status !== 0) {
            problems.push(`${rel} ${fence.title} does not load: ${printed.slice(0, 300)}`);
          }
        } finally {
          await database.close();
        }
      }
    }
    console.log(`docs config snippets: loaded ${String(loaded)}`);
    expect(problems).toEqual([]);
  },
  600_000,
);

wholeFileTest(
  gate,
  "okm push of the bookings guide schema, whose exclusions have a where, applies on an empty database and the second push finds no changes",
  async () => {
    const page = readFileSync(join(docs, "guides/bookings.mdx"), "utf8");
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-docs-bookings-"));
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = database.url;
    try {
      writeFence(cwd, "schema.ts", fence(page, "ts", "book.ts"));
      writeFileSync(
        join(cwd, "okmodel.config.ts"),
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: process.env.DATABASE_URL! });\n`,
      );
      const first = await cliProc(cwd, ["push"]);
      expect(first.status, first.stderr).toBe(0);
      const second = await cliProc(cwd, ["push"]);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("no changes");
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

/**
 * Pushes the page schema, runs the script, and compares both outputs.
 *
 * @param page - Handbook source
 * @param script - Script fence title
 * @param scriptOut - Expected stdout fence title
 * @param pushOut - Expected push stdout fence title, when the page has one
 */
async function runPush(
  page: string,
  script: string,
  scriptOut: string,
  pushOut?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-docs-path-"));
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = database.url;
  try {
    writeFence(cwd, "schema.ts", fence(page, "ts", "schema.ts"));
    writeFence(cwd, "okmodel.config.ts", fence(page, "ts", "okmodel.config.ts"));
    const pushed = await cliProc(cwd, ["push"]);
    expect(pushed.status, pushed.stderr).toBe(0);
    if (pushOut !== undefined) expect(pushed.stdout).toBe(fence(page, "text", pushOut));
    const ran = spawnFile(cwd, script, fence(page, "ts", script));
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toBe(fence(page, "text", scriptOut));
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

/**
 * Generates the first migration, applies it, and checks the target.
 *
 * @param page - Production page source
 */
async function runProduction(page: string): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-docs-prod-"));
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = database.url;
  try {
    writeFence(cwd, "schema.ts", fence(page, "ts", "schema.ts"));
    writeFence(cwd, "okmodel.config.ts", fence(page, "ts", "okmodel.config.ts"));
    const generated = await cliProc(cwd, ["generate", "init"]);
    expect(generated.status, generated.stderr).toBe(0);
    const applied = await cliProc(cwd, ["migrate", "apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    const checked = await cliProc(cwd, ["check"]);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toBe(fence(page, "text", "check.out"));
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

/**
 * How many worker processes run the programs: `OKM_DOCS_WORKERS`, else the CPU count up to 4.
 */
function workerCount(): number {
  const value = process.env.OKM_DOCS_WORKERS;
  if (value === undefined || value === "") return Math.min(4, availableParallelism());
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`OKM_DOCS_WORKERS must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

/**
 * Runs the programs in worker processes and hands over each result as it arrives.
 *
 * @param ids - Programs to run, in order
 * @param judge - Receives one result per id
 */
async function runWorkers(
  ids: readonly string[],
  judge: (id: string, result: ProgramResult) => void,
): Promise<void> {
  if (ids.length === 0) return;
  const count = Math.min(workerCount(), ids.length);
  const home = mkdtempSync(join(tmpdir(), "okm-docs-workers-"));
  const list = join(home, "ids.json");
  writeFileSync(list, JSON.stringify(ids));
  const waiting = new Set(ids);
  const workers = Array.from({ length: count }, (_, index) =>
    Bun.spawn(
      [
        process.execPath,
        join(root, "tests/docs-examples.worker.ts"),
        list,
        `${index + 1}/${count}`,
      ],
      {
        cwd: root,
        stdout: "inherit",
        stderr: "inherit",
        ipc(message: { readonly id: string; readonly result: ProgramResult }) {
          waiting.delete(message.id);
          judge(message.id, message.result);
        },
      },
    ),
  );
  try {
    const codes = await Promise.all(workers.map((worker) => worker.exited));
    expect(codes, "a docs worker failed; its error is above").toEqual(codes.map(() => 0));
    expect([...waiting], "programs no worker reported").toEqual([]);
  } finally {
    for (const worker of workers) worker.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * The last fence with this language and title.
 *
 * @param text - Handbook page
 * @param lang - Fence language
 * @param title - Fence title
 */
function fence(text: string, lang: string, title: string): string {
  const pattern = new RegExp(
    `\`\`\`${lang} title="${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\n([\\s\\S]*?)\`\`\``,
    "g",
  );
  let body: string | undefined;
  for (const match of text.matchAll(pattern)) body = match[1];
  if (body === undefined) throw new Error(`missing ${lang} fence ${title}`);
  return body;
}

/**
 * Writes one rewritten fence.
 *
 * @param cwd - Project directory
 * @param name - File name
 * @param body - Fence source
 */
function writeFence(cwd: string, name: string, body: string): void {
  const next = rewritePackageImports(body, imports);
  writeFileSync(join(cwd, name), next.endsWith("\n") ? next : `${next}\n`);
}

/**
 * Runs the local `okm`.
 *
 * @param cwd - Project directory
 * @param argv - Arguments after the program name
 */
function cliProc(cwd: string, argv: readonly string[]): Promise<RanStreams> {
  return runOkmStreams(cwd, argv, { ...process.env, NO_COLOR: "1" });
}

/**
 * Runs one script.
 *
 * @param cwd - Project directory
 * @param name - File name
 * @param body - Fence to write first
 */
function spawnFile(
  cwd: string,
  name: string,
  body: string,
): { status: number | null; stdout: string; stderr: string } {
  writeFence(cwd, name, body);
  const proc = spawnSync("bun", [join(cwd, name)], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
}

test("the import map covers the drivers the examples use", () => {
  expect(imports.some(([specifier]) => specifier === "okmodel/pg")).toBe(true);
  expect(imports.some(([specifier]) => specifier === "okmodel/migrate")).toBe(true);
});
