/**
 * `testing()` runs a schema with row security as a role that owns nothing, on PGlite
 * (decision:testing-runs-a-plain-role-and-applies-the-planner-steps).
 */

import { expect, setDefaultTimeout, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { testing } from "../src/tooling/testing/index.js";
import {
  A,
  B,
  calling,
  expectNothingLeft,
  fresh,
  scenario,
  sessionless,
  signed,
  unsigned,
  watched,
} from "./testing-plain-role-fixtures.js";

setDefaultTimeout(120_000);

test("a signed rlsTenancy schema writes, reads, and passes isolation()", async () => {
  await scenario(() => open(), signed);
});

test("an unsigned one does the same", async () => {
  await scenario(() => open(), unsigned as never);
});

test("rlsTenancy with no session needs no with", async () => {
  const h = await testing(open(), { schema: sessionless });
  try {
    const db = h.db.for({ tenantId: A });
    await db.notes.insert({ title: "a" });
    expect(await db.notes.count()).toBe(1);
    expect(await h.db.for({ tenantId: B }).notes.count()).toBe(0);
    await db.tx(async (tx) => {
      expect(await tx.notes.count()).toBe(1);
    });
    expect((await h.isolation()).checked).toEqual(["notes"]);
  } finally {
    await h.close();
  }
});

test("three harnesses in a row each get their own role and working keys", async () => {
  const seen = new Set<string>();
  // The third starts from the PGlite template, which holds no keys and no role.
  for (let index = 0; index < 3; index += 1) {
    const { pool, roles } = watched(await open());
    const h = await testing(pool, { schema: signed, with: { kind: "user" } });
    const db = h.db.for({ tenantId: A });
    await db.notes.insert({ title: "a" });
    expect(await db.notes.count()).toBe(1);
    expect(roles).toHaveLength(1);
    seen.add(roles[0]!);
    await h.close();
  }
  expect(seen.size).toBe(3);
});

for (const namespace of [undefined, "audit"]) {
  test(`a policy calls a fn() in ${namespace ?? "the same namespace"}`, async () => {
    const real = await open();
    const { pool, roles } = watched(real);
    const h = await testing(pool, { schema: calling(namespace) });
    await h.db.memos.insert({ id: 1, title: "short" });
    await expect(
      h.db.memos.insert({ id: 2, title: "a title far too long to pass" }),
    ).rejects.toThrow();
    expect(await h.db.memos.count()).toBe(1);
    expect(roles).toHaveLength(1);
    await h.close();
  });
}

/** PGlite's `close()` ends the database, so this pool keeps it open to look afterwards. */
function kept(real: DriverPool): DriverPool {
  return new Proxy(real, {
    get: (target, key) =>
      key === "close" ? () => Promise.resolve() : (Reflect.get(target, key) as unknown),
  });
}

test("close() leaves no role, table, or function", async () => {
  const real = await open();
  const { pool, roles } = watched(kept(real));
  const h = await testing(pool, { schema: signed });
  await h.close();
  expect(roles).toHaveLength(1);
  await expectNothingLeft(real, roles);
  await real.close();
});

for (const [when, failOn] of [
  ["during the apply", /^create policy "notes_unscoped_select"/],
  ["before the role", /^select \(rolcreaterole/],
  ["after the role", /^grant select, insert/],
] as const) {
  test(`a testing() call that fails ${when} leaves nothing`, async () => {
    const real = await open();
    const { pool, roles } = watched(real, failOn);
    await expect(
      testing(pool, { schema: fresh(`half_${when.replaceAll(" ", "_")}`) }),
    ).rejects.toThrow("injected failure");
    await expectNothingLeft(real, roles);
    await real.close();
  });
}

test("a with value the session refuses leaves nothing", async () => {
  const real = await open();
  const { pool, roles } = watched(real);
  await expect(testing(pool, { schema: signed, with: { kind: 1 } as never })).rejects.toThrow(
    "with() kind",
  );
  expect(roles).toHaveLength(1);
  await expectNothingLeft(real, roles);
  await real.close();
});

test("with on a schema with no session is refused", async () => {
  const real = await open();
  await expect(testing(real, { schema: sessionless, with: {} as never })).rejects.toThrow(
    "testing() takes `with` for a schema with a session.",
  );
  await real.close();
});
