/**
 * A 42501 is a typed `forbidden` error with a reason (decision:sqlstate-42501-is-a-typed-forbidden-error-with-a-reason).
 *
 * The four messages come from a real server: a restrictive SELECT policy on
 * INSERT ... RETURNING, a restrictive insert check, a permissive check with no
 * name, and a missing grant. `{ returning: false }` gets past the first.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { uuidv7 } from "../src/runtime/ids/uuid.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const app = schema({
  tables: [table("notes", { id: t.uuid().primaryKey(), body: t.text() })],
});

function urlAs(base: string, user: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = "secret";
  return url.href;
}

async function refused(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

postgresTest(gate, "42501 is forbidden with privilege, policy, and returning reasons", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const login = `f${suffix}`;
  const bare = `b${suffix}`;
  try {
    await sql.unsafe(`create role ${login} login password 'secret' nosuperuser`);
    await sql.unsafe(`create role ${bare} login password 'secret' nosuperuser`);
    await sql.unsafe("create table notes (id uuid primary key, body text not null)");
    await sql.unsafe("alter table notes enable row level security");
    await sql.unsafe(`grant select, insert, update, delete on notes to ${login}`);
    await sql.unsafe(
      `create policy open on notes for all to ${login} using (true) with check (true)`,
    );
    // Only the bare role has no grant at all.
    const clientOf = (role: string) => connect(urlAs(database.url, role), { schema: app, max: 1 });

    // 1. A restrictive SELECT policy refuses the row INSERT sends back with RETURNING.
    await sql.unsafe(
      `create policy see_none on notes as restrictive for select to ${login} using (false)`,
    );
    const db = clientOf(login);
    try {
      const id = uuidv7();
      const returning = await refused(() => db.notes.insert({ id, body: "a" }));
      expect(returning.kind).toBe("forbidden");
      expect(returning.code).toBe("forbidden");
      expect(returning.sqlstate).toBe("42501");
      expect(returning.table).toBe("notes");
      expect(returning.fieldReason).toBe("returning");
      expect(returning.fields()).toEqual({ policy: "see_none" });
      expect(returning.fix.summary).toBe(
        "This caller may insert but not read the row. Pass { returning: false }.",
      );
      expect(returning.retryable).toBe(false);
      expect(JSON.stringify(returning.fix)).not.toContain(id);

      // 2. The same insert with returning: false passes under that policy.
      const stored = await db.notes.insert({ id, body: "a" }, { returning: false });
      expect(stored.count).toBe(1);

      // 3. A restrictive insert check is a policy refusal and names the policy.
      await sql.unsafe(
        `create policy short_only on notes as restrictive for insert to ${login} with check (length(body) < 3)`,
      );
      const check = await refused(() =>
        db.notes.insert({ id: uuidv7(), body: "too long" }, { returning: false }),
      );
      expect(check.kind).toBe("forbidden");
      expect(check.fieldReason).toBe("policy");
      expect(check.fields()).toEqual({ policy: "short_only" });
      expect(check.table).toBe("notes");
      expect(check.fix.summary).toContain('"notes"');
      expect(check.fix.summary).toContain('"short_only"');
      expect(check.fix.summary).not.toContain("too long");
    } finally {
      await db.close();
    }

    // 4. A permissive check that names no policy is `policy` with no `fields.policy`.
    await sql.unsafe("drop policy see_none on notes");
    await sql.unsafe("drop policy short_only on notes");
    await sql.unsafe("drop policy open on notes");
    await sql.unsafe(
      `create policy ins on notes for insert to ${login} with check (length(body) < 3)`,
    );
    const permissive = clientOf(login);
    try {
      const err = await refused(() =>
        permissive.notes.insert({ id: uuidv7(), body: "too long" }, { returning: false }),
      );
      expect(err.kind).toBe("forbidden");
      expect(err.fieldReason).toBe("policy");
      expect(err.fields()).toEqual({});
    } finally {
      await permissive.close();
    }

    // 5. A missing grant is `privilege`.
    const nogrant = clientOf(bare);
    try {
      const err = await refused(() =>
        nogrant.notes.insert({ id: uuidv7(), body: "a" }, { returning: false }),
      );
      expect(err.kind).toBe("forbidden");
      expect(err.fieldReason).toBe("privilege");
      expect(err.sqlstate).toBe("42501");
      expect(err.table).toBe("notes");
      expect(err.fields()).toEqual({});
    } finally {
      await nogrant.close();
    }
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
});
