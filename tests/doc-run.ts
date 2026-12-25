/**
 * Shared pieces for tests that run commands copied out of `docs/`.
 */

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ensurePackedDocs, stampPackedDocs } from "../scripts/docs-pack.js";
import { stripWorkspaces } from "../scripts/strip-workspaces.js";

/** One fenced block and the line that introduces it. */
export type MarkdownFence = {
  /** The line before the fence. Empty when the fence opens the file. */
  readonly label: string;
  /** Info string, such as `ts` or `sh`. */
  readonly lang: string;
  /** Fence body, without the surrounding backticks. */
  readonly code: string;
};

/** A Postgres URL served by an in-process PGlite wire server. */
export type ListeningPostgres = {
  /** `postgres://` URL for `okm migrate apply` and `connect`. */
  readonly url: string;
  /** Stops the server and closes the database. */
  close(): Promise<void>;
};

/**
 * Reads fenced code blocks in source order.
 *
 * @param markdown - A docs file
 * @returns Fences, with the line that introduces each one
 */
export function markdownFences(markdown: string): readonly MarkdownFence[] {
  const fences: MarkdownFence[] = [];
  for (const match of markdown.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)) {
    const index = match.index ?? 0;
    const label = markdown.slice(0, index).trimEnd().split("\n").at(-1)?.trim() ?? "";
    fences.push({ label, lang: (match[1] ?? "").trim(), code: match[2] ?? "" });
  }
  return fences;
}

/**
 * File name from a label such as `` `schema.ts`: ``.
 *
 * @param label - The line before a fence
 * @returns The file name, or undefined when the label is not a file
 */
export function fenceFileName(label: string): string | undefined {
  return /^`([^`]+)`:?$/.exec(label.trim())?.[1];
}

/**
 * Non-empty, non-comment lines of a shell fence.
 *
 * @param code - Fence body
 * @returns Commands in order
 */
export function shellCommands(code: string): readonly string[] {
  return code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * Inline `okm …` commands, not shell fences.
 *
 * @param markdown - A docs file
 * @returns Commands that include `--target`
 */
export function inlineOkmCommands(markdown: string): readonly string[] {
  const commands: string[] = [];
  for (const match of markdown.matchAll(/`([^`\n]+)`/g)) {
    const text = match[1]?.trim() ?? "";
    if (text.startsWith("okm ") && text.includes("--target")) commands.push(text);
  }
  return commands;
}

/**
 * Starts a Postgres wire server on an ephemeral port.
 *
 * `okm migrate apply` speaks a Postgres URL. The check job has no Docker
 * database, so the docs tests use this server.
 *
 * @returns The URL and a close function
 */
export async function listenPostgres(): Promise<ListeningPostgres> {
  const db = new PGlite("memory://");
  const server = new PGLiteSocketServer({
    db,
    port: 0,
    host: "127.0.0.1",
    maxConnections: 20,
  });
  await server.start();
  return {
    url: `postgres://postgres:postgres@${server.getServerConn()}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

/**
 * Packs the repository into a tarball in a new temporary directory.
 *
 * `prepack` rewrites `package.json` and the docs where it runs, so two test
 * processes that pack one checkout break each other. This packs a copy, and does
 * the work of `prepack` on the copy. The generated docs are first written in the
 * checkout when they are missing: they are untracked, each file is replaced by a
 * rename, and the generator reads the whole repository.
 *
 * @param root - Repository root
 * @returns Absolute path of the new tarball
 */
export function pack(root: string): string {
  ensurePackedDocs(root);
  const destination = mkdtempSync(join(tmpdir(), "okm-pack-"));
  const copy = mkdtempSync(join(tmpdir(), "okm-pack-copy-"));
  try {
    const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      files: readonly string[];
    };
    for (const entry of ["package.json", ...files]) {
      cpSync(join(root, entry), join(copy, entry), { recursive: true });
    }
    stripWorkspaces(copy);
    stampPackedDocs(copy);
    const proc = Bun.spawnSync(
      ["bun", "pm", "pack", "--ignore-scripts", "--destination", destination],
      { cwd: copy, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`bun pm pack exited ${String(proc.exitCode)}\n${proc.stderr.toString()}`);
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  const created = readdirSync(destination).find((name) => name.endsWith(".tgz"));
  if (created === undefined) throw new Error("bun pm pack did not write a tarball");
  return join(destination, created);
}

/**
 * Runs one command and returns stdout.
 *
 * @param cwd - Working directory
 * @param args - Command and arguments, as the docs wrote them
 * @param env - Extra environment variables
 * @returns Stdout
 */
export async function command(
  cwd: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): Promise<string> {
  const proc = Bun.spawn([...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${args.join(" ")} exited ${String(code)}\n${stderr}\n${stdout}`);
  }
  return stdout;
}

/**
 * Creates an empty directory for one docs project.
 *
 * @param prefix - Directory name prefix
 * @returns Absolute path
 */
export function tempProject(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Removes a directory and a tarball.
 *
 * @param dir - Project directory
 * @param tarball - Packed tarball, when this test created it
 */
export function removeProject(dir: string, tarball?: string): void {
  rmSync(dir, { recursive: true, force: true });
  if (tarball !== undefined) rmSync(tarball, { force: true });
}

let packedPath: string | undefined;

/**
 * The tarball every test in this process installs.
 *
 * `OKMODEL_TARBALL` names one that CI already packed. Otherwise the first call
 * packs the repository from `dist`, and the file is removed when the process exits.
 *
 * @param root - Repository root
 * @returns Absolute path of the tarball
 */
export function sharedTarball(root: string): string {
  const given = process.env.OKMODEL_TARBALL;
  if (given !== undefined && given.length > 0) {
    if (!existsSync(given)) throw new Error(`OKMODEL_TARBALL is missing: ${given}`);
    return given;
  }
  if (!existsSync(join(root, "dist", "okm.js"))) {
    throw new Error("dist/okm.js is missing. bun run build writes it.");
  }
  if (packedPath === undefined) {
    const created = pack(root);
    packedPath = created;
    process.once("exit", () => rmSync(dirname(created), { recursive: true, force: true }));
  }
  return packedPath;
}

/**
 * Runs a body in a throwaway project with the tarball installed and no repository links.
 *
 * Each install line is split on spaces and `okmodel` becomes the tarball path.
 *
 * @param tarball - Packed tarball
 * @param files - Files to write, by name
 * @param installs - Install commands, such as `bun add okmodel`
 * @param body - Receives the project directory
 * @param prefix - Directory name prefix
 */
export async function withInstalledProject(
  tarball: string,
  files: ReadonlyMap<string, string>,
  installs: readonly string[],
  body: (dir: string) => Promise<void>,
  prefix = "okm-packed-",
): Promise<void> {
  const dir = tempProject(prefix);
  try {
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "okm-packed", private: true, type: "module" })}\n`,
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
