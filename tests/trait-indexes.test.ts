/**
 * Trait indexes, trait meta, sealed keys in write types, and unknown handles.
 */

import { describe, expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { schemaTables } from "../src/runtime/validate/tables.js";
import { trait } from "../src/runtime/traits/index.js";

const searchTrait = (spec: { fields: Record<string, number> }) =>
  trait("okeSearch", {
    fields: {
      __oke_tsv: t
        .tsvector()
        .nullable()
        .generated((c) => sql`to_tsvector('english', ${c.title!} || ' ' || ${c.body!})`),
      __oke_emb_body: t.real().array().nullable().hidden().guarded(),
      __oke_lsh_body: t.bigint().nullable().hidden().guarded(),
    },
    indexes: (c) => [
      index(c.__oke_tsv).using("gin").name("posts___oke_tsv_gin"),
      index(c.__oke_lsh_body).name("posts___oke_lsh_body_btree"),
    ],
    meta: spec,
  });

const columns = { id: t.id(), title: t.text(), body: t.text() };

function indexesOf(app: { readonly catalog: { readonly objects: readonly object[] } }) {
  return app.catalog.objects.filter((item) => (item as { kind?: string }).kind === "index") as {
    name: string;
    provenance: { origin: string; name: string };
  }[];
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("trait indexes", () => {
  test("compile like a table index, with the trait as provenance", () => {
    const viaTrait = schema({
      tables: [
        table("posts", columns, {
          traits: [searchTrait({ fields: { title: 2, body: 1 } })],
        }),
      ],
    });
    const viaTable = schema({
      tables: [
        table(
          "posts",
          {
            ...columns,
            __oke_tsv: t.tsvector().nullable(),
            __oke_lsh_body: t.bigint().nullable(),
          },
          {
            indexes: (c) => [
              index(c.__oke_tsv).using("gin").name("posts___oke_tsv_gin"),
              index(c.__oke_lsh_body).name("posts___oke_lsh_body_btree"),
            ],
          },
        ),
      ],
    });
    const traitIndexes = indexesOf(viaTrait);
    const tableIndexes = indexesOf(viaTable);
    expect(traitIndexes.map((item) => item.name)).toEqual(tableIndexes.map((item) => item.name));
    expect(traitIndexes.map((item) => [item.provenance.origin, item.provenance.name])).toEqual([
      ["trait", "okeSearch"],
      ["trait", "okeSearch"],
    ]);
    expect(tableIndexes.map((item) => item.provenance.origin)).toEqual(["file", "file"]);
    const { provenance: _a, ...first } = traitIndexes[0] as object & { provenance: unknown };
    const { provenance: _b, ...second } = tableIndexes[0] as object & { provenance: unknown };
    expect(first).toEqual(second);
  });

  test("a duplicate index name is refused the way two table indexes are (OKM1023)", () => {
    const error = refusal(
      () =>
        schema({
          tables: [
            table("posts", columns, {
              traits: [searchTrait({ fields: {} })],
              indexes: (c) => [index(c.title).name("posts___oke_tsv_gin")],
            }),
          ],
        }).catalog,
    );
    expect(error.code).toBe("OKM1023");
    const tables = refusal(
      () =>
        schema({
          tables: [
            table("posts", columns, {
              indexes: (c) => [index(c.title).name("same"), index(c.body).name("same")],
            }),
          ],
        }).catalog,
    );
    expect(tables.code).toBe("OKM1023");
  });

  test("a trait field a table already declares is OKM1012", () => {
    const error = refusal(() =>
      schema({
        tables: [
          table(
            "posts",
            { ...columns, __oke_tsv: t.text() },
            { traits: [searchTrait({ fields: {} })] },
          ),
        ],
      }),
    );
    expect(error.code).toBe("OKM1012");
  });

  test("an indexes result that is not an array is OKM1060", () => {
    const bad = trait("bad", {
      fields: { x: t.integer().nullable() },
      indexes: (() => ({})) as never,
    });
    const error = refusal(() => schema({ tables: [table("posts", columns, { traits: [bad] })] }));
    expect(error.code).toBe("OKM1060");
    expect(error.message).toContain("must return an array");
  });

  test("indexes that is not a function is OKM1060", () => {
    const error = refusal(() =>
      trait("bad", { fields: { x: t.integer().nullable() }, indexes: [] as never }),
    );
    expect(error.code).toBe("OKM1060");
  });
});

describe("trait meta", () => {
  test("is read through schemaTables and stays out of the catalog", () => {
    const meta = { fields: { title: 2, body: 1 }, embed: { body: { dims: 384 } } };
    const withMeta = schema({ tables: [table("posts", columns, { traits: [searchTrait(meta)] })] });
    const other = schema({
      tables: [table("posts", columns, { traits: [searchTrait({ fields: {} })] })],
    });
    const facts = schemaTables(withMeta).posts.traits;
    expect(facts.okeSearch).toEqual(meta);
    expect(JSON.parse(JSON.stringify(schemaTables(withMeta).posts)).traits.okeSearch).toEqual(meta);
    expect(Object.isFrozen(facts.okeSearch)).toBe(true);
    const bare = (value: object) =>
      JSON.stringify(value, (key, item: unknown) => (key === "source" ? undefined : item));
    expect(bare(withMeta.catalog)).toBe(bare(other.catalog));
  });

  test("a trait without meta reads null, and a table without traits reads {}", () => {
    const plain = trait("plain", { fields: { x: t.integer().nullable() } });
    const app = schema({
      tables: [table("a", columns, { traits: [plain] }), table("b", { id: t.id() })],
    });
    expect(schemaTables(app).a.traits).toEqual({ plain: null });
    expect(schemaTables(app).b.traits).toEqual({});
  });

  test("the trait keeps its own copy of meta", () => {
    const meta = { weights: { a: 1 } };
    const made = trait("copy", { fields: { x: t.integer().nullable() }, meta });
    meta.weights.a = 9;
    expect(made.meta).toEqual({ weights: { a: 1 } });
  });

  test.each([
    ["undefined member", { a: undefined }],
    ["function", { a: () => 1 }],
    ["Date", { a: new Date(0) }],
    ["NaN", { a: Number.NaN }],
    ["bigint", { a: 1n }],
    ["class instance", { a: new (class X {})() }],
  ])("meta with a %s is OKM1060", (_label, meta) => {
    const error = refusal(() =>
      trait("m", { fields: { x: t.integer().nullable() }, meta: meta as never }),
    );
    expect(error.code).toBe("OKM1060");
    expect(error.message).toContain("JSON");
  });

  test("a cyclic meta is OKM1060", () => {
    const meta: Record<string, unknown> = {};
    meta.self = meta;
    const error = refusal(() =>
      trait("m", { fields: { x: t.integer().nullable() }, meta: meta as never }),
    );
    expect(error.code).toBe("OKM1060");
  });
});

describe("schemaTables field facts", () => {
  const app = schema({
    tables: [
      table("posts", columns, {
        traits: [
          searchTrait({ fields: {} }),
          trait("owned", {
            fields: { owner: t.text().default("me") },
            sealed: ["owner"],
          }),
        ],
      }),
    ],
  });
  const fields = schemaTables(app).posts.fields;

  test("trait, generated, and insertable", () => {
    expect(fields.title).toMatchObject({ insertable: true });
    expect(fields.title?.trait).toBeUndefined();
    expect(fields.title?.generated).toBeUndefined();
    expect(fields.__oke_tsv).toMatchObject({
      trait: "okeSearch",
      generated: true,
      insertable: false,
    });
    expect(fields.__oke_emb_body).toMatchObject({ trait: "okeSearch", insertable: false });
    expect(fields.owner).toMatchObject({ trait: "owned", hasDefault: true, insertable: false });
    expect(fields.owner?.generated).toBeUndefined();
  });
});

describe("unknown handles", () => {
  test("a generated callback that reads a missing handle is OKM1060", () => {
    const posts = table("posts", {
      id: t.id(),
      title: t.text(),
      upper: t.text().generated((c) => sql`upper(${(c as unknown as { nope: never }).nope})`),
    });
    const error = refusal(() => schema({ tables: [posts] }).catalog);
    expect(error.code).toBe("OKM1060");
    expect(error.message).toContain("nope");
    expect(error.message).toContain("posts");
  });

  test("a trait generated callback and a trait index name the handle and the table", () => {
    const viaGenerated = trait("g", {
      fields: {
        s: t
          .text()
          .nullable()
          .generated((c) => sql`upper(${(c as unknown as { typo: never }).typo})`),
      },
    });
    const one = refusal(
      () => schema({ tables: [table("posts", columns, { traits: [viaGenerated] })] }).catalog,
    );
    expect(one.code).toBe("OKM1060");
    expect(one.message).toContain("typo");
    expect(one.message).toContain("posts");

    const viaIndex = trait("i", {
      fields: { s: t.text().nullable() },
      indexes: (c) => [index((c as unknown as { missing: never }).missing)],
    });
    const two = refusal(() =>
      schema({ tables: [table("posts", columns, { traits: [viaIndex] })] }),
    );
    expect(two.code).toBe("OKM1060");
    expect(two.message).toContain("missing");
    expect(two.message).toContain("posts");
  });
});

describe("schema() without traits", () => {
  test("adds no trait index, provenance, or fact", () => {
    const app = schema({ tables: [table("posts", columns, { indexes: (c) => [index(c.title)] })] });
    expect(indexesOf(app).map((item) => item.provenance.origin)).toEqual(["file"]);
    expect(schemaTables(app).posts.traits).toEqual({});
    expect(schemaTables(app).posts.fields.title).not.toHaveProperty("trait");
  });
});
