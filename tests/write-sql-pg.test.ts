/**
 * `writeSql()` on real Postgres, as a login that is a member of the role it works as.
 *
 * One typed-in write runs as the session: another tenant's rows stay, an audit trigger reads the
 * operator, a preview leaves nothing, and a text that is not one write, or that would change who the
 * unit runs as, changes nothing. A write that changes another count than `expect` is rolled back.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import type { DriverPool } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { guarded } from "../src/contracts/guard.js";
import { queryObserver, writeObserver } from "../src/runtime/observe.js";
import { connect as connectBun, open as openBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg, open as openPg } from "../src/runtime/pg/pg.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { installSafetyHook } from "../src/runtime/safety-hook.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { compositeTenancy } from "../src/runtime/tenancy/composite.js";
import { startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { docsOf, refusal, SEED, withConsole, type Installed } from "./write-sql-support.js";

const gate = await loadPostgresGate();
const why = { reason: "console: sql" };
const operator = { kind: "operator", userId: "op-7" };

const DRIVERS = {
  "postgres.js": { open, connect },
  pg: { open: openPg, connect: connectPg },
  bun: { open: openBun, connect: connectBun },
} as unknown as Record<
  string,
  {
    open: (options: object) => DriverPool & { close(): Promise<void> };
    connect: (pool: unknown, options: object) => any;
  }
>;

/** Opens a client on one connection, so a leaked one hangs the next call. */
async function using(
  db: Installed,
  driver: string,
  body: (client: any) => Promise<void>,
  extra: object = {},
): Promise<void> {
  const { open: opened, connect: attach } = DRIVERS[driver]!;
  const pool = opened({ url: db.url, max: 1 });
  const client = attach(pool, { ...db.options, ...extra });
  try {
    await body(client);
    expect(pool.stats().idle).toBe(1);
  } finally {
    await client.close();
    await pool.close();
  }
}

for (const mode of ["plain", "signed"] as const) {
  for (const driver of Object.keys(DRIVERS)) {
    postgresTest(
      gate,
      `writeSql() on ${driver} with a ${mode} session writes one tenant and reports what it did`,
      async () => {
        await withConsole(mode, async (db) => {
          await using(db, driver, async (client) => {
            const acme = client.with(operator).for({ tenantId: "acme" });
            expect(await acme.writeSql("update docs set title = 'z'", why)).toEqual({
              command: "update",
              affected: 3,
              committed: true,
              columns: [],
              rows: [],
              truncated: false,
            });
            expect(await docsOf(db)).toEqual([
              ["1", "acme", "z"],
              ["2", "acme", "z"],
              ["3", "acme", "z"],
              ["4", "beta", "four"],
            ]);
            const audit = await db.admin(
              "select who, op, count(*)::int as n from audit group by 1, 2",
            );
            expect([...audit]).toEqual([{ who: "op-7", op: "UPDATE", n: 3 }]);

            // The count is of every row, the rows stop at the limit.
            expect(
              await acme.writeSql(
                "UPDATE docs SET title = 'y' RETURNING id, title, id -- all\n ;; ",
                {
                  ...why,
                  limit: 2,
                },
              ),
            ).toMatchObject({
              affected: 3,
              columns: ["id", "title", "id"],
              rows: [
                ["1", "y", "1"],
                ["2", "y", "2"],
              ],
              truncated: true,
            });
            expect(await acme.writeSql("delete from docs where id = 4 returning *", why)).toEqual({
              command: "delete",
              affected: 0,
              committed: true,
              columns: ["id", "tenant_id", "title"],
              rows: [],
              truncated: false,
            });
            // A row of another tenant is the database's refusal, with its SQLSTATE.
            const other = await refusal(() =>
              acme.writeSql("insert into docs (id, tenant_id, title) values (9, 'beta', 'x')", why),
            );
            expect([other.code, other.sqlstate]).toEqual(["forbidden", "42501"]);
            const added = await acme.writeSql(
              "with s as (select 9 as id) insert into docs (id, tenant_id, title) select id, 'acme', null from s where false returning id",
              why,
            );
            expect(added).toMatchObject({
              command: "insert",
              affected: 0,
              columns: ["id"],
              rows: [],
            });
            const kinds = await acme.writeSql(
              "update kinds set id = 2 returning null, j, b, n, f, (select 'returning' from docs limit 1) as returning",
              why,
            );
            expect(kinds).toMatchObject({
              columns: ["?column?", "j", "b", "n", "f", "returning"],
              rows: [
                [
                  null,
                  '{"a": 1}',
                  "\\x00ff",
                  "1.50",
                  expect.stringMatching(/^t(rue)?$/),
                  "returning",
                ],
              ],
            });
            const merge = () =>
              acme.writeSql(
                "merge into docs d using (values (1, 'm'), (8, 'new')) v(id, title) on d.id = v.id when matched then update set title = v.title when not matched then insert (id, tenant_id, title) values (v.id, 'acme', v.title) returning merge_action(), d.id",
                why,
              );
            const version = await db.admin(
              "select current_setting('server_version_num')::int as n",
            );
            // `merge ... returning` is new in 17. An older server is refused before the unit opens.
            if (Number(version[0]?.n) >= 170_000) {
              expect(await merge()).toMatchObject({
                command: "merge",
                affected: 2,
                rows: [
                  ["UPDATE", "1"],
                  ["INSERT", "8"],
                ],
              });
            } else {
              const refused = await refusal(merge);
              expect([refused.code, refused.fields().reason]).toEqual(["OKM1714", "server"]);
            }
            // The connection went back clear, and typed calls go on.
            expect(await client.with(operator).for({ tenantId: "beta" }).docs.count()).toBe(1);
          });
        });
      },
      120_000,
    );
  }

  for (const driver of Object.keys(DRIVERS)) {
    postgresTest(
      gate,
      `expect commits the count it names and rolls back another, on ${driver} with a ${mode} session`,
      async () => {
        await withConsole(mode, async (db) => {
          const heard: string[] = [];
          const listener = postgres(db.url, { max: 1 });
          await listener.listen("docs_changed", (payload) => heard.push(payload));
          const superuser = new URL(db.url);
          superuser.username = "okm";
          superuser.password = "okm";
          const other = postgres(superuser.href, { max: 1 });
          const audit = async () => [...(await db.admin("select who, op from audit order by id"))];
          try {
            await using(db, driver, async (client) => {
              const acme = client.with(operator).for({ tenantId: "acme" });
              const write = "update docs set title = 'z' returning id";
              const seen = await acme.writeSql(write, { ...why, preview: true });
              expect(seen.affected).toBe(3);
              await db.admin(
                "insert into docs (id, tenant_id, title) values (5, 'acme', 'five'), (6, 'acme', 'six')",
              );
              const rows = await docsOf(db);
              const audited = await audit();
              // The full count is compared, not the rows kept under `limit`.
              for (const limit of [undefined, 1]) {
                const refused = await refusal(() =>
                  acme.writeSql(write, { ...why, limit, expect: seen.affected }),
                );
                expect([refused.code, refused.fields()]).toEqual([
                  "OKM1714",
                  { reason: "expect", expected: "3", affected: "5" },
                ]);
                expect(refused.summary).toBe(
                  "writeSql() refused the statement: it changed 5 rows, and expect was 3. Nothing was kept.",
                );
                expect(refused.fix.summary).toContain("preview: true");
              }
              expect(await docsOf(db)).toEqual(rows);
              expect(await audit()).toEqual(audited);

              // A text the server would refuse shows that none of these sends it.
              const unsent = "update no_such_table set title = 'z'";
              for (const expected of [
                -1,
                1.5,
                "5",
                null,
                Number.NaN,
                Infinity,
                2 ** 53,
                5n,
                true,
              ]) {
                const bad = await refusal(() =>
                  acme.writeSql(unsent, { ...why, expect: expected }),
                );
                expect([expected, bad.code]).toEqual([expected, "OKM1120"]);
              }
              const both = await refusal(() =>
                acme.writeSql(unsent, { ...why, expect: 5, preview: true }),
              );
              expect([both.code, both.summary]).toEqual([
                "OKM1120",
                "writeSql() takes expect or preview: true, not both.",
              ]);

              expect(
                await acme.writeSql(write, { ...why, limit: 1, expect: 5, preview: false }),
              ).toMatchObject({ affected: 5, committed: true, truncated: true });
              expect(
                await acme.writeSql("delete from docs where id = 99", { ...why, expect: 0 }),
              ).toMatchObject({ affected: 0, committed: true });
              // The first is the insert's, so the refused writes sent none.
              for (let i = 0; i < 100 && heard.length < 2; i += 1) await Bun.sleep(20);
              expect(heard).toEqual(["INSERT", "UPDATE"]);

              // Another transaction deletes a row the write wants. The count is the one after it.
              const held = await other.reserve();
              try {
                await held.unsafe("begin");
                await held.unsafe("delete from docs where id = 1");
                const waiting = refusal(() =>
                  acme.writeSql("update docs set title = 'late'", { ...why, expect: 5 }),
                );
                let blocked = 0;
                for (let i = 0; i < 500 && blocked === 0; i += 1) {
                  const [row] = await db.admin(
                    "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
                  );
                  blocked = Number(row?.n);
                  if (blocked === 0) await Bun.sleep(20);
                }
                expect(blocked).toBe(1);
                await held.unsafe("commit");
                expect((await waiting).fields()).toEqual({
                  reason: "expect",
                  expected: "5",
                  affected: "4",
                });
              } finally {
                held.release();
              }
              expect((await docsOf(db)).map((row) => row[2])).toEqual(["z", "z", "four", "z", "z"]);
            });
          } finally {
            await other.end();
            await listener.end();
          }
        });
      },
      120_000,
    );
  }

  postgresTest(
    gate,
    `a preview with a ${mode} session leaves no row, no audit row, and no notification`,
    async () => {
      await withConsole(mode, async (db) => {
        const heard: string[] = [];
        const listener = postgres(db.url, { max: 1 });
        await listener.listen("docs_changed", (payload) => heard.push(payload));
        await using(db, "postgres.js", async (client) => {
          const acme = client.with(operator).for({ tenantId: "acme" });
          expect(
            await acme.writeSql("delete from docs where id < 3 returning id", {
              ...why,
              preview: true,
            }),
          ).toEqual({
            command: "delete",
            affected: 2,
            committed: false,
            columns: ["id"],
            rows: [["1"], ["2"]],
            truncated: false,
          });
          expect(await docsOf(db)).toEqual(SEED);
          expect([...(await db.admin("select * from audit"))]).toEqual([]);

          // A deferred foreign key would refuse the commit, so the preview says it.
          for (const preview of [true, false]) {
            const kept = await refusal(() =>
              acme.writeSql("delete from docs where id = 3", { ...why, preview }),
            );
            expect([kept.code, kept.sqlstate]).toEqual(["foreign_key", "23503"]);
          }
          expect(await docsOf(db)).toEqual(SEED);
          // The first notification is the committed write's, so the preview sent none.
          await acme.writeSql("update docs set title = 'z' where id = 1", why);
          for (let i = 0; i < 100 && heard.length === 0; i += 1) await Bun.sleep(20);
          expect(heard).toEqual(["UPDATE"]);
        });
        await listener.end();
      });
    },
    120_000,
  );

  postgresTest(
    gate,
    `a text cannot change who it runs as with a ${mode} session`,
    async () => {
      await withConsole(mode, async (db) => {
        await using(db, "postgres.js", async (client) => {
          const acme = client.with(operator).for({ tenantId: "acme" });
          const set = "('app.tenant', 'beta', true)";
          const through = (call: string): string =>
            `with s as materialized (select ${call} v) update docs set title = 'stolen' from s`;
          const calls = [
            `set_config${set}`,
            `SET_CONFIG ${set}`,
            `pg_catalog.set_config${set}`,
            `"set_config"${set}`,
            `"pg_catalog" . "set_config" /* ( */ ${set}`,
            `set_config -- a comment\r ${set}`,
            `set_config/* /* nested */ */${set}`,
            `U&"set\\005fconfig"${set}`,
            `u&"set!005fconfig" uescape '!' ${set}`,
            // PostgreSQL reads each of these as code after a string. A looser scan reads one string.
            `E'a'\n'\\'' || set_config${set} || '' || 'b'`,
            `E'a' -- c\n '\\'' || set_config${set} || ''`,
            `1 -- hidden \r + length(set_config${set})`,
            `query_to_xml('select set_config(''role'', ''${db.login}'', true)', true, false, '')`,
            `query_to_xmlschema('select 1', true, false, '')`,
            `query_to_xml_and_xmlschema('select 1', true, false, '')`,
            "cursor_to_xml('c', 1, true, false, '')",
            "cursor_to_xmlschema('c', true, false, '')",
            "(select count(*) from ts_stat('select 1'))",
            "ts_rewrite('a'::tsquery, 'select (1, 2)')",
            "ts_rewrite('a'::tsquery, (array['x', 'select 1'])[2])",
            "dblink_exec('dbname=x', 'delete from docs')",
            "(select count(*) from crosstab('select 1') as (a int))",
            "(select count(*) from connectby('a', 'b', 'c', 'd', 1) as (a int))",
            "(select count(*) from xpath_table('a', 'b', 'c', 'd', 'e') as (a int))",
            // Putting the value back inside the statement hides nothing.
            `set_config${set} || set_config('app.tenant', 'acme', true)`,
          ];
          for (const call of calls) {
            const error = await refusal(() => acme.writeSql(through(call), why));
            expect([call, error.code]).toEqual([call, "OKM1714"]);
            expect(["function", "text"]).toContain(error.fields().reason!);
            expect(error.summary).toContain("Nothing was changed.");
          }
          // `pg_settings` sets a setting through a rule, and a write with one is refused in a CTE.
          const view = await refusal(() =>
            acme.writeSql("update pg_settings set setting = 'x' where name = 'app.tenant'", why),
          );
          expect(["0A000", "42501"]).toContain(view.sqlstate!);

          // A function of the application is seen after it ran.
          const left = await refusal(() =>
            acme.writeSql("insert into log_calls values (leaves_kind())", why),
          );
          expect([left.code, left.fields().reason]).toEqual(["OKM1714", "context"]);
          expect(left.summary).toContain(mode === "signed" ? "okm.ctx" : "app.tenant");
          expect(await docsOf(db)).toEqual(SEED);
          expect([...(await db.admin("select kind from log_calls"))]).toEqual([]);
          // On a table with the policy, the policy itself refuses the row first.
          const policy = await refusal(() =>
            acme.writeSql("update docs set title = leaves_kind()", why),
          );
          expect(policy.sqlstate).toBe("42501");
          expect(await docsOf(db)).toEqual(SEED);
          expect([...(await db.admin("select * from audit"))]).toEqual([]);

          const restored = await acme.writeSql(
            "update docs set title = restores_kind() where id = 1",
            why,
          );
          expect(restored.affected).toBe(1);
          expect((await docsOf(db))[0]).toEqual(["1", "acme", "x"]);
        });
      });
    },
    120_000,
  );
}

postgresTest(
  gate,
  "every other kind of statement is OKM1714 and changes nothing, and quoted text is only text",
  async () => {
    await withConsole("plain", async (db) => {
      await using(db, "postgres.js", async (client) => {
        const acme = client.with(operator).for({ tenantId: "acme" });
        const write = "update docs set title = 'x'";
        for (const [reason, text] of [
          ["command", "create table t (id int)"],
          ["command", "do $$ begin end $$"],
          ["command", "call p()"],
          ["command", "copy docs to stdout"],
          ["command", "set role none"],
          ["command", "reset role"],
          ["command", "commit"],
          ["command", "truncate docs"],
          ["command", "explain analyze delete from docs"],
          ["command", "select * from docs"],
          ["command", "values (1)"],
          ["command", "table docs"],
          ["command", "with s as (select 1) select * from s"],
          ["command", "(update docs set title = 'x')"],
          [
            "with",
            `with s as (${write} returning id) delete from docs using s where docs.id = s.id`,
          ],
          ["with", `with s as materialized (${write} returning id) insert into log_calls select 1`],
          ["statements", `${write}; commit; ${write}`],
          ["statements", `${write}; -- a\n select 1`],
          ["text", `${write} returning 1), x as (${write}`],
          ["text", `${write} returning 1) select 1; commit; select (1`],
          ["text", `${write} where (id = 1`],
          ["text", `${write} where title = 'open`],
          ["text", `${write} /* open`],
          ["text", `${write} where $1`],
        ] as const) {
          const error = await refusal(() => acme.writeSql(text, why));
          expect([text, error.code, error.fields().reason]).toEqual([text, "OKM1714", reason]);
        }
        // A typo is the database's error.
        const typo = await refusal(() => acme.writeSql("update docs st title = 'x'", why));
        expect(typo.sqlstate).toBe("42601");
        expect(await docsOf(db)).toEqual(SEED);

        const quoted = `); returning set_config('a')`;
        const text = `update docs /* ${quoted} ' */ set title = '${quoted.replaceAll("'", "''")}' -- ${quoted} '
          || $q$${quoted}$q$ || E'\\'${quoted.replaceAll("'", "\\'")}' where "id" = 1`;
        const done = await acme.writeSql(text, why);
        expect(done).toMatchObject({ affected: 1, columns: [] });
        expect((await docsOf(db))[0]![2]).toBe(`${quoted}${quoted}'${quoted}`);
        // The name of a refused function is a name like any other when nothing calls it.
        expect(
          (await acme.writeSql("insert into log_calls (kind) values ('set_config')", why)).affected,
        ).toBe(1);
      });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "the clients that may not call writeSql(), and who sees the reason",
  async () => {
    await withConsole("plain", async (db) => {
      const write = "update docs set title = 'x'";
      const events: any[] = [];
      const phases: string[] = [];
      const queries: any[] = [];
      await using(
        db,
        "postgres.js",
        async (client) => {
          const scoped = client.with(operator).for({ tenantId: "acme" });
          const codes = async (run: () => unknown) => (await refusal(run)).code;
          const intern = client.with({ kind: "intern", userId: "i" }).for({ tenantId: "acme" });
          const refused = await refusal(() => intern.writeSql(write, why));
          expect([refused.code, refused.fields()]).toEqual([
            "OKM1703",
            { hatch: "trusted", kind: "intern" },
          ]);
          expect(refused.summary).toContain("writeSql()");
          expect(await codes(() => client.for({ tenantId: "acme" }).writeSql(write, why))).toBe(
            "OKM1703",
          );
          expect(await codes(() => client.with(operator).writeSql(write, why))).toBe("OKM1701");
          expect(
            await codes(() => client.with(operator).unscoped("all").writeSql(write, why)),
          ).toBe("OKM1701");
          expect(await codes(() => scoped.tx((tx: any) => tx.writeSql(write, why)))).toBe(
            "OKM1120",
          );
          for (const options of [
            undefined,
            {},
            { reason: " " },
            { ...why, limit: 0 },
            { ...why, preview: "yes" },
            { ...why, dryRun: true },
          ]) {
            expect(await codes(() => scoped.writeSql(write, options))).toBe("OKM1120");
          }
          // The tx() above ended with no write in it.
          expect(events.map((event) => event.writes)).toEqual([0]);
          for (const seen of [events, phases, queries]) seen.length = 0;

          const calls: any[] = [];
          const watched = scoped.use(
            guarded((call) => {
              calls.push(call);
              if (call.scope?.trusted === "no") throw new Error("guard says no");
            }),
          );
          const hatches: unknown[] = [];
          installSafetyHook((_, given) => hatches.push(given));
          try {
            await watched.writeSql(write, { reason: " console: sql ", preview: true });
          } finally {
            installSafetyHook(undefined);
          }
          expect(calls).toEqual([
            {
              kind: "raw",
              method: "writeSql",
              scope: { tenant: { tenantId: "acme" }, trusted: "console: sql" },
            },
          ]);
          expect(hatches).toContainEqual([{ name: "trusted", reason: "console: sql" }]);
          await expect(watched.writeSql(write, { reason: "no" })).rejects.toThrow("guard says no");

          await scoped.writeSql(write, why);
          await refusal(() => scoped.writeSql("delete from docs", why));
          const writes = events.filter((event) => event.type === "write");
          expect(writes.map((event) => [event.op, event.table, event.tag, event.rowCount])).toEqual(
            [
              ["raw", null, "trusted: console: sql", 3],
              ["raw", null, "trusted: console: sql", 3],
              ["raw", null, "trusted: console: sql", null],
            ],
          );
          expect(events.filter((e) => e.type === "outcome").map((e) => e.outcome)).toEqual([
            "rolled_back",
            "committed",
            "rolled_back",
          ]);
          expect(phases).toEqual([
            "start",
            "rolled_back",
            "start",
            "commit",
            "start",
            "rolled_back",
          ]);
          expect(queries.map((event) => event.op)).toEqual(["raw", "raw", "raw"]);
          expect(JSON.stringify(queries)).not.toContain("okm_w");
        },
        {
          onWrite: writeObserver({ onEvent: (event: unknown) => void events.push(event) }),
          observe: [{ onTransaction: (event: any) => void phases.push(event.phase) }],
          onQuery: queryObserver({ query: (event: unknown) => void queries.push(event) }),
        },
      );
      expect((await docsOf(db)).map((row) => row[2])).toEqual(["x", "x", "x", "four"]);

      await using(
        db,
        "postgres.js",
        async (client) => {
          const acme = client.with(operator).for({ tenantId: "acme" });
          expect(await acme.docs.count()).toBe(3);
          const error = await refusal(() => acme.writeSql(write, why));
          expect([error.code, error.fix.summary]).toEqual([
            "OKM1120",
            "Pass writeSql: true to connect().",
          ]);
        },
        { writeSql: undefined },
      );
      const both = await refusal(() => connect(db.url, { ...db.options, readOnly: true } as any));
      expect(both.code).toBe("OKM1120");
      const reader = connect(db.url, {
        ...db.options,
        writeSql: false,
        readOnly: true,
      } as any) as any;
      const read = await refusal(() => reader.writeSql(write, why));
      expect([read.code, read.fields().operation]).toEqual(["OKM1711", "writeSql"]);
      await reader.close();
    });
  },
  120_000,
);

postgresTest(
  gate,
  "row-level security is checked before the first write, and a topology writes on its primary",
  async () => {
    await withConsole("plain", async (db) => {
      // The owner of the tables passes every policy of a table that does not force them.
      const owner = new URL(db.url);
      const topologyClient = (await connect(
        topology({ primary: db.url, replicas: [] } as any),
        db.options as any,
      )) as any;
      try {
        const acme = topologyClient.with(operator).for({ tenantId: "acme" });
        expect((await acme.writeSql("update docs set title = 'z'", why)).affected).toBe(3);
        const replica = topologyClient.route("replica").with(operator).for({ tenantId: "acme" });
        const refused = await refusal(() => replica.writeSql("update docs set title = 'r'", why));
        expect(refused.code).toBe("OKM1840");
      } finally {
        await topologyClient.close();
      }
      const both = await refusal(() =>
        connect(topology({ primary: db.url, replicas: [] } as any), {
          ...db.options,
          readOnly: true,
        } as any),
      );
      expect(both.summary).toBe("readOnly does not take a topology.");
      owner.username = "okm";
      owner.password = "okm";
      const noRole = sessionSettings({ kind: { name: "app.kind", type: "text" } });
      for (const target of [owner.href, topology({ primary: owner.href, replicas: [] } as any)]) {
        const superuser = (await connect(
          target as any,
          {
            schema: schema({
              casing: "snake",
              tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
              tables: [table("docs", { id: t.integer().primaryKey(), title: t.text() })],
            }),
            session: noRole,
            writeSql: true,
          } as any,
        )) as any;
        const error = await refusal(() =>
          superuser.for({ tenantId: "acme" }).writeSql("update docs set title = 'all'", why),
        );
        expect(error.code).toBe("OKM1707");
        await superuser.close();
      }
      expect((await docsOf(db))[3]).toEqual(["4", "beta", "four"]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a client-side tenancy writes on unscoped() alone, no tenancy writes on the client, and the timeout holds",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const session = sessionSettings({ who: { name: "app.who", type: "text", required: true } });
    const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
    const attach = (built: any, extra: object = {}): any =>
      connect(database.url, { schema: built, session, writeSql: true, ...extra } as any);
    const write = "insert into notes (id, title) values (1, current_setting('app.who'))";
    try {
      await admin.unsafe("create table notes (id int, title text)");
      for (const tenancy of [
        columnTenancy({ key: "tenantId", type: "text" }),
        compositeTenancy({ key: ["orgId", "teamId"], type: "text" }),
      ]) {
        const db = attach(schema({ tenancy: tenancy as any, tables: [notes] }));
        const as = db.with({ who: "u" });
        const one = as.for(scopeOf(tenancy));
        for (const client of [as, one]) {
          expect((await refusal(() => client.writeSql(write, why))).code).toBe("OKM1702");
        }
        expect((await as.unscoped("console").writeSql(write, why)).affected).toBe(1);
        await db.close();
      }
      const closed = attach(
        schema({
          tenancy: columnTenancy({ key: "tenantId", type: "text" }),
          tables: [table("pay", { id: t.integer().primaryKey() }, { unscoped: false })],
        }),
      );
      const shut = await refusal(() =>
        closed.with({ who: "u" }).unscoped("console").writeSql(write, why),
      );
      expect(shut.code).toBe("OKM1703");
      await closed.close();

      const plain = attach(schema({ tables: [notes] }), { timeouts: { statement: "300ms" } });
      expect((await refusal(() => plain.writeSql(write, why))).code).toBe("OKM1709");
      const as = plain.with({ who: "u" });
      expect((await as.writeSql(write, why)).committed).toBe(true);
      const late = await refusal(() =>
        as.writeSql("update notes set title = 'late' from pg_sleep(5)", why),
      );
      expect(late.kind).toBe("timeout");
      expect((await as.writeSql(write, why)).affected).toBe(1);
      await plain.close();
      const rows = await admin.unsafe("select distinct title from notes");
      expect(rows.map((row: any) => row.title)).toEqual(["u"]);
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a transaction pooler keeps the unit on one server connection and hands it back clear",
  async () => {
    await withConsole("signed", async (db) => {
      const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const { port } = probe;
      probe.stop(true);
      const pooler = await startPgbouncer("1.26", 0, port, db.url);
      try {
        for (const driver of Object.keys(DRIVERS)) {
          await using({ ...db, url: pooler.url }, driver, async (client) => {
            const tenants = ["acme", "beta"].map((tenantId) =>
              client.with(operator).for({ tenantId }),
            );
            const done = await Promise.all(
              [...tenants, ...tenants].map((as) =>
                as.writeSql(`update docs set title = '${driver}' returning tenant_id`, why),
              ),
            );
            expect(done.map((result) => result.rows.flat())).toEqual([
              ["acme", "acme", "acme"],
              ["beta"],
              ["acme", "acme", "acme"],
              ["beta"],
            ]);
            const kept = await tenants[0].writeSql("delete from docs where id < 3", {
              ...why,
              preview: true,
            });
            expect([kept.affected, kept.committed]).toEqual([2, false]);
          });
          // Two server connections serve every client, and neither kept a role or a setting.
          const after = postgres(pooler.url, { max: 1, prepare: false });
          try {
            const [row] =
              await after`select current_user::text as who, coalesce(current_setting('okm.ctx', true), '') as ctx`;
            expect({ ...row }).toEqual({ who: db.login, ctx: "" });
          } finally {
            await after.end();
          }
        }
        expect((await docsOf(db)).map((row) => row[2])).toEqual(Array(4).fill("bun"));
      } finally {
        await pooler.stop();
      }
    });
  },
  120_000,
);

/** What `for()` takes under a tenancy. */
function scopeOf(tenancy: object): object {
  return "keys" in tenancy ? { orgId: "a", teamId: "a" } : { tenantId: "a" };
}
