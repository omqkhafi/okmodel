/** One schema with a table that sets each table and column option the catalog tests read. */

import { Deferrable } from "../src/dialects/pg/column.js";
import { composite } from "../src/dialects/pg/composite.js";
import { index, schema, sql, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { sequence } from "../src/dialects/pg/seq/index.js";

export function everyOption() {
  return schema({
    tables: [
      table(
        "rooms",
        {
          id: t.integer().primaryKey(),
          code: t.text(),
        },
        { comment: "rooms", unique: { codeKey: ["id", "code"] } },
      ),
      table(
        "bookings",
        {
          id: t.integer().primaryKey(),
          roomId: t.integer().references("rooms", { onDelete: "cascade" }),
          code: t.text(),
          during: t.tstzrange(),
          active: t.boolean().default(true),
          total: t.integer().generated((columns) => sql`${columns.roomId!} + 1`),
          home: composite("stay_address", { street: t.text().comment("road") }),
          number: sequence({ start: 10 }).column(),
        },
        {
          comment: "bookings",
          indexes: (columns) => [
            index(columns.roomId).with({ fillfactor: 70 }).comment("room lookup"),
          ],
          checks: { activeRoom: (columns) => sql`${columns.active!} = true` },
          foreignKeys: () => ({
            room: {
              columns: ["roomId", "code"],
              references: { table: "rooms", columns: ["id", "code"] },
              deferrable: Deferrable.initiallyDeferred,
              comment: "room link",
            },
          }),
          exclusions: (columns) => ({
            noDouble: {
              on: [
                [columns.roomId, "eq"],
                [columns.during, "overlaps"],
              ],
              where: { active: true },
              deferrable: Deferrable.initiallyImmediate,
            },
          }),
          policies: () => ({ own: { using: true } }),
        },
      ),
    ],
  });
}
