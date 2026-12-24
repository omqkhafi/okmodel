/**
 * An admin installs an extension before `okm` runs, and the migration role is
 * not a superuser.
 *
 * `create extension` used to stop `migrate apply` with "already exists", and an
 * extension in another schema made `push` and `check` reach for statements only
 * its owner can run. Each case is its own database: extensions belong to one.
 */

import { expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { runOkm, type Ran } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const PINNED = '{ version: "1.6" }';
/** Installs the version {@link PINNED} names. A server's default is newer from 18 on. */
const INSTALL_PINNED = "create extension citext version '1.6'";

postgresTest(
  gate,
  "citext that is not installed is created by the migration role",
  async () => {
    await withTarget(PINNED, [], async (target) => {
      await passes(target);
      expect(await target.installed("citext")).toEqual(["public 1.6"]);
      expect(migrationSql(target.cwd)).toContain(
        'create extension if not exists "citext" schema "public" version \'1.6\';',
      );
    });
  },
  120_000,
);

postgresTest(
  gate,
  "citext the admin installed in the declared schema is used as it is",
  async () => {
    await withTarget(PINNED, [INSTALL_PINNED], async (target) => {
      await passes(target);
      expect(await target.installed("citext")).toEqual(["public 1.6"]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a migration file with the old create extension text still applies and verifies",
  async () => {
    await withTarget("", [], async (target) => {
      expect((await target.okm("generate", "init")).status).toBe(0);
      const file = migrationFile(target.cwd);
      const old = readFileSync(file, "utf8").replace(
        "create extension if not exists",
        "create extension",
      );
      writeFileSync(file, old);
      expect((await target.okm("migrate", "apply")).status).toBe(0);
      const verified = await target.okm("migrate", "verify");
      expect(verified.out).toContain("ok 1 migrations");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "citext in another schema is refused before any statement, and namespace fixes it",
  async () => {
    const admin = [
      "create schema ext",
      `${INSTALL_PINNED} schema ext`,
      "grant usage on schema ext to public",
    ];
    await withTarget("", admin, async (target) => {
      const message =
        "Extension citext is in schema ext, and the schema declares it in public. Nothing was changed.";
      const verified = await refuses(target, message, [
        'Declare extension("citext", { namespace: "ext" })',
        'alter extension "citext" set schema "public"',
      ]);
      expect(verified.out).toContain("ok 1 migrations");
      expect(await target.installed("citext")).toEqual(["ext 1.6"]);
      expect(await target.tables()).toEqual([]);

      target.declare('{ namespace: "ext" }');
      rmSync(join(target.cwd, "migrations"), { recursive: true, force: true });
      await passes(target);
      expect(await target.installed("citext")).toEqual(["ext 1.6"]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a citext the migration role owns cannot be moved by it, so no set schema is planned",
  async () => {
    await withTarget('{ namespace: "ext" }', [], async (target) => {
      expect((await target.okm("push")).status).toBe(0);
      // No pin, so the role installed the server's default version.
      const installed = [`ext ${await defaultVersion("citext")}`];
      expect(await target.installed("citext")).toEqual(installed);
      target.declare("");
      // The role owns the extension, and the bootstrap superuser owns its types.
      for (const command of ["check", "push"]) {
        const ran = await target.okm(command);
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("OKM1814");
        expect(ran.out).toContain("have a superuser move it");
        expect(ran.out).not.toContain("must be owner");
      }
      expect(await target.installed("citext")).toEqual(installed);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "citext at an older version than the pin is refused before any statement",
  async () => {
    await withTarget(PINNED, ["create extension citext version '1.5'"], async (target) => {
      const message =
        "Extension citext is at version 1.5, and the schema declares 1.6. Nothing was changed.";
      const verified = await refuses(target, message, [
        'Declare version "1.5" or no version',
        "alter extension \"citext\" update to '1.6'",
      ]);
      expect(verified.status).not.toBe(0);
      expect(verified.out).toContain("OKM1812");
      expect(await target.installed("citext")).toEqual(["public 1.5"]);
      expect(await target.tables()).toEqual([]);

      // Without a pin any installed version is right.
      target.declare("");
      rmSync(join(target.cwd, "migrations"), {
        recursive: true,
        force: true,
      });
      await passes(target);
      expect(await target.installed("citext")).toEqual(["public 1.5"]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "an untrusted extension applies when the admin installed it, and is OKM1811 when not",
  async () => {
    await withTarget(
      "",
      ["create extension amcheck"],
      async (target) => {
        await passes(target);
      },
      "amcheck",
    );
    await withTarget(
      "",
      [],
      async (target) => {
        expect((await target.okm("generate", "init")).status).toBe(0);
        const applied = await target.okm("migrate", "apply");
        expect(applied.status).not.toBe(0);
        expect(applied.out).toContain("OKM1811");
        expect(applied.out).toContain("cannot create extension amcheck");
        expect(await target.installed("amcheck")).toEqual([]);
        expect(await target.tables()).toEqual([]);
      },
      "amcheck",
    );
  },
  120_000,
);

/** The version `create extension` installs when none is named. */
async function defaultVersion(name: string): Promise<string> {
  const cluster = openPostgres();
  try {
    const [row] = await cluster<{ version: string }[]>`
      select default_version as version from pg_available_extensions where name = ${name}
    `;
    if (row === undefined) throw new Error(`${name} is not available`);
    return row.version;
  } finally {
    await cluster.end({ timeout: 5 });
  }
}

type Target = {
  readonly cwd: string;
  okm(...argv: string[]): Promise<Ran>;
  declare(options: string): void;
  installed(name: string): Promise<readonly string[]>;
  tables(): Promise<readonly string[]>;
};

/** `apply`, `check`, `verify`, `push`, and a second `push` all succeed. */
async function passes(target: Target): Promise<void> {
  for (const argv of [
    ["generate", "init"],
    ["migrate", "apply"],
    ["check"],
    ["migrate", "verify"],
  ]) {
    const ran = await target.okm(...argv);
    expect(`${argv.join(" ")}: ${String(ran.status)} ${ran.out}`).toStartWith(
      `${argv.join(" ")}: 0`,
    );
  }
  for (const round of [1, 2]) {
    const pushed = await target.okm("push");
    expect(`push ${String(round)}: ${pushed.out}`).toContain("no changes");
    expect(pushed.status).toBe(0);
  }
}

/**
 * `apply`, `check`, and both pushes refuse with the same text.
 *
 * @returns What `migrate verify` said
 */
async function refuses(target: Target, message: string, fixes: readonly string[]): Promise<Ran> {
  expect((await target.okm("generate", "init")).status).toBe(0);
  let verified: Ran | undefined;
  for (const argv of [["migrate", "apply"], ["check"], ["migrate", "verify"], ["push"], ["push"]]) {
    const ran = await target.okm(...argv);
    if (argv[1] === "verify") {
      verified = ran;
      continue;
    }
    expect(ran.status).not.toBe(0);
    expect(ran.out).toContain("OKM1814");
    expect(ran.out).toContain(message);
    for (const fix of fixes) expect(ran.out).toContain(fix);
    expect(ran.out).not.toContain("must be owner");
  }
  if (verified === undefined) throw new Error("verify did not run");
  return verified;
}

async function withTarget(
  options: string,
  admin: readonly string[],
  body: (target: Target) => Promise<void>,
  extensionName = "citext",
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const role = `okm_ext_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const cwd = mkdtempSync(join(tmpdir(), "okm-ext-installed-"));
  try {
    await sql.unsafe(`create role ${role} nosuperuser login password 'ext'`);
    const name = new URL(database.url).pathname.slice(1);
    await sql.unsafe(`alter database ${name} owner to ${role}`);
    for (const statement of admin) await sql.unsafe(statement);
    const url = new URL(database.url);
    url.username = role;
    url.password = "ext";
    writeFileSync(join(cwd, "okmodel.config.ts"), configText(url.href));
    const declare = (next: string): void => {
      writeFileSync(join(cwd, "schema.ts"), schemaText(extensionName, next));
    };
    declare(options);
    await body({
      cwd,
      declare,
      okm: (...argv) => runOkm(cwd, argv),
      installed: async (wanted) => {
        const rows = await sql<{ home: string }[]>`
          select n.nspname || ' ' || e.extversion as home
          from pg_extension e join pg_namespace n on n.oid = e.extnamespace
          where e.extname = ${wanted}
        `;
        return rows.map((row) => row.home);
      },
      tables: async () => {
        const rows = await sql<{ name: string }[]>`
          select tablename as name from pg_tables where schemaname = 'public'
        `;
        return rows.map((row) => row.name);
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    await sql.end({ timeout: 5 }).catch(() => undefined);
    await database.close();
    const cluster = openPostgres();
    await cluster.unsafe(`drop role if exists ${role}`).catch(() => undefined);
    await cluster.end({ timeout: 5 });
  }
}

function migrationFile(cwd: string): string {
  const directory = join(cwd, "migrations");
  const file = readdirSync(directory).find((entry) => entry.endsWith(".sql"));
  if (file === undefined) throw new Error("no migration file");
  return join(directory, file);
}

function migrationSql(cwd: string): string {
  return readFileSync(migrationFile(cwd), "utf8");
}

function schemaText(name: string, options: string): string {
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const ext = JSON.stringify(join(root, "src/dialects/pg/ext/index.ts"));
  const column = name === "citext" ? "email: t.citext()" : "email: t.text()";
  const args = options === "" ? JSON.stringify(name) : `${JSON.stringify(name)}, ${options}`;
  return [
    `import { schema, table, t } from ${pg};`,
    `import { extension } from ${ext};`,
    `const people = table("people", { id: t.identity(), ${column} });`,
    `export const app = schema({ tables: [people], extensions: [extension(${args})] });`,
    "",
  ].join("\n");
}

function configText(url: string): string {
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  return [
    `import { defineConfig } from ${migrate};`,
    "export default defineConfig({",
    '  schema: "./schema.ts",',
    '  migrations: "./migrations",',
    `  database: ${JSON.stringify(url)},`,
    "});",
    "",
  ].join("\n");
}
