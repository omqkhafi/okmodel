/**
 * Single-file bundle proof for a URL with a query, an `ssl` object, and `listen`.
 *
 * `tests/connect-bundle.test.ts` builds this file the way `scripts/app-connect-bundle.ts`
 * is built, once per driver, and runs the outfile on Bun and on Node. Port 1
 * refuses the connection. The parser has run when the failure is not a missing module.
 */

import { schema, table, t } from "../src/dialects/pg/index.js";
import { Ssl, connect } from "../src/runtime/pg/postgresjs.js";

const app = schema({ tables: [table("notes", { id: t.integer().primaryKey() })] });
const plain = "postgres://u:p@127.0.0.1:1/db";
const query = "postgres://u:p@127.0.0.1:1/db?sslmode=require&channel_binding=require";

const mode = process.argv[2];
const options =
  mode === "ssl"
    ? { schema: app, ssl: { mode: Ssl.require } }
    : mode === "listen"
      ? { schema: app, listen: { url: plain, ssl: Ssl.require } }
      : { schema: app };
const url = mode === "query" ? query : plain;

let result: string;
try {
  const db = connect(url, options);
  result = await Promise.race([
    db.connected.then(() => "connected"),
    new Promise<string>((resolve) => setTimeout(() => resolve("still connecting"), 2500)),
  ]);
  await db.close().catch(() => undefined);
} catch (error) {
  result = error instanceof Error ? error.message : String(error);
}

console.log(`RESULT ${result}`);
process.exit(0);
