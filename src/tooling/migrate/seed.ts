/**
 * `okm seed <file>` (spec §20, D199).
 *
 * The file's default export receives the testing harness for the selected
 * target. Protection is `assertTargetPolicy`, the same gate as every other
 * command. The target is already migrated: this command does not apply DDL.
 */

import { existsSync } from "node:fs";

import { asProject, projectPath, type ProjectContext } from "./paths.js";
import { importProjectFile } from "./project-import.js";

import { OkmError } from "../../contracts/error.js";
import { open } from "../../adapters/pg/postgresjs.js";
import { createdOf } from "../testing/factories.js";
import { testing } from "../testing/index.js";
import { assertTargetPolicy, selectTarget, type InvokeFlags } from "./policy.js";
import { refusePooler } from "./pooler.js";
import { resolvePooler } from "./pooler-probe.js";
import { driverLock, LOCK_COMMAND, lockDatabase, unlockDatabase } from "./database-lock.js";
import { driverUrl } from "./driver-url.js";
import { finishQuiet, sessionFailure } from "./lost.js";
import { loadConfig, loadSchema } from "./project.js";

/**
 * Runs a seed file against the selected target.
 *
 * Policy and target selection run before the pool opens, so a protected
 * target is refused without a connection.
 *
 * @param cwd - Project directory
 * @param file - Seed module, relative to `cwd`
 * @param flags - `--target`, `--allow-protected`, and `--allow-pooler`
 * @returns Text for stdout
 */
export async function seedProject(
  project: string | ProjectContext,
  file: string,
  flags: InvokeFlags,
): Promise<string> {
  const { cwd } = asProject(project);
  const config = await loadConfig(project);
  const target = selectTarget(config, flags.target);
  assertTargetPolicy(target, "seed", flags.allowProtected);
  const path = projectPath(cwd, file);
  if (!existsSync(path)) {
    throw new OkmError("invalid", `Seed file ${file} was not found.`, {
      fix: { summary: "Pass okm seed <file> a module in this project." },
    });
  }
  const allowPooler = flags.allowPooler || config.allowPooler === true;
  refusePooler(await resolvePooler(target.url, allowPooler), allowPooler);
  const schema = await loadSchema(cwd, config.schema);
  const pool = open({ url: driverUrl(target.url, LOCK_COMMAND.seed), max: 2 });
  if (pool.reserve === undefined) {
    await pool.close();
    throw new OkmError("invalid", "The driver cannot reserve a connection.", {
      fix: { summary: "Seed needs a driver with interactive transactions." },
    });
  }
  const guard = await pool.reserve();
  let locked = false;
  let harness: Awaited<ReturnType<typeof testing>> | undefined;
  try {
    await lockDatabase(driverLock(guard));
    locked = true;
    harness = await testing(pool, { schema, migrate: false });
    const imported = await importSeed(file, path);
    const seed = isRecord(imported) ? imported.default : undefined;
    if (typeof seed !== "function") {
      throw new OkmError("invalid", `${file} must default-export a function.`, {
        fix: { summary: "export default async function seed(t) { ... }." },
      });
    }
    await seed(harness);
    return formatCreated(target.name, createdOf(harness));
  } catch (error) {
    throw sessionFailure(error) ?? error;
  } finally {
    if (locked) await finishQuiet(() => unlockDatabase(driverLock(guard)));
    await finishQuiet(() => guard.release());
    const opened = harness;
    if (opened !== undefined) await finishQuiet(() => opened.close());
    else await finishQuiet(() => pool.close());
  }
}

function formatCreated(
  target: string,
  counts: readonly { readonly table: string; readonly count: number }[],
): string {
  const lines = [`target ${target}`];
  if (counts.length === 0) lines.push("created nothing");
  else {
    for (const item of counts) lines.push(`${item.table} ${String(item.count)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Loads the seed module. An import failure is `invalid` and names the file and
 * the module that did not resolve. Errors thrown later by the seed function
 * are not wrapped here.
 *
 * @param file - Path the user passed to `okm seed`
 * @param path - Absolute path of that file
 * @returns The imported module namespace
 */
async function importSeed(file: string, path: string): Promise<unknown> {
  try {
    return await importProjectFile(path);
  } catch (error) {
    throw seedImportFailure(file, error);
  }
}

/**
 * Maps a failed seed `import()` to `invalid`.
 *
 * The code and kind stay `invalid`, the same as a missing seed file or a
 * non-function default export, so this is not a new public error code.
 *
 * @param file - Path the user passed to `okm seed`
 * @param error - The value `import()` rejected with
 * @returns An {@link OkmError} that names the file and unresolved module
 */
function seedImportFailure(file: string, error: unknown): OkmError {
  const module = unresolvedModule(error) ?? file;
  return new OkmError("invalid", `Seed file ${file} could not import ${module}.`, {
    cause: error,
    fix: {
      summary:
        "Relative imports in the seed file must use the .ts extension (./x.ts), not .js. bunx okm loads the seed under Node.",
    },
  });
}

/**
 * The module specifier or path `import()` could not resolve.
 *
 * @param error - The value `import()` rejected with
 * @returns A path or specifier, or `undefined` when the error has none
 */
function unresolvedModule(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const url = Reflect.get(error, "url");
  if (typeof url === "string" && url.length > 0) {
    return url.startsWith("file:") ? pathFromFileUrl(url) : url;
  }
  const message = Reflect.get(error, "message");
  if (typeof message !== "string") return undefined;
  const match = /Cannot find module '([^']+)'/.exec(message);
  return match?.[1];
}

function pathFromFileUrl(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
