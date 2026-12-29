/**
 * A failed `readSql()` rejects the caller's promise and nothing else. The rejection used to be
 * returned from a `catch` whose `finally` awaited the rollback, so Node saw it unhandled and
 * stopped the process although the caller caught it.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { runNodeWorker } from "./node-run.js";

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "on Node a caught readSql() failure does not stop the process, and the client goes on",
  async () => {
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const login = `con_${id}`;
    const view = `view_${id}`;
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe(`create role ${view} nologin`);
      await admin.unsafe(`create role ${login} login password 'readsqlpw'`);
      await admin.unsafe(`grant ${view} to ${login}`);
      await admin.unsafe("create table plans (id integer primary key, name text not null)");
      await admin.unsafe("insert into plans values (1, 'free')");
      await admin.unsafe(`grant select on plans to ${view}, ${login}`);
      // No grant: the view role cannot read it.
      await admin.unsafe("create table secrets (id integer primary key)");

      const url = new URL(database.url);
      url.username = login;
      url.password = "readsqlpw";
      const ran = await runNodeWorker("read-sql-failure-pg.worker.ts", {
        OKM_WORKER_URL: url.href,
        OKM_WORKER_ROLE: view,
      });

      const after = ["idle 1", 'readSql [["free"]]', 'read [{"id":1,"name":"free"}]'];
      expect(ran.stderr).toBe("");
      expect(ran.lines).toEqual(
        [
          ["driver", "42703"],
          ["invalid", "22012"],
          ["forbidden", "42501"],
        ].flatMap(([code, sqlstate]) => [`caught ${code} ${sqlstate}`, ...after]),
      );
      expect(ran.code).toBe(0);
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
      const cluster = openPostgres();
      try {
        await cluster.unsafe(`drop role if exists ${login}`);
        await cluster.unsafe(`drop role if exists ${view}`);
      } finally {
        await cluster.end({ timeout: 5 });
      }
    }
  },
  30_000,
);
