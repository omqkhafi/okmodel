/**
 * A policy with no `to` and the reporting role, through the CLI on real Postgres.
 *
 * With `roles.reporting`, a policy with no `to` that covers SELECT applies to that role too, so
 * the read-only client reads the rows the application client reads. An explicit `to` is printed
 * as written, and `okm check` warns when it leaves the reporting role out.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const PASSWORD = "reportingpw";
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const OTHER_TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";

/** Restrictive on tenant tables, permissive on global ones, each for `select` and for `all`. */
const TABLES = ["held_select", "held_all", "open_select", "open_all"] as const;

type Roles = { mig: string; app: string; report: string };

const source = (path: string): string => JSON.stringify(join(root, "src", path));

/** `to` is the text of the policies' `to` field, with its comma, or nothing. */
function schemaText(signed: boolean, to: string): string {
  const session = signed
    ? `sessionSettings({ principal: { type: "text" } }, { signed: { keys: ["reporting-policy-test-key-0123456789abcdef"], maxAge: "30s" } })`
    : `sessionSettings({ principal: { name: "app.principal", type: "text" } })`;
  const own = (as: string, command: string): string =>
    `policies: () => ({ own: { ${as}for: "${command}", ${to}using: { ownerId: session.handles.principal } } })`;
  const held = (command: string): string =>
    `table("held_${command}", { id: t.integer().primaryKey(), ownerId: t.text() }, { ${own('as: "restrictive", ', command)} })`;
  const open = (command: string): string =>
    `table("open_${command}", { id: t.integer().primaryKey(), ownerId: t.text() }, { tenancy: global("shared"), ${own("", command)} })`;
  return `import { schema, table, t } from ${source("dialects/pg/index.ts")};
import ${source("dialects/pg/policy.ts")};
import { sessionSettings } from ${source("runtime/session/index.ts")};
import { global, rlsTenancy } from ${source("runtime/tenancy/index.ts")};

export const session = ${session};

export default schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  ${signed ? "session," : ""}
  tables: [
    ${held("select")},
    ${held("all")},
    ${open("select")},
    ${open("all")},
    table("writes", { id: t.integer().primaryKey(), ownerId: t.text() }, { tenancy: global("shared"), policies: () => ({
      read: { for: "select", ${to}using: { ownerId: "u1" } },
      add: { for: "insert", check: { ownerId: session.handles.principal } },
    }) }),
  ],
});
`;
}

async function okm(dir: string, args: readonly string[]): Promise<string> {
  const ran = await runOkm(dir, args);
  expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

function writeConfig(dir: string, url: string, roles: Roles): void {
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)}, roles: { migration: { name: "${roles.mig}" }, app: { name: "${roles.app}" }, reporting: { name: "${roles.report}" } } });
`,
  );
}

function latestSql(dir: string): string {
  const file = readdirSync(join(dir, "migrations"))
    .filter((entry) => entry.endsWith(".sql"))
    .sort()
    .at(-1)!;
  return readFileSync(join(dir, "migrations", file), "utf8");
}

/** `url`, signed in as `role`. */
function as(url: string, role: string): string {
  const next = new URL(url);
  next.username = role;
  next.password = PASSWORD;
  return next.href;
}

/** The policy statements of the hand-written policies, not the generated tenant ones. */
function policyStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => /^(create|alter|drop) policy "(own|read|add)"/.test(line));
}

type Project = {
  readonly dir: string;
  readonly url: string;
  readonly roles: Roles;
  /** Another database owned by the migration role. */
  readonly spare: () => Promise<string>;
};

async function withProject(body: (project: Project) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const roles = { mig: `mig_${id}`, app: `app_${id}`, report: `rep_${id}` };
  const dir = mkdtempSync(join(tmpdir(), "okm-reporting-policy-"));
  const others: Awaited<ReturnType<typeof createIsolatedDatabase>>[] = [];
  const own = async (url: string): Promise<void> => {
    const admin = openPostgres(url);
    try {
      await admin.unsafe(`alter schema public owner to ${roles.mig}`);
      // `okm migrate verify` replays into a scratch schema.
      await admin.unsafe(
        `grant create on database ${new URL(url).pathname.slice(1)} to ${roles.mig}`,
      );
    } finally {
      await admin.end({ timeout: 5 });
    }
  };
  const cluster = openPostgres();
  try {
    for (const role of Object.values(roles)) {
      await cluster.unsafe(`create role ${role} login password '${PASSWORD}'`);
    }
    await own(database.url);
    writeConfig(dir, as(database.url, roles.mig), roles);
    mkdirSync(join(dir, "migrations"));
    await body({
      dir,
      url: database.url,
      roles,
      async spare() {
        const next = await createIsolatedDatabase();
        others.push(next);
        await own(next.url);
        return next.url;
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const each of [database, ...others]) await each.close();
    for (const role of Object.values(roles)) await cluster.unsafe(`drop role if exists ${role}`);
    await cluster.end({ timeout: 5 });
  }
}

async function seed(url: string): Promise<void> {
  const admin = openPostgres(url);
  try {
    for (const name of TABLES) {
      if (name.startsWith("held_")) {
        await admin.unsafe(
          `insert into ${name} (id, "tenantId", "ownerId") values (1, '${TENANT}', 'u1'), (2, '${TENANT}', 'u1'), (3, '${TENANT}', 'u2'), (4, '${TENANT}', 'u2'), (5, '${OTHER_TENANT}', 'u1')`,
        );
      } else {
        await admin.unsafe(
          `insert into ${name} (id, "ownerId") values (1, 'u1'), (2, 'u1'), (3, 'u2')`,
        );
      }
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

type Read = Record<string, number[]>;

/** What each client reads, per tenant and principal. */
async function read(project: Project): Promise<{ app: Read; inspect: Read }> {
  const { dir, url, roles } = project;
  // The role names differ from the role keys, so `connect` needs the built hash.
  await okm(dir, ["build"]);
  const module = (await import(`${join(dir, "schema.ts")}?${crypto.randomUUID()}`)) as {
    default: any;
    session: any;
  };
  const attach = connect as unknown as (url: string, options: object) => any;
  const shared = { schema: module.default, session: module.session, catalogDir: join(dir, ".okm") };
  const app = attach(as(url, roles.app), shared);
  const inspect = attach(as(url, roles.report), { ...shared, readOnly: true });
  const rows = async (client: any): Promise<Read> => {
    const out: Read = {};
    for (const tenantId of [TENANT, OTHER_TENANT]) {
      for (const principal of ["u1", "u2", undefined]) {
        const scoped = client.for({ tenantId });
        const db = principal === undefined ? scoped : scoped.with({ principal });
        for (const name of TABLES) {
          const found = await db[name].find({ limit: 10 });
          out[`${name} ${tenantId.slice(-1)} ${principal ?? "-"}`] = found
            .map((row: { id: number }) => row.id)
            .sort();
        }
      }
    }
    return out;
  };
  try {
    return { app: await rows(app), inspect: await rows(inspect) };
  } finally {
    await inspect.close();
    await app.close();
  }
}

function expectSame(got: { app: Read; inspect: Read }): void {
  expect(got.inspect).toEqual(got.app);
  for (const name of TABLES) {
    const tenant = TENANT.slice(-1);
    expect(got.app[`${name} ${tenant} u1`]).toEqual([1, 2]);
    expect(got.app[`${name} ${tenant} -`]).toEqual([]);
    expect(got.app[`${name} ${OTHER_TENANT.slice(-1)} u1`]).toEqual(
      name.startsWith("held_") ? [5] : [1, 2],
    );
  }
}

for (const signed of [false, true]) {
  postgresTest(
    gate,
    `a policy with no to: both clients read the same rows, ${signed ? "signed" : "unsigned"} session`,
    async () => {
      await withProject(async (project) => {
        const { dir, url, roles, spare } = project;
        writeFileSync(join(dir, "schema.ts"), schemaText(signed, ""));
        await okm(dir, ["generate", "init"]);
        const created = policyStatements(latestSql(dir));
        const both = `to "${roles.app}", "${roles.report}" `;
        for (const line of created) {
          expect(line).toContain(
            line.includes("for insert") ? `for insert to "${roles.app}" ` : both,
          );
        }
        expect(created).toHaveLength(6);
        await okm(dir, ["migrate", "apply"]);
        await seed(url);
        expectSame(await read(project));
        expect(await okm(dir, ["check"])).not.toContain("OKM2135");
        await okm(dir, ["migrate", "verify"]);

        const pushed = await spare();
        writeConfig(dir, as(pushed, roles.mig), roles);
        await okm(dir, ["push"]);
        expect(await okm(dir, ["check"])).not.toContain("OKM2135");
      });
    },
    300_000,
  );
}

postgresTest(
  gate,
  'a database with to "app" policies gets an alter, and to: "app" is printed as written and warns',
  async () => {
    await withProject(async (project) => {
      const { dir, url, roles, spare } = project;
      // What a missing `to` printed before: the application role alone.
      writeFileSync(join(dir, "schema.ts"), schemaText(false, 'to: "app", '));
      await okm(dir, ["generate", "init"]);
      const created = policyStatements(latestSql(dir));
      for (const line of created) expect(line).toContain(`to "${roles.app}" `);
      await okm(dir, ["migrate", "apply"]);
      await seed(url);
      const warned = await okm(dir, ["check"]);
      expect(warned).toContain("OKM2135");
      expect(warned).toContain("held_select.own");
      expect(warned).toContain(`${roles.report} reads rows this restrictive policy hides`);
      expect(warned).toContain(`${roles.report} misses rows this permissive policy lets`);
      const before = await read(project);
      expect(before.inspect).not.toEqual(before.app);
      const hash = readFileSync(join(dir, ".okm/catalog.hash"), "utf8");

      writeFileSync(join(dir, "schema.ts"), schemaText(false, ""));
      await okm(dir, ["generate", "reporting"]);
      const altered = policyStatements(latestSql(dir));
      // One step for each policy that covers SELECT. The insert policy stays.
      expect(altered).toHaveLength(5);
      for (const line of altered) {
        expect(line).toStartWith("alter policy ");
        // `TO` alone: the predicate is not rewritten.
        expect(line).toEndWith(` to "${roles.app}", "${roles.report}";`);
      }
      await okm(dir, ["migrate", "apply"]);
      expectSame(await read(project));
      // `connect` does not know the roles config, so what it compares did not move.
      expect(readFileSync(join(dir, ".okm/catalog.hash"), "utf8")).toBe(hash);
      expect(await okm(dir, ["check"])).not.toContain("OKM2135");
      await okm(dir, ["migrate", "verify"]);

      // A database made outside okm, adopted with its history.
      const adopted = await spare();
      const admin = openPostgres(adopted);
      try {
        await admin.unsafe(`set role ${roles.mig}`);
        for (const file of readdirSync(join(dir, "migrations")).sort()) {
          if (file.endsWith(".sql")) {
            await admin.unsafe(readFileSync(join(dir, "migrations", file), "utf8"));
          }
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
      writeConfig(dir, as(adopted, roles.mig), roles);
      await okm(dir, ["migrate", "baseline"]);

      // Pull writes no `to`, and the pulled project is clean.
      writeConfig(dir, as(url, roles.mig), roles);
      rmSync(join(dir, "schema.ts"));
      rmSync(join(dir, "migrations"), { recursive: true });
      await okm(dir, ["pull"]);
      const pulled = [
        join(dir, "schema.ts"),
        ...readdirSync(join(dir, "tables")).map((file) => join(dir, "tables", file)),
      ];
      let text = "";
      for (const file of pulled) {
        const next = readFileSync(file, "utf8")
          .replaceAll('"okmodel/pg"', source("dialects/pg/index.ts"))
          .replaceAll('"okmodel/policy"', source("dialects/pg/policy.ts"))
          .replaceAll('"okmodel/tenancy"', source("runtime/tenancy/index.ts"));
        writeFileSync(file, next);
        text += next;
      }
      expect(text).toContain("own: { for:");
      // Only the insert policy names a role.
      expect(text.match(/\bto: /g)).toHaveLength(1);
      expect(text).toContain(`to: "${roles.app}"`);
      const checked = await okm(dir, ["check"]);
      expect(checked).not.toContain("OKM2135");
    });
  },
  300_000,
);

type Lookup = {
  /** The `grants` of `other`. */
  readonly grants: string;
  readonly to?: string;
  /** Reads `other` in a function with this security in place of in the policy. */
  readonly through?: "definer" | "invoker";
};

/** `notes` shows a row when `other` holds its key. */
function lookupSchema({ grants, to = "", through }: Lookup): string {
  const body = "select exists (select 1 from other o where o.k = x)";
  const found =
    through === undefined
      ? "exists (select 1 from other o where o.k = a)"
      : '"public"."has_key"(a)';
  const declared =
    through === undefined
      ? ""
      : `const hasKey = fn("has_key", { arguments: [{ name: "x", type: t.integer() }], returns: t.boolean(), language: "sql", volatility: "stable", grants: { app: ["execute"], reporting: ["execute"] }, security: "${through}", ${through === "definer" ? 'searchPath: "public", ' : ""}body: sql\`${body}\` });`;
  return `import { schema, table, t, sql } from ${source("dialects/pg/index.ts")};
import { fn } from ${source("dialects/pg/fn/index.ts")};
import ${source("dialects/pg/policy.ts")};
${declared}
export default schema({
  ${through === undefined ? "" : "functions: [hasKey],"}
  tables: [
    table("other", { id: t.integer().primaryKey(), k: t.integer() }, { grants: ${grants} }),
    table("notes", { id: t.integer().primaryKey(), a: t.integer() }, { policies: () => ({ seen: { for: "select", ${to}using: sql\`${found}\` } }) }),
  ],
});
`;
}

/** `okm check` on a fresh database, and a read of `notes` by the reporting role. */
async function lookup(project: Project, text: string): Promise<{ check: string; read: string }> {
  const { dir, roles, spare } = project;
  const url = await spare();
  writeFileSync(join(dir, "schema.ts"), text);
  writeConfig(dir, as(url, roles.mig), roles);
  await okm(dir, ["push"]);
  const check = await okm(dir, ["check"]);
  const admin = openPostgres(url);
  try {
    await admin.unsafe("insert into other (id, k) values (1, 7)");
    await admin.unsafe("insert into notes (id, a) values (1, 7), (2, 8)");
  } finally {
    await admin.end({ timeout: 5 });
  }
  const reader = openPostgres(as(url, roles.report));
  try {
    const rows = await reader.unsafe("select id from notes");
    return { check, read: rows.map((row) => String(row.id)).join() };
  } catch (error) {
    return { check, read: (error as Error).message };
  } finally {
    await reader.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "a policy that reads what the reporting role cannot warns, and names the grant",
  async () => {
    await withProject(async (project) => {
      const writes = (reporting: string): string => `{ app: "write"${reporting} }`;
      const column = writes(', reporting: { select: ["id"] }');
      const covered = writes(', reporting: { select: ["id", "k"] }');
      const denied = "permission denied for table other";

      const missingColumn = await lookup(project, lookupSchema({ grants: column }));
      expect(missingColumn.read).toBe(denied);
      expect(missingColumn.check).toContain("OKM2136");
      expect(missingColumn.check).toContain("notes.seen");
      expect(missingColumn.check).toContain("reads other.k");
      expect(missingColumn.check).toContain('reporting: { select: ["id", "k"] }');

      const missingTable = await lookup(project, lookupSchema({ grants: writes("") }));
      expect(missingTable.read).toBe(denied);
      expect(missingTable.check).toContain("OKM2136");
      expect(missingTable.check).toContain('grants: { reporting: { select: ["k"] } }');

      const invoker = await lookup(project, lookupSchema({ grants: column, through: "invoker" }));
      expect(invoker.read).toBe(denied);
      expect(invoker.check).toContain("reads other.k");

      for (const clean of [{ grants: covered }, { grants: column, through: "definer" as const }]) {
        const got = await lookup(project, lookupSchema(clean));
        expect(got.read).toBe("1");
        expect(got.check).not.toContain("OKM2136");
      }
      // The policy names another role, so the reporting role does not run it.
      const named = await lookup(project, lookupSchema({ grants: column, to: 'to: "app", ' }));
      expect(named.read).toBe("");
      expect(named.check).not.toContain("OKM2136");
    });
  },
  300_000,
);
