/**
 * Two apps in one process, written to at the same moment, on real Postgres.
 *
 * A feature a table declares or a client option an app imports belongs to that app. The other
 * app in the process, built from the same package and the same modules, neither gains the
 * feature nor loses what it had.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { readTopology, type RouteEvent } from "../src/runtime/topology.js";
import { v } from "../src/runtime/validate/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres, withPostgresSchema } from "../packages/harness/src/postgres.js";
import { readInsertLsn, waitForReplayLsn } from "../packages/harness/src/replication.js";
import { primaryUrl, replicaUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const checked = schema({
  tables: [
    table("notes", {
      id: t.integer().primaryKey(),
      title: t.text().validate([v.min(3, "title_short")]),
    }),
  ],
});
const unchecked = schema({
  tables: [table("notes", { id: t.integer().primaryKey(), title: t.text() })],
});

postgresTest(
  gate,
  "two apps in one process: one with validation rules and okmodel/validate, one without, written at once",
  async () => {
    await withPostgresSchema(async (leftSql, leftSchema) => {
      await withPostgresSchema(async (rightSql, rightSchema) => {
        for (const statement of renderCatalog(checked.catalog, leftSchema)) {
          await leftSql.unsafe(statement);
        }
        for (const statement of renderCatalog(unchecked.catalog, rightSchema)) {
          await rightSql.unsafe(statement);
        }
        const left = connect(primaryUrl(), { schema: checked, searchPath: leftSchema, max: 2 });
        const right = connect(primaryUrl(), { schema: unchecked, searchPath: rightSchema, max: 2 });
        try {
          await Promise.all([left.connected, right.connected]);
          const outcomes = await Promise.allSettled([
            left.notes.insert({ id: 1, title: "no" }),
            right.notes.insert({ id: 1, title: "no" }),
            left.notes.insert({ id: 2, title: "long enough" }),
            right.notes.insert({ id: 2, title: "long enough" }),
            left.notes.insert({ id: 3, title: "x" }),
            right.notes.insert({ id: 3, title: "x" }),
          ]);
          const [leftShort, rightShort, leftOk, rightOk, leftShortToo, rightShortToo] = outcomes;
          expect(leftShort?.status).toBe("rejected");
          expect(leftShortToo?.status).toBe("rejected");
          for (const refused of [leftShort, leftShortToo]) {
            const reason = (refused as PromiseRejectedResult).reason as OkmError;
            expect(reason.code).toBe("OKM1200");
          }
          expect([rightShort, rightOk, rightShortToo, leftOk].map((o) => o?.status)).toEqual([
            "fulfilled",
            "fulfilled",
            "fulfilled",
            "fulfilled",
          ]);
          // The app that validates wrote the one row that passed; the other wrote all three.
          expect(
            (await leftSql.unsafe("select id from notes order by id")).map((r) => r.id),
          ).toEqual([2]);
          expect(
            (await rightSql.unsafe("select id from notes order by id")).map((r) => r.id),
          ).toEqual([1, 2, 3]);
        } finally {
          await left.close();
          await right.close();
        }
      });
    });
  },
  60_000,
);

postgresTest(
  gate,
  "two apps in one process: a topology client and a plain client, written and read at once",
  async () => {
    const admin = openPostgres();
    const plain = schema({
      tables: [table("tw_notes", { id: t.integer().primaryKey(), title: t.text() })],
    });
    await admin.unsafe(
      "create table if not exists tw_notes (id integer primary key, title text not null)",
    );
    await admin.unsafe("truncate tw_notes");
    const events: RouteEvent[] = [];
    const split = await connect(
      topology({
        primary: primaryUrl(),
        replicas: [
          { url: replicaUrl("a"), name: "east" },
          { url: replicaUrl("b"), name: "west" },
        ],
      }),
      { schema: plain, onRoute: (event) => events.push(event) },
    );
    const single = connect(primaryUrl(), { schema: plain });
    try {
      await Promise.all([split.connected, single.connected]);
      expect(
        readTopology(split)
          ?.endpoints.map((endpoint) => endpoint.name)
          .sort(),
      ).toEqual(["east", "primary", "west"]);
      expect(readTopology(single)).toBeUndefined();
      await Promise.all(
        [1, 2, 3, 4].map((id) =>
          (id % 2 === 0 ? split : single).tw_notes.insert({ id, title: `n${String(id)}` }),
        ),
      );
      await waitForReplayLsn("a", await readInsertLsn(admin));
      await waitForReplayLsn("b", await readInsertLsn(admin));
      events.length = 0;
      const [seenBySplit, seenBySingle] = await Promise.all([
        split.tw_notes.find({ orderBy: { id: "asc" }, limit: 10 }),
        single.tw_notes.find({ orderBy: { id: "asc" }, limit: 10 }),
      ]);
      expect(seenBySplit.map((row) => row.id)).toEqual([1, 2, 3, 4]);
      expect(seenBySingle.map((row) => row.id)).toEqual([1, 2, 3, 4]);
      // Only the topology client routes: its read went to a replica, and the plain client's did not
      // leave a trace in the topology client's events or turn it into a topology client.
      expect(events.filter((event) => event.op === "read").map((event) => event.endpoint)).toEqual([
        expect.stringMatching(/^(east|west)$/) as unknown as string,
      ]);
      expect(readTopology(single)).toBeUndefined();
    } finally {
      await split.close();
      await single.close();
      await admin.unsafe("drop table if exists tw_notes").catch(() => undefined);
      await admin.end({ timeout: 5 });
    }
  },
  60_000,
);
