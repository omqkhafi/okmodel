/**
 * `page()` breaks ties with the primary key in the direction of the last order key.
 *
 * Real Postgres. A `(createdAt desc, id desc)` index serves a descending page
 * only when the key descends too. Before, the key always ascended, so Postgres
 * read the index and sorted each equal-timestamp group again.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { integer, schema, table, timestamptz } from "../src/dialects/pg/index.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const events = table("events", {
  id: integer().primaryKey(),
  createdAt: timestamptz(),
  rank: integer(),
});
const app = schema({ casing: "snake", tables: [events] });
const gate = await loadPostgresGate();

/** Rows in 5 timestamp groups. Every row of a group has the same `created_at`. */
const ROWS = 60_000;
const GROUPS = 5;

async function seed(
  sql: { unsafe(text: string): PromiseLike<unknown> },
  name: string,
): Promise<void> {
  for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
  await sql.unsafe(
    `insert into ${name}.events (id, created_at, rank) select g, timestamptz '2026-01-01' + (g % ${String(GROUPS)}) * interval '1 hour', g % 3 from generate_series(1, ${String(ROWS)}) g`,
  );
}

function decode(cursor: string): unknown[] {
  const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

function encode(value: readonly unknown[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

postgresTest(
  gate,
  "a descending page orders by the key descending and reads (created_at desc, id desc) with no sort",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await seed(sql, name);
      await sql.unsafe(`create index on ${name}.events (created_at desc, id desc)`);
      await sql.unsafe(`analyze ${name}.events`);
      const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
      try {
        await db.connected;
        const first = await db.events.page({
          select: ["id", "createdAt"],
          orderBy: { createdAt: "desc" },
          limit: 50,
        });
        const shown = await db.events
          .page({
            select: ["id", "createdAt"],
            orderBy: { createdAt: "desc" },
            limit: 50,
            ...(first.next === null ? {} : { after: first.next }),
          })
          .sql();
        expect(shown.text).toContain(
          'order by t."created_at" desc nulls first, t."id" desc nulls first',
        );
        expect(shown.text).toContain('(t."created_at", t."id") < ($1, $2)');
        const rows = await sql.unsafe(`explain (format json) ${shown.text}`, shown.params as never);
        const plan = JSON.stringify(rows);
        expect(plan).not.toContain("Sort");
        expect(plan).toMatch(/Index (Only )?Scan/);
        expect(plan).toContain("Index Cond");
        // The same page with an ascending key reads the same rows and sorts them again.
        const oldShape = await sql.unsafe(
          `explain (format json) select id from ${name}.events t order by t.created_at desc nulls first, t.id asc nulls last limit 51`,
        );
        expect(JSON.stringify(oldShape)).toContain("Incremental Sort");
      } finally {
        await db.close();
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "paging over equal timestamps returns every row once, ascending and descending",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await seed(sql, name);
      const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
      try {
        await db.connected;
        for (const dir of ["asc", "desc"] as const) {
          const seen: number[] = [];
          let after: string | undefined;
          for (;;) {
            const page = await db.events.page({
              select: ["id"],
              orderBy: { createdAt: dir },
              limit: 997,
              ...(after === undefined ? {} : { after }),
            });
            seen.push(...page.items.map((row) => row.id));
            if (page.next === null) break;
            after = page.next;
          }
          const expected = await sql.unsafe(
            `select id from ${name}.events order by created_at ${dir}, id ${dir}`,
          );
          expect(seen, dir).toEqual(expected.map((row) => row.id as number));
          expect(new Set(seen).size, `${dir} once each`).toBe(ROWS);
        }
      } finally {
        await db.close();
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "the appended key follows the last order key, and a key the order names is not appended",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await seed(sql, name);
      const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
      try {
        await db.connected;
        const signatureOf = async (orderBy: object): Promise<string> => {
          const page = await db.events.page({
            select: ["id"],
            orderBy: orderBy as never,
            limit: 1,
          });
          return String(decode(page.next ?? "")[0]);
        };
        expect(await signatureOf({})).toBe("events:id.asc.last");
        expect(await signatureOf({ createdAt: "asc" })).toBe(
          "events:createdAt.asc.last,id.asc.last",
        );
        expect(await signatureOf({ createdAt: "desc" })).toBe(
          "events:createdAt.desc.first,id.desc.first",
        );
        expect(await signatureOf({ createdAt: { dir: "desc", nulls: "last" } })).toBe(
          "events:createdAt.desc.last,id.desc.last",
        );
        expect(await signatureOf({ id: "desc" })).toBe("events:id.desc.first");
        // A mixed order takes the direction of its last column.
        expect(await signatureOf({ rank: "asc", createdAt: "desc" })).toBe(
          "events:rank.asc.last,createdAt.desc.first,id.desc.first",
        );
        const seen: number[] = [];
        let after: string | undefined;
        for (;;) {
          const page = await db.events.page({
            select: ["id"],
            orderBy: { rank: "asc", createdAt: "desc" },
            limit: 4001,
            ...(after === undefined ? {} : { after }),
          });
          seen.push(...page.items.map((row) => row.id));
          if (page.next === null) break;
          after = page.next;
        }
        const expected = await sql.unsafe(
          `select id from ${name}.events order by rank asc, created_at desc, id desc`,
        );
        expect(seen).toEqual(expected.map((row) => row.id as number));
      } finally {
        await db.close();
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a 0.11 cursor for a descending page is refused and says to start again",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      await seed(sql, name);
      const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
      try {
        await db.connected;
        // What 0.11 returned: the key was appended ascending.
        const old = encode([
          "events:createdAt.desc.first,id.asc.last",
          "2026-01-01 00:00:00+00",
          "5",
        ]);
        const refused = await db.events
          .page({ orderBy: { createdAt: "desc" }, limit: 10, after: old })
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(OkmError);
        const error = refused as OkmError;
        expect(error.code).toBe("OKM1130");
        expect(error.message).toContain("first page");
        expect(error.message).toContain("createdAt.desc.first,id.asc.last");
        // An ascending 0.11 cursor still matches: the key ascended there too.
        const same = encode([
          "events:createdAt.asc.last,id.asc.last",
          "2026-01-01 00:00:00+00",
          "5",
        ]);
        const page = await db.events.page({
          orderBy: { createdAt: "asc" },
          limit: 2,
          after: same,
        });
        expect(page.items).toHaveLength(2);
      } finally {
        await db.close();
      }
    });
  },
  120_000,
);
