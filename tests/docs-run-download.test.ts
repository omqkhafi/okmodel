import { expect, test } from "bun:test";

import { watchDownloads, type FetchScope } from "../scripts/docs-run/download.js";
import { RunDownloadError } from "../scripts/docs-run/execute.js";

const SIZES = { "pglite-aaaa1111.data": 6, "pglite-bbbb2222.wasm": 4 };

/** A `fetch` that runs `run`. */
function fetcher(run: (input: Parameters<typeof fetch>[0]) => Promise<Response>): typeof fetch {
  return Object.assign(run, { preconnect(): void {} });
}

/** What a promise rejected with, or undefined when it resolved. */
function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** A scope whose `fetch` answers from `answer`. */
function scopeOf(answer: (url: string) => Response): FetchScope {
  return {
    fetch: fetcher((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(answer(url));
    }),
  };
}

/** A response that delivers `chunks` one at a time. */
function chunked(chunks: readonly Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[chunked.index++];
        if (next === undefined) controller.close();
        else controller.enqueue(next);
      },
    }),
  );
}
chunked.index = 0;

test("the database files report the bytes received against the total, and pass through unchanged", async () => {
  chunked.index = 0;
  const reports: [number, number][] = [];
  const scope = scopeOf(() => chunked([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]));
  watchDownloads(
    (loaded, total) => reports.push([loaded, total]),
    () => {},
    scope,
    SIZES,
  );
  const response = await scope.fetch("https://example.test/docs-run/pglite-aaaa1111.data");
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4, 5, 6]);
  expect(reports.at(-1)).toEqual([6, 10]);
});

test("another request is not touched", async () => {
  let seen = "";
  const original = scopeOf((url) => {
    seen = url;
    return new Response("x");
  });
  const before = original.fetch;
  const scope: FetchScope = original;
  watchDownloads(
    () => {},
    () => {},
    scope,
    SIZES,
  );
  const response = await scope.fetch("https://example.test/other.json");
  expect(await response.text()).toBe("x");
  expect(seen).toBe("https://example.test/other.json");
  expect(scope.fetch).not.toBe(before);
});

test("a refused file names the file and the status", async () => {
  const failures: RunDownloadError[] = [];
  const scope = scopeOf(() => new Response("missing", { status: 404 }));
  const watch = watchDownloads(
    () => {},
    (error) => failures.push(error),
    scope,
    SIZES,
  );
  await scope.fetch("/docs-run/pglite-bbbb2222.wasm");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.message).toBe("Could not download pglite-bbbb2222.wasm (HTTP 404).");
  expect(watch.failure()).toBe(failures[0]);
});

test("a fetch that throws names the file, and is reported once", async () => {
  const failures: RunDownloadError[] = [];
  const scope: FetchScope = { fetch: fetcher(() => Promise.reject(new TypeError("offline"))) };
  watchDownloads(
    () => {},
    (error) => failures.push(error),
    scope,
    SIZES,
  );
  expect(await rejection(scope.fetch("/docs-run/pglite-aaaa1111.data"))).toBeInstanceOf(Error);
  expect(await rejection(scope.fetch("/docs-run/pglite-bbbb2222.wasm"))).toBeInstanceOf(Error);
  expect(failures.map((error) => error.message)).toEqual([
    "Could not download pglite-aaaa1111.data. Check the connection.",
  ]);
});

test("a download that stops half way is reported as interrupted", async () => {
  const failures: RunDownloadError[] = [];
  const scope = scopeOf(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            throw new Error("reset");
          },
        }),
      ),
  );
  watchDownloads(
    () => {},
    (error) => failures.push(error),
    scope,
    SIZES,
  );
  const response = await scope.fetch("/docs-run/pglite-aaaa1111.data");
  expect(await rejection(response.arrayBuffer())).toBeInstanceOf(Error);
  expect(failures.map((error) => error.message)).toEqual([
    "The download of pglite-aaaa1111.data was interrupted.",
  ]);
});

test("with no known files nothing is wrapped", () => {
  const scope = scopeOf(() => new Response("x"));
  const before = scope.fetch;
  watchDownloads(
    () => {},
    () => {},
    scope,
    {},
  );
  expect(scope.fetch).toBe(before);
});
