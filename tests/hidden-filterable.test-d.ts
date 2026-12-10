/**
 * `hidden({ filterable: true })` is a `where` and `orderBy` key.
 *
 * A plain `.hidden()` column stays off that set, including `relevance()`.
 */

import { Wait } from "../src/runtime/pg/lock.js";
import { id, matches, relevance, schema, table, tsvector } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const pages = table("pages", {
  id: id(),
  body: tsvector().hidden({ filterable: true }).nullable(),
  secret: tsvector().hidden(),
});

const app = schema({ tables: [pages] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  await db.pages.find({
    where: { body: matches("deploy") },
    orderBy: { body: relevance("deploy"), id: "asc" },
    search: { for: "deploy", in: "body" },
    limit: 1,
  });
  await db.pages.find({
    orderBy: {
      // @ts-expect-error a plain hidden column is not an orderBy key
      secret: relevance("deploy"),
    },
    limit: 1,
  });
  // A hidden column, filterable or not, is a `select` key. The default row still leaves it out.
  await db.pages.find({ select: ["id", "body", "secret"], limit: 1 });
  await db.pages.find({
    select: [
      "id",
      // @ts-expect-error a name that is no column is still refused
      "missing",
    ],
    limit: 1,
  });
  await db.pages.find({
    search: {
      for: "deploy",
      // @ts-expect-error a plain hidden column is not a search column
      in: "secret",
    },
    limit: 1,
  });
  await db.pages.one({
    where: { body: matches("deploy") },
    orderBy: { body: relevance("deploy") },
  });
  await db.pages.update({ where: { body: matches("deploy") }, set: { body: null } });
  await db.pages.delete({ where: { body: matches("deploy") } });
  await db.pages.update({ where: { id: "a" }, set: { body: null }, wait: Wait.skip });
  // @ts-expect-error a plain hidden column is not a where key
  await db.pages.update({ where: { secret: matches("deploy") }, set: { body: null } });
}

void shapes;
