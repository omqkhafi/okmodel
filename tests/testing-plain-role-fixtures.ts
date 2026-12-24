/**
 * The schemas and scenarios `testing-plain-role.test.ts` (PGlite) and `testing-plain-role-pg.test.ts`
 * (postgres.js, node-postgres, Bun.sql) share.
 */

import { expect } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { or } from "../src/dialects/pg/expr/index.js";
import { ident, schema, sql, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { testing } from "../src/tooling/testing/index.js";

export const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
export const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const KEY = "plain-role-test-key-0123456789abcdef";

const hatches = { by: "kind", unscoped: ["system"] } as const;

export const signedSession = sessionSettings(
  { kind: { type: "text" } },
  { signed: { keys: [KEY] }, hatches },
);
export const unsignedSession = sessionSettings(
  { kind: { type: "text", name: "app.kind" } },
  { hatches },
);

/** A tenant table with an authored policy that reads a session handle, and two tenant views. */
function app<const S extends typeof signedSession | typeof unsignedSession>(
  session: S,
  extra: readonly string[] = [],
) {
  const notes = table(
    "notes",
    { id: t.id(), title: t.text().unique(), audience: t.text().default("all") },
    {
      policies: () => ({
        audience: {
          as: "restrictive",
          for: "select",
          to: "public",
          using: or([{ audience: "all" }, { audience: session.handles.kind }]),
        },
      }),
    },
  );
  const titles = view("note_titles", { tables: [notes] }, (q) =>
    q.notes.find({ select: ["id", "title", "tenantId"] }),
  );
  const kept = materializedView("kept_titles", { tables: [notes] }, (q) =>
    q.notes.find({ select: ["id", "title", "tenantId"] }),
  );
  return schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    // The empty tuple keeps the extra tables out of the schema's type.
    tables: [
      notes,
      ...(extra.map((name) => table(name, { id: t.id() }, { tenancy: global("x") })) as []),
    ],
    views: [titles, kept],
  });
}

export const signed = app(signedSession);
/** A catalog no other test shares, so PGlite applies it instead of starting from a template. */
export const fresh = (name: string): typeof signed =>
  app(signedSession, [name]) as unknown as typeof signed;
export const unsigned = app(unsignedSession);

const bare = table("notes", { id: t.id(), title: t.text() });
/** `rlsTenancy` with no session. */
export const sessionless = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [bare],
});

/** A policy that calls a declared function, here or in another namespace. */
export function calling(namespace?: string) {
  const short = fn("short_title", {
    arguments: [{ name: "title", type: t.text() }],
    returns: t.boolean(),
    language: "sql",
    volatility: "immutable",
    ...(namespace === undefined ? {} : { namespace }),
    body: sql`select length(title) < 20`,
  });
  return schema({
    functions: [short],
    tables: [
      table(
        "memos",
        { id: t.integer().primaryKey(), title: t.text() },
        { policies: () => ({ short: { for: "all", to: "public", using: short(ident("title")) } }) },
      ),
    ],
  });
}

/** A pool that records the role names `testing()` creates and can fail one statement. */
export function watched(
  real: DriverPool,
  failOn?: RegExp,
): { readonly pool: DriverPool; readonly roles: string[] } {
  const roles: string[] = [];
  const pool = new Proxy(real, {
    get(target, key) {
      if (key !== "execute") return Reflect.get(target, key) as unknown;
      return (...args: Parameters<DriverPool["execute"]>) => {
        const text = args[0];
        if (failOn?.test(text) === true) return Promise.reject(new Error("injected failure"));
        const made = /^create role "(okm_testing_[0-9a-f]+)"/.exec(text);
        if (made?.[1] !== undefined) roles.push(made[1]);
        return target.execute(...args);
      };
    },
  });
  return { pool, roles };
}

async function count(pool: DriverPool, query: string): Promise<number> {
  return Number((await pool.execute(query)).rows[0]?.[0]);
}

/** Nothing of the harness is left: no role it made, and no table or function in the database. */
export async function expectNothingLeft(pool: DriverPool, roles: readonly string[]): Promise<void> {
  for (const role of roles) {
    expect(await count(pool, `select count(*) from pg_roles where rolname = '${role}'`)).toBe(0);
  }
  expect(
    await count(
      pool,
      "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'audit') and c.relkind in ('r', 'v', 'm', 'S')",
    ),
  ).toBe(0);
  expect(
    await count(
      pool,
      "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'audit') and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')",
    ),
  ).toBe(0);
}

async function currentUser(pool: DriverPool): Promise<unknown> {
  return (await pool.execute("select current_user")).rows[0]?.[0];
}

/** Write, read, a second tenant, `unscoped()`, `tx()`, factories, counts, and `isolation()`. */
export async function scenario(
  open: () => Promise<DriverPool>,
  built: typeof signed,
): Promise<void> {
  const real = await open();
  const login = await currentUser(real);
  const { pool, roles } = watched(real);
  const h = await testing(pool, { schema: built, with: { kind: "user" } });
  const db = h.db.for({ tenantId: A });
  await h.expectQueries(1, () => db.notes.insert({ title: "a" }));
  await h.expectQueries(1, async () => {
    expect((await db.notes.find({ limit: 10 })).map((row) => row.title)).toEqual(["a"]);
  });
  expect(await h.db.for({ tenantId: B }).notes.count()).toBe(0);
  expect(await db.views.noteTitles.find({ limit: 10 })).toHaveLength(1);

  // The authored policy reads the session: a row for another kind is hidden.
  const staff = h.db.with({ kind: "staff" }).for({ tenantId: A });
  await staff.notes.insert({ title: "for staff", audience: "staff" });
  expect(await db.notes.count()).toBe(1);
  expect(await staff.notes.count()).toBe(2);

  expect(await h.db.with({ kind: "system" }).unscoped("report").notes.count()).toBe(1);
  expect(() => h.db.unscoped("report")).toThrow(OkmError);

  await db.tx(async (tx) => {
    await tx.notes.insert({ title: "b" });
    expect(await tx.notes.count()).toBe(2);
  });
  await expect(
    db.tx(async (tx) => {
      await tx.notes.insert({ title: "c", tenantId: B } as never);
    }),
  ).rejects.toBeInstanceOf(OkmError);
  // A server error inside the transaction, after its own writes.
  await expect(
    db.tx(async (tx) => {
      await tx.notes.insert({ title: "d" });
      await tx.notes.insert({ title: "a" });
    }),
  ).rejects.toThrow("Unique violation on notes");
  // The caller's pool is the login, after a statement failed inside tx() as well.
  expect(await currentUser(real)).toBe(login);
  expect(await db.notes.count()).toBe(2);

  const factory = h.factories({ notes: (f) => ({ title: f.words(2), audience: "all" }) });
  expect(await factory.notes.createMany(2, { tenantId: B })).toHaveLength(2);
  expect(await h.db.for({ tenantId: B }).notes.count()).toBe(2);
  const report = await h.isolation();
  expect(report.checked).toEqual(["notes"]);
  expect(report.views).toEqual(["noteTitles", "keptTitles"]);
  expect(await currentUser(real)).toBe(login);

  await h.close();
  expect(roles).toHaveLength(1);
  const after = await open();
  await expectNothingLeft(after, roles);
  await after.close();
}
