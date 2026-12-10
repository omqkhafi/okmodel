/**
 * Types for the one spelling of `statements`, `onDelete`, and `and` / `or`.
 */

import { expectTypeOf } from "expect-type";

import { and, type Expr } from "../src/dialects/pg/expr/index.js";
import { statements } from "../src/dialects/pg/fn/index.js";
import { gt, or, t } from "../src/dialects/pg/index.js";
import type { DeleteAction } from "../src/dialects/pg/column.js";

expectTypeOf(and([{ n: gt(1) }])).toEqualTypeOf<Expr<boolean, false, "immutable">>();
void or([{ n: gt(1) }, { n: gt(2) }]);

const body = statements((_args, _query) => []);
expectTypeOf(body).toBeFunction();

const plain: DeleteAction = "set null";
const listed: DeleteAction = { action: "set null", columns: ["authorId"] };
expectTypeOf(plain).toEqualTypeOf<"set null">();
expectTypeOf(listed.action).toEqualTypeOf<"set null" | "set default">();

t.integer().references("users", { onDelete: "set null" });
t.integer().references("users", { onDelete: { action: "set null", columns: ["authorId"] } });
