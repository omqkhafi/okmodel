/**
 * Types for one spelling: `onConflict: "ignore"` is `Row | null`, and each read
 * method only offers the handles that do something.
 */

import { expectTypeOf } from "expect-type";

import { many, one, schema, table, t } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const orgs = table(
  "orgs",
  { id: t.text().primaryKey() },
  { relations: { notes: many("notes", "orgId") } },
);

const notes = table(
  "notes",
  {
    id: t.text().primaryKey(),
    title: t.text(),
    orgId: t.text().references("orgs").nullable(),
  },
  { relations: { org: one("orgs", "orgId") } },
);

const app = schema({ tables: [orgs, notes] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  const plain = db.notes.insert({ id: "a", title: "t" });
  const ignored = db.notes.insert({ id: "a", title: "t" }, { onConflict: "ignore" });
  expectTypeOf(ignored).resolves.toEqualTypeOf<Awaited<typeof plain> | null>();

  const found = db.notes.find({ limit: 1 });
  void found.all("report");
  void found.stream();
  const single = db.notes.one();
  void single.required();

  // @ts-expect-error count returns the number; required is for one()
  void db.notes.count().required;
  // @ts-expect-error exists returns the boolean; all is for find()
  void db.notes.exists().all;
  // @ts-expect-error one() does not stream
  void db.notes.one().stream;
  // @ts-expect-error find() does not take required
  void db.notes.find({ limit: 1 }).required;

  // @ts-expect-error expect is .expect(n) on the handle
  void db.notes.update({ where: { id: "a" }, set: { title: "u" } }, { expect: 1 });
  // @ts-expect-error delete does not take allow
  void db.notes.delete({ where: { id: "a" } }, { allow: ["title"] });
  // @ts-expect-error delete does not take validate
  void db.notes.delete({ where: { id: "a" } }, { validate: true });

  void db.orgs.sync("a", "notes", ["n"]);
  // @ts-expect-error sync names a to-many relation, not an arbitrary string
  void db.orgs.sync("a", "missing", ["n"]);
}

void shapes;
