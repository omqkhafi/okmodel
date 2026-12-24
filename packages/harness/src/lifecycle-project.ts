/**
 * Temp project + CLI helpers for the migration lifecycle property.
 *
 * Lives in the harness so the property test stays thin. Does not change
 * product code.
 */

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../../../src/contracts/error.js";
import { runEntry } from "./in-process.js";

/** Result of one in-process `okm` invocation. */
export type LifecycleCliResult = {
  readonly stdout: string;
  readonly code?: string;
  readonly message?: string;
  readonly kind?: OkmError["kind"];
  readonly fieldReason?: string;
};

/** Where the temp project directory is created. */
export type LifecyclePlace = "plain" | "symlink" | "spaces";

/** A disposable project directory for generate / apply / push / check. */
export type LifecycleProject = {
  readonly cwd: string;
  writeSchema(source: string): void;
  writeConfig(url: string, namespace?: string, replica?: string): void;
  cli(argv: readonly string[]): Promise<string>;
  generateAllowing(): Promise<string>;
  close(): void;
};

/**
 * Creates an empty temp project rooted under `os.tmpdir()`.
 *
 * @param root - Repository root (absolute imports in generated files)
 * @param label - mkdtemp prefix fragment
 * @param place - Plain directory, a symlink to it, or a path that contains a space
 * @returns Project handle
 */
export function openLifecycleProject(
  root: string,
  label = "lifecycle",
  place: LifecyclePlace = "plain",
): LifecycleProject {
  const parent = place === "spaces" ? mkdtempSync(join(tmpdir(), "okm lifecycle ")) : tmpdir();
  const real = mkdtempSync(join(parent, `okm-${label}-`));
  const link = place === "symlink" ? `${real}-link` : undefined;
  if (link !== undefined) symlinkSync(real, link);
  const cwd = link ?? real;
  const source = (path: string): string => JSON.stringify(join(root, path));
  return {
    cwd,
    writeSchema(text: string): void {
      writeFileSync(join(cwd, "schema.ts"), text.endsWith("\n") ? text : `${text}\n`);
    },
    writeConfig(url: string, namespace?: string, replica?: string): void {
      const target =
        replica === undefined
          ? [`  database: ${JSON.stringify(url)},`]
          : [
              "  targets: {",
              `    primary: ${JSON.stringify(url)},`,
              `    replica: ${JSON.stringify(replica)},`,
              "  },",
            ];
      writeFileSync(
        join(cwd, "okmodel.config.ts"),
        [
          `import { defineConfig } from ${source("src/tooling/migrate/index.ts")};`,
          "export default defineConfig({",
          '  schema: "./schema.ts",',
          '  migrations: "./migrations",',
          ...target,
          ...(namespace === undefined ? [] : [`  namespace: ${JSON.stringify(namespace)},`]),
          "});",
          "",
        ].join("\n"),
      );
    },
    async cli(argv: readonly string[]): Promise<string> {
      const result = await invokeLifecycleCli(cwd, argv);
      if (result.code !== undefined) {
        throw new OkmError(
          result.code,
          result.message ?? "",
          result.kind === undefined ? undefined : { kind: result.kind },
        );
      }
      return result.stdout;
    },
    async generateAllowing(): Promise<string> {
      try {
        return await this.cli(["generate"]);
      } catch (error) {
        return this.cli(["generate", ...allowFlagsOf(error)]);
      }
    },
    close(): void {
      if (link !== undefined) rmSync(link, { force: true });
      if (place === "spaces") rmSync(parent, { recursive: true, force: true });
      else rmSync(real, { recursive: true, force: true });
    },
  };
}

/**
 * The `--ack` flags that acknowledge a generate refusal.
 *
 * `okm generate` refuses with OKM1510, writes nothing, and lists each code
 * it needs. A test that wants the file anyway passes those codes back.
 *
 * @param error - What `okm generate` threw
 * @returns One `--ack CODE=reason` pair per code
 * @throws The same error when it is not an OKM1510 refusal that lists codes
 */
export function allowFlagsOf(error: unknown): string[] {
  const text = error instanceof Error ? error.message : String(error);
  const codes = [...new Set([...text.matchAll(/^error (OKM\d{4}) step /gm)].map((hit) => hit[1]))];
  if (!text.includes("OKM1510") && !text.includes("Nothing was written.")) throw error;
  if (codes.length === 0) throw error;
  return codes.flatMap((code) => ["--ack", `${code}=the test acknowledges ${code}`]);
}

/**
 * Runs `okm` argv against a project through the migrate command entry, in this process.
 *
 * @param cwd - Project directory
 * @param argv - CLI arguments after `okm`
 * @returns Captured stdout / error envelope
 */
export async function invokeLifecycleCli(
  cwd: string,
  argv: readonly string[],
): Promise<LifecycleCliResult> {
  const { stdout, error } = await runEntry(cwd, argv);
  if (error === undefined) return { stdout };
  const { code, message, kind, fieldReason } = OkmError.from(error);
  return {
    stdout,
    code,
    message,
    kind,
    ...(fieldReason === undefined ? {} : { fieldReason }),
  };
}
