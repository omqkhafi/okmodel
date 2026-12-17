/**
 * Child process for `tests/named-collision-pg.test.ts`: one application process behind a pooler.
 *
 * Usage: `bun tests/named-collision.worker.ts <pg|postgresjs|bun|neon> <read|delete> <url> <seconds>`.
 *
 * `read` reads the rows `k0` to `k7` by key and counts the hits and the misses. `delete` deletes
 * ids that do not exist (`zz0` to `zz7`). Both open the pool with `prepared: named()`, so each
 * process's first statement is a different one, and a statement name that two processes build the
 * same way lets one run the other's statement on a shared server connection. It prints one JSON
 * line: `{ hits, misses, failures }`, where `failures` holds the first messages of calls that threw.
 */

import { schema, t, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { startNeonLocal } from "../packages/harness/src/neon-local.js";

const kv = table("kv", { id: t.text().primaryKey(), note: t.text().nullable() });
const app = schema({ casing: "snake", tables: [kv] });

type Db = {
  kv: {
    one(query: { where: { id: string } }): Promise<{ note: string | null } | null>;
    delete(query: { where: { id: string } }): Promise<unknown>;
  };
  close(): Promise<void>;
};

const [adapter, role, url, seconds] = process.argv.slice(2) as [string, string, string, string];

const local = adapter === "neon" ? startNeonLocal(url) : undefined;
const target = local?.url ?? url;
const options = { schema: app, max: 2, prepared: named() };
const connect =
  adapter === "bun"
    ? (await import("../src/runtime/pg/bun.js")).connect
    : adapter === "postgresjs"
      ? (await import("../src/runtime/pg/postgresjs.js")).connect
      : adapter === "neon"
        ? (await import("../src/runtime/pg/neon.js")).connect
        : (await import("../src/runtime/pg/pg.js")).connect;
const db = (await (connect as (url: string, options: object) => unknown)(target, options)) as Db;

const stats = { hits: 0, misses: 0 };
const failures: string[] = [];
const end = Date.now() + Number(seconds) * 1_000;
let next = 0;

async function loop(): Promise<void> {
  while (Date.now() < end) {
    const index = next++ % 8;
    try {
      if (role === "read") {
        const row = await db.kv.one({ where: { id: `k${String(index)}` } });
        if (row === null) stats.misses += 1;
        else stats.hits += 1;
      } else {
        await db.kv.delete({ where: { id: `zz${String(index)}` } });
        stats.hits += 1;
      }
    } catch (error) {
      if (failures.length < 3) failures.push(String((error as Error).message).slice(0, 120));
    }
  }
}

await Promise.all([loop(), loop()]);
await db.close();
await local?.close();
console.log(JSON.stringify({ ...stats, failures }));
process.exit(0);
