/**
 * Run lifecycle without a browser.
 *
 * Leaving, a second press, a throw inside the example, and a failed
 * statement each close the database when one was opened, and a stale
 * listener does not run.
 */

import { expect, test } from "bun:test";

import {
  runJob,
  schemaCatalog,
  type RunDatabase,
  type RunJobInput,
} from "../scripts/docs-run/execute.js";
import { createRunQueue } from "../scripts/docs-run/queue.js";
import {
  RUN_TIMEOUT_MESSAGE,
  RUN_TIMEOUT_MS,
  RUN_UNSUPPORTED_MESSAGE,
  type RunEvent,
} from "../site/lib/run-protocol.js";
import { createRunSession } from "../site/lib/run-session.js";
import { stopRunWorker } from "../site/lib/run-stop.js";
import { catalog } from "../src/contracts/catalog/build.js";

test("the run timeout is 10 seconds", () => {
  expect(RUN_TIMEOUT_MS).toBe(10_000);
  expect(RUN_TIMEOUT_MESSAGE).toBe("This example took longer than 10 seconds.");
});

test("an example that does not export a schema never opens a database", async () => {
  expect(() => schemaCatalog({ notes: { name: "notes" } })).toThrow("does not export a schema");
  let opened = false;
  const events: RunEvent[] = [];
  await runJob(
    job({
      load: async () => {
        throw new Error("This example does not export a schema.");
      },
      open: async () => {
        opened = true;
        return fake();
      },
      emit: (event) => events.push(event),
    }),
  );
  expect(opened).toBe(false);
  expect(events.map((event) => event.type)).toEqual(["error"]);
  expect(events[0]).toMatchObject({ message: "This example does not export a schema." });
});

test("a failed statement closes the database and does not report a plan", async () => {
  let closed = false;
  const events: RunEvent[] = [];
  await runJob(
    job({
      open: async () =>
        fake({
          exec: async () => {
            throw new Error("The example failed.");
          },
          close: async () => {
            closed = true;
          },
        }),
      emit: (event) => events.push(event),
    }),
  );
  expect(closed).toBe(true);
  expect(events.map((event) => event.type)).toEqual(["ready", "error", "closed"]);
  expect(events.some((event) => event.type === "result")).toBe(false);
});

test("leaving during a run closes the database and drops the result", async () => {
  const started = deferred();
  let closed = false;
  let release = (): void => {};
  const session = createRunSession();
  const seen: string[] = [];
  const controller = new AbortController();
  const generation = session.start((event) => seen.push(event.type));
  const running = runJob(
    job({
      generation,
      signal: controller.signal,
      open: async () =>
        fake({
          exec: () => {
            started.resolve();
            return new Promise((resolve) => {
              release = resolve;
            });
          },
          close: async () => {
            closed = true;
            release();
          },
        }),
      emit: (event) => {
        session.deliver(event);
      },
    }),
  );
  await started.promise;
  session.leave();
  controller.abort("leave");
  await running;
  expect(closed).toBe(true);
  expect(seen).toEqual(["ready"]);
});

test("a download is not timed and leaving it delivers nothing", async () => {
  const events: RunEvent[] = [];
  const session = createRunSession();
  let release = (): void => {};
  const opened = deferred();
  const queue = createRunQueue(async (signal, generation, _id, arm) => {
    await runJob(
      job({
        generation,
        signal,
        arm,
        open: () =>
          new Promise((resolve) => {
            opened.resolve();
            release = () => resolve(fake());
          }),
        emit: (event) => {
          events.push(event);
          session.deliver(event);
        },
      }),
    );
  }, 30);
  const seen: string[] = [];
  const generation = session.start((event) => seen.push(event.type));
  queue.start("example", generation);
  await opened.promise;
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(events).toEqual([]);
  expect(seen).toEqual([]);
  session.leave();
  queue.abort();
  release();
  await queue.settled();
  expect(seen).toEqual([]);
  expect(events.some((event) => event.type === "error")).toBe(false);
});

test("leaving during the download terminates the worker", () => {
  const calls: string[] = [];
  let late: ((event: MessageEvent<unknown>) => void) | null = () => {
    calls.push("late");
  };
  const worker = {
    postMessage() {
      calls.push("post");
    },
    terminate() {
      calls.push("terminate");
    },
    get onmessage() {
      return late;
    },
    set onmessage(next) {
      late = next;
    },
  };
  stopRunWorker(worker, "download");
  expect(calls).toEqual(["terminate"]);
  late?.(new MessageEvent("message"));
  expect(calls).toEqual(["terminate"]);
});

test("a database that fails to open shows the unsupported sentence", async () => {
  const events: RunEvent[] = [];
  await runJob(
    job({
      open: async () => {
        throw new Error("wasm blocked");
      },
      emit: (event) => events.push(event),
    }),
  );
  expect(events.map((event) => event.type)).toEqual(["error"]);
  expect(events[0]).toMatchObject({ message: RUN_UNSUPPORTED_MESSAGE });
});

test("a timeout reports the sentence and closes the database", async () => {
  const events: RunEvent[] = [];
  let closed = false;
  let release = (): void => {};
  const queue = createRunQueue(async (signal, generation, _id, arm) => {
    await runJob(
      job({
        generation,
        signal,
        arm,
        open: async () =>
          fake({
            exec: () =>
              new Promise((resolve) => {
                release = resolve;
              }),
            close: async () => {
              closed = true;
              release();
            },
          }),
        emit: (event) => events.push(event),
      }),
    );
  }, 30);
  queue.start("example", 1);
  await queue.settled();
  expect(closed).toBe(true);
  expect(events.map((event) => event.type)).toEqual(["ready", "error", "closed"]);
  expect(events[1]).toMatchObject({ message: RUN_TIMEOUT_MESSAGE });
});

test("a second press closes the first database and ignores its handler", async () => {
  const order: string[] = [];
  const first: string[] = [];
  const second: string[] = [];
  const opened = deferred();
  let release = (): void => {};
  const session = createRunSession();
  const queue = createRunQueue(async (signal, generation, _id, arm) => {
    await runJob(
      job({
        generation,
        signal,
        arm,
        open: async () => {
          order.push(`open:${String(generation)}`);
          if (generation === 1) opened.resolve();
          return fake({
            exec: () =>
              generation === 1
                ? new Promise((resolve) => {
                    release = resolve;
                  })
                : Promise.resolve(),
            close: async () => {
              order.push(`close:${String(generation)}`);
              if (generation === 1) release();
            },
          });
        },
        emit: (event) => {
          session.deliver(event);
        },
      }),
    );
  });
  const firstGeneration = session.start((event) => first.push(event.type));
  queue.start("example", firstGeneration);
  await opened.promise;
  const secondGeneration = session.start((event) => second.push(event.type));
  queue.start("example", secondGeneration);
  await queue.settled();
  expect(order).toEqual(["open:1", "close:1", "open:2", "close:2"]);
  expect(first.filter((type) => type !== "ready")).toEqual([]);
  expect(second).toContain("result");
  expect(second).not.toContain("error");
});

test("a schema round-trips to an empty second plan", async () => {
  const [
    { armCatalog },
    { schema, table, t },
    { introspectSchema },
    { planMigration },
    { openMemoryDatabase },
  ] = await Promise.all([
    import("../src/dialects/pg/catalog-arm.js"),
    import("../src/dialects/pg/index.js"),
    import("../src/dialects/pg/introspect.js"),
    import("../src/tooling/migrate/plan.js"),
    import("../scripts/docs-run/pglite-db.js"),
  ]);
  armCatalog();
  const notes = table("notes", { id: t.identity(), title: t.text() });
  const built = schema({ tables: [notes] });
  const events: RunEvent[] = [];
  await runJob(
    job({
      load: async () => ({ catalog: built.catalog }),
      open: () => openMemoryDatabase(),
      plan: (before, after) =>
        planMigration({ before, after, name: "run" }).steps.map((step) => ({
          class: step.class,
          sql: step.sql,
        })),
      introspect: (db) =>
        introspectSchema(
          {
            query: (text, params) => db.query(text, params),
            isolate: (body) => db.isolate(body),
          },
          "public",
        ),
      emit: (event) => events.push(event),
    }),
  );
  const result = events.find((event) => event.type === "result");
  expect(result?.type).toBe("result");
  if (result?.type !== "result") return;
  expect(result.first.length).toBeGreaterThan(0);
  expect(result.second).toEqual([]);
  expect(events.map((event) => event.type)).toEqual(["ready", "result", "closed"]);
}, 30_000);

/**
 * A job with one expand step and an empty catalog.
 *
 * @param over - Fields this case replaces
 */
function job(over: Partial<RunJobInput> & Pick<RunJobInput, "emit">): RunJobInput {
  return {
    generation: 1,
    signal: new AbortController().signal,
    load: async () => ({ catalog: catalog([]) }),
    open: async () => fake(),
    plan: () => [{ class: "expand", sql: "select 1" }],
    introspect: async () => catalog([]),
    arm: () => {},
    ...over,
  };
}

/**
 * A database whose statements succeed.
 *
 * @param over - Methods this case replaces
 */
function fake(over: Partial<RunDatabase> = {}): RunDatabase {
  return {
    exec: async () => {},
    query: async () => [],
    isolate: async (body) => body({ query: async () => [] }),
    close: async () => {},
    ...over,
  };
}

/** A promise resolved from outside. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
