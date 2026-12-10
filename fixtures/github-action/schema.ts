import { id, schema, table, text } from "../../src/dialects/pg/index.ts";

export const app = schema({
  tables: [table("notes", { id: id({ supplied: true }), title: text() })],
});
