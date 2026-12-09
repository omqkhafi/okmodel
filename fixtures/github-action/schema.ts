import { schema, table, t } from "../../src/dialects/pg/index.ts";

export const app = schema({
  tables: [table("notes", { id: t.id({ supplied: true }), title: t.text() })],
});
