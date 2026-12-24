/**
 * A Neon WebSocket `batch()` cancelled while it waits for a connection rejects its caller once, with
 * no unhandled rejection. Runs under Node and needs no database.
 */

import { expect, test } from "bun:test";

import { runNodeWorker } from "./node-run.js";

test("a Neon batch cancelled while it waits for a connection rejects once", async () => {
  const ran = await runNodeWorker("neon-batch-cancel.worker.ts");

  expect(ran.stderr).toBe("");
  expect(ran.lines).toEqual(["caught cancelled", "idle 1", "sent batch false", "reserved again"]);
  expect(ran.code).toBe(0);
}, 30_000);
