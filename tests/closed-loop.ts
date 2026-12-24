/**
 * The closed loop for one `schema()` program, run through the CLI.
 *
 * `generate init`, `migrate apply`, `check`, `migrate verify`, then `pull`
 * into an empty directory and `check` on that pulled project. Each step
 * reads text Postgres printed, so a declared text the generator wrote itself
 * cannot pass for the server's. A refusal the program documents is a pass
 * only before the first apply. Any later step that fails is a failure.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";

import { openPostgres } from "../packages/harness/src/postgres.js";
import { replicaUrl } from "../packages/harness/src/topology.js";
import { packageSourceImports } from "../scripts/handbook-imports.js";
import { runOkm, type Ran } from "./okm-run.js";

const root = join(import.meta.dir, "..");
const cli = join(root, "src/tooling/cli.ts");

/** The six steps, in order. */
const STEPS = [
  ["generate", "init"],
  ["migrate", "apply"],
  ["check"],
  ["migrate", "verify"],
  ["pull"],
  ["check"],
] as const;

function configText(extra: string | undefined): string {
  return `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.DATABASE_URL!,${extra === undefined ? "" : `\n  ${extra},`}
});
`;
}

const DOCS_ROLES = `roles: {
    migration: { name: "okm_docs_migrator" },
    app: { name: "okm_docs_app" },
    reporting: { name: "okm_docs_reporting" },
    reader: { name: "okm_docs_reader" },
  }`;

/**
 * Creates the docs roles once per cluster. The migrator owns `public` and may create the other
 * schemas a table's `namespace` names.
 */
async function prepareRoles(url: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    for (const role of ["migrator", "app", "reporting", "reader"]) {
      // Another worker may create the same role at the same moment.
      await sql.unsafe(`create role okm_docs_${role}`).catch(() => undefined);
    }
    await sql.unsafe("alter schema public owner to okm_docs_migrator");
    const [database] = await sql`select current_database() as name`;
    await sql.unsafe(`grant create on database "${String(database?.name)}" to okm_docs_migrator`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** How one program fared. */
export type LoopOutcome =
  | {
      readonly kind: "passed";
      readonly outputs: Readonly<Record<string, string>>;
      /** Every file `pull` wrote, by path under the pulled project. */
      readonly pulled: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly detail: string;
      /** The captured commands' output, by label. */
      readonly outputs: Readonly<Record<string, string>>;
    }
  | { readonly kind: "extension"; readonly name: string }
  | { readonly kind: "failed"; readonly step: string; readonly detail: string };

/** What the loop may do beyond its six steps. */
export type LoopOptions = {
  /** Whether a refusal code before the first apply is one the program documents. */
  readonly documented?: (code: string) => boolean;
  /**
   * Commands run first, on the empty database, before `generate init`. Their output is
   * `outputs["capture <argv>"]` and their status is not checked: a page shows the plan or the
   * `check` finding of a program that has not been applied, and a refusal is part of that output.
   */
  readonly capture?: readonly (readonly string[])[];
  /**
   * Commands run after the schema is applied and `migrate verify` passes, in the project. Their
   * output is `outputs["after <argv>"]` and their status is not checked: a page shows the
   * command and what it printed, a refusal included.
   */
  readonly after?: readonly (readonly string[])[];
  /** Commands run in the project after `migrate verify`. Each has to exit 0. */
  readonly extra?: readonly (readonly string[])[];
  /**
   * Run with the roles `grants` name. The loop creates `okm_docs_migrator`, `okm_docs_app`,
   * `okm_docs_reporting`, and `okm_docs_reader` in the cluster, hands the migrator the public schema, and
   * writes the `roles` block into the config. `pull` does not write grants, so the pulled-project
   * steps are left out: the grants are proved by the apply and by `check` on the project itself.
   */
  readonly roles?: boolean;
  /** Extra files written into the project beside `schema.ts`, by path. */
  readonly files?: Readonly<Record<string, string>>;
  /** A module `bun --preload` loads before every command. */
  readonly preload?: string;
  /** A Bun script run, as its own process, in the project after `migrate verify`. It has to exit 0. Its output is `outputs.script`. */
  readonly script?: string;
  /** Arguments after `pull`, such as `--namespace public --namespace app`. */
  readonly pullArgs?: readonly string[];
  /** Extra `defineConfig` keys, as source text such as `roles: { ... }`. */
  readonly config?: string;
  /**
   * Also baselines the pulled project, after its `check`: the four ledger tables are dropped, so
   * the database is one nobody ran `apply` on, then `generate init` and `migrate baseline` run there.
   */
  readonly baseline?: boolean;
  /**
   * The evolution loop. After the first apply the loop runs `seed` as SQL,
   * writes `next` as the schema, then `generate`, `migrate apply`, and the
   * remaining steps, so a change to an existing table with rows in it is
   * proved by the same six reads as a first apply.
   */
  readonly evolve?: {
    /** SQL statements that put rows in the v1 tables. */
    readonly seed?: readonly string[];
    /** The v2 schema module. */
    readonly next: string;
    /** Arguments after `generate`, such as `--replace u.status.banned=ok`. */
    readonly generate?: readonly string[];
    /** Arguments after `migrate apply`, such as `--ack OKM1513=reason`. */
    readonly apply?: readonly string[];
    /** Commands run after the first apply, before the v2 schema is written. */
    readonly before?: readonly (readonly string[])[];
    /** Commands run after the v2 schema is written, before `generate`. */
    readonly between?: readonly (readonly string[])[];
    /** Commands run after the second apply, before `check`. */
    readonly after?: readonly (readonly string[])[];
    /**
     * Commands run after the v2 schema is written, before `generate`, with their status unchecked.
     * Their output is `outputs["evolve capture <argv>"]`, so a plan the CLI would refuse can be read.
     */
    readonly capture?: readonly (readonly string[])[];
  };
};

/** One CLI run. */
export type { Ran };

/**
 * Points a program at the replicas this topology publishes.
 *
 * A page names the default replica ports, 55433 and 55434. The topology publishes other ports
 * when a default is taken on the host, and a program that kept the default would read nothing there.
 *
 * @param source - A program as the page shows it
 * @returns The program with the published replica ports
 */
export function onTopologyPorts(source: string): string {
  const port = (replica: "a" | "b"): string => JSON.stringify(new URL(replicaUrl(replica)).port);
  return source.replaceAll('"55433"', port("a")).replaceAll('"55434"', port("b"));
}

/**
 * Runs the loop for one program on an empty database.
 *
 * @param source - A complete `schema()` module
 * @param url - URL of an empty database
 * @param options - Documented refusals, extra commands, and a preload
 * @returns Passed with each step's output, a documented refusal, a missing extension, or the first failing step
 */
export async function closedLoop(
  source: string,
  url: string,
  options: LoopOptions = {},
): Promise<LoopOutcome> {
  const home = mkdtempSync(join(tmpdir(), "okm-loop-"));
  try {
    const project = join(home, "app");
    const pulled = join(home, "pulled");
    mkdirSync(project);
    mkdirSync(pulled);
    linkPackage(home);
    if (options.roles === true) await prepareRoles(url);
    const config = configText(
      options.roles === true
        ? [DOCS_ROLES, options.config].filter((part) => part !== undefined).join(",\n  ")
        : options.config,
    );
    writeFileSync(join(project, "okmodel.config.ts"), config);
    writeFileSync(join(pulled, "okmodel.config.ts"), config);
    const program = onTopologyPorts(source);
    writeFileSync(join(project, "schema.ts"), program.endsWith("\n") ? program : `${program}\n`);
    for (const [path, text] of Object.entries(options.files ?? {})) {
      writeFileSync(join(project, path), text);
    }
    const outputs: Record<string, string> = {};
    const evolve = options.evolve;
    if (options.script !== undefined) writeFileSync(join(project, "script.ts"), options.script);
    for (const argv of options.capture ?? []) {
      const ran = await okm(project, argv, url, options.preload);
      outputs[`capture ${argv.join(" ")}`] = ran.out;
    }
    const steps = [
      ...STEPS.slice(0, evolve === undefined ? 4 : 2).map((argv) => ({
        argv,
        dir: project,
        label: argv.join(" "),
      })),
      ...(evolve === undefined
        ? []
        : [
            ...(evolve.before ?? []).map((argv) => ({
              argv,
              dir: project,
              label: `before ${argv.join(" ")}`,
            })),
            {
              argv: [],
              dir: project,
              label: "seed",
              run: async (): Promise<Ran> => {
                await seedRows(url, evolve.seed ?? []);
                writeFileSync(
                  join(project, "schema.ts"),
                  evolve.next.endsWith("\n") ? evolve.next : `${evolve.next}\n`,
                );
                return { status: 0, out: "" };
              },
            },
            ...(evolve.between ?? []).map((argv) => ({
              argv,
              dir: project,
              label: `between ${argv.join(" ")}`,
            })),
            ...(evolve.capture ?? []).map((argv) => ({
              argv,
              dir: project,
              label: `evolve capture ${argv.join(" ")}`,
              tolerate: true,
            })),
            {
              argv: ["generate", ...(evolve.generate ?? [])],
              dir: project,
              label: "evolve generate",
            },
            {
              argv: ["migrate", "apply", ...(evolve.apply ?? [])],
              dir: project,
              label: "evolve migrate apply",
            },
            ...(evolve.after ?? []).map((argv) => ({
              argv,
              dir: project,
              label: `after ${argv.join(" ")}`,
            })),
            ...STEPS.slice(2, 4).map((argv) => ({ argv, dir: project, label: argv.join(" ") })),
          ]),
      ...(options.extra ?? []).map((argv) => ({ argv, dir: project, label: argv.join(" ") })),
      ...(options.after ?? []).map((argv) => ({
        argv,
        dir: project,
        label: `after ${argv.join(" ")}`,
        tolerate: true,
      })),
      ...(options.script === undefined
        ? []
        : [
            {
              argv: [],
              dir: project,
              label: "script",
              // A real process: the program runs as an application, and has to exit.
              run: (): Promise<Ran> => spawn(["bun", join(project, "script.ts")], project, url),
            },
          ]),
      ...(options.roles === true
        ? []
        : [
            { argv: [...STEPS[4], ...(options.pullArgs ?? [])], dir: pulled, label: "pull" },
            { argv: STEPS[5], dir: pulled, label: "check on the pulled project" },
            ...(options.baseline === true
              ? [
                  {
                    argv: [],
                    dir: pulled,
                    label: "forget the ledger",
                    run: async (): Promise<Ran> => {
                      await seedRows(url, [
                        "drop table okm_meta, okm_history, okm_backfill, okm_steps",
                      ]);
                      return { status: 0, out: "" };
                    },
                  },
                  {
                    argv: ["generate", "init"],
                    dir: pulled,
                    label: "generate init on the pulled project",
                  },
                  {
                    argv: ["migrate", "baseline"],
                    dir: pulled,
                    label: "baseline on the pulled project",
                  },
                ]
              : []),
          ]),
    ];
    for (const [index, step] of steps.entries()) {
      const ran =
        "run" in step ? await step.run() : await okm(step.dir, step.argv, url, options.preload);
      outputs[step.label] = ran.out;
      if (ran.status === 0 || ("tolerate" in step && step.tolerate)) continue;
      const code = /OKM\d{4}/.exec(ran.out)?.[0];
      if (index < 3 && code !== undefined && options.documented?.(code) === true) {
        return { kind: "refused", code, detail: ran.out, outputs };
      }
      const missing = missingExtension(ran.out);
      if (index < 2 && missing !== undefined) return { kind: "extension", name: missing };
      return { kind: "failed", step: step.label, detail: ran.out.slice(0, 700) };
    }
    return { kind: "passed", outputs, pulled: readTree(pulled, pulled) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Pulls a database into an empty project, whatever made it.
 *
 * @param url - The database
 * @param args - Arguments after `pull`
 * @returns The command output and every file it wrote
 */
export async function pullDatabase(
  url: string,
  args: readonly string[] = [],
): Promise<{
  readonly out: string;
  readonly status: number;
  readonly files: Record<string, string>;
}> {
  return withPulledProject(
    url,
    async ({ pull }) => ({ out: pull.out, status: pull.status, files: { ...pull.files } }),
    args,
  );
}

/** A project directory with commands that run in it. */
export type Project = {
  /** The project directory. */
  readonly dir: string;
  /** Runs `okm` in the project. */
  run(argv: readonly string[]): Promise<Ran>;
  /** Writes `script.ts` into the project and runs it with Bun. */
  script(source: string): Promise<Ran>;
  /** Every `.ts` file in the project, by path. */
  files(): Record<string, string>;
};

/** A project `pull` wrote from a database. */
export type PulledProject = Project & {
  /** The `pull` command, its status, and every file it wrote. */
  readonly pull: Ran & { readonly files: Readonly<Record<string, string>> };
};

/**
 * Runs a body in a project that resolves `okmodel/*` to this checkout.
 *
 * @param url - The database the commands use as `DATABASE_URL`
 * @param files - Files to write first, by path
 * @param body - Receives the project
 * @returns What the body returned
 */
export async function withProject<T>(
  url: string,
  files: Readonly<Record<string, string>>,
  body: (project: Project) => Promise<T>,
): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "okm-project-"));
  try {
    linkPackage(home);
    const dir = join(home, "app");
    mkdirSync(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return await body({
      dir,
      run: (argv) => okm(dir, argv, url, undefined),
      async script(source) {
        writeFileSync(join(dir, "script.ts"), source);
        return spawn(["bun", join(dir, "script.ts")], dir, url);
      },
      files: () => readTree(dir, dir),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Runs SQL on the database, one statement at a time.
 *
 * @param url - The database
 * @param statements - SQL that puts rows in the tables
 */
export async function seedRows(url: string, statements: readonly string[]): Promise<void> {
  const sql = openPostgres(url);
  try {
    for (const statement of statements) await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** One schema project, for a test that runs its own commands. */
export type LoopProject = {
  readonly dir: string;
  /** Replaces the schema module. */
  write(source: string): void;
  /** Runs `okm` in the project. */
  run(...argv: string[]): Promise<Ran>;
};

/**
 * Makes a project directory with a config, runs `fn`, and removes it.
 *
 * @param url - The database
 * @param source - The first schema module
 * @param fn - Receives the project
 * @param config - Extra `defineConfig` keys
 */
export async function withLoopProject<T>(
  url: string,
  source: string,
  fn: (project: LoopProject) => Promise<T>,
  config?: string,
): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "okm-loop-"));
  try {
    const dir = join(home, "app");
    mkdirSync(dir);
    linkPackage(home);
    writeFileSync(join(dir, "okmodel.config.ts"), configText(config));
    const write = (text: string): void =>
      writeFileSync(join(dir, "schema.ts"), text.endsWith("\n") ? text : `${text}\n`);
    write(source);
    return await fn({ dir, write, run: (...argv) => okm(dir, argv, url, undefined) });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Pulls a database into an empty project and hands the project to a body.
 *
 * The database is whatever made it, so a body can check, baseline, generate,
 * and run code against the pulled schema.
 *
 * @param url - The database
 * @param body - Receives the pulled project
 * @param args - Arguments after `pull`
 * @returns What the body returned
 */
export async function withPulledProject<T>(
  url: string,
  body: (project: PulledProject) => Promise<T>,
  args: readonly string[] = [],
): Promise<T> {
  return withProject(url, { "okmodel.config.ts": configText(undefined) }, async (project) => {
    const ran = await project.run(["pull", ...args]);
    return body({ ...project, pull: { ...ran, files: project.files() } });
  });
}

function readTree(root: string, dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".okm") {
        Object.assign(files, readTree(root, path));
      }
    } else if (entry.name.endsWith(".ts")) {
      files[relative(root, path)] = readFileSync(path, "utf8");
    }
  }
  return files;
}

/**
 * The extension a failed step could not install, when that is why it failed.
 *
 * @param out - Combined stdout and stderr
 */
export function missingExtension(out: string): string | undefined {
  const match =
    /extension "([^"]+)" is not available/i.exec(out) ??
    /could not open extension control file[^\n]*?"[^"]*\/([^/"]+)\.control"/i.exec(out) ??
    /extension "([^"]+)" is not (?:installed|available on)/i.exec(out);
  return match?.[1];
}

/**
 * Makes `okmodel/*` resolve to this checkout, the way an installed package does.
 *
 * The imports stay as the handbook writes them, so a check that reads the
 * import text, such as the one for `okmodel/validate`, sees what a project has.
 *
 * @param home - Directory that holds the project and the pulled project
 */
export function linkPackage(home: string): void {
  const directory = join(home, "node_modules", "okmodel");
  mkdirSync(directory, { recursive: true });
  symlinkSync(join(root, "src"), join(directory, "src"));
  // `packageSourceImports` leaves out the root, so `import { OkmError } from "okmodel"` needs this.
  const exports: Record<string, string> = { ".": "./src/contracts/index.ts" };
  for (const [specifier, path] of packageSourceImports(root)) {
    exports[`./${specifier.slice("okmodel/".length)}`] = `./${relative(root, path)}`;
  }
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name: "okmodel", type: "module", exports }),
  );
}

async function okm(
  dir: string,
  argv: readonly string[],
  url: string,
  preload: string | undefined,
): Promise<Ran> {
  // A real process: --preload is loaded as one starts.
  if (preload !== undefined) return spawn(["bun", "--preload", preload, cli, ...argv], dir, url);
  return runOkm(dir, argv, commandEnv(url));
}

function commandEnv(url: string): Record<string, string | undefined> {
  return { ...process.env, DATABASE_URL: url, NO_COLOR: "1", PATH: pathWithoutFormatter() };
}

/**
 * `PATH` without a directory that holds `oxfmt`.
 *
 * `okm pull` formats what it writes when it finds `oxfmt`, and `bun run` puts
 * `node_modules/.bin` on `PATH`. The loop asserts the text `pull` wrote, so it
 * never lets the formatter run: the same text comes out under `bun test` and
 * under `bun run test:postgres`.
 */
function pathWithoutFormatter(): string {
  const kept = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.length > 0 && !existsSync(join(entry, "oxfmt")));
  return kept.join(delimiter);
}

async function spawn(command: readonly string[], dir: string, url: string): Promise<Ran> {
  const proc = Bun.spawn([...command], {
    cwd: dir,
    env: commandEnv(url),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 120_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const status = await proc.exited;
    return { status, out: `${stderr}\n${stdout}`.trim() };
  } finally {
    clearTimeout(timer);
  }
}
