/**
 * One schema that gives a table handle every method source the client has:
 * core reads and writes, archive, a tree walk, a join sync, sortable `move`,
 * presets, `watch`, validation, a materialized view, and a tenant pair.
 */

import { t, many, manyThrough, one, schema, table } from "../src/dialects/pg/index.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { archivable, sortable } from "../src/runtime/traits/index.js";
import { v } from "../src/runtime/validate/index.js";
import { watch } from "../src/runtime/pg/watch.js";

export const NODE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0d0001";
export const CHILD = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0d0002";
export const TAG = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0d0003";
export const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0d00a1";

const nodes = table(
  "nodes",
  {
    id: t.id({ supplied: true }),
    parentId: t.uuid().nullable().references("nodes"),
    name: t.text(),
  },
  {
    traits: [archivable()],
    relations: {
      parent: one("nodes", "parentId"),
      children: many("nodes", "parentId"),
      tags: manyThrough("tags", { through: "nodeTags" }),
    },
    presets: { called: (q, name: string) => q.where({ name }) },
  },
);

const tags = table(
  "tags",
  { id: t.id({ supplied: true }), name: t.text() },
  { relations: { nodes: manyThrough("nodes", { through: "nodeTags" }) } },
);

const nodeTags = table(
  "nodeTags",
  { nodeId: t.uuid().references("nodes"), tagId: t.uuid().references("tags") },
  { primaryKey: ["nodeId", "tagId"] },
);

const cards = table(
  "cards",
  { id: t.id({ supplied: true }), name: t.text() },
  { traits: [sortable()], watch: watch() },
);

const notes = table(
  "notes",
  { id: t.text().primaryKey(), body: t.text() },
  { validate: [v.derived()] },
);

/** Plain app: every method source except tenancy. */
export const app = schema({
  casing: "snake",
  tables: [nodes, tags, nodeTags, cards, notes],
  views: [
    view("note_bodies", { tables: [] }, (q) =>
      q.sql({ columns: [{ name: "body", type: t.text() }], query: "select body from notes" }),
    ),
    materializedView("note_totals", { tables: [] }, (q) =>
      q.sql({ columns: [{ name: "body", type: t.text() }], query: "select body from notes" }),
    ),
  ],
});

const rooms = table("rooms", { id: t.id({ supplied: true }), name: t.text() });

/** Tenant app: `for()` and `unscoped()` must keep the guard. */
export const tenantApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [rooms],
});
