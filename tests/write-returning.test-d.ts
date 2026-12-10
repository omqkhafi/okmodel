/**
 * `update` and `delete` type `returning` the same way: `{ count }` without it, every row for
 * `true`, and the named fields for a list.
 */

import { expectTypeOf } from "expect-type";

import { t, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const notes = table("notes", {
  id: t.text().primaryKey(),
  title: t.text(),
  rank: t.text().guarded(),
});

const app = schema({ tables: [notes] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });

  const rows = db.notes.update(
    { where: { id: "a" }, set: { rank: "1" } },
    { allow: ["rank"], returning: true },
  );
  expectTypeOf(rows).resolves.toEqualTypeOf<
    readonly {
      readonly id: string;
      readonly title: string;
      readonly rank: string;
    }[]
  >();
  const counted = db.notes.update({ where: { id: "a" }, set: { rank: "1" } }, { allow: ["rank"] });
  expectTypeOf(counted).resolves.toEqualTypeOf<{ readonly count: number }>();

  const deleted = db.notes.delete({ where: { id: "a" } });
  expectTypeOf(deleted).resolves.toEqualTypeOf<{ readonly count: number }>();

  const deletedAll = db.notes.delete({ where: { id: "a" } }, { returning: true });
  expectTypeOf(deletedAll).resolves.toEqualTypeOf<
    readonly {
      readonly id: string;
      readonly title: string;
      readonly rank: string;
    }[]
  >();

  const deletedFields = db.notes.delete({ where: { id: "a" } }, { returning: ["id", "title"] });
  expectTypeOf(deletedFields).resolves.toEqualTypeOf<
    readonly { readonly id: string; readonly title: string }[]
  >();

  const counted2 = db.notes.delete({ where: { id: "a" } }).expect(1);
  expectTypeOf(counted2).resolves.toEqualTypeOf<{ readonly count: number }>();

  const countedFalse = db.notes.delete({ where: { id: "a" } }, { returning: false });
  expectTypeOf(countedFalse).resolves.toEqualTypeOf<{ readonly count: number }>();

  // @ts-expect-error expect is a chain method
  void db.notes.delete({ where: { id: "a" } }, { expect: 1 });
  // @ts-expect-error delete does not take allow
  void db.notes.delete({ where: { id: "a" } }, { allow: ["title"] });

  // @ts-expect-error a field that is not on the row
  void db.notes.delete({ where: { id: "a" } }, { returning: ["nope"] });
}

void shapes;
