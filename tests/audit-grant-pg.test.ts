/**
 * `auditDdl()` records a `GRANT`, a `REVOKE`, and `ALTER DEFAULT PRIVILEGES`.
 *
 * Postgres names no object for them, so their `object_identity` and `schema_name` are null.
 * Every program goes through the CLI. Creating an event trigger needs a superuser, so the
 * migration role here is one.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";
import postgres from "postgres";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const CONFIG = `roles: {
    migration: { name: "okm_audit_migrator" },
    app: { name: "okm_audit_app" },
    reporting: { name: "okm_audit_reporting" },
  }`;

type Row = {
  command_tag: string;
  object_type: string;
  object_identity: string | null;
  schema_name: string | null;
};

type Database = {
  readonly url: string;
  readonly sql: ReturnType<typeof openPostgres>;
  readonly project: LoopProject;
  /** Runs `okm` and fails the test with its output when it exits non-zero. */
  readonly must: (...argv: string[]) => Promise<string>;
};

/** An empty database with the three roles, and a project on `source`. */
async function onDatabase(source: string, body: (database: Database) => Promise<void>) {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    for (const role of ["migrator superuser", "app", "reporting"]) {
      // Roles belong to the cluster, so an earlier test may have made them.
      await sql.unsafe(`create role okm_audit_${role}`).catch(() => undefined);
    }
    await sql.unsafe("alter schema public owner to okm_audit_migrator");
    await withLoopProject(
      database.url,
      source,
      async (project) => {
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await body({ url: database.url, sql, project, must });
      },
      CONFIG,
    );
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** The SQL of the generated migration whose name holds `name`. */
function migration(project: LoopProject, name: string): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory).find(
    (entry) => entry.includes(name) && entry.endsWith(".sql"),
  );
  return readFileSync(join(directory, file ?? `${name}.sql`), "utf8");
}

/** How many statements of a migration start with `verb`. */
function statements(text: string, verb: string): number {
  return text.split("\n").filter((line) => line.startsWith(`${verb} `)).length;
}

async function auditRows(sql: Database["sql"], after = 0): Promise<Row[]> {
  const rows = await sql.unsafe<Row[]>(
    `select command_tag, object_type, object_identity, schema_name
     from audit.ddl_command where id > ${String(after)} order by id`,
  );
  return rows.map((row) => ({ ...row }));
}

async function lastId(sql: Database["sql"]): Promise<number> {
  const rows = await sql.unsafe<{ id: string }[]>(
    "select coalesce(max(id), 0)::text as id from audit.ddl_command",
  );
  return Number(rows[0]?.id);
}

const IMPORTS = `import { schema, table, t } from "okmodel/pg";
import { auditDdl, notifyDdl } from "okmodel/event";`;

const PRESETS = `triggers: [audit, notifyDdl({ channel: "okm_ddl" })]`;

const FIRST = `${IMPORTS}

const orders = table("orders", { id: t.identity(), note: t.text() }, { grants: { app: "write", reporting: "read" } });
const scratch = table("scratch", { id: t.identity() });
const audit = auditDdl();

export default schema({
  tables: [orders, scratch, audit.transactions, audit.commands],
  ${PRESETS},
});
`;

const SECOND = `${IMPORTS}

const orders = table("orders", { id: t.identity(), note: t.text().nullable() }, { grants: { app: "read", reporting: "read" } });
const items = table("items", { id: t.identity(), label: t.text(), count: t.integer() }, { grants: { reporting: "read" } });
const scratch = table("scratch", { id: t.identity() });
const audit = auditDdl();

export default schema({
  tables: [orders, scratch, items, audit.transactions, audit.commands],
  ${PRESETS},
});
`;

const THIRD = SECOND.replace(/const scratch = .*\n/, "").replace("scratch, ", "");

const grantRow = (command_tag: string, object_type: string): Row => ({
  command_tag,
  object_type,
  object_identity: null,
  schema_name: null,
});

postgresTest(
  gate,
  "a schema with auditDdl and roles applies, and each GRANT and REVOKE has its row",
  async () => {
    await onDatabase(FIRST, async ({ url, sql, project, must }) => {
      await must("generate", "init");
      await must("migrate", "apply");
      await must("check");
      await must("migrate", "verify");
      await must("migrate", "verify", "--provision");

      // The triggers are created before the grants, so the first apply records every one.
      const init = migration(project, "init");
      expect(statements(init, "grant")).toBeGreaterThan(0);
      const first = await auditRows(sql);
      expect(first.filter((row) => row.command_tag === "GRANT").length).toBeGreaterThanOrEqual(
        statements(init, "grant"),
      );

      const before = await lastId(sql);
      project.write(SECOND);
      await must("generate", "second");
      const second = migration(project, "second");
      expect(statements(second, "grant")).toBeGreaterThan(0);
      expect(statements(second, "revoke")).toBeGreaterThan(0);

      const payloads: string[] = [];
      const listener = postgres(url, { max: 1 });
      try {
        await listener.listen("okm_ddl", (payload) => payloads.push(payload));
        await must("migrate", "apply", "--allow-protected", "--allow-blocking");
        const rows = await auditRows(sql, before);
        for (const verb of ["grant", "revoke"]) {
          const tag = verb.toUpperCase();
          expect(rows.filter((row) => row.command_tag === tag).length).toBeGreaterThanOrEqual(
            statements(second, verb),
          );
        }
        expect(rows).toContainEqual(grantRow("REVOKE", "TABLE"));
        expect(rows).toContainEqual(grantRow("GRANT", "TABLE"));
        // Create, alter, and drop name their object, as they did.
        expect(rows).toContainEqual({
          command_tag: "CREATE TABLE",
          object_type: "table",
          object_identity: "public.items",
          schema_name: "public",
        });
        expect(rows).toContainEqual({
          command_tag: "ALTER TABLE",
          object_type: "table",
          object_identity: "public.orders",
          schema_name: "public",
        });
        await must("check");
        await must("migrate", "verify");

        project.write(THIRD);
        await must("generate", "third", "--ack", "OKM1511=unused");
        await must("migrate", "apply", "--allow-protected", "--allow-blocking");
        expect(await auditRows(sql, before)).toContainEqual({
          command_tag: "DROP TABLE",
          object_type: "table",
          object_identity: "public.scratch",
          schema_name: "public",
        });
        await must("check");
        await must("migrate", "verify");

        await sql.unsafe(
          "alter default privileges in schema public grant select on tables to okm_audit_app",
        );
        expect(await auditRows(sql, before)).toContainEqual(
          grantRow("ALTER DEFAULT PRIVILEGES", "TABLES"),
        );
        await Bun.sleep(200);
      } finally {
        await listener.end({ timeout: 5 });
      }
      expect(payloads).toContain(`{"tag" : "GRANT", "object" : null}`);
    });
  },
  300_000,
);

postgresTest(
  gate,
  "enableRls beside auditDdl covers a new table while the grants are recorded",
  async () => {
    const withRls = (source: string): string =>
      source
        .replace("auditDdl, notifyDdl", "auditDdl, enableRls, notifyDdl")
        .replace("triggers: [audit, ", 'triggers: [audit, enableRls({ schemas: ["public"] }), ');
    await onDatabase(withRls(FIRST), async ({ sql, project, must }) => {
      await must("generate", "init");
      await must("migrate", "apply");
      await must("check");
      await must("migrate", "verify");
      const before = await lastId(sql);
      project.write(withRls(SECOND));
      await must("generate", "second");
      await must("migrate", "apply", "--allow-protected", "--allow-blocking");
      await must("check");
      await must("migrate", "verify");
      expect(await auditRows(sql, before)).toContainEqual(grantRow("REVOKE", "TABLE"));
      const [items] = await sql.unsafe<{ rls: boolean }[]>(
        "select relrowsecurity as rls from pg_class where oid = 'public.items'::regclass",
      );
      expect(items?.rls).toBe(true);
    });
  },
  300_000,
);

/** The two audit tables as they were, with `object_identity` not null, and no preset. */
const OLD = `import { schema, table, t } from "okmodel/pg";

const orders = table("orders", { id: t.identity() }, { grants: { app: "write" } });
const ddlTx = table("ddl_tx", {
  txid: t.text().primaryKey(),
  at: t.timestamptz(),
  actor: t.text(),
  app_name: t.text(),
  client_addr: t.inet().nullable(),
  query_text: t.text(),
  app_user: t.text().nullable(),
}, { namespace: "audit", grants: { reporting: "read" } });
const ddlCommand = table("ddl_command", {
  id: t.identity(),
  txid: t.text(),
  command_tag: t.text(),
  object_type: t.text(),
  object_identity: t.text(),
  schema_name: t.text().nullable(),
  cascade: t.boolean(),
}, { namespace: "audit", grants: { reporting: "read" } });

export default schema({ tables: [orders, ddlTx, ddlCommand] });
`;

const UPGRADED = `import { schema, table, t } from "okmodel/pg";
import { auditDdl } from "okmodel/event";

const orders = table("orders", { id: t.identity() }, { grants: { app: "read" } });
const audit = auditDdl();

export default schema({
  tables: [orders, audit.transactions, audit.commands],
  triggers: [audit],
});
`;

/** A trigger that writes what Postgres reports into the old table, as the preset did. */
const OLD_TRIGGER = [
  "create schema by_hand",
  `create function by_hand.record() returns event_trigger language plpgsql security definer as $$
  declare cmd record;
  begin
    for cmd in select * from pg_event_trigger_ddl_commands() loop
      insert into audit.ddl_command (txid, command_tag, object_type, object_identity, schema_name, "cascade")
      values (txid_current()::text, cmd.command_tag, cmd.object_type, cmd.object_identity, cmd.schema_name, false);
    end loop;
  end $$`,
  "create event trigger by_hand on ddl_command_end execute function by_hand.record()",
];

postgresTest(
  gate,
  "existing audit tables loosen before the next migration revokes, and keep their rows",
  async () => {
    await onDatabase(OLD, async ({ sql, project, must }) => {
      await must("generate", "init");
      await must("migrate", "apply");
      for (const statement of OLD_TRIGGER) await sql.unsafe(statement);
      await sql.unsafe("create table kept (id int)");
      await sql.unsafe("drop table kept");
      const rows = await auditRows(sql);
      expect(rows.map((row) => row.object_identity)).toContain("public.kept");
      await expect(
        Promise.resolve(sql.unsafe("grant select on orders to okm_audit_reporting")),
      ).rejects.toThrow("object_identity");

      const node = async (): Promise<string> => {
        const [row] = await sql.unsafe<{ node: string }[]>(
          "select pg_relation_filenode('audit.ddl_command')::text as node",
        );
        return String(row?.node);
      };
      const filenode = await node();

      project.write(UPGRADED);
      await must("generate", "upgrade");
      const upgrade = migration(project, "upgrade");
      const loosen = upgrade.indexOf(`alter column "object_identity" drop not null`);
      expect(loosen).toBeGreaterThan(-1);
      expect(loosen).toBeLessThan(upgrade.indexOf("\nrevoke "));
      // The preset revokes EXECUTE from PUBLIC.
      await must("migrate", "apply", "--allow-protected");
      await sql.unsafe("drop event trigger by_hand");
      await sql.unsafe("drop schema by_hand cascade");
      await must("check");
      await must("migrate", "verify");

      expect(await node()).toBe(filenode);
      const after = await auditRows(sql);
      expect(after.slice(0, rows.length)).toEqual(rows);
      expect(after).toContainEqual(grantRow("REVOKE", "TABLE"));
    });
  },
  300_000,
);
