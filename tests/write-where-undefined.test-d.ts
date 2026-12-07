/**
 * A write `where` does not take `undefined`; a read still does (OKM1129).
 */

import { eq, integer, or, schema, table, text, uuid } from "../src/dialects/pg/index.js";
import type { Connected } from "../src/runtime/types.js";

const orders = table("orders", {
  id: uuid().primaryKey(),
  customer: text(),
  total: integer().nullable(),
});

const app = schema({ tables: [orders] });
declare const db: Connected<typeof app>;
declare const maybe: string | undefined;

// A value, an operator, and a key left out are accepted.
void db.orders.update({ where: { customer: "Ali" }, set: { total: 1 } });
void db.orders.update({ where: { customer: eq("Ali") }, set: { total: 1 } });
void db.orders.delete({ where: { total: null } });

// @ts-expect-error a write key cannot be undefined: pass a value or leave the key out
void db.orders.update({ where: { customer: maybe }, set: { total: 1 } });
// @ts-expect-error the same holds for delete
void db.orders.delete({ where: { id: maybe } });
// @ts-expect-error and for each branch of or()
void db.orders.delete({ where: or([{ customer: maybe }]) });

// A read keeps "undefined adds no predicate".
void db.orders.find({ where: { customer: maybe }, limit: 1 });
void db.orders.count({ where: { customer: maybe } });
