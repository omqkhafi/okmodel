/**
 * CLI behavior against a real database (F14, F26).
 *
 * A wrong password is OKM1945 and never prints the password. `migrate status`
 * says drift was not compared, and `doctor` compares it. `doctor` reports a
 * `.okm` catalog no applied migration matches. `access` lists column grants.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const gate = await loadPostgresGate();
const root = repoRoot();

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
    try {
      await admin.unsafe("create role okm_authcheck login password 'right-one' nosuperuser");
      await admin.unsafe(
        `grant connect on database ${new URL(database.url).pathname.slice(1)} to okm_authcheck`,
      );
      const url = new URL(database.url);
      url.username = "okm_authcheck";
      url.password = "totally-wrong-password";
      write(cwd, url.href, []);
      for (const args of [["migrate", "status"], ["check"], ["doctor"]]) {
        const ran = okm(cwd, args);
        expect(ran.code, args.join(" ")).not.toBe(0);
        expect(ran.stderr).toContain("OKM1945");
        expect(ran.stderr).toContain('Authentication failed for user "okm_authcheck"');
        expect(ran.stderr).not.toContain("totally-wrong-password");
        expect(ran.stderr).not.toContain("I did not expect this");
      }
      const json = okm(cwd, ["migrate", "status", "--json"]);
      expect(json.stdout).not.toContain("totally-wrong-password");
      expect((JSON.parse(json.stdout) as { errors: { code: string }[] }).errors[0]?.code).toBe(
        "OKM1945",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await admin.unsafe("drop role if exists okm_authcheck").catch(() => undefined);
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "status says drift was not compared, and doctor compares it after manual drift",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-doctor-drift-"));
    try {
      write(cwd, database.url, []);
      expect(okm(cwd, ["generate", "init"]).code).toBe(0);
      expect(okm(cwd, ["migrate", "apply"]).code).toBe(0);

      const clean = okm(cwd, ["doctor"]);
      expect(clean.code, clean.stderr).toBe(0);
      expect(clean.stdout).not.toContain("drift:");

      await admin.unsafe("alter table tasks add column sneaky text");
      const status = okm(cwd, ["migrate", "status"]);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain("current");
      expect(status.stdout).toContain("drift not compared: run okm check");
      expect(okm(cwd, ["check"]).code).not.toBe(0);

      const doctor = okm(cwd, ["doctor"]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(doctor.stdout).toContain("drift: The database differs from the schema.");
      expect(doctor.stdout).toContain("sneaky");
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
      expect(okm(cwd, ["generate", "init"]).code).toBe(0);
      expect(okm(cwd, ["migrate", "apply"]).code).toBe(0);
      expect(okm(cwd, ["doctor"]).stdout).not.toContain("catalog:");

      write(cwd, database.url, ["avatar"]);
      expect(okm(cwd, ["generate", "add_avatar"]).code).toBe(0);
      for (const file of readdirSync(join(cwd, "migrations"))) {
        if (file.includes("add_avatar")) rmSync(join(cwd, "migrations", file));
      }
      write(cwd, database.url, []);
      // .okm still holds the catalog `generate` wrote for the deleted migration.
      const doctor = okm(cwd, ["doctor"]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(doctor.stdout).toContain("catalog: .okm/catalog.hash belongs to a migration");
      expect(doctor.stdout).toContain("run okm build");

      expect(okm(cwd, ["build"]).code).toBe(0);
      expect(okm(cwd, ["doctor"]).stdout).not.toContain("catalog:");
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
    try {
      write(
        cwd,
        database.url,
        ["balance"],
        ', roles: { migration: { name: "okm_acc_mig" }, app: { name: "okm_acc_app" }, reporting: { name: "okm_acc_rep" } }',
      );
      await admin.unsafe(
        "create table tasks (id int primary key, balance text); create role okm_acc_mig; create role okm_acc_app; create role okm_acc_rep",
      );
      await admin.unsafe("grant select (id, balance) on tasks to okm_acc_rep");
      const ran = okm(cwd, ["access", "reporting", "--json"]);
      expect(ran.code, ran.stderr).toBe(0);
      const body = JSON.parse(ran.stdout) as {
        data: { grants: { role: string; privilege: string; object: string }[] };
      };
      const objects = body.data.grants
        .filter((grant) => grant.role === "okm_acc_rep")
        .map((grant) => `${grant.privilege} ${grant.object}`)
        .sort();
      expect(objects).toEqual(["SELECT tasks(balance)", "SELECT tasks(id)"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      for (const role of ["okm_acc_rep", "okm_acc_app", "okm_acc_mig"]) {
        await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
      }
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);
