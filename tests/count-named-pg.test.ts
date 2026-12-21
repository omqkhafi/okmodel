/**
 * `countOnly` names a raw fragment and returns the row count.
 *
 * On Bun.sql a proven hint is one Parse for many calls, and the same fragment
 * with a class stays unnamed. A `returning 1` column is int4. The adapter
 * counts rows and does not decode that cell. postgres.js and node-postgres
 * already name parameterised statements; the value they return has `length`
 * and no cell. A lost write is OKM1402 and is not run again.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  countOnly,
  fragment,
  ident,
  raw,
  schema,
  t,
  table,
  trusted,
} from "../src/dialects/pg/index.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { named } from "../src/runtime/pg/named.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { openNamed, type NamedBench } from "../packages/harness/src/bun-named.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { startCutProxy } from "../packages/harness/src/proxy.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

const ID = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const FENCE = "9007199254740993";
const PAYLOAD = '{"ticket":1}';

const runs = table("runs", {
  id: t.uuid().primaryKey(),
  owner: t.uuid().nullable(),
  fence: t.bigint(),
  note: t.text().nullable(),
  payload: t.jsonb().nullable(),
});
const app = schema({ casing: "snake", tables: [runs] });

class Claim {
  n = 0;
}

type Handle = object;
type CountDb = {
  readonly connected: Promise<unknown>;
  readonly runs: Handle;
  close(): Promise<void>;
  tx<R>(run: (tx: CountDb) => Promise<R>): Promise<R>;
  statements(): Promise<{
    readonly routed: { readonly named: number; readonly unnamed: number };
    readonly unnamedBecause: Readonly<Record<string, number>>;
  }>;
  for(scope: { readonly tenantId: string }): CountDb;
};

const tableOf = (db: { readonly runs: Handle }): Handle => db.runs;

async function failure(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the call to fail");
}

function claim(
  handle: Handle,
  owner: string,
  id: string,
  fence: string,
  note: string,
  payload: string,
) {
  return raw(
    handle,
    countOnly(["uuid", "bigint", "text", "jsonb", "uuid"]),
    "write",
    fragment`update runs set owner = ${owner}::uuid, fence = ${fence}::bigint, note = ${note}::text, payload = ${payload}::jsonb where id = ${id}::uuid returning 1 as n`,
  );
}

async function insertRun(db: object, row: { readonly id: string; readonly fence?: string }) {
  await (
    db as {
      runs: { insert(value: { readonly id: string; readonly fence?: string }): Promise<unknown> };
    }
  ).runs.insert(row);
}

async function stored(b: NamedBench<typeof app>, id: string) {
  const rows = (await b.admin.unsafe(
    `select owner::text as owner, fence::text as fence, note, payload::text as payload, jsonb_typeof(payload) as kind from ${b.schemaName}.runs where id = '${id}'`,
  )) as { owner: string; fence: string; note: string; payload: string; kind: string }[];
  return rows[0];
}

postgresTest(
  gate,
  "bun.sql: a count write is parsed once, and the same fragment as a class stays unnamed",
  async () => {
    const relay = await startWireCounter(primaryUrl());
    const b = await openNamed(app, { url: relay.url, max: 1 });
    try {
      await insertRun(b.db, { id: ID, fence: "1" });
      relay.reset();
      const before = (await b.db.statements()).routed.named;
      for (let index = 0; index < 4; index += 1) {
        const rows = await claim(tableOf(b.db), OWNER, ID, FENCE, "lease", PAYLOAD);
        expect(rows).toEqual({ length: 1 });
        expect(Object.keys(rows)).toEqual(["length"]);
      }
      const namedParses = relay.parses().filter((parse) => parse.text.includes("::text::jsonb"));
      expect(namedParses, "one Parse for four calls").toHaveLength(1);
      expect((await b.db.statements()).routed.named - before).toBe(4);
      const row = await stored(b, ID);
      expect(row?.owner).toBe(OWNER);
      expect(row?.fence).toBe(FENCE);
      expect(row?.note).toBe("lease");
      expect(row?.kind).toBe("object");
      expect(JSON.parse(row?.payload ?? "null")).toEqual({ ticket: 1 });

      relay.reset();
      const namedAfter = (await b.db.statements()).routed.named;
      for (let index = 0; index < 3; index += 1) {
        const rows = await raw(
          tableOf(b.db),
          countOnly(["jsonb", "uuid"]),
          "write",
          fragment`update runs set payload = ${PAYLOAD} where id = ${ID}::uuid returning 1 as n`,
        );
        expect(rows.length).toBe(1);
      }
      const rewritten = relay.parses().filter((parse) => parse.text.includes("::text::jsonb"));
      expect(rewritten, "a jsonb parameter with no cast is rewritten once").toHaveLength(1);
      expect((await b.db.statements()).routed.named - namedAfter).toBe(3);
      const again = await stored(b, ID);
      expect(again?.kind).toBe("object");
      expect(JSON.parse(again?.payload ?? "null")).toEqual({ ticket: 1 });

      relay.reset();
      const classNamed = (await b.db.statements()).routed.named;
      for (let index = 0; index < 3; index += 1) {
        const rows = await raw(
          tableOf(b.db),
          Claim,
          "write",
          fragment`update runs set note = ${"class"}::text where id = ${ID}::uuid returning 1 as n`,
        );
        expect(rows.map((item) => item.n)).toEqual([1]);
      }
      expect((await b.db.statements()).routed.named).toBe(classNamed);
      const classWire = relay
        .statements()
        .filter((text) => text.includes("::text") && !text.includes("::text::jsonb"));
      expect(classWire.length, "each class call is on the wire").toBeGreaterThanOrEqual(3);
    } finally {
      await b.close();
      await relay.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a bad countOnly list is OKM1120 before a statement is sent",
  async () => {
    const relay = await startWireCounter(primaryUrl());
    const b = await openNamed(app, { url: relay.url, max: 1 });
    try {
      await insertRun(b.db, { id: ID, fence: "1" });
      relay.reset();
      const forged = countOnly as (types: readonly string[]) => ReturnType<typeof countOnly>;
      const unknown = await failure(() =>
        raw(
          tableOf(b.db),
          forged(["citext", "uuid"]),
          "write",
          fragment`update runs set note = ${"x"} where id = ${ID}::uuid returning 1 as n`,
        ),
      );
      expect(unknown.code).toBe("OKM1120");
      expect(unknown.message).toContain("citext");
      expect(unknown.message).toContain("uuid");
      expect(unknown.fix.summary).toContain("uuid");

      const length = await failure(() =>
        raw(
          tableOf(b.db),
          countOnly(["uuid"]),
          "write",
          fragment`update runs set note = ${"x"}::text where id = ${ID}::uuid returning 1 as n`,
        ),
      );
      expect(length.code).toBe("OKM1120");
      expect(length.message).toContain("2");
      expect(length.fix.summary).toContain("uuid");

      const cast = await failure(() =>
        raw(
          tableOf(b.db),
          countOnly(["uuid", "text"]),
          "write",
          fragment`update runs set note = ${"x"}::text where id = ${ID}::integer returning 1 as n`,
        ),
      );
      expect(cast.code).toBe("OKM1120");
      expect(cast.message).toContain("integer");
      expect(cast.fix.summary).toContain("uuid");

      const spelling = await failure(() =>
        raw(
          tableOf(b.db),
          countOnly(["integer", "uuid"]),
          "write",
          fragment`update runs set fence = ${"1"}::int4 where id = ${ID}::uuid returning 1 as n`,
        ),
      );
      expect(spelling.code).toBe("OKM1120");
      expect(spelling.message).toContain("int4");

      const both = await failure(() =>
        (
          raw as (
            handle: Handle,
            left: unknown,
            right: unknown,
            source: unknown,
          ) => Promise<unknown>
        )(tableOf(b.db), countOnly(["uuid"]), Claim, fragment`select 1`),
      );
      expect(both.code).toBe("OKM1120");
      expect(both.message).toContain("countOnly");
      expect(both.fix.summary).toContain("not both");
      expect(relay.parses(), "nothing was sent").toHaveLength(0);
    } finally {
      await b.close();
      await relay.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "inside tx() a count write stays unnamed and still changes the row",
  async () => {
    const b = await openNamed(app, { max: 1 });
    try {
      const db = b.db as unknown as CountDb;
      await insertRun(db, { id: ID, fence: "1" });
      await db.tx(async (tx) => {
        const before = await db.statements();
        const rows = await raw(
          tx.runs,
          countOnly(["text", "uuid"]),
          "write",
          fragment`update runs set note = ${"inside"}::text where id = ${ID}::uuid returning 1 as n`,
        );
        const after = await db.statements();
        expect(rows).toEqual({ length: 1 });
        expect(after.routed.named).toBe(before.routed.named);
      });
      expect((await stored(b, ID))?.note).toBe("inside");
    } finally {
      await b.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "a count read returns the row count, including a result whose columns are not n",
  async () => {
    const b = await openNamed(app, { max: 1 });
    try {
      await insertRun(b.db, { id: ID, fence: "1" });
      const one = await raw(
        tableOf(b.db),
        countOnly(["uuid"]),
        "read",
        fragment`select 1 as n from runs where id = ${ID}::uuid`,
      );
      expect(one).toEqual({ length: 1 });
      const none = await raw(
        tableOf(b.db),
        countOnly(["uuid"]),
        "read",
        fragment`select 1 as n from runs where id = ${"33333333-3333-4333-8333-333333333333"}::uuid`,
      );
      expect(none.length).toBe(0);
      const wide = await raw(
        tableOf(b.db),
        countOnly(["text", "uuid"]),
        "write",
        fragment`update runs set note = ${"wide"}::text where id = ${ID}::uuid returning id, note`,
      );
      expect(wide).toEqual({ length: 1 });
      expect((await stored(b, ID))?.note).toBe("wide");
      const before = await b.db.statements();
      const bare = await raw(
        tableOf(b.db),
        countOnly([]),
        "read",
        fragment`select 1 as n from runs`,
      );
      const after = await b.db.statements();
      expect(bare.length).toBe(1);
      expect(after.routed.named).toBe(before.routed.named);
      expect(after.unnamedBecause["no-parameters"]).toBe(
        (before.unnamedBecause["no-parameters"] ?? 0) + 1,
      );
    } finally {
      await b.close();
    }
  },
  30_000,
);

const tenantApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [table("runs", { id: t.text().primaryKey(), note: t.text().nullable() })],
});

postgresTest(
  gate,
  "a tenant read whose predicate adds a parameter stays unnamed for shape",
  async () => {
    const b = await openNamed(tenantApp, { max: 1 });
    try {
      const db = b.db as unknown as CountDb;
      await insertRun(db.for({ tenantId: "acme" }), { id: "a" });
      const before = await db.statements();
      const rows = await raw(
        trusted(db.for({ tenantId: "acme" }), "the fragment reads only its own table").runs,
        countOnly(["text"]),
        "read",
        fragment`select ${ident("id")} from runs where ${ident("id")} = ${"a"}`,
      );
      const after = await db.statements();
      expect(rows.length).toBe(1);
      expect(after.routed.named).toBe(before.routed.named);
      expect(after.unnamedBecause.shape).toBe((before.unnamedBecause.shape ?? 0) + 1);
    } finally {
      await b.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "a named count write whose socket is lost is OKM1402 and is not run again",
  async () => {
    const proxy = await startCutProxy(primaryUrl());
    const b = await openNamed(app, { url: proxy.url, max: 1 });
    try {
      const lostId = "44444444-4444-4444-8444-444444444444";
      proxy.cutNext("insert into", "INSERT 0");
      const lost = await failure(() =>
        raw(
          tableOf(b.db),
          countOnly(["uuid", "bigint"]),
          "write",
          fragment`insert into runs (id, fence) values (${lostId}::uuid, ${"7"}::bigint) returning 1 as n`,
        ),
      );
      const rows = (await b.admin.unsafe(
        `select count(*)::int as n from ${b.schemaName}.runs where id = '${lostId}'`,
      )) as { n: number }[];
      expect(rows[0]?.n, "the insert ran once").toBe(1);
      expect(lost.code).toBe("OKM1402");
      expect(lost.kind).toBe("outcome_unknown");
      expect(lost.retryable).toBe(false);
      expect(lost.fix.summary).toContain("idempotency key");
    } finally {
      await b.close().catch(() => undefined);
      await proxy.close();
    }
  },
  60_000,
);

type Driver = {
  readonly name: string;
  readonly open: (url: string, searchPath: string) => CountDb;
};

const drivers: readonly Driver[] = [
  {
    name: "postgres.js",
    open: (url, searchPath) =>
      connectPostgresjs(url, {
        schema: app,
        searchPath,
        max: 1,
        prepared: named(),
      }) as unknown as CountDb,
  },
  {
    name: "node-postgres",
    open: (url, searchPath) =>
      connectPg(url, {
        schema: app,
        searchPath,
        max: 1,
        prepared: named(),
      }) as unknown as CountDb,
  },
];

for (const driver of drivers) {
  postgresTest(
    gate,
    `${driver.name}: countOnly returns the row count and stores jsonb once`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const db = driver.open(primaryUrl(), name);
        try {
          await db.connected;
          await insertRun(db, { id: ID, fence: "1" });
          const rows = await claim(db.runs, OWNER, ID, FENCE, "lease", PAYLOAD);
          expect(rows).toEqual({ length: 1 });
          expect(Object.keys(rows)).toEqual(["length"]);
          const found = (await sql.unsafe(
            `select owner::text as owner, fence::text as fence, note, payload::text as payload, jsonb_typeof(payload) as kind from ${name}.runs where id = '${ID}'`,
          )) as { owner: string; fence: string; note: string; payload: string; kind: string }[];
          expect(found[0]?.owner).toBe(OWNER);
          expect(found[0]?.fence).toBe(FENCE);
          expect(found[0]?.note).toBe("lease");
          expect(found[0]?.kind).toBe("object");
          expect(JSON.parse(found[0]?.payload ?? "null")).toEqual({ ticket: 1 });
        } finally {
          await db.close().catch(() => undefined);
        }
      });
    },
    30_000,
  );
}
