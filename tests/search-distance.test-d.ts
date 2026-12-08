/**
 * Object select, distance, and headline keep their result types.
 *
 * `page` refuses a score in `orderBy`, the same way it refuses `relevance`.
 */

import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { headline, id, matches, schema, table, text, tsvector } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const trgm = pgTrgm();
const products = table("products", {
  id: id(),
  name: text(),
});
const articles = table("articles", {
  id: id(),
  title: text(),
  body: text(),
  document: tsvector(),
});
const app = schema({ tables: [products, articles], extensions: [trgm] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  const hits = await db.products.find({
    where: { name: trgm.similar("keybord") },
    orderBy: { name: trgm.distance("keybord") },
    select: { name: true, score: trgm.similarity("keybord") },
    limit: 5,
  });
  hits satisfies readonly { readonly name: string; readonly score: number | null }[];

  const rows = await db.articles.find({
    where: { document: matches("fast orm") },
    select: { title: true, snippet: headline("body", matches("fast orm")) },
    limit: 5,
  });
  rows satisfies readonly { readonly title: string; readonly snippet: string | null }[];

  await db.products.find({
    // @ts-expect-error missing is not a column
    select: { missing: true },
    limit: 1,
  });
  // @ts-expect-error page refuses distance; the cursor cannot encode a score
  await db.products.page({ orderBy: { name: trgm.distance("keybord") }, limit: 1 });
  // @ts-expect-error page refuses similarity; the cursor cannot encode a score
  await db.products.page({ orderBy: { name: trgm.similarity("keybord") }, limit: 1 });
}

void shapes;
