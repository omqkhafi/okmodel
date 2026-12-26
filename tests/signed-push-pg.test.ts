/**
 * `okm push` writes the signing keys of a signed session, as the migration role that owns the key
 * table, so an app role that owns nothing can sign a context the database accepts.
 *
 * Before this, push created `okm_session_keys` and left it empty, and every scoped statement was
 * `forbidden` with reason `key`.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { ensureMigrationTables } from "../src/tooling/migrate/apply.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";
import { kids, NEW, OLD, program, signedWith } from "./signed-project.js";

const gate = await loadPostgresGate();

const PASSWORD = "signedpush";

/**
 * A project whose config declares a migration role and an app role, on an empty database of its
 * own. Push logs in as a member of the migration role that inherits nothing.
 */
async function withRoles(
  body: (context: {
    readonly project: LoopProject;
    readonly migration: string;
    readonly deploy: string;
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
    // Only `set role` reaches what the migration role owns.
    await admin.unsafe(`create role ${quoteIdent(deploy)} login password '${PASSWORD}' noinherit`);
    await admin.unsafe(`grant ${quoteIdent(migration)} to ${quoteIdent(deploy)}`);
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
          deploy,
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

const LEDGER = ["okm_backfill", "okm_history", "okm_meta", "okm_steps"];
const owners = `select tablename, tableowner from pg_tables
  where tablename in ('okm_backfill', 'okm_history', 'okm_meta', 'okm_steps') order by tablename`;
const ownedBy = (role: string): { tablename: string; tableowner: string }[] =>
  LEDGER.map((tablename) => ({ tablename, tableowner: role }));

postgresTest(
  gate,
  "push on an empty database creates the ledger as the migration role, and a dry run creates none",
  async () => {
    await withRoles(async ({ migration, rows, push }) => {
      expect(await push("--dry-run")).toContain("would apply");
      expect(await rows(owners)).toEqual([]);
      await push();
      expect(await rows(owners)).toEqual(ownedBy(migration));
      expect(await push()).toContain("no changes");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "push hands over a ledger an earlier push created as the login role",
  async () => {
    await withRoles(async ({ migration, deploy, rows, push }) => {
      // What push did before: the login created the ledger, then assumed the role.
      await rows(`grant create on schema public to ${quoteIdent(deploy)}`);
      await rows(`set role ${quoteIdent(deploy)}`);
      await ensureMigrationTables((text) => rows(text), "public");
      await rows("reset role");
      // A dry run reads it as the login and changes no owner.
      expect(await push("--dry-run")).toContain("would apply");
      expect(await rows(owners)).toEqual(ownedBy(deploy));
      await push();
      expect(await rows(owners)).toEqual(ownedBy(migration));
    });
  },
  120_000,
);

postgresTest(
  gate,
  "push names the ledger table it cannot write and the statement that fixes it",
  async () => {
    await withRoles(async ({ project, migration, rows }) => {
      // Owned by a role the push login is not a member of.
      await ensureMigrationTables((text) => rows(text), "public");
      const fix = `alter table "public"."okm_history" owner to "${migration}"`;
      for (const flags of [[], ["--dry-run"]]) {
        const refused = await project.run("push", ...flags);
        expect(refused.status).not.toBe(0);
        expect(refused.out).toContain(`"public"."okm_history" is owned by okm`);
        expect(refused.out).toContain(fix);
        expect(refused.out).not.toContain("permission denied");
      }

      // The statements the message gives are enough.
      for (const table of LEDGER) {
        await rows(`alter table "public"."${table}" owner to ${quoteIdent(migration)}`);
      }
      const pushed = await project.run("push");
      expect(pushed.status, pushed.out).toBe(0);
    });
  },
  120_000,
);
