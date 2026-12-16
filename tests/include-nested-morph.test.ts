/**
 * A morph include reads at the top level of a read. Under another include it is OKM1120, whether
 * that include is to-many or to-one. A to-one used to run the morph's join and then drop it from
 * the result with no error.
 */

import { expect, test } from "bun:test";

import { openClient, okmError } from "../packages/harness/src/client-matrix.js";
import { many, morph, morphMany, one, schema, t, table } from "../src/dialects/pg/index.js";

const tasks = table(
  "tasks",
  { id: t.id({ supplied: true }), title: t.text() },
  { relations: { comments: morphMany("comments", "commentable") } },
);
const lists = table(
  "lists",
  { id: t.id({ supplied: true }), name: t.text() },
  { relations: { comments: morphMany("comments", "commentable") } },
);
const comments = table(
  "comments",
  {
    id: t.id({ supplied: true }),
    body: t.text(),
    commentableType: t.text(),
    commentableId: t.uuid(),
  },
  {
    relations: {
      commentable: morph(["tasks", "lists"]),
      reactions: many("reactions", "commentId"),
    },
  },
);
const reactions = table(
  "reactions",
  { id: t.id({ supplied: true }), commentId: t.uuid().references("comments"), kind: t.text() },
  { relations: { comment: one("comments", "commentId") } },
);
const app = schema({ casing: "snake", tables: [tasks, lists, comments, reactions] });

test("a morph under a to-one include is OKM1120", async () => {
  const opened = await openClient("PGlite", app);
  try {
    const refusal = await okmError(async () =>
      opened.db.reactions
        .find({ limit: 3, include: { comment: { include: { commentable: true } } } } as never)
        .sql(),
    );
    expect(refusal.code).toBe("OKM1120");
    expect(refusal.message).toContain("commentable is a morph and cannot be nested");
  } finally {
    await opened.close();
  }
}, 60_000);

test("a morph under a to-many include is OKM1120", async () => {
  const opened = await openClient("PGlite", app);
  try {
    const refusal = await okmError(async () =>
      opened.db.comments
        .find({
          limit: 3,
          include: {
            reactions: { limit: 2, include: { comment: { include: { commentable: true } } } },
          },
        })
        .sql(),
    );
    expect(refusal.code).toBe("OKM1120");
    const direct = await okmError(async () =>
      opened.db.tasks
        .find({ limit: 3, include: { comments: { limit: 2, include: { commentable: true } } } })
        .sql(),
    );
    expect(direct.code).toBe("OKM1120");
  } finally {
    await opened.close();
  }
}, 60_000);

test("a morph at the top level still reads", async () => {
  const opened = await openClient("PGlite", app);
  try {
    const sql = await opened.db.comments.find({ limit: 3, include: { commentable: true } }).sql();
    expect(sql.text).toContain("payload");
  } finally {
    await opened.close();
  }
}, 60_000);
