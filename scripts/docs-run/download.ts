/**
 * Counts the bytes of the database files as the worker fetches them.
 *
 * PGlite fetches its wasm and data files itself. This wraps `fetch` for those
 * files only, passes the bytes through unchanged, and reports how many have
 * arrived. A failed or refused fetch is remembered with its file name, so the
 * page can say what broke instead of showing a spinner.
 */

import { RUN_ASSET_BYTES } from "./asset-sizes.js";
import { RunDownloadError } from "./execute.js";

/** Reads the failure the wrapper saw. */
export type DownloadWatch = {
  /** The first failed download, if there was one. */
  failure(): RunDownloadError | undefined;
};

/** The one thing the wrapper needs from the worker scope. */
export type FetchScope = { fetch: typeof fetch };

/** Minimum gap between two progress reports. The last byte is always reported. */
const REPORT_MS = 80;

/**
 * Wraps `scope.fetch` for the database files.
 *
 * @param report - Called with bytes received and the total
 * @param failed - Called once, with the first failed download
 * @param scope - Where `fetch` lives. The worker's global by default
 * @param sizes - File name to byte size. Nothing is wrapped when it is empty
 */
export function watchDownloads(
  report: (loaded: number, total: number) => void,
  failed: (error: RunDownloadError) => void,
  scope: FetchScope = globalThis,
  sizes: Readonly<Record<string, number>> = RUN_ASSET_BYTES,
): DownloadWatch {
  const total = Object.values(sizes).reduce((sum, bytes) => sum + bytes, 0);
  let failure: RunDownloadError | undefined;
  const fail = (message: string): void => {
    if (failure !== undefined) return;
    failure = new RunDownloadError(message);
    failed(failure);
  };
  if (total === 0) return { failure: () => failure };

  const original = scope.fetch.bind(scope);
  let loaded = 0;
  let lastReport = 0;
  const emit = (final: boolean): void => {
    const now = Date.now();
    if (!final && now - lastReport < REPORT_MS) return;
    lastReport = now;
    report(Math.min(loaded, total), total);
  };

  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const name = assetName(input, sizes);
    if (name === undefined) return original(input, init);
    let response: Response;
    try {
      response = await original(input, init);
    } catch {
      fail(`Could not download ${name}. Check the connection.`);
      throw new Error(`Could not download ${name}.`);
    }
    if (!response.ok) {
      fail(`Could not download ${name} (HTTP ${String(response.status)}).`);
      return response;
    }
    if (response.body === null) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            controller.close();
            emit(true);
            return;
          }
          loaded += chunk.value.byteLength;
          emit(false);
          controller.enqueue(chunk.value);
        } catch (error) {
          fail(`The download of ${name} was interrupted.`);
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  scope.fetch = wrapped as typeof fetch;
  return { failure: () => failure };
}

/**
 * The database file a request is for, if it is one.
 *
 * @param input - First argument of `fetch`
 * @param sizes - The known files
 */
function assetName(
  input: Parameters<typeof fetch>[0],
  sizes: Readonly<Record<string, number>>,
): string | undefined {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let path: string;
  try {
    path = new URL(url, "http://localhost").pathname;
  } catch {
    return undefined;
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  return Object.hasOwn(sizes, name) ? name : undefined;
}
