/**
 * A self-related tree, a nullable foreign key, and a join table.
 *
 * `nodes` has two parents so a walk must name which one. `items.ownerId` cannot
 * be cleared. `badLinks.note` has no default, so `sync` cannot insert that row.
 */

import { t, many, manyThrough, one, schema, table } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { archivable } from "../src/runtime/traits/index.js";

/** Tenant A. */
export const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0c00a1";

/** Tenant B. */
export const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0c00b2";

const nodes = table(
  "nodes",
  {
    id: t.id({ supplied: true }),
    parentId: t.uuid().nullable().references("nodes"),
    managerId: t.uuid().nullable().references("nodes"),
    name: t.text(),
  },
  {
    traits: [archivable()],
    relations: {
      parent: one("nodes", "parentId"),
      children: many("nodes", "parentId"),
      manager: one("nodes", "managerId"),
      reports: many("nodes", "managerId"),
      tags: manyThrough("tags", { through: "nodeTags" }),
      follows: manyThrough("nodes", {
        through: "nodeFollows",
        from: "followerId",
        to: "followeeId",
      }),
    },
    presets: {
      called: (q, name: string) => q.where({ name }),
    },
  },
);

const tags = table(
  "tags",
  { id: t.id({ supplied: true }), name: t.text() },
  {
    relations: {
      nodes: manyThrough("nodes", { through: "nodeTags" }),
      noted: manyThrough("nodes", { through: "badLinks" }),
    },
    presets: {
      named: (q, name: string) => q.where({ name }),
    },
  },
);

const nodeTags = table(
  "nodeTags",
  {
    nodeId: t.uuid().references("nodes"),
    tagId: t.uuid().references("tags"),
  },
  { primaryKey: ["nodeId", "tagId"] },
);

const nodeFollows = table(
  "nodeFollows",
  {
    followerId: t.uuid().references("nodes"),
    followeeId: t.uuid().references("nodes"),
  },
  { primaryKey: ["followerId", "followeeId"] },
);

const badLinks = table(
  "badLinks",
  {
    nodeId: t.uuid().references("nodes"),
    tagId: t.uuid().references("tags"),
    note: t.text(),
  },
  { primaryKey: ["nodeId", "tagId"] },
);

const folders = table(
  "folders",
  { id: t.id({ supplied: true }), name: t.text() },
  {
    relations: {
      files: many("files", "folderId"),
      items: many("items", "ownerId"),
    },
  },
);

const files = table(
  "files",
  {
    id: t.id({ supplied: true }),
    folderId: t.uuid().nullable().references("folders"),
    name: t.text(),
  },
  { relations: { folder: one("folders", "folderId") } },
);

const items = table(
  "items",
  {
    id: t.id({ supplied: true }),
    ownerId: t.uuid().references("folders"),
    name: t.text(),
  },
  { relations: { owner: one("folders", "ownerId") } },
);

/** Schema under test. */
export const app = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [nodes, tags, nodeTags, nodeFollows, badLinks, folders, files, items],
});
