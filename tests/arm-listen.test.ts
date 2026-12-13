/**
 * A listen opener whose chunk fails to load is reported by the listen that waits for it.
 */

import { expect, test } from "bun:test";

import { armListen, openRegisteredListen } from "../src/runtime/client.js";

test("a failed listen chunk is no unhandled rejection, and the listen that waits for it rejects", async () => {
  const failure = new Error("chunk failed to load");
  armListen(97, () => Promise.reject(failure));
  await Bun.sleep(0);
  const caught = await openRegisteredListen(
    97,
    "postgres://okm:okm@127.0.0.1:1/okm",
    () => undefined,
    () => undefined,
  ).catch((error: unknown) => error);
  expect(caught).toBe(failure);
});
