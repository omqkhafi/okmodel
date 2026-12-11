/**
 * `okm check` says when it did not compare.
 *
 * A database with no `okm_meta` is read and not compared, so a column added by hand is invisible to
 * `check` until `migrate baseline` records the database. That is by design for a database nobody
 * pushed to. The output used to be a bare `ok`. It carries a notice now, in text and as `data.notice`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const NOTICE =
  "database comparison skipped: no okm_meta on the target, so only lint ran. okm migrate baseline records an existing database; okm migrate apply starts a new one.";

const SOURCE = `import { schema, table, t } from "okmodel/pg";

const notes = table("notes", { id: t.identity(), title: t.text() });

export default schema({ tables: [notes] });
`;

type Json = {
  readonly ok: boolean;
  readonly data: { readonly status: string; readonly notice?: string };
};

postgresTest(
  gate,
  "a database with no okm_meta and a column added by hand prints the notice, and the exit code stays 0",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        create table notes (id bigint generated always as identity primary key, title text not null, extra int);
      `);
      await withLoopProject(database.url, SOURCE, async (project) => {
        const plain = await project.run("check");
        expect(plain.status, plain.out).toBe(0);
        expect(plain.out).toContain(NOTICE);
        expect(plain.out.trimEnd().endsWith("ok")).toBe(true);
        const json = JSON.parse((await project.run("check", "--json")).out) as Json;
        expect(json.ok).toBe(true);
        expect(json.data.status).toBe("ok");
        expect(json.data.notice).toBe(`${NOTICE}\n`);
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "okm doctor on a database with no okm_meta does not repeat the comparison notice",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(
        `create table notes (id bigint generated always as identity primary key, title text not null)`,
      );
      await withLoopProject(database.url, SOURCE, async (project) => {
        const doctor = await project.run("doctor");
        expect(doctor.status, doctor.out).toBe(0);
        expect(doctor.out).not.toContain("comparison skipped");
        expect(doctor.out).toContain("no triggers");
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "after baseline the same hand-added column is OKM1520, and a matching database prints no notice",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(
        `create table notes (id bigint generated always as identity primary key, title text not null)`,
      );
      await withLoopProject(database.url, SOURCE, async (project) => {
        const init = await project.run("generate", "init");
        expect(init.status, init.out).toBe(0);
        const baseline = await project.run("migrate", "baseline");
        expect(baseline.status, baseline.out).toBe(0);
        const matching = await project.run("check");
        expect(matching.status, matching.out).toBe(0);
        expect(matching.out).not.toContain("comparison skipped");
        await client.unsafe(`alter table notes add column extra int`);
        const drifted = await project.run("check");
        expect(drifted.status, drifted.out).not.toBe(0);
        expect(drifted.out).toContain("OKM1520");
        expect(drifted.out).toContain("extra");
        const doctor = await project.run("doctor");
        expect(doctor.out).not.toContain("drift:");
        expect(doctor.out).not.toContain("comparison skipped");
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  180_000,
);
