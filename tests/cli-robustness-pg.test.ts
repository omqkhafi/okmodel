/**
 * CLI behavior against a real database (F14, F26).
 *
 * A wrong password is OKM1945 and never prints the password. `migrate status`
 * says drift was not compared, and `doctor` compares it. `doctor` reports a
 * `.okm` catalog no applied migration matches. `access` lists column grants.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

// Roles live in the cluster, not in the isolated database, so a name that is
// fixed collides on the next run against the same cluster. Each run suffixes its
// own names and `afterAll` drops them once every isolated database is gone: a
// role that still holds a grant in a live database cannot be dropped.
const runId = randomBytes(4).toString("hex");
const roleNames: string[] = [];
function runRole(base: string): string {
  const name = `${base}_${runId}`;
  roleNames.push(name);
  return name;
}

afterAll(async () => {
  if (roleNames.length === 0) return;
  const admin = openPostgres();
  try {
    for (const name of roleNames) await admin.unsafe(`drop role if exists ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}, 60_000);

function write(cwd: string, database: string, columns: readonly string[], extra = ""): void {
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      `export default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(database)}${extra} });`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      'export const app = schema({ tables: [table("tasks", {',
      "  id: t.integer().primaryKey(),",
      ...columns.map((name) => `  ${name}: t.text().nullable(),`),
      "})] });",
      "",
    ].join("\n"),
  );
}

postgresTest(
  gate,
  "a wrong password is OKM1945, names the user, and never prints the password",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-auth-"));
    const authRole = runRole("okm_authcheck");
    try {
      await admin.unsafe(`create role ${authRole} login password 'right-one' nosuperuser`);
      await admin.unsafe(
        `grant connect on database ${new URL(database.url).pathname.slice(1)} to ${authRole}`,
      );
      const url = new URL(database.url);
      url.username = authRole;
      url.password = "totally-wrong-password";
      write(cwd, url.href, []);
      for (const args of [["migrate", "status"], ["check"], ["doctor"]]) {
        const ran = await okm(cwd, args);
        expect(ran.code, args.join(" ")).not.toBe(0);
        expect(ran.stderr).toContain("OKM1945");
        expect(ran.stderr).toContain(`Authentication failed for user "${authRole}"`);
        expect(ran.stderr).not.toContain("totally-wrong-password");
        expect(ran.stderr).not.toContain("I did not expect this");
      }
      const json = await okm(cwd, ["migrate", "status", "--json"]);
      expect(json.stdout).not.toContain("totally-wrong-password");
      expect((JSON.parse(json.stdout) as { errors: { code: string }[] }).errors[0]?.code).toBe(
        "OKM1945",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "status says drift was not compared, and check reports it after manual drift",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-doctor-drift-"));
    try {
      write(cwd, database.url, []);
      expect((await okm(cwd, ["generate", "init"])).code).toBe(0);
      expect((await okm(cwd, ["migrate", "apply"])).code).toBe(0);

      const clean = await okm(cwd, ["doctor"]);
      expect(clean.code, clean.stderr).toBe(0);
      expect(clean.stdout).not.toContain("drift:");

      await admin.unsafe("alter table tasks add column sneaky text");
      const status = await okm(cwd, ["migrate", "status"]);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain("current");
      expect(status.stdout).toContain("drift not compared: run okm check");
      const checked = await okm(cwd, ["check"]);
      expect(checked.code).not.toBe(0);
      expect(checked.stdout + checked.stderr).toContain("sneaky");

      const doctor = await okm(cwd, ["doctor"]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(doctor.stdout).not.toContain("drift:");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "doctor reports a .okm catalog whose migration was deleted before it was applied",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-doctor-stale-"));
    try {
      write(cwd, database.url, []);
      expect((await okm(cwd, ["generate", "init"])).code).toBe(0);
      expect((await okm(cwd, ["migrate", "apply"])).code).toBe(0);
      expect((await okm(cwd, ["doctor"])).stdout).not.toContain("catalog:");

      write(cwd, database.url, ["avatar"]);
      expect((await okm(cwd, ["generate", "add_avatar"])).code).toBe(0);
      for (const file of readdirSync(join(cwd, "migrations"))) {
        if (file.includes("add_avatar")) rmSync(join(cwd, "migrations", file));
      }
      write(cwd, database.url, []);
      // .okm still holds the catalog `generate` wrote for the deleted migration.
      const doctor = await okm(cwd, ["doctor"]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(doctor.stdout).toContain("catalog: .okm/catalog.hash belongs to a migration");
      expect(doctor.stdout).toContain("run okm build");

      expect((await okm(cwd, ["build"])).code).toBe(0);
      expect((await okm(cwd, ["doctor"])).stdout).not.toContain("catalog:");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "okm access lists the column grants of a role that holds only column grants",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-access-columns-"));
    const migration = runRole("okm_acc_mig");
    const app = runRole("okm_acc_app");
    const reporting = runRole("okm_acc_rep");
    try {
      write(
        cwd,
        database.url,
        ["balance"],
        `, roles: { migration: { name: "${migration}" }, app: { name: "${app}" }, reporting: { name: "${reporting}" } }`,
      );
      await admin.unsafe(
        `create table tasks (id int primary key, balance text); create role ${migration}; create role ${app}; create role ${reporting}`,
      );
      await admin.unsafe(`grant select (id, balance) on tasks to ${reporting}`);
      const ran = await okm(cwd, ["access", "reporting", "--json"]);
      expect(ran.code, ran.stderr).toBe(0);
      const body = JSON.parse(ran.stdout) as {
        data: { grants: { role: string; privilege: string; object: string }[] };
      };
      const objects = body.data.grants
        .filter((grant) => grant.role === reporting)
        .map((grant) => `${grant.privilege} ${grant.object}`)
        .sort();
      expect(objects).toEqual(["SELECT tasks(balance)", "SELECT tasks(id)"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);
