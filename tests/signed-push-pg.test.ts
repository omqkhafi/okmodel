/**
 * `okm push` writes the signing keys of a signed session, as the migration role that owns the key
 * table, so an app role that owns nothing can sign a context the database accepts.
 *
 * Before this, push created `okm_session_keys` and left it empty, and every scoped statement was
 * `forbidden` with reason `key`.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { ensureMigrationTables } from "../src/tooling/migrate/apply.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const OLD = "old-signing-key-0123456789abcdefghij";
const NEW = "new-signing-key-0123456789abcdefghij";
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const PASSWORD = "signedpush";

/** The schema file of the project. `extra` adds a column, so a push has a step. */
function program(keys: readonly string[], extra = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: ${JSON.stringify(keys)} } });
const notes = table("notes", { id: t.integer().primaryKey(), body: t.text()${extra} });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), session, tables: [notes] });
`;
}

type Notes = {
  readonly notes: {
    insert(row: { id: number; body: string }): Promise<unknown>;
    count(): Promise<number>;
  };
};

/** Runs `body` on a scoped client that signs with `key`, the first of its list. */
async function signedWith(
  url: string,
  key: string,
  body: (scoped: Notes) => Promise<void>,
  titled = false,
): Promise<void> {
  const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: [key] } });
  const app = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    // The same columns the project pushed: the client checks the stored catalog hash.
    tables: [
      table("notes", {
        id: t.integer().primaryKey(),
        body: t.text(),
        ...(titled ? { title: t.text().nullable() } : {}),
      }),
    ],
  });
  const db = connect(open({ url, max: 1 }), { schema: app, session });
  const root = db as unknown as {
    with(settings: object): { for(scope: object): Notes };
    close(): Promise<void>;
  };
  try {
    await body(root.with({ kind: "user" }).for({ tenantId: TENANT }));
  } finally {
    await root.close();
  }
}

/** A project whose config declares a migration role and an app role, on a database of its own. */
async function withRoles(
  body: (context: {
    readonly project: LoopProject;
    readonly migration: string;
    readonly appUrl: string;
    readonly rows: (text: string) => Promise<Record<string, unknown>[]>;
    readonly push: (...flags: string[]) => Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const migration = `push_mig_${suffix}`;
  const app = `push_app_${suffix}`;
  const deploy = `push_deploy_${suffix}`;
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    // Both roles exist, as after `okm roles apply`, and the migration role owns `public`.
    await admin.unsafe(`create role ${quoteIdent(migration)} nologin`);
    await admin.unsafe(
      `create role ${quoteIdent(app)} login password '${PASSWORD}' nosuperuser nobypassrls`,
    );
    await admin.unsafe(`alter schema public owner to ${quoteIdent(migration)}`);
    // The ledger belongs to the migration role, as after an earlier `okm migrate apply`. Push
    // creates a missing ledger as the login role, which the migration role then cannot write.
    await admin.unsafe(`set role ${quoteIdent(migration)}`);
    await ensureMigrationTables((text) => admin.unsafe(text), "public");
    await admin.unsafe(`grant select on okm_meta to ${quoteIdent(app)}`);
    await admin.unsafe("reset role");
    // Push logs in as a member that inherits nothing, so only `set role` reaches the key table.
    await admin.unsafe(`create role ${quoteIdent(deploy)} login password '${PASSWORD}' noinherit`);
    await admin.unsafe(`grant ${quoteIdent(migration)} to ${quoteIdent(deploy)}`);
    await admin.unsafe(`grant usage, create on schema public to ${quoteIdent(deploy)}`);
    await admin.unsafe(
      `grant select, insert, update on okm_meta, okm_history, okm_backfill, okm_steps to ${quoteIdent(deploy)}`,
    );
    const as = (user: string): string => {
      const next = new URL(database.url);
      next.username = user;
      next.password = PASSWORD;
      return next.href;
    };
    await withLoopProject(
      as(deploy),
      program([OLD]),
      async (project) => {
        await body({
          project,
          migration,
          appUrl: as(app),
          rows: async (text) => [...(await admin.unsafe(text))],
          push: async (...flags) => {
            const pushed = await project.run("push", ...flags);
            expect(pushed.status, pushed.out).toBe(0);
            return pushed.out;
          },
        });
      },
      `roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`,
    );
  } finally {
    await admin.end({ timeout: 5 });
    await database.close();
    const cluster = openPostgres();
    try {
      for (const name of [deploy, app, migration]) {
        await cluster.unsafe(`drop role if exists ${quoteIdent(name)}`);
      }
    } finally {
      await cluster.end({ timeout: 5 });
    }
  }
}

const kids = (keys: readonly string[]): string[] =>
  keyRows(keys)
    .map((row) => row.kid)
    .toSorted((a, b) => a.localeCompare(b));

postgresTest(
  gate,
  "push writes the signing keys, and the app role writes and reads a scoped row",
  async () => {
    await withRoles(async ({ migration, appUrl, rows, push }) => {
      await push();
      expect(
        await rows("select tableowner from pg_tables where tablename = 'okm_session_keys'"),
      ).toEqual([{ tableowner: migration }]);
      await signedWith(appUrl, OLD, async (scoped) => {
        await scoped.notes.insert({ id: 1, body: "hello" });
        expect(await scoped.notes.count()).toBe(1);
      });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "push of a changed key list alone rotates the keys as the migration role, and a dry run writes none",
  async () => {
    await withRoles(async ({ project, appUrl, rows, push }) => {
      const stored = async (): Promise<string[]> =>
        (await rows("select kid from okm_session_keys"))
          .map((row) => String(row.kid))
          .toSorted((a, b) => a.localeCompare(b));
      const signs = async (key: string, titled = false): Promise<void> => {
        await signedWith(
          appUrl,
          key,
          async (scoped) => {
            expect(await scoped.notes.count()).toBe(1);
          },
          titled,
        );
      };

      await push();
      // A row, so a read calls the policy and with it the signature check.
      await signedWith(appUrl, OLD, async (scoped) => {
        await scoped.notes.insert({ id: 1, body: "hello" });
      });

      project.write(program([NEW, OLD]));
      expect(await push("--dry-run")).toContain("no changes");
      expect(await stored()).toEqual(kids([OLD]));

      // No step to apply.
      expect(await push()).toContain("no changes");
      expect(await stored()).toEqual(kids([NEW, OLD]));
      await signs(NEW);
      await signs(OLD);

      // With a step to apply.
      project.write(program([NEW], ", title: t.text().nullable()"));
      expect(await push("--dry-run")).toContain("would apply");
      expect(await stored()).toEqual(kids([NEW, OLD]));
      expect(await push()).toContain("applied push-");
      expect(await stored()).toEqual(kids([NEW]));
      await signs(NEW, true);
      const refused = await signs(OLD, true).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(OkmError);
      expect((refused as OkmError).kind).toBe("forbidden");
      expect(refused).toMatchObject({ fieldReason: "key" });
    });
  },
  120_000,
);
