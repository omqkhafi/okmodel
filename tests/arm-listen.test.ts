/**
 * A listen opener loads on the first listen, not when `armListen` runs.
 *
 * A chunk that fails to load rejects the listen that waits for it, and the
 * next listen tries the load again. Importing the connect module does not
 * start the load, so a failing loader is not an unhandled rejection there.
 */

import { expect, test } from "bun:test";

import { armListen, openRegisteredListen } from "../src/runtime/client.js";

const opened = {
  listen: () => Promise.resolve(),
  unlisten: () => Promise.resolve(),
  ping: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

test("a failed listen chunk is no unhandled rejection, and the listen that waits for it rejects", async () => {
  const failure = new Error("chunk failed to load");
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    armListen(97, () => Promise.reject(failure));
    await Bun.sleep(0);
    expect(unhandled).toEqual([]);
    const caught = await openRegisteredListen(
      97,
      "postgres://okm:okm@127.0.0.1:1/okm",
      () => undefined,
      () => undefined,
    ).catch((error: unknown) => error);
    expect(caught).toBe(failure);
    await Bun.sleep(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("armListen stores the loader, and a failed load is retried on the next listen", async () => {
  const failure = new Error("chunk failed once");
  let calls = 0;
  const load = (): Promise<() => Promise<typeof opened>> => {
    calls += 1;
    if (calls === 1) return Promise.reject(failure);
    return Promise.resolve(() => Promise.resolve(opened));
  };
  armListen(96, load);
  await Bun.sleep(0);
  expect(calls).toBe(0);
  const first = await openRegisteredListen(
    96,
    "postgres://okm:okm@127.0.0.1:1/okm",
    () => undefined,
    () => undefined,
  ).catch((error: unknown) => error);
  expect(first).toBe(failure);
  const socket = await openRegisteredListen(
    96,
    "postgres://okm:okm@127.0.0.1:1/okm",
    () => undefined,
    () => undefined,
  );
  expect(calls).toBe(2);
  await socket.close();
  await openRegisteredListen(
    96,
    "postgres://okm:okm@127.0.0.1:1/okm",
    () => undefined,
    () => undefined,
  );
  expect(calls).toBe(2);
});
