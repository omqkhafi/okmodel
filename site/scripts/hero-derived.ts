/**
 * Regenerates `lib/hero-derived.json`: what okmodel really does for each hero
 * scenario.
 *
 * For every scenario this writes the base schema to a scratch project, runs the
 * real `okm generate init`, applies the scenario's edit, then runs the real
 * `okm generate` and `okm build`. It records the schema diff, the statements the
 * planner wrote with their class and locks, what the linter printed, and the
 * first change in `.okm/types.d.ts`. Nothing is typed by hand.
 * `hero-derived.site-test.ts` runs it again and fails when the checked-in file
 * differs.
 *
 *   bun site/scripts/hero-derived.ts          # print
 *   bun site/scripts/hero-derived.ts --write  # update lib/hero-derived.json
 *
 * A command scenario is run the same way: the project is written to a scratch
 * directory, the database is PGlite behind a socket (or a real server when
 * `HERO_PG_URL` is set, to compare majors), and the `okm` commands run for real.
 * What they print is recorded, with the normalisations listed on `normalizeCli`.
 *
 * The scratch project imports `src/` directly, so a stale `dist/` cannot skew it.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  applyEdits,
  HERO_BASE_SCHEMA,
  heroSpecs,
  type HeroCliRun,
  type HeroDerived,
  type HeroDerivedCli,
  type HeroDerivedMigrate,
  type HeroDerivedQuery,
  type HeroDiffRow,
  type HeroFinding,
  type HeroMigrateSpec,
  type HeroQueryError,
  type HeroRule,
  type HeroStep,
} from "../lib/hero";
import { HERO_CLI_CONFIG, type HeroCliSpec } from "../lib/hero-cli";
import type { HeroQuerySpec } from "../lib/hero-queries";
import { repoRoot, siteRoot } from "../lib/repo";

/** Rows of context kept around a change in the schema diff. */
const CONTEXT = 2;
/** Changed type lines shown before the rest are counted. */
const TYPE_ROWS = 4;

/** Published specifier to source file, read from the package's own export map. */
function specifierMap(root: string): ReadonlyArray<readonly [string, string]> {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    exports: Record<string, { import?: string } | string>;
  };
  const out: Array<readonly [string, string]> = [];
  for (const [key, target] of Object.entries(manifest.exports)) {
    const file = typeof target === "string" ? target : target.import;
    if (key === "." || file === undefined || !file.startsWith("./dist/")) continue;
    out.push([`okmodel/${key.slice(2)}`, join(root, file.replace("./dist/", "src/").replace(/\.js$/, ".ts"))]);
  }
  return out;
}

/** Point a published specifier at the source file behind it. */
function fromSource(text: string, root: string): string {
  let out = text;
  for (const [specifier, path] of specifierMap(root)) out = out.replaceAll(`"${specifier}"`, `"${path}"`);
  return out;
}

/** Back to what a reader sees: the published specifier, not a scratch path. */
function toPublished(text: string, root: string): string {
  let out = text;
  for (const [specifier, path] of specifierMap(root)) out = out.replaceAll(path, specifier);
  return out;
}

/** Run the CLI. A non-zero exit is not an error here: the linter exits non-zero on a finding. */
function okm(
  root: string,
  cwd: string,
  args: readonly string[],
): { readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync(["bun", join(root, "src/tooling/cli.ts"), ...args], {
    cwd,
    stderr: "pipe",
    stdout: "pipe",
  });
  return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/** Every row of a line diff, by longest common subsequence. */
function lineDiff(before: readonly string[], after: readonly string[]): HeroDiffRow[] {
  const table: number[][] = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        before[i] === after[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const rows: HeroDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      rows.push({ n: j + 1, mark: "ctx", text: before[i]! });
      i += 1;
      j += 1;
    } else if (i < before.length && (j === after.length || table[i + 1]![j]! >= table[i]![j + 1]!)) {
      // On a tie the removal comes first, as in any diff.
      rows.push({ n: null, mark: "del", text: before[i]! });
      i += 1;
    } else {
      rows.push({ n: j + 1, mark: "add", text: after[j]! });
      j += 1;
    }
  }
  return rows;
}

/** Keep {@link CONTEXT} rows around each change and fold the rest. */
function withContext(rows: readonly HeroDiffRow[]): HeroDiffRow[] {
  const keep = rows.map((row) => row.mark !== "ctx");
  const near = keep.map((_, index) =>
    keep.some((changed, other) => changed && Math.abs(other - index) <= CONTEXT),
  );
  const out: HeroDiffRow[] = [];
  let hidden = 0;
  rows.forEach((row, index) => {
    if (near[index]) {
      if (hidden > 0) out.push({ n: null, mark: "fold", text: `${hidden} unchanged ${hidden === 1 ? "line" : "lines"}` });
      hidden = 0;
      out.push(row);
    } else {
      hidden += 1;
    }
  });
  if (hidden > 0) out.push({ n: null, mark: "fold", text: `${hidden} unchanged ${hidden === 1 ? "line" : "lines"}` });
  return out;
}

/** The first run of changed type lines, labelled by the interface it sits in. */
function typesChange(before: string, after: string): HeroDerivedMigrate["types"] {
  const rows = lineDiff(before.split("\n"), after.split("\n"));
  const changed = rows.filter((row) => row.mark !== "ctx");
  if (changed.length === 0) return null;
  let start = rows.findIndex((row) => row.mark !== "ctx");
  // `Rows` is the map of every table. When a new table lands, show the table's own interface.
  if (/^export interface Rows\b/.test(rows[start]!.text)) {
    const own = rows.findIndex((row, index) => index > start && /^export interface (?!Rows\b)\w+/.test(row.text));
    if (own > start) start = own;
  }
  let end = start;
  while (end < rows.length && rows[end]!.mark !== "ctx") end += 1;
  let label = "types";
  for (let index = start; index >= 0; index -= 1) {
    const found = /export interface (\w+)/.exec(rows[index]!.text);
    if (found !== null) {
      label = found[1]!;
      break;
    }
  }
  const run = rows.slice(start, end);
  return { label, rows: run.slice(0, TYPE_ROWS), more: changed.length - Math.min(run.length, TYPE_ROWS) };
}

/** Statements of a migration file: the header the file gives each, then the SQL. */
function parseMigration(sql: string): { class: "expand" | "contract"; steps: HeroStep[] } {
  const blocks = sql.trim().split(/\n\n+(?=-- )/);
  const head = blocks.shift() ?? "";
  const fileClass = /^-- class: (expand|contract)$/m.exec(head)?.[1];
  if (fileClass !== "expand" && fileClass !== "contract") throw new Error("migration has no class");
  const steps = blocks.map((block): HeroStep => {
    const lines = block.split("\n");
    const header = lines.filter((line) => line.startsWith("-- "));
    const read = (key: string): string | undefined =>
      header.find((line) => line.startsWith(`-- ${key}: `))?.slice(`-- ${key}: `.length);
    const stepClass = read("class");
    const kind = read("kind");
    const lock = read("lock");
    if ((stepClass !== "expand" && stepClass !== "contract") || kind === undefined || lock === undefined) {
      throw new Error(`migration step has no class, kind, or lock:\n${block}`);
    }
    const weight = read("weight");
    if (weight !== undefined && weight !== "blocking" && weight !== "rewrite") {
      throw new Error(`migration step has an unknown weight ${weight}`);
    }
    return {
      class: stepClass,
      kind,
      lock,
      transactional: read("transactional") !== "false",
      ...(weight === undefined ? {} : { weight }),
      sql: lines.filter((line) => !line.startsWith("-- ")).join("\n").trim(),
    };
  });
  return { class: fileClass, steps };
}

/** One linter line. It may sit after `error OKM1510:` on the same line. */
const FINDING_LINE = /(error|warning) (OKM\d+) step (\d+): (.*?) -- fix: (.*)$/;

/**
 * Findings `okm generate` printed.
 *
 * Warnings are lines on stdout. Error findings are inside the OKM1510 text
 * on stderr, and the first one shares that line (`error OKM1510: error OKM1528 step 1: ...`).
 *
 * @param stdout - What the command wrote to stdout
 * @param stderr - What the command wrote to stderr
 * @returns Findings from both, stdout first
 */
export function findingsFromCli(stdout: string, stderr: string): HeroFinding[] {
  const findings: HeroFinding[] = [];
  for (const line of `${stdout}\n${stderr}`.split("\n")) {
    const found = FINDING_LINE.exec(line.trim());
    if (found === null) continue;
    findings.push({
      severity: found[1] as HeroFinding["severity"],
      code: found[2]!,
      step: Number(found[3]),
      message: found[4]!,
      fix: found[5]!,
    });
  }
  return findings;
}

function migrate(root: string, spec: HeroMigrateSpec): HeroDerivedMigrate {
  const base = spec.base ?? HERO_BASE_SCHEMA;
  const dir = mkdtempSync(join(tmpdir(), "okm-hero-"));
  try {
    mkdirSync(join(dir, "migrations"));
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      fromSource(
        `import { defineConfig } from "okmodel/migrate";\nexport default defineConfig({ schema: "./schema.ts", database: "postgres://u:p@localhost:5432/db"${spec.config === undefined ? "" : `, ${spec.config}`} });\n`,
        root,
      ),
    );
    writeFileSync(join(dir, "schema.ts"), fromSource(base, root));
    okm(root, dir, ["generate", "init"]);
    okm(root, dir, ["build"]);
    const typesBefore = readFileSync(join(dir, ".okm/types.d.ts"), "utf8");

    const edited = applyEdits(spec);
    writeFileSync(join(dir, "schema.ts"), fromSource(edited, root));
    const printed = okm(root, dir, ["generate", spec.name]);
    // A step `okm migrate apply` refuses is not written until it is acknowledged. The
    // findings the reader sees are the refusal's. The file comes from the second run.
    const codes = [...new Set([...printed.stderr.matchAll(/^error (OKM\d{4}) step /gm)].map((hit) => hit[1]))];
    if (printed.stderr.includes("Nothing was written.") && codes.length > 0) {
      okm(root, dir, [
        "generate",
        spec.name,
        ...codes.flatMap((code) => ["--allow", `${code}=${spec.id} shows the finding`]),
      ]);
    }
    okm(root, dir, ["build"]);
    const typesAfter = readFileSync(join(dir, ".okm/types.d.ts"), "utf8");

    // `generate init` writes nothing for a schema with no tables, so the number is not fixed.
    const file = readdirSync(join(dir, "migrations")).find((name) => name.endsWith(`_${spec.name}.sql`));
    if (file === undefined) {
      throw new Error(
        `${spec.id}: okm generate wrote no ${spec.name} migration\n${printed.stdout}${printed.stderr}`,
      );
    }
    const migration = parseMigration(readFileSync(join(dir, "migrations", file), "utf8"));
    return {
      kind: "migrate",
      id: spec.id,
      diff: withContext(lineDiff(base.trimEnd().split("\n"), edited.trimEnd().split("\n"))),
      plan: { file: `migrations/${file}`, class: migration.class, steps: migration.steps },
      lint: findingsFromCli(toPublished(printed.stdout, root), toPublished(printed.stderr, root)),
      types: typesChange(typesBefore, typesAfter),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Break a statement before each top-level clause, so it reads in a panel. */
function formatSql(text: string): string {
  const clauses = /^(from|left join|inner join|join|where|group by|order by|limit|offset|on conflict|returning|values|having|union)\b/i;
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    } else if (
      depth === 0 &&
      ch === " " &&
      clauses.test(text.slice(i + 1)) &&
      !/(left|right|inner|cross|full)$/i.test(out)
    ) {
      out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/** How many rows of a list a result shows. */
const RESULT_ROWS = 4;

/** A value on one line: `{ id: "1", name: "Ada" }`. */
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const plain = Object.getPrototypeOf(value) === Object.prototype;
    if (!plain) return JSON.stringify(String(value));
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return `{ ${entries.map(([key, item]) => `${key}: ${inline(item)}`).join(", ")} }`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** A returned value as text: a list one row a line, an object one key a line. */
function block(value: unknown, indent: string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const shown = value.slice(0, RESULT_ROWS).map((item) => `${indent}  ${inline(item)},`);
    if (value.length > RESULT_ROWS) shown.push(`${indent}  // ${value.length - RESULT_ROWS} more rows`);
    return `[\n${shown.join("\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    return `{\n${entries.map(([key, item]) => `${indent}  ${key}: ${block(item, `${indent}  `)},`).join("\n")}\n${indent}}`;
  }
  return inline(value);
}

/** Rows a call returned, when it returns a list or a page (`items`). */
function rowCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === "object" && "items" in value && Array.isArray(value.items)) {
    return value.items.length;
  }
  return null;
}

/** The query scenario's code as shown: the model lines, then the call(s). */
function queryCode(spec: HeroQuerySpec): HeroDiffRow[] {
  if (spec.limits === undefined && !spec.schema.includes(spec.model)) {
    throw new Error(`${spec.id}: model is not a part of the schema`);
  }
  if (spec.limits !== undefined && !spec.model.includes("limits:")) {
    throw new Error(`${spec.id}: a limits scenario must show limits in the model`);
  }
  const rows: HeroDiffRow[] = [];
  let n = 1;
  for (const text of spec.model.split("\n")) rows.push({ n: n++, mark: "ctx", text });
  rows.push({ n: n++, mark: "ctx", text: "" });
  if (spec.refuse !== undefined) {
    for (const text of `await ${spec.refuse};`.split("\n")) rows.push({ n: n++, mark: "hot", text });
    rows.push({ n: n++, mark: "ctx", text: "" });
  }
  const binding = spec.expectError === true || spec.refuse !== undefined ? "await" : "const rows = await";
  for (const text of `${binding} ${spec.expr};`.split("\n")) rows.push({ n: n++, mark: "hot", text });
  return rows;
}

/** Turn a thrown OkmError into the shape the stage shows. */
function asError(value: unknown): HeroQueryError {
  if (typeof value !== "object" || value === null) throw new Error("expected an OkmError");
  const record = value as { code?: unknown; message?: unknown; fix?: { summary?: unknown } };
  if (typeof record.code !== "string" || typeof record.message !== "string") {
    throw new Error("expected an OkmError with code and message");
  }
  const fix = record.fix?.summary;
  if (typeof fix !== "string") throw new Error(`OkmError ${record.code} has no fix`);
  return { code: record.code, message: record.message, fix };
}

/**
 * Reads and writes both expose `.sql()`, but a write returns `{ statements }`.
 * The hero shows one statement.
 */
function normalizeSql(sql: unknown): { text: string; params: unknown[] } {
  if (typeof sql !== "object" || sql === null) {
    throw new Error(`sql() returned ${String(sql)}`);
  }
  if ("text" in sql && typeof (sql as { text: unknown }).text === "string") {
    const params = (sql as { params?: unknown }).params;
    return { text: (sql as { text: string }).text, params: Array.isArray(params) ? params : [] };
  }
  const statements = (sql as { statements?: unknown }).statements;
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new Error("sql() returned no statement");
  }
  return normalizeSql(statements[0]);
}

/** Result text for a refused call: the code, message, and fix from the run. */
function errorBlock(error: HeroQueryError): string {
  return `OkmError ${error.code}: ${error.message}\nfix: ${error.fix}`;
}

function query(root: string, spec: HeroQuerySpec): HeroDerivedQuery {
  const dir = mkdtempSync(join(tmpdir(), "okm-hero-"));
  try {
    const driver = specifierMap(root).find(([specifier]) => specifier === "okmodel/pg/pglite")?.[1];
    const testing = specifierMap(root).find(([specifier]) => specifier === "okmodel/testing")?.[1];
    // createClient is not a package export; the hero runner loads it from source.
    const createClientPath = join(root, "src/runtime/client.ts");
    const errorPath = join(root, "src/contracts/error.ts");
    if (driver === undefined || testing === undefined) throw new Error("package exports lost pglite or testing");
    const limitsLiteral =
      spec.limits === undefined ? "undefined" : JSON.stringify(spec.limits, null, 2);
    const refuseBlock =
      spec.refuse === undefined
        ? "let refused = null;\n"
        : `let refused = null;
try {
  await ${spec.refuse};
  throw new Error(${JSON.stringify(`${spec.id}: refuse call was expected to throw`)});
} catch (caught) {
  if (!(caught instanceof OkmError)) throw caught;
  refused = { code: caught.code, message: caught.message, fix: caught.fix };
}
`;
    const callBlock =
      spec.expectError === true
        ? `let sql = { text: "", params: [] };
let rules = [];
let result = null;
let thrown = null;
try {
  const call = ${spec.expr};
  await call;
  throw new Error(${JSON.stringify(`${spec.id}: call was expected to throw`)});
} catch (caught) {
  if (!(caught instanceof OkmError)) throw caught;
  thrown = { code: caught.code, message: caught.message, fix: caught.fix };
  result = thrown;
}
`
        : `const call = ${spec.expr};
const sql = await call.sql();
const info = await call.inspect();
const rules = info.rules;
const result = await call;
const thrown = null;
`;
    writeFileSync(
      join(dir, "run.ts"),
      `${fromSource(spec.schema, root)}
import { open } from "${driver}";
import { testing } from "${testing}";
import { createClient } from "${createClientPath}";
import { OkmError } from "${errorPath}";

const pool = await open();
const harness = await testing(app, { driver: pool });
const db = ${
        spec.limits === undefined
          ? "harness.db"
          : `createClient(app, pool, { ownsPool: false, limits: ${limitsLiteral} })`
      };
${spec.limits === undefined ? "" : "await db.connected;\n"}${fromSource(spec.seed, root)}
${refuseBlock}${callBlock}
console.log("@@" + JSON.stringify({ sql, rules, result, refused, thrown }, (_key, value) => (typeof value === "bigint" ? value.toString() : value)));
await harness.close();
`,
    );
    const run = Bun.spawnSync(["bun", "run.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const line = run.stdout.toString().split("\n").find((item) => item.startsWith("@@"));
    if (line === undefined) throw new Error(`${spec.id}: the query did not run\n${run.stderr.toString()}`);
    const out = JSON.parse(line.slice(2)) as {
      sql: unknown;
      rules: HeroRule[] | undefined;
      result: unknown;
      refused: { code: string; message: string; fix: { summary: string } } | null;
      thrown: { code: string; message: string; fix: { summary: string } } | null;
    };
    const error =
      out.thrown !== null
        ? asError(out.thrown)
        : out.refused !== null
          ? asError(out.refused)
          : null;
    if (spec.expectError === true && error === null) {
      throw new Error(`${spec.id}: expected an OkmError`);
    }
    if (spec.refuse !== undefined && out.refused === null) {
      throw new Error(`${spec.id}: refuse call did not throw`);
    }
    if (error !== null && spec.expectError === true) {
      return {
        kind: "query",
        id: spec.id,
        code: queryCode(spec),
        sql: { text: "", params: [] },
        result: { text: errorBlock(error), count: null },
        rules: [],
        error,
      };
    }
    const sql = normalizeSql(out.sql);
    const rules = out.rules ?? [];
    return {
      kind: "query",
      id: spec.id,
      code: queryCode(spec),
      sql: { text: formatSql(sql.text), params: sql.params.map((param) => String(param)) },
      result: { text: block(out.result, ""), count: rowCount(out.result) },
      rules: rules.map(({ rule, contribution, provenance }) => ({ rule, contribution, provenance })),
      error,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A free TCP port on the loopback interface. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

/** A scratch database the CLI can reach, and the way to run SQL on it. */
interface HeroDatabase {
  readonly url: string;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * A fresh database for one command scenario. PGlite behind a socket by
 * default, so no server is needed. `HERO_PG_URL` names an admin URL of a real
 * server instead, to run the same scenarios on another major.
 */
async function openDatabase(): Promise<HeroDatabase> {
  const admin = process.env.HERO_PG_URL;
  if (admin !== undefined && admin !== "") {
    const { SQL } = await import("bun");
    const name = `hero_${Math.random().toString(36).slice(2, 10)}`;
    const control = new SQL(admin);
    await control.unsafe(`create database ${name}`);
    const url = new URL(admin);
    url.pathname = `/${name}`;
    const sql = new SQL(url.toString());
    return {
      url: url.toString(),
      exec: async (text) => {
        await sql.unsafe(text);
      },
      close: async () => {
        await sql.close();
        await control.unsafe(`drop database ${name} with (force)`);
        await control.close();
      },
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const db = await PGlite.create();
  const port = await freePort();
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 16 });
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    exec: async (text) => {
      await db.exec(text);
    },
    close: async () => {
      await server.stop();
      await db.close();
    },
  };
}

/** Single-quote a word for `sh`. */
function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Run the CLI as a person would see it: stdout and stderr in the order the
 * CLI wrote them. Asynchronous, because PGlite answers from this process.
 */
async function okmShown(
  root: string,
  dir: string,
  database: string,
  args: readonly string[],
): Promise<{ readonly exit: number; readonly output: string }> {
  const bun = process.execPath;
  linkProject(dir, root);
  const proc = Bun.spawn(
    ["sh", "-c", `${shellQuote(bun)} ${shellQuote(join(root, "src/tooling/cli.ts"))} ${args.map(shellQuote).join(" ")} 2>&1`],
    {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        // No formatter on the path, so `okm pull` writes the same files everywhere.
        PATH: `${dirname(bun)}:/usr/bin:/bin`,
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, ".config"),
        DATABASE_URL: database,
        NO_COLOR: "1",
        CI: "1",
      },
    },
  );
  const output = await new Response(proc.stdout).text();
  const exit = await proc.exited;
  return { exit, output };
}

/**
 * What the output of a command scenario is cleaned of. Each is a value that
 * changes with the machine, never a line of what the CLI decided:
 *
 * 1. The scratch directory becomes `.`, so `config:` and migration paths read
 *    from the project root.
 * 2. The `notice: oxfmt missing` line is dropped. It depends on whether a
 *    formatter is installed where the tests run.
 * 3. With `HERO_PG_URL`, the server major is read as the PGlite major, so a
 *    run on another major compares with the checked-in file.
 *
 * @param text - Output as the CLI wrote it
 * @param dir - Scratch project directory
 */
export function normalizeCli(text: string, dir: string): string {
  let out = text;
  const roots = new Set([dir]);
  try {
    roots.add(realpathSync(dir));
  } catch {
    // The directory is gone, so only the name the caller gave can appear.
  }
  for (const root of roots) out = out.replaceAll(root, ".");
  out = out
    .split("\n")
    .filter((line) => !line.startsWith("notice: oxfmt missing"))
    .join("\n");
  if (process.env.HERO_PG_URL !== undefined && process.env.HERO_PG_URL !== "") {
    out = out.replace(/PostgreSQL \d+\b/g, "PostgreSQL 19");
  }
  return out.trimEnd();
}

/** Point every `okmodel/*` specifier in the project's `.ts` files at the source, as the schema already is. */
function linkProject(dir: string, root: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const folder = entry.parentPath.slice(dir.length);
    if (!entry.isFile() || !entry.name.endsWith(".ts") || folder.includes("node_modules") || folder.includes(".okm")) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, "utf8");
    const linked = fromSource(text, root);
    if (linked !== text) writeFileSync(path, linked);
  }
}

/** Rows of a file or SQL text for the left panel. */
function plainRows(text: string): HeroDiffRow[] {
  return text
    .trimEnd()
    .split("\n")
    .map((line, index) => ({ n: index + 1, mark: "ctx" as const, text: line }));
}

async function cli(root: string, spec: HeroCliSpec): Promise<HeroDerivedCli> {
  const dir = mkdtempSync(join(tmpdir(), "okm-hero-"));
  const database = await openDatabase();
  try {
    // Imports in the project (a Drizzle schema, say) resolve against the site's install.
    symlinkSync(join(siteRoot(), "node_modules"), join(dir, "node_modules"));
    const files: Record<string, string> = { "okmodel.config.ts": HERO_CLI_CONFIG, ...spec.files };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), fromSource(text, root));
    }
    mkdirSync(join(dir, "migrations"), { recursive: true });
    const shownSql = spec.steps.flatMap((step) => ("sql" in step && step.shown === true ? [step.sql] : []));
    for (const step of spec.steps) {
      if ("sql" in step) {
        await database.exec(step.sql);
        continue;
      }
      const ran = await okmShown(root, dir, database.url, step.okm);
      if (ran.exit !== 0) throw new Error(`${spec.id}: setup \`okm ${step.okm.join(" ")}\` exited ${ran.exit}\n${ran.output}`);
    }

    let start: HeroDerivedCli["start"];
    if (spec.input.kind === "sql") {
      if (shownSql.length !== 1) throw new Error(`${spec.id}: exactly one step must set shown`);
      start = { file: "database", lang: "sql", rows: plainRows(shownSql[0]!) };
    } else {
      const change = spec.input;
      const path = join(dir, change.path);
      const text = readFileSync(path, "utf8");
      const before = toPublished(text, root);
      if (change.kind === "file") {
        start = { file: change.path, lang: change.lang, rows: plainRows(before) };
      } else {
        const first = text.indexOf(change.find);
        if (first < 0 || text.indexOf(change.find, first + 1) >= 0) {
          throw new Error(`${spec.id}: edit must match exactly once: ${change.find}`);
        }
        const edited = text.replace(change.find, () => change.replace);
        writeFileSync(path, edited);
        start = {
          file: change.path,
          lang: change.lang,
          rows: withContext(lineDiff(before.trimEnd().split("\n"), toPublished(edited, root).trimEnd().split("\n"))),
        };
      }
    }

    const runs: HeroCliRun[] = [];
    for (const args of spec.commands) {
      const ran = await okmShown(root, dir, database.url, args);
      runs.push({ command: `okm ${args.join(" ")}`, exit: ran.exit, output: normalizeCli(ran.output, dir) });
    }
    const shownFiles = (spec.show ?? []).map((path) => ({
      path,
      text: toPublished(readFileSync(join(dir, path), "utf8"), root).trimEnd(),
    }));
    return { kind: "cli", id: spec.id, start, runs, written: shownFiles };
  } finally {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run the real tooling on every hero scenario, in walk order.
 */
export async function generateHeroDerived(
  only?: ReadonlyArray<string>,
): Promise<{ readonly scenarios: ReadonlyArray<HeroDerived> }> {
  const root = repoRoot();
  const scenarios: HeroDerived[] = [];
  for (const spec of heroSpecs()) {
    if (only !== undefined && !only.includes(spec.id)) continue;
    if (spec.kind === "migrate") scenarios.push(migrate(root, spec));
    else if (spec.kind === "query") scenarios.push(query(root, spec));
    else scenarios.push(await cli(root, spec));
  }
  return { scenarios };
}

if (import.meta.main) {
  // `--only a,b` prints those scenarios, to iterate on one. It never writes.
  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length).split(",");
  const text = `${JSON.stringify(await generateHeroDerived(only), null, 2)}\n`;
  if (process.argv.includes("--write") && only === undefined) {
    writeFileSync(join(repoRoot(), "site/lib/hero-derived.json"), text);
    console.log("wrote site/lib/hero-derived.json");
  } else {
    process.stdout.write(text);
  }
}
