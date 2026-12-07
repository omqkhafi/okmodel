/**
 * One process of the registry check: import some entries, then build a schema.
 *
 *   bun ./scripts/registry-probe.ts <dist> [entry ...]
 *
 * Each entry is a path under `dist` without the extension, for example
 * `runtime/validate/index`. The probe imports them in the order given, builds the
 * same schema from `dialects/pg/index`, and prints what `schema()` returned as
 * one JSON line: its own keys, the hooks it carries, and the keys of a table's
 * model. An entry that cannot be imported on this machine is listed under
 * `skipped` and does not count as a difference.
 */

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [, , distArg, ...entries] = process.argv;
const dist = resolve(distArg ?? "dist");

const skipped: string[] = [];
for (const entry of entries) {
  try {
    await import(pathToFileURL(join(dist, `${entry}.js`)).href);
  } catch {
    skipped.push(entry);
  }
}

// oxlint-disable-next-line typescript/no-explicit-any
const pg: any = await import(pathToFileURL(join(dist, "dialects/pg/index.js")).href);
const notes = pg.table("notes", { id: pg.t.integer().primaryKey(), title: pg.t.text() });
const built = pg.schema({ tables: [notes] });
const hooks: unknown[] = built.hooks ?? [];
console.log(
  JSON.stringify({
    keys: Object.getOwnPropertyNames(built).sort(),
    hooks: hooks.map((hook) => `${(hook as { name: string }).name}:${String(hook).length}`),
    model: Object.keys(built.model.notes).sort(),
    skipped: skipped.sort(),
  }),
);
