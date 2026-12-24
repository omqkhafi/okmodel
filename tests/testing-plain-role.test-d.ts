/** `schema({ session })` types `db.with` on `testing()` and `connect()`, and the `with` option. */

import type { DriverPool } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { testing } from "../src/tooling/testing/index.js";

declare const pool: DriverPool;

const session = sessionSettings({
  kind: { type: "text", name: "app.kind", required: true },
  level: { type: "int", name: "app.level" },
});
const tables = [table("notes", { id: t.id(), title: t.text() })];
const withSession = schema({ session, tables });
const without = schema({ tables });

export async function check(): Promise<void> {
  const h = await testing(pool, { schema: withSession, with: { kind: "user" } });
  await h.db.with({ kind: "user", level: 2 }).with({ kind: "staff" }).notes.count();
  // @ts-expect-error a key the session does not declare
  h.db.with({ kind: "user", nope: 1 });
  // @ts-expect-error `level` is an int
  h.db.with({ kind: "user", level: "2" });
  // @ts-expect-error the option is typed like `db.with()`
  await testing(pool, { schema: withSession, with: { nope: "x" } });

  const plain = await testing(pool, { schema: without });
  // @ts-expect-error no session, so no `with`
  plain.db.with({ kind: "user" });
  // @ts-expect-error no session, so no `with` option
  await testing(pool, { schema: without, with: { kind: "user" } });

  const db = connect("postgres://x", { schema: withSession });
  await db.with({ kind: "user" }).notes.count();
  // @ts-expect-error a key the session does not declare
  db.with({ kind: "user", nope: 1 });
  // @ts-expect-error no session, so no `with`
  connect("postgres://x", { schema: without }).with({ kind: "user" });

  // An explicit session wins, and its type with it.
  const other = sessionSettings({ userId: { type: "uuid", name: "app.user_id" } });
  connect("postgres://x", { schema: withSession, session: other }).with({ userId: "u" });
}
