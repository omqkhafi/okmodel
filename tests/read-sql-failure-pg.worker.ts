/**
 * Node child of `read-sql-failure-pg.test.ts`: each `readSql()` fails on the server, is caught, and the
 * client goes on. A pool of one connection makes a leaked reservation hang the next call.
 */

import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";

const plans = table("plans", { id: t.integer().primaryKey(), name: t.text() });
const pool = open({ url: process.env["OKM_WORKER_URL"]!, max: 1 });
const db = connect(pool, {
  schema: schema({ tables: [plans] }),
  session: sessionSettings({}),
  readOnly: { role: process.env["OKM_WORKER_ROLE"]! },
});

for (const text of ["select nope from plans", "select 1/0", "select * from secrets"]) {
  try {
    await db.readSql(text);
    console.log("answered");
  } catch (error) {
    const caught = error as { code?: string; cause?: { sqlstate?: string } };
    console.log(`caught ${String(caught.code)} ${String(caught.cause?.sqlstate)}`);
  }
  console.log(`idle ${String(pool.stats?.().idle)}`);
  console.log(`readSql ${JSON.stringify((await db.readSql("select name from plans")).rows)}`);
  console.log(`read ${JSON.stringify(await db.plans.find({ limit: 5 }))}`);
}
await db.close();
// The pool was opened here, so it is closed here.
await pool.close();
