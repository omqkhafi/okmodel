/**
 * `writeSql()` without a server: how the text is read, what `connect` refuses, and a run on PGlite.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { sqlTokens } from "../src/dialects/sql-scan.js";
import { connect, open } from "../src/runtime/pg/pglite.js";
import { connect as connectUrl } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { readWrite } from "../src/runtime/session/write-text.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { refusal } from "./write-sql-support.js";

const why = { reason: "console: sql" };

/** The token kinds and texts of `sql`, one string each. */
const cut = (sql: string) => sqlTokens(sql)?.map(({ kind, text }) => `${kind}:${text}`);

test("sqlTokens cuts a statement as PostgreSQL does", () => {
  expect(cut(`Update "a""b" set x$1 = 'it''s' /* a /* b */ ; */ -- c\n;`)).toEqual([
    "word:update",
    'ident:a"b',
    "word:set",
    "word:x$1",
    "symbol:=",
    "string:",
    "symbol:;",
  ]);
  // Backslashes escape in an E string alone, also after a line break and a second quote.
  expect(cut(String.raw`'\' x`)).toEqual(["string:", "word:x"]);
  expect(cut(String.raw`e'\' x' y`)).toEqual(["string:", "word:y"]);
  expect(cut("E'a'\n'\\' x' y")).toEqual(["string:", "word:y"]);
  expect(cut("'a' '\\' x")).toEqual(["string:", "string:", "word:x"]);
  expect(cut("$a$ ; $b$ $a$ x $1")).toEqual(["string:", "word:x", "symbol:$", "number:"]);
  expect(cut(`U&"a" u&'b'`)).toEqual(["unicode:", "word:u", "symbol:&", "string:"]);
  expect(cut("-- a\rb")).toEqual(["word:b"]);
  for (const open of ["'a", '"a', "/* a /* b */", "$q$ a", `U&"a`])
    expect(cut(open)).toBeUndefined();
});

test("a write is read with its command, its end, and its own RETURNING", () => {
  const read = (sql: string) => {
    const { command, body, returning } = readWrite(sql);
    return [command, body, returning];
  };
  expect(read("  DELETE from docs ;; -- done")).toEqual(["delete", "  DELETE from docs", false]);
  expect(read("update docs set a = 1 returning id")[2]).toBe(true);
  // None of these is the statement's own.
  for (const sql of [
    "update docs set a = 'returning'",
    `update docs set "returning" = 1`,
    "update docs set a = (select 1 as returning)",
    "update docs set a = 1 /* returning id */",
    "update docs d set a = d.returning",
    "with returning as (select 1) update docs set a = 1",
  ]) {
    expect([sql, readWrite(sql).returning]).toEqual([sql, false]);
  }
  expect(read("with a as (select 1), update as (select 2) insert into docs select 1")[0]).toBe(
    "insert",
  );
});

test("connect takes writeSql: true with a session, and not beside readOnly", async () => {
  const app = schema({ tables: [] });
  const session = sessionSettings({ kind: { name: "app.kind", type: "text" } });
  const url = "postgres://nobody@127.0.0.1:1/none";
  const tried = (options: object) =>
    refusal(() => connectUrl(url, { schema: app, ...options } as never));
  for (const [options, says] of [
    [{ session, writeSql: "yes" }, "writeSql"],
    [{ writeSql: true }, "writeSql"],
    [
      { session, writeSql: true, readOnly: true },
      "connect() takes readOnly or writeSql, not both.",
    ],
  ] as const) {
    const error = await tried(options);
    expect(error.code).toBe("OKM1120");
    expect(error.summary).toContain(says);
  }
});

test("PGlite runs a write, a preview, and the check of the context", async () => {
  const session = sessionSettings(
    { userId: { name: "app.user_id", type: "text" } },
    { role: "app_user" },
  );
  const app = schema({
    casing: "snake",
    tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
    session,
    tables: [table("docs", { id: t.integer().primaryKey(), title: t.text() })],
  });
  const pool = await open();
  const plan = planMigration({
    before: schema({ tables: [] }).catalog,
    after: app.catalog,
    name: "init",
  });
  for (const sql of [
    ...plan.steps.map((step) => step.sql),
    "create role app_user nologin",
    "grant select, insert, update, delete on docs to app_user",
    "insert into docs (id, tenant_id, title) values (1, 'acme', 'one'), (2, 'beta', 'two')",
    `create function leaves_user() returns text language plpgsql as $$ begin
       perform set_config('app.user_id', 'other', true); return 'x'; end $$`,
  ]) {
    await pool.execute(sql);
  }
  // Answers as a server before 17 while `old` is set.
  let old = false;
  const seen: DriverPool = {
    ...pool,
    reserve: async () => {
      const conn = await pool.reserve!();
      return {
        ...conn,
        execute: (sql, params, options) =>
          old && sql.includes("server_version_num")
            ? conn.execute("select '160009'")
            : conn.execute(sql, params, options),
      };
    },
  };
  const db = (await connect(seen, { schema: app, session, writeSql: true })) as any;
  try {
    const acme = db.with({ userId: "op" }).for({ tenantId: "acme" });
    const titles = async () => (await pool.execute("select title from docs order by id")).rows;
    const write = "update docs set title = 'z' returning id, tenant_id";
    const row = { command: "update", affected: 1, columns: ["id", "tenant_id"], truncated: false };
    expect(await acme.writeSql(write, { ...why, preview: true })).toEqual({
      ...row,
      committed: false,
      rows: [["1", "acme"]],
    });
    expect(await titles()).toEqual([["one"], ["two"]]);
    expect(await acme.writeSql(write, why)).toMatchObject({ ...row, committed: true });
    expect(await titles()).toEqual([["z"], ["two"]]);

    const other = "update docs set title = 'y'";
    const counted = await refusal(() => acme.writeSql(other, { ...why, expect: 2 }));
    expect([counted.code, counted.fields()]).toEqual([
      "OKM1714",
      { reason: "expect", expected: "2", affected: "1" },
    ]);
    expect(counted.summary).toContain("it changed 1 row, and expect was 2.");
    expect(await titles()).toEqual([["z"], ["two"]]);
    expect(await acme.writeSql(write, { ...why, expect: 1 })).toMatchObject({ committed: true });

    const left = await refusal(() => acme.writeSql("update docs set title = leaves_user()", why));
    expect([left.code, left.fields()]).toEqual(["OKM1714", { reason: "context" }]);
    expect(left.summary).toContain("app.user_id");

    const merge =
      "merge into docs d using (values (1)) v(id) on d.id = v.id when matched then delete";
    old = true;
    const refused = await refusal(() => acme.writeSql(merge, why));
    expect([refused.code, refused.fields()]).toEqual(["OKM1714", { reason: "server" }]);
    expect(refused.summary).toContain("PostgreSQL 17");
    old = false;
    expect(await titles()).toEqual([["z"], ["two"]]);
    expect(await acme.writeSql(merge, why)).toMatchObject({ command: "merge", affected: 1 });
  } finally {
    await db.close();
    await pool.close();
  }
}, 30_000);
