/**
 * A generated column built from a column handle, one per helper that began to take one, computed
 * by PGlite. `rangeAgg` is an aggregate, which no generated column holds, so its print is run.
 */

import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";

import {
  and,
  atTimeZone,
  caseWhen,
  cast,
  coalesce,
  extract,
  field,
  includes,
  jsonText,
  nullif,
  or,
  rangeAgg,
  setweight,
} from "../src/dialects/pg/expr/index.js";
import { open } from "../src/adapters/pg/pglite.js";
import { nodeOf, printerOf } from "../src/dialects/pg/expr/brand.js";
import { columnHandle } from "../src/dialects/pg/handles.js";
import { composite } from "../src/dialects/pg/composite.js";
import { eq, schema, table, t } from "../src/dialects/pg/index.js";
import { testing } from "../src/tooling/testing/index.js";

const address = composite("address", { city: t.text() });

const things = table("things", {
  id: t.identity(),
  home: address,
  active: t.boolean(),
  archived: t.boolean(),
  title: t.text(),
  nick: t.text().nullable(),
  qty: t.integer(),
  meta: t.jsonb<{ sku: string }>(),
  tags: t.text().array(),
  seen: t.timestamptz(),
  local: t.timestamp(),

  city: t.text().generated((c) => field<string>(c.home!, "city")),
  live: t.boolean().generated((c) => and([c.active!, { archived: eq(false) }])),
  either: t.boolean().generated((c) => or([c.active!, c.archived!])),
  doc: t.tsvector(),
  weighted: t.tsvector().generated((c) => setweight(c.doc!, "A")),
  shown: t.text().generated((c) => coalesce(c.nick!, c.title!)),
  other: t
    .text()
    .nullable()
    .generated((c) => nullif(c.title!, "Ada")),
  label: t.text().generated((c) => caseWhen([[{ qty: eq(3) }, c.title!]], c.nick!)),
  text: t.text().generated((c) => cast(c.qty!, "text")),
  sku: t
    .text()
    .nullable()
    .generated((c) => jsonText(c.meta!, "sku")),
  year: t.integer().generated((c) => extract("year", c.local!)),
  utc: t.timestamp().generated((c) => atTimeZone(c.seen!, "UTC")),
  tagged: t.boolean().generated((c) => includes(c.tags!, "new")),
});

const app = schema({ tables: [things] });

test("a generated column of a handle reads its value on PGlite", async () => {
  const database = await testing(await open(), { schema: app });
  const { id } = await database.db.things.insert({
    home: { city: "Rome" },
    active: true,
    archived: false,
    title: "Ada",
    nick: null,
    qty: 3,
    doc: "'ada':1",
    meta: { sku: "a-1" },
    tags: ["new"],
    seen: "2026-03-04T23:30:00Z",
    local: "2025-12-31 23:00:00",
  });
  const row = await database.db.things.one({
    where: { id },
    select: [
      "city",
      "live",
      "either",
      "weighted",
      "shown",
      "other",
      "label",
      "text",
      "sku",
      "year",
      "utc",
      "tagged",
    ],
  });
  expect(row).toMatchObject({
    city: "Rome",
    live: true,
    either: true,
    weighted: "'ada':1A",
    shown: "Ada",
    other: null,
    label: "Ada",
    text: "3",
    sku: "a-1",
    year: 2025,
    tagged: true,
  });
  expect(String(row?.utc)).toContain("23:30");

  const folded = rangeAgg(columnHandle("during"));
  const print = printerOf(folded)!(
    nodeOf(folded),
    (name) => `"${name}"`,
    () => "",
  );
  await using pglite = new PGlite();
  const { rows } = await pglite.query(
    `select ${print}::text as taken from (values (int4range(1, 3)), (int4range(3, 5))) v(during)`,
  );
  expect(rows).toEqual([{ taken: "{[1,5)}" }]);
  await database.close();
});
