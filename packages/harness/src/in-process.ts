/**
 * Runs a piece of work the way a new process in a project directory would see it,
 * without starting one.
 *
 * Starting `bun` costs about 500 ms a command, and a test runs hundreds. The
 * working directory, the environment, and the three streams belong to the
 * process, so one piece of work runs at a time and each is put back afterwards.
 * The project's own modules are dropped from the cache first: `okm` reloads only
 * the file it names, and an edited file that one imports would keep its old text.
 */

import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { format } from "node:util";

import { OkmError } from "../../../src/contracts/error.js";
import { run } from "../../../src/tooling/migrate/commands.js";

/** What the work left behind. */
export type InProcess<T> = {
  readonly value: T;
  readonly stdout: string;
  readonly stderr: string;
  /** `process.exitCode` as the work left it, or 0. */
  readonly exitCode: number;
};

/** A process environment. An `undefined` value leaves the variable unset. */
export type ProcessEnv = Readonly<Record<string, string | undefined>>;

const CONSOLE = ["log", "info", "debug", "warn", "error"] as const;

let tail: Promise<unknown> = Promise.resolve();

/**
 * Runs `body` with `dir` as the working directory, `env` as the whole
 * environment, no terminal, and both output streams captured. Calls queue.
 *
 * @param dir - Project directory
 * @param env - Every variable the work sees
 * @param body - The work. What it throws is thrown after everything is restored
 * @returns Its value, what it wrote, and the exit code it set
 */
export function inProject<T>(
  dir: string,
  env: ProcessEnv,
  body: () => Promise<T>,
): Promise<InProcess<T>> {
  const next = tail.then(() => isolated(dir, env, body));
  tail = next.catch(() => undefined);
  return next;
}

async function isolated<T>(
  dir: string,
  env: ProcessEnv,
  body: () => Promise<T>,
): Promise<InProcess<T>> {
  const written = { stdout: "", stderr: "" };
  const restores: (() => void)[] = [];
  const cwd = process.cwd();
  const environment = { ...process.env };
  const exitCode = process.exitCode;
  try {
    process.chdir(dir);
    replaceEnvironment(env);
    dropModules(dir);
    for (const name of ["stdout", "stderr"] as const) {
      const stream = process[name];
      restores.push(
        override(stream, "write", (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
          written[name] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          const done = rest.at(-1);
          if (typeof done === "function") done();
          return true;
        }),
        override(stream, "isTTY", false),
      );
    }
    restores.push(override(process.stdin, "isTTY", false));
    // Bun's console does not go through `process.stdout.write`.
    for (const method of CONSOLE) {
      const name = method === "warn" || method === "error" ? "stderr" : "stdout";
      restores.push(
        override(console, method, (...args: unknown[]): void => {
          written[name] += `${format(...args)}\n`;
        }),
      );
    }
    process.exitCode = 0;
    const value = await body();
    return { value, ...written, exitCode: Number(process.exitCode ?? 0) };
  } finally {
    for (const restore of restores.reverse()) restore();
    // `undefined` does not clear a code that was set, so 0 stands for it.
    process.exitCode = exitCode ?? 0;
    replaceEnvironment(environment);
    process.chdir(cwd);
  }
}

/** Sets one property and returns what puts the old one back. */
function override(target: object, key: string, value: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, previous);
  };
}

function replaceEnvironment(env: ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (env[key] === undefined) delete process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
}

/**
 * Forgets every module under the project, by the path given and by its real one.
 * A directory that holds this code is the repository and not a project: dropping
 * it would load `okm` a second time beside the test's own copy.
 */
function dropModules(dir: string): void {
  const roots = [dir, realpathSync(dir)].map((root) => `${root}${sep}`);
  if (roots.some((root) => import.meta.path.startsWith(root))) return;
  for (const key of Object.keys(require.cache)) {
    const root = roots.find((candidate) => key.startsWith(candidate));
    if (root !== undefined && !key.slice(root.length - 1).includes(`${sep}node_modules${sep}`)) {
      delete require.cache[key];
    }
  }
}

/** One run through the migrate command entry, with what it threw. */
export type EntryRun = {
  /** 1 when the command threw, else the exit code it set. */
  readonly code: number;
  readonly stdout: string;
  /** Notices, then the thrown value as `error CODE: message` and its fix. */
  readonly stderr: string;
  /** What the command threw, or `undefined`. */
  readonly error: unknown;
};

/**
 * Runs `okm` argv through `run`, the entry under the bin. A test uses it when it
 * needs the thrown error itself; `tests/okm-run.ts` gives the bin's text.
 *
 * @param cwd - Project directory
 * @param argv - Arguments after `okm`
 */
export async function runEntry(cwd: string, argv: readonly string[]): Promise<EntryRun> {
  let stdout = "";
  const ran = await inProject(cwd, process.env, async () => {
    try {
      await run(argv, {
        cwd,
        stdout: (text) => {
          stdout += text;
        },
      });
      return undefined;
    } catch (error) {
      return { error };
    }
  });
  const thrown = ran.value;
  if (thrown === undefined) {
    return { code: ran.exitCode, stdout, stderr: ran.stderr, error: undefined };
  }
  const { error } = thrown;
  const text =
    error instanceof OkmError
      ? `error ${error.code}: ${error.message}\n${error.fix.summary}\n`
      : String(error);
  return { code: 1, stdout, stderr: `${ran.stderr}${text}`, error };
}
