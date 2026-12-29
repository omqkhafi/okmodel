/**
 * `connect()` without the build folder, on a project whose roles config changes the catalog.
 *
 * `connect()` has no roles config. It hashes what the schema wrote, so a configured role name
 * and the functions the config adds are not part of the startup hash
 * (decision:the-startup-hash-reads-what-the-schema-wrote).
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import {
  parseCatalog,
  serializeCatalog,
  startupCatalog,
  withoutSequenceOwners,
} from "../src/contracts/catalog/document.js";
import { sha256 } from "../src/contracts/sha256.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectNodePostgres } from "../src/runtime/pg/pg.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const PASSWORD = "startuprolespw";

const source = (path: string): string => JSON.stringify(join(root, "src", path));

const HEAD = `import { schema, sql, t, table } from ${source("dialects/pg/index.ts")};
import ${source("dialects/pg/policy.ts")};
import { auditDdl, Guard, guardDdl } from ${source("dialects/pg/event/index.ts")};
import { materializedView } from ${source("dialects/pg/view/index.ts")};
const audit = auditDdl();
`;

/** `to` is the text of the policy's `to` field, with its comma, or nothing. */
const policies = (to: string): string =>
  `table("notes", { id: t.integer().primaryKey() }, { policies: () => ({ own: { for: "all", ${to}using: { id: 1 } } }) })`;

type Case = {
  readonly label: string;
  /** The body of `schema({ ... })`. */
  readonly schema: string;
  readonly reporting?: true;
};

const CASES: readonly Case[] = [
  { label: 'a policy with to: "app"', schema: `tables: [${policies('to: "app", ')}]` },
  { label: "a policy with no to", schema: `tables: [${policies("")}]` },
  {
    label: 'a policy with to: "public" and table grants',
    schema: `tables: [${policies('to: "public", ')}, table("free", { id: t.integer() }, { grants: { app: ["select"] } })]`,
  },
  {
    label: "guardDdl with Guard.roles",
    schema: `tables: [table("notes", { id: t.integer() })], triggers: [guardDdl({ block: Guard.roles, allow: ["migration"] })]`,
  },
  {
    label: "auditDdl with its tables",
    schema: `tables: [table("notes", { id: t.integer() }), audit.transactions, audit.commands], triggers: [audit]`,
    // The preset grants `reporting` on its tables.
    reporting: true,
  },
  {
    label: "a policy with no to and roles.reporting",
    schema: `tables: [${policies("")}]`,
    reporting: true,
  },
  {
    label: "a materialized view below PostgreSQL 17",
    schema: `tables: [table("notes", { id: t.integer() })], views: [materializedView("totals", { tables: [] }, (q) => q.sql({ columns: [{ name: "id", type: t.integer() }], query: sql\`select id from notes\` }))]`,
  },
];

type Names = { readonly migration: string; readonly app: string; readonly reporting?: string };

type Project = {
  readonly dir: string;
  /** The superuser of the database. Event triggers need it. */
  readonly url: string;
  readonly names: Names;
};

function writeSchema(dir: string, body: string): void {
  writeFileSync(join(dir, "schema.ts"), `${HEAD}export default schema({ ${body} });\n`);
}

function writeConfig({ dir, url, names }: Project): void {
  const reporting =
    names.reporting === undefined ? "" : `, reporting: { name: "${names.reporting}" }`;
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)}, roles: { migration: { name: "${names.migration}" }, app: { name: "${names.app}" }${reporting} } });
`,
  );
}

async function okm(project: Project, ...args: readonly string[]): Promise<string> {
  const ran = await runOkm(project.dir, args);
  expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

/**
 * A project on its own database.
 *
 * @param keys - Name the roles by their keys. Those roles are shared by the cluster and stay
 */
async function withProject(
  options: { readonly reporting?: boolean | undefined; readonly keys?: boolean },
  body: (project: Project) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const names: Names = {
    migration: `mig_${id}`,
    app: options.keys === true ? "app" : `app_${id}`,
    ...(options.reporting === true ? { reporting: `rep_${id}` } : {}),
  };
  const dir = mkdtempSync(join(tmpdir(), "okm-startup-roles-"));
  const cluster = openPostgres();
  try {
    for (const role of Object.values(names)) {
      // Only a superuser creates an event trigger.
      const level = role === names.migration ? "superuser " : "";
      await cluster.unsafe(
        `do $$ begin create role ${role} ${level}login password '${PASSWORD}'; exception when duplicate_object or unique_violation then null; end $$`,
      );
    }
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe(`alter schema public owner to ${names.migration}`);
      // `okm migrate verify` replays into a scratch schema.
      await admin.unsafe(
        `grant create on database ${new URL(database.url).pathname.slice(1)} to ${names.migration}`,
      );
    } finally {
      await admin.end({ timeout: 5 });
    }
    const project = { dir, url: database.url, names };
    writeConfig(project);
    mkdirSync(join(dir, "migrations"));
    await body(project);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await database.close();
    for (const role of Object.values(names)) {
      if (role !== "app") await cluster.unsafe(`drop role if exists ${role}`);
    }
    await cluster.end({ timeout: 5 });
  }
}

/** The application's login. A role named by its key is shared, so the superuser stands in. */
function appUrl({ url, names }: Project): string {
  if (names.app === "app") return url;
  const next = new URL(url);
  next.username = names.app;
  next.password = PASSWORD;
  return next.href;
}

async function loadSchema(project: Project): Promise<any> {
  const file = join(project.dir, `copy-${crypto.randomUUID()}.ts`);
  writeFileSync(file, readFileSync(join(project.dir, "schema.ts"), "utf8"));
  return ((await import(file)) as { default: unknown }).default;
}

const DRIVERS = { postgresjs: connect, pg: connectNodePostgres, bun: connectBun };

/**
 * `"connects"`, or the code of the startup error.
 *
 * @param catalogDir - Build folder. Omitted, one that does not exist
 */
async function startup(
  project: Project,
  catalogDir = join(project.dir, "none"),
  driver: keyof typeof DRIVERS = "postgresjs",
  url = appUrl(project),
): Promise<string> {
  const attach = DRIVERS[driver] as unknown as (url: string, options: object) => any;
  const client = attach(url, {
    schema: await loadSchema(project),
    catalogDir,
    requireMeta: true,
  });
  try {
    await client.connected;
    return "connects";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Every source of the code's hash: the build folder, the schema through each driver. */
async function expectConnects(project: Project): Promise<void> {
  await okm(project, "build");
  expect(await startup(project, join(project.dir, ".okm"))).toBe("connects");
  rmSync(join(project.dir, ".okm"), { recursive: true });
  for (const driver of Object.keys(DRIVERS) as (keyof typeof DRIVERS)[]) {
    expect(await startup(project, undefined, driver), driver).toBe("connects");
  }
}

function files(project: Project, suffix: string): string[] {
  return readdirSync(join(project.dir, "migrations"))
    .filter((file) => file.endsWith(suffix))
    .sort()
    .map((file) => join(project.dir, "migrations", file));
}

for (const item of CASES) {
  for (const keys of [false, true]) {
    postgresTest(
      gate,
      `connect() accepts ${item.label}, app role named ${keys ? "app" : "apart from its key"}`,
      async () => {
        await withProject({ reporting: item.reporting, keys }, async (project) => {
          writeSchema(project.dir, item.schema);
          await okm(project, "generate", "init");
          await okm(project, "migrate", "apply");
          await expectConnects(project);
          await okm(project, "check");
          await okm(project, "migrate", "verify");
          expect(await okm(project, "generate", "again")).toContain("no changes");
        });
      },
      300_000,
    );
  }
}

const EVERYTHING = `tables: [${policies('to: "app", ')}, audit.transactions, audit.commands], triggers: [audit, guardDdl({ block: Guard.roles, allow: ["migration"] })], views: [materializedView("totals", { tables: [] }, (q) => q.sql({ columns: [{ name: "id", type: t.integer() }], query: sql\`select id from notes\` }))]`;

/** The snapshot an earlier version wrote: no field for what the schema wrote, no sequence owner. */
function asWrittenBefore(text: string): string {
  const older = text.replaceAll(
    /"(roleKeys|bodyKeys)":(\[[^\]]*\]|"(\\.|[^"\\])*"),|"fromRoles":true,/g,
    "",
  );
  return serializeCatalog(withoutSequenceOwners(parseCatalog(older)));
}

/** `.okm` as that version built it, from its own snapshot. */
function oldBuild(project: Project, snapshot: string): string {
  const dir = join(project.dir, "old-okm");
  mkdirSync(dir, { recursive: true });
  const text = serializeCatalog(startupCatalog(parseCatalog(snapshot)));
  writeFileSync(join(dir, "catalog.json"), text);
  writeFileSync(join(dir, "catalog.hash"), `${sha256(text)}\n`);
  return dir;
}

postgresTest(
  gate,
  "a database stamped with the configured names gets one migration with no SQL",
  async () => {
    await withProject({ reporting: true }, async (project) => {
      writeSchema(project.dir, EVERYTHING);
      await okm(project, "generate", "init");
      const [snapshot] = files(project, ".catalog.json");
      const before = asWrittenBefore(readFileSync(snapshot!, "utf8"));
      expect(before).not.toContain("roleKeys");
      expect(before).not.toContain("bodyKeys");
      expect(before).not.toContain("fromRoles");
      writeFileSync(snapshot!, before);
      await okm(project, "migrate", "apply");
      const old = oldBuild(project, before);
      expect(await startup(project, old)).toBe("connects");
      // The new application version must wait for the migration.
      expect(await startup(project)).toBe("OKM1520");

      await okm(project, "generate", "keys");
      const written = files(project, ".sql");
      expect(written).toHaveLength(2);
      const statements = readFileSync(written[1]!, "utf8")
        .split("\n")
        .filter((line) => line.length > 0 && !line.startsWith("--"));
      expect(statements).toEqual([]);
      await okm(project, "migrate", "apply");

      await expectConnects(project);
      // Past the equal-hash path `connect` reads `okm_history`, which `apply` does not grant to
      // the app role, so the running client is checked as a login that can read it.
      expect(await startup(project, old, "postgresjs", project.url)).toBe("connects");
      await okm(project, "check");
      await okm(project, "migrate", "verify");
      expect(await okm(project, "generate", "again")).toContain("no changes");

      // A role renamed in the config is SQL, and the startup hash does not move.
      await okm(project, "build");
      const hash = readFileSync(join(project.dir, ".okm/catalog.hash"), "utf8");
      const renamed = `${project.names.app}_next`;
      const cluster = openPostgres();
      try {
        await cluster.unsafe(`create role ${renamed} login password '${PASSWORD}'`);
        const next = { ...project, names: { ...project.names, app: renamed } };
        writeConfig(next);
        await okm(next, "generate", "rename");
        expect(readFileSync(files(next, ".sql")[2]!, "utf8")).toContain(`"${renamed}"`);
        await okm(next, "build");
        expect(readFileSync(join(next.dir, ".okm/catalog.hash"), "utf8")).toBe(hash);
      } finally {
        await cluster.unsafe(`drop role if exists ${renamed}`);
        await cluster.end({ timeout: 5 });
      }
    });
  },
  300_000,
);

postgresTest(
  gate,
  "okm push stamps the same hash, and a schema that is behind is still OKM1520",
  async () => {
    await withProject({ reporting: true }, async (project) => {
      writeSchema(project.dir, EVERYTHING);
      await okm(project, "push", "--allow-protected");
      await expectConnects(project);
      writeSchema(
        project.dir,
        `${EVERYTHING.replace("tables: [", 'tables: [table("later", { id: t.integer() }), ')}`,
      );
      expect(await startup(project)).toBe("OKM1520");
    });
  },
  300_000,
);
