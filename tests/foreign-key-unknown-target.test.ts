/**
 * A foreign key whose target is not a table of the schema is an error in every form that declares
 * one (OKM1020), and a valid target still builds under either casing.
 *
 * `foreignKeys: { name: { references: { table } } }` used to drop an unknown target without a word.
 * `okm generate` then wrote a migration with no constraint. The other forms already refused.
 */

import { expect, test } from "bun:test";

import type { Catalog } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { t, many, one, schema, table } from "../src/dialects/pg/index.js";
import { columnTenancy, rlsTenancy, via } from "../src/runtime/tenancy/index.js";

/** The stored foreign keys, as `name -> target`. */
function foreignKeys(built: { readonly catalog: Catalog }): readonly string[] {
  return built.catalog.objects
    .filter((object) => object.kind === "constraint")
    .flatMap((object) =>
      object.definition.references === undefined
        ? []
        : [`${object.identity.name} -> ${object.definition.references.parent.name}`],
    );
}

/** The error `build` throws. A call that builds fails the test. */
function refused(build: () => unknown): OkmError {
  try {
    build();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("The schema built, and it should have been refused.");
}

const users = table("users", { id: t.id({ supplied: true }), name: t.text() });

/** A `posts` table with a named foreign key from `authorId` to `target`. */
function posts(target: string, extra: Record<string, unknown> = {}) {
  return table("posts", { id: t.id({ supplied: true }), authorId: t.uuid() }, {
    foreignKeys: () => ({
      posts_author_fk: { columns: ["authorId"], references: { table: target, columns: ["id"] } },
    }),
    ...extra,
  } as never);
}

test("foreignKeys: an unknown references.table is OKM1020 and names the nearest table", () => {
  const error = refused(() => schema({ tables: [users, posts("user")] }));
  expect(error.code).toBe("OKM1020");
  expect(error.message).toContain("posts_author_fk");
  expect(error.message).toContain("user");
  expect(error.message).toContain("Accepted names: posts, users");
  expect(error.fix.suggestion).toBe("users");
});

test("foreignKeys: a target with no near name still lists the tables", () => {
  const error = refused(() => schema({ tables: [users, posts("no_such_table")] }));
  expect(error.code).toBe("OKM1020");
  expect(error.message).toContain("Accepted names: posts, users");
});

test("foreignKeys: a known target builds one foreign key", () => {
  expect(foreignKeys(schema({ tables: [users, posts("users")] }))).toEqual([
    "posts_author_fk -> users",
  ]);
});

for (const [label, tenancy] of [
  ["columnTenancy", columnTenancy({ key: "tenantId", type: "uuid" })],
  ["rlsTenancy", rlsTenancy({ key: "tenantId", type: "uuid" })],
] as const) {
  test(`foreignKeys on a ${label} tenant table: an unknown target is OKM1020`, () => {
    const error = refused(() => schema({ tenancy, tables: [users, posts("userz")] } as never));
    expect(error.code).toBe("OKM1020");
    expect(error.fix.suggestion).toBe("users");
  });
}

test("inline references(): an unknown table is OKM1020 and names the nearest table", () => {
  const error = refused(() =>
    schema({
      tables: [
        users,
        table("posts", { id: t.id({ supplied: true }), authorId: t.uuid().references("user") }),
      ],
    }),
  );
  expect(error.code).toBe("OKM1020");
  expect(error.fix.suggestion).toBe("users");
});

test("inline references() with columns: an unknown table is OKM1020", () => {
  const error = refused(() =>
    schema({
      tables: [
        users,
        table("posts", {
          id: t.id({ supplied: true }),
          authorId: t.uuid().references("userz", { columns: ["id"] }),
        }),
      ],
    }),
  );
  expect(error.code).toBe("OKM1020");
  expect(error.fix.suggestion).toBe("users");
});

test("inline references() on a tenant table: an unknown table is OKM1020", () => {
  const error = refused(() =>
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [
        users,
        table("posts", { id: t.id({ supplied: true }), authorId: t.uuid().references("userz") }),
      ],
    } as never),
  );
  expect(error.code).toBe("OKM1020");
});

test("a via() tenancy path through an unknown relation is OKM1705", () => {
  const error = refused(() =>
    schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables: [
        users,
        table("posts", { id: t.id({ supplied: true }), authorId: t.uuid().references("users") }, {
          tenancy: via("userz"),
        } as never),
      ],
    } as never),
  );
  expect(error.code).toBe("OKM1705");
});

test("one() and many() to an unknown table are OKM1020", () => {
  const toOne = refused(() =>
    schema({
      tables: [
        table("posts", { id: t.id({ supplied: true }), authorId: t.uuid() }, {
          relations: { author: one("userz", "authorId") },
        } as never),
      ],
    }),
  );
  expect(toOne.code).toBe("OKM1020");
  const toMany = refused(() =>
    schema({
      tables: [
        table("posts", { id: t.id({ supplied: true }) }, {
          relations: { comments: many("commentz", "postId") },
        } as never),
      ],
    }),
  );
  expect(toMany.code).toBe("OKM1020");
});

// A table is addressed by the name `table()` was given. `casing` changes the SQL name, not that
// key, so the key as declared builds under either casing and the other spelling does not.
for (const [casing, declared, other, sql] of [
  ["snake", "userAccounts", "user_accounts", "user_accounts"],
  ["camel", "user_accounts", "userAccounts", "userAccounts"],
] as const) {
  const accounts = table(declared, { id: t.id({ supplied: true }) });
  const inline = (target: string) =>
    table("posts", { id: t.id({ supplied: true }), authorId: t.uuid().references(target) });

  test(`casing ${casing}: foreignKeys to ${declared} builds the constraint on ${sql}`, () => {
    const built = schema({ casing, tables: [accounts, posts(declared)] });
    expect(foreignKeys(built)).toEqual([`posts_author_fk -> ${sql}`]);
  });

  test(`casing ${casing}: inline references(${declared}) builds the constraint on ${sql}`, () => {
    const built = schema({ casing, tables: [accounts, inline(declared)] });
    expect(foreignKeys(built)).toHaveLength(1);
    expect(foreignKeys(built)[0]).toEndWith(`-> ${sql}`);
  });

  test(`casing ${casing}: foreignKeys spelled ${other} is OKM1020 and suggests ${declared}`, () => {
    const error = refused(() => schema({ casing, tables: [accounts, posts(other)] }));
    expect(error.code).toBe("OKM1020");
    expect(error.fix.suggestion).toBe(declared);
  });

  test(`casing ${casing}: inline references(${other}) is OKM1020 and suggests ${declared}`, () => {
    const error = refused(() => schema({ casing, tables: [accounts, inline(other)] }));
    expect(error.code).toBe("OKM1020");
    expect(error.fix.suggestion).toBe(declared);
  });
}
