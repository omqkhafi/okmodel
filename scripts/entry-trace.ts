/**
 * What a featureless app loads from `dist/`, traced at run time.
 *
 * The app opens PGlite in memory, then connects, inserts, reads one row, updates,
 * and deletes. It uses no feature. The trace is every file under `dist/` the
 * runtime loads, including files a dynamic `import()` pulls in.
 *
 * Node: an ESM `load` hook records each file URL. Bun: a runtime plugin
 * `onLoad` records each path. Neither sees a module that Bun or Node loads
 * without the hook: a `require()` of a CommonJS file on Node skips the ESM
 * hook. The app reads no `.catalog`, so that path does not run here.
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { bunExecutable } from "./size.js";

/** A runtime the trace can run on. */
export type TraceRuntime = "node" | "bun";

/** Outcome of one trace. */
export type Trace =
  | { readonly runtime: TraceRuntime; readonly files: readonly string[]; readonly version: string }
  | { readonly runtime: TraceRuntime; readonly skipped: string };

const NODE_HOOK = `import { appendFileSync } from "node:fs";
let out = "";
export function initialize(data) { out = data.out; }
export async function load(url, context, next) {
  if (url.startsWith("file:")) appendFileSync(out, url + "\\n");
  return next(url, context);
}
`;

/** Plugin that records every `.js` file loaded from `dist`. */
function bunPreload(dist: string, out: string): string {
  const filter = `^${dist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*\\.js$`;
  return `import { appendFileSync } from "node:fs";
Bun.plugin({
  name: "entry-trace",
  setup(build) {
    build.onLoad({ filter: new RegExp(${JSON.stringify(filter)}) }, async (args) => {
      appendFileSync(${JSON.stringify(out)}, args.path + "\\n");
      return { contents: await Bun.file(args.path).text(), loader: "js" };
    });
  },
});
`;
}

/**
 * The app source. `dist` is a directory path.
 *
 * @param dist - Absolute `dist/` directory
 * @returns ES module text
 */
export function featurelessApp(dist: string): string {
  const url = (path: string): string => JSON.stringify(pathToFileURL(join(dist, path)).href);
  return `import { connect, open } from ${url("runtime/pg/pglite.js")};
import { schema, table, t } from ${url("dialects/pg/index.js")};

const items = table("items", { id: t.integer().primaryKey(), name: t.text() });
const app = schema({ tables: [items] });
const pool = await open();
await pool.execute('create table "items" (id integer primary key, name text not null)');
const db = await connect(pool, { schema: app });
await db.items.insert({ id: 1, name: "a" });
const row = await db.items.one({ where: { id: 1 } });
if (row?.name !== "a") throw new Error("one did not return the row");
await db.items.update({ where: { id: 1 }, set: { name: "b" } });
await db.items.delete({ where: { id: 1 } });
await db.close();
process.exit(0);
`;
}

/**
 * Runs the featureless app and lists the `dist/` files it loaded.
 *
 * @param distDir - Absolute `dist/` directory, with PGlite resolvable from it
 * @param runtime - `node` or `bun`
 * @param appSource - App text; defaults to {@link featurelessApp}
 * @returns Dist-relative paths, sorted, or a reason the runtime could not trace
 */
export function traceLoads(distDir: string, runtime: TraceRuntime, appSource?: string): Trace {
  const dist = realpathSync(distDir);
  const executable = runtime === "bun" ? bunExecutable() : "node";
  const version = versionOf(executable);
  if (version === undefined) return { runtime, skipped: `${runtime} is not on PATH` };
  if (runtime === "node" && !nodeCanRegisterHooks(version)) {
    return { runtime, skipped: `node ${version} has no module.register (needs 20.6)` };
  }

  const dir = mkdtempSync(join(tmpdir(), "okm-trace-"));
  const log = join(dir, "loaded.log");
  try {
    writeFileSync(log, "");
    const app = join(dir, "app.mjs");
    writeFileSync(app, appSource ?? featurelessApp(dist));
    const args: string[] = [];
    if (runtime === "node") {
      const hook = join(dir, "hook.mjs");
      const register = join(dir, "register.mjs");
      writeFileSync(hook, NODE_HOOK);
      writeFileSync(
        register,
        `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(hook).href)}, { parentURL: import.meta.url, data: { out: ${JSON.stringify(log)} } });
`,
      );
      args.push("--import", pathToFileURL(register).href, app);
    } else {
      const preload = join(dir, "preload.mjs");
      writeFileSync(preload, bunPreload(dist, log));
      args.push("--preload", preload, app);
    }
    const ran = Bun.spawnSync([executable, ...args], {
      cwd: dist,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    if (ran.exitCode !== 0) {
      throw new Error(
        `featureless app failed on ${runtime} ${version} (exit ${String(ran.exitCode)}, signal ${String(ran.signalCode)})\n${ran.stderr.toString()}${ran.stdout.toString()}`,
      );
    }
    const prefix = runtime === "node" ? pathToFileURL(`${dist}/`).href : `${dist}/`;
    const files = new Set<string>();
    for (const line of readFileSync(log, "utf8").split("\n")) {
      if (!line.startsWith(prefix)) continue;
      files.add(decodeURIComponent(line.slice(prefix.length)));
    }
    if (files.size === 0) throw new Error(`the ${runtime} trace recorded no dist file`);
    return { runtime, files: [...files].sort(), version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function versionOf(executable: string): string | undefined {
  const ran = Bun.spawnSync([executable, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (ran.exitCode !== 0) return undefined;
  return ran.stdout.toString().trim().replace(/^v/, "");
}

function nodeCanRegisterHooks(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 20 || (major === 20 && minor >= 6);
}
