/**
 * QA round 3 minors, on a real database: a value PostgreSQL rejects is named
 * by field and reason, a Date on an ISO column says what to pass, and an
 * upsert list that repeats its conflict key is refused before it is sent.
 */

import { expect } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  okmError,
  withClient,
} from "../packages/harness/src/client-matrix.js";
import {
  driverTest,
  loadPostgresGate,
  postgresTest,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { OkmError } from "../src/contracts/error.js";
import {
  integer,
  manyThrough,
  schema,
  table,
  text,
  timestamptz,
  date,
} from "../src/dialects/pg/index.js";

const notes = table("notes", {
  id: integer().primaryKey(),
  title: text().nullable(),
  slug: text().unique().nullable(),
  d: date().nullable(),
  tz: timestamptz().nullable(),
});
const app = schema({ casing: "snake", tables: [notes] });

type Notes = {
  notes: {
    insert(row: object | object[], options?: object): Promise<unknown>;
    find(options: object): { all(label: string): Promise<unknown[]> };
  };
};

const gate = await loadPostgresGate();

for (const driver of DRIVERS) {
  const run = driverTest(gate, driver, driverRuns(driver));

  run(
    `${driver}: a date that does not exist names the table, the code, and the date fields`,
    async () => {
      await withClient(driver, app, async (db) => {
        const h = db as unknown as Notes;
        const error = await okmError(() => h.notes.insert({ id: 1, d: "2024-02-30" }));
        expect(error.kind).toBe("invalid");
        expect(error.message).toBe(
          "Invalid value on notes (22008: a date or time that does not exist, such as 2024-02-30. Check the date and time fields d, tz)",
        );
        const read = await okmError(() =>
          h.notes.find({ where: { d: "2024-02-30" }, limit: 1 }).all("t"),
        );
        expect(read.message).toContain("22008");
        expect(read.message).toContain("notes");
      });
    },
  );

  run(`${driver}: a NUL byte in text names the table, the code, and the text fields`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Notes;
      const error = await okmError(() => h.notes.insert({ id: 1, title: "a\u0000b" }));
      expect(error.kind).toBe("invalid");
      expect(error.message).toBe(
        "Invalid value on notes (22021: text holds a NUL byte or bytes that are not UTF-8, which PostgreSQL cannot store. Check the text fields title, slug)",
      );
    });
  });

  run(`${driver}: a Date on an ISO timestamptz column says what to pass`, async () => {
    await withClient(driver, app, async (db) => {
      const h = db as unknown as Notes;
      const error = await okmError(() => h.notes.insert({ id: 1, tz: new Date(0) }));
      expect(error.code).toBe("OKM1121");
      expect(error.message).toBe("Field tz takes ISO-8601 text, not a Date.");
      expect(error.fix.summary).toBe(
        'Pass date.toISOString(), or declare the column timestamptz({ mode: "date" }).',
      );
    });
  });

  run(
    `${driver}: an upsert list that repeats its conflict key is refused with the key and the rows`,
    async () => {
      await withClient(driver, app, async (db) => {
        const h = db as unknown as Notes;
        const error = await okmError(() =>
          h.notes.insert(
            [
              { id: 1, slug: "x" },
              { id: 2, slug: "y" },
              { id: 3, slug: "x" },
            ],
            { onConflict: { on: "slug", update: ["title"] } },
          ),
        );
        expect(error.code).toBe("OKM1120");
        expect(error.kind).toBe("invalid");
        expect(error.message).toBe(
          "onConflict on notes (slug) sees the same key in rows 0 and 2 of this list, and one statement cannot change a row twice.",
        );
        expect(await h.notes.find({ limit: 10 }).all("t")).toEqual([]);
        // A key PostgreSQL treats as distinct is not a repeat, and ignore keeps its meaning.
        await h.notes.insert([{ id: 4 }, { id: 5 }], {
          onConflict: { on: "slug", update: ["title"] },
        });
        await h.notes.insert(
          [
            { id: 6, slug: "z" },
            { id: 7, slug: "z" },
          ],
          { onConflict: "ignore" },
        );
        expect((await h.notes.find({ limit: 10 }).all("t")).length).toBe(3);
      });
    },
  );
}

const through = table("noteTags", {
  id: integer().primaryKey(),
  noteId: integer().references("notes"),
  tagId: integer().references("tags"),
});

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected OKM1020");
}

import { test } from "bun:test";

test("manyThrough with positional arguments or no options is OKM1020, not a TypeError", () => {
  const build = (relation: unknown) => () =>
    schema({
      tables: [
        notes,
        through,
        table(
          "tags",
          { id: integer().primaryKey() },
          {
            relations: { notes: relation as never },
          },
        ),
      ],
    });
  const message =
    'manyThrough() takes a table and { through: "<join table>" }, for example manyThrough("notes", { through: "noteTags" }).';
  const missing = refusal(() => manyThrough("notes", undefined as never));
  expect(missing.code).toBe("OKM1020");
  expect(missing.message).toBe(message);
  const positional = refusal(() => manyThrough("notes", "noteTags" as never));
  expect(positional.code).toBe("OKM1020");
  expect(positional.message).toBe(message);
  expect(build(manyThrough("notes", { through: "noteTags" }))).not.toThrow();
});

for (const [name, load] of [
  ["postgres.js", () => import("../src/runtime/pg/postgresjs.js")],
  ["pg", () => import("../src/runtime/pg/pg.js")],
] as const) {
  postgresTest(
    gate,
    `${name}: a call after close() says the client is closed and what to do, stays unavailable, and is not retryable`,
    async () => {
      const { renderCatalog } = await import("../src/dialects/pg/ddl.js");
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      try {
        for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
        const { connect } = await load();
        const db = connect(database.url, { schema: app }) as unknown as Notes & {
          connected: Promise<unknown>;
          close(): Promise<void>;
        };
        await db.connected;
        await db.close();
        for (const call of [
          () => db.notes.insert({ id: 1 }),
          () => db.notes.find({ limit: 1 }).all("t"),
        ]) {
          const error = await okmError(call);
          expect(error.code).toBe("OKM1805");
          expect(error.kind).toBe("unavailable");
          expect(error.retryable).toBe(false);
          expect(error.message).toBe(
            "The client is closed. close() already ran, so this call was not sent.",
          );
          expect(error.fix.summary).toBe(
            "Open a new client with connect(), or move close() after the last call.",
          );
        }
      } finally {
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
