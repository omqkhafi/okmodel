/**
 * A cached plan is keyed by the whole include tree, and every include depth reaches the result.
 *
 * Two calls that differ only in what an include asks for must not share a plan. Each case runs a
 * pair of calls on a client that just ran the other one, and on a fresh client, in both orders,
 * for `find`, `one` and `page`. An include nested three and four levels deep is compared with an
 * oracle built from flat reads. Runs on postgres.js, node-postgres, Bun.sql and PGlite.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  okmError,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { gt } from "../src/dialects/pg/index.js";
import {
  expectedFind,
  read,
  readFlat,
  scoped,
  type Flat,
  type IncludeSpec,
  type ReadOp,
  type TableName,
} from "./include-plan-key-cases.js";
import { app, seed } from "./include-plan-key-schema.js";

type Options = Readonly<Record<string, unknown>>;

/** Two calls on one table that differ in what an include asks for. */
type Pair = {
  readonly name: string;
  readonly table: TableName;
  readonly a: Options;
  readonly b: Options;
};

const comments = (extra: object = {}): Options => ({
  include: { comments: { limit: 5, ...extra } },
});

/** The thirteen cases from the report, in its order. */
const PAIRS: readonly Pair[] = [
  {
    name: "to-many full, then select",
    table: "posts",
    a: comments(),
    b: comments({ select: ["id", "body"] }),
  },
  {
    name: "to-many two selects",
    table: "posts",
    a: comments({ select: ["id", "body"] }),
    b: comments({ select: ["id", "likes"] }),
  },
  {
    name: "to-many nested under to-many, select on the inner",
    table: "authors",
    a: { include: { posts: { limit: 3, include: { comments: { limit: 2 } } } } },
    b: { include: { posts: { limit: 3, include: { comments: { limit: 2, select: ["id"] } } } } },
  },
  {
    name: "to-one nested under to-many, select on the inner",
    table: "posts",
    a: { include: { comments: { limit: 3, include: { post: true } } } },
    b: { include: { comments: { limit: 3, include: { post: { select: ["id"] } } } } },
  },
  {
    name: "a nested to-one include added",
    table: "posts",
    a: { include: { comments: { limit: 3 } } },
    b: { include: { comments: { limit: 3, include: { post: true } } } },
  },
  {
    name: "a nested to-many include added",
    table: "authors",
    a: { include: { posts: { limit: 3 } } },
    b: { include: { posts: { limit: 3, include: { comments: { limit: 2 } } } } },
  },
  {
    name: "to-one under to-one, select on the inner",
    table: "comments",
    a: { include: { post: { include: { author: true } } } },
    b: { include: { post: { include: { author: { select: ["id", "name"] } } } } },
  },
  {
    name: "to-many under to-one, select on the inner",
    table: "comments",
    a: { include: { post: { include: { comments: { limit: 2 } } } } },
    b: { include: { post: { include: { comments: { limit: 2, select: ["id"] } } } } },
  },
  {
    name: "to-one select at the first level",
    table: "comments",
    a: { include: { post: true } },
    b: { include: { post: { select: ["id", "title"] } } },
  },
  {
    name: "to-one select at the first level, other fields",
    table: "comments",
    a: { include: { post: { select: ["id", "title"] } } },
    b: { include: { post: { select: ["id", "score"] } } },
  },
  {
    name: "include where",
    table: "posts",
    a: comments({ where: { likes: 1 } }),
    b: comments({ where: { likes: null } }),
  },
  {
    name: "include where, another operator",
    table: "posts",
    a: comments({ where: { likes: 1 } }),
    b: comments({ where: { likes: gt(1) } }),
  },
  {
    name: "include orderBy",
    table: "posts",
    a: comments({ orderBy: { likes: "asc" } }),
    b: comments({ orderBy: { likes: "desc" } }),
  },
  {
    name: "to-many limit",
    table: "posts",
    a: comments({ limit: 1 }),
    b: comments({ limit: 2 }),
  },
];

const OPS: readonly ReadOp[] = ["find", "one", "page"];

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

for (const driver of DRIVERS) {
  describe(`${driver} include plan key`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof app> | undefined;
    let flat: Flat | undefined;
    const open = (): Opened<typeof app> => {
      if (opened === undefined) throw new Error("client is not open");
      return opened;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, app);
      await seed(opened.db as never);
      flat = await readFlat(scoped((await opened.fresh()) as never));
    }, 120_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    /** Runs `first` then `second` on one client, and `second` on a fresh one. */
    async function neighbours(op: ReadOp, table: TableName, first: Options, second: Options) {
      const warm = scoped((await open().fresh()) as never);
      await read(warm, op, table, first);
      const got = await read(warm, op, table, second);
      const want = await read(scoped((await open().fresh()) as never), op, table, second);
      expect(got).toEqual(want);
    }

    for (const pair of PAIRS) {
      for (const op of OPS) {
        run(`${pair.name}: ${op}, both orders`, async () => {
          await neighbours(op, pair.table, pair.a, pair.b);
          await neighbours(op, pair.table, pair.b, pair.a);
        });
      }
    }

    /** One chain per direction. `limit` is on every to-many. */
    const DEPTHS: readonly {
      readonly name: string;
      readonly table: TableName;
      readonly include: Readonly<Record<string, IncludeSpec>>;
    }[] = [
      {
        name: "many > many > one",
        table: "authors",
        include: {
          posts: { limit: 2, include: { comments: { limit: 2, include: { post: true } } } },
        },
      },
      {
        name: "one > one > many",
        table: "comments",
        include: { post: { include: { author: { include: { posts: { limit: 2 } } } } } },
      },
      {
        name: "one > many > one",
        table: "comments",
        include: { post: { include: { comments: { limit: 2, include: { post: true } } } } },
      },
      {
        name: "one > one > many > many (four levels)",
        table: "comments",
        include: {
          post: {
            include: {
              author: { include: { posts: { limit: 2, include: { comments: { limit: 2 } } } } },
            },
          },
        },
      },
      {
        name: "many > many > many > one (four levels, selects)",
        table: "authors",
        include: {
          posts: {
            limit: 2,
            select: ["id", "title"],
            include: {
              comments: { limit: 2, select: ["id", "body"], include: { post: { select: ["id"] } } },
            },
          },
        },
      },
    ];

    for (const depth of DEPTHS) {
      run(`${depth.name}: every level is returned`, async () => {
        const want = expectedFind(flat as Flat, depth.table, 3, depth.include);
        const warm = scoped((await open().fresh()) as never);
        // A shallower neighbour first, so the cached plan is the one a bad key would reuse.
        const [first] = Object.keys(depth.include);
        await read(warm, "find", depth.table, {
          include: first === undefined ? {} : { [first]: depth.include[first] },
        });
        expect(await read(warm, "find", depth.table, { include: depth.include })).toEqual(want);
        const fresh = scoped((await open().fresh()) as never);
        expect(await read(fresh, "find", depth.table, { include: depth.include })).toEqual(want);
      });
    }

    run("a hidden column stays out of an include on a warm client", async () => {
      const warm = scoped((await open().fresh()) as never);
      const include = (author: IncludeSpec): Options => ({ include: { author } });
      await read(warm, "find", "posts", include({ select: ["id", "name"] }));
      const rows = (await read(warm, "find", "posts", include(true))) as { author: object }[];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(Object.keys(row.author)).not.toContain("secret");
      const refused = await okmError(
        async () => await read(warm, "find", "posts", include({ select: ["id", "secret"] })),
      );
      expect(refused.code).toBe("OKM1120");
      const again = (await read(warm, "find", "posts", include(true))) as { author: object }[];
      for (const row of again) expect(Object.keys(row.author)).not.toContain("secret");
    });
  });
}
