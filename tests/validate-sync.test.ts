/**
 * The Standard Schema call answers without a promise once the engine is loaded.
 *
 * No database. A test that needs an engine that has not loaded runs in a fresh
 * process, since the engine is loaded once per process.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { integer, schema, table, text, uuid } from "../src/dialects/pg/index.js";
import { preloadValidation, v } from "../src/runtime/validate/index.js";

const ID = "11111111-1111-4111-8111-111111111111";

type Outcome = {
  readonly value?: unknown;
  readonly issues?: readonly { message: string; path?: readonly unknown[] }[];
};
type Standard = { validate(value: unknown): Outcome | Promise<Outcome> };

/** A Standard Schema that rejects "bad" and waits `delay` ms when `slow` is on. */
function lengthRule(delay: number): {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    validate(value: unknown): Outcome | Promise<Outcome>;
  };
} {
  const decide = (value: unknown): Outcome =>
    value === "bad" ? { issues: [{ message: "not_allowed" }] } : { value };
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        delay < 0
          ? decide(value)
          : new Promise((resolve) => setTimeout(() => resolve(decide(value)), delay)),
    },
  };
}

const sync = table(
  "sync",
  { id: uuid(), title: text().validate([v.trim(), v.min(1, "title_required")]), qty: integer() },
  { validation: true },
);
const app = schema({ tables: [sync], validation: true });
const standard = (): Standard => app.input.sync.insert["~standard"] as Standard;

const here = (path: string): string => JSON.stringify(join(import.meta.dir, path));

/** Runs a script in a fresh process, where the engine has not loaded. */
async function fresh(script: string): Promise<unknown> {
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return JSON.parse(out.trim().split("\n").pop() ?? "null");
}

test("concurrent calls while the engine loads each keep their own result", async () => {
  const found = (await fresh(`
    import { integer, schema, table, text, uuid } from ${here("../src/dialects/pg/index.js")};
    import { v } from ${here("../src/runtime/validate/index.js")};
    import { loadedEngine } from ${here("../src/runtime/validate/load.js")};
    const t = table("t", {
      id: uuid(),
      title: text().validate([v.trim(), v.min(1, "title_required")]),
      qty: integer(),
    }, { validation: true });
    const std = schema({ tables: [t], validation: true }).input.t.insert["~standard"];
    const ID = ${JSON.stringify(ID)};
    const cold = loadedEngine() === undefined;
    const calls = Array.from({ length: 24 }, (_, i) =>
      std.validate({ id: ID, title: i % 2 === 0 ? "ok" : "", qty: i % 3 === 0 ? 1.5 : i }));
    const promised = calls.every((call) => call instanceof Promise);
    const results = await Promise.all(calls);
    console.log(JSON.stringify({ cold, promised, results, warm: loadedEngine() !== undefined }));
  `)) as {
    cold: boolean;
    promised: boolean;
    warm: boolean;
    results: readonly Outcome[];
  };
  expect(found.cold).toBe(true);
  expect(found.promised).toBe(true);
  expect(found.warm).toBe(true);
  found.results.forEach((result, index) => {
    const expected = [
      ...(index % 2 === 0 ? [] : ["title_required"]),
      ...(index % 3 === 0 ? ["integer_range"] : []),
    ];
    expect((result.issues ?? []).map((issue) => issue.message)).toEqual(expected);
    if (expected.length === 0) expect(result.value).toMatchObject({ title: "ok" });
  });
});

test("after the engine loads, a body with no async rule is answered without a promise", async () => {
  await preloadValidation();
  const found = standard().validate({ id: ID, title: " a ", qty: 2 });
  expect(found).not.toBeInstanceOf(Promise);
  expect((found as Outcome).value).toMatchObject({ title: "a" });
  const failed = standard().validate({ id: ID, title: "", qty: 2 });
  expect(failed).not.toBeInstanceOf(Promise);
  expect((failed as Outcome).issues).toEqual([{ path: ["title"], message: "title_required" }]);
  expect(standard().validate(null)).toEqual({ issues: [{ path: [], message: "type" }] });
});

test("validate and check stay promises after the engine loads", async () => {
  const insert = app.input.sync.insert;
  expect(insert.validate({ id: ID, title: "a", qty: 1 })).toBeInstanceOf(Promise);
  expect(insert.check({ id: ID, title: "a", qty: 1 })).toBeInstanceOf(Promise);
  expect(await insert.check({ id: ID, title: "", qty: 1 })).toEqual([
    { path: ["title"], message: "title_required" },
  ]);
});

test("a throw on the Standard Schema call is a rejection, not a throw", async () => {
  const boom = table(
    "boom",
    {
      title: text().validate([
        v.rule(
          () => {
            throw new Error("rule failed");
          },
          "title",
          "boom",
        ),
      ]),
    },
    { validation: true },
  );
  const built = schema({ tables: [boom], validation: true });
  const call = (built.input.boom.insert["~standard"] as Standard).validate({
    title: "x",
  }) as Promise<Outcome>;
  expect(call).toBeInstanceOf(Promise);
  const error = await call.catch((caught: unknown) => caught);
  expect((error as Error).message).toBe("rule failed");
});

function asyncApp(delay: number): Standard {
  const t = table(
    "mixed",
    {
      id: uuid(),
      code: text().validate([lengthRule(delay)]),
      title: text().validate([v.min(2, "title_short")]),
    },
    { validation: true },
  );
  return schema({ tables: [t], validation: true }).input.mixed.insert["~standard"] as Standard;
}

test("an async rule makes the answer a promise, and a sync rule does not", async () => {
  const quick = asyncApp(-1);
  const slow = asyncApp(1);
  expect(quick.validate({ id: ID, code: "x", title: "ok" })).not.toBeInstanceOf(Promise);
  expect(slow.validate({ id: ID, code: "x", title: "ok" })).toBeInstanceOf(Promise);
});

test("the sync path and the async path report the same issues", async () => {
  const quick = asyncApp(-1);
  const slow = asyncApp(1);
  const bodies = [
    { id: ID, code: "x", title: "ok" },
    { id: ID, code: "bad", title: "ok" },
    { id: "nope", code: "bad", title: "k" },
    { id: ID, code: 5, title: "ok" },
    { id: ID, title: "ok" },
    { id: ID, code: "x", title: "ok", extra: 1 },
    [],
    null,
  ];
  for (const body of bodies) {
    const direct = quick.validate(body);
    expect(direct).not.toBeInstanceOf(Promise);
    expect(await slow.validate(body)).toEqual(direct as Outcome);
  }
});

test("a slow async rule finishing after a newer call keeps its own result", async () => {
  const gate = table(
    "gate",
    {
      id: uuid(),
      code: text().validate([
        {
          "~standard": {
            version: 1,
            vendor: "test",
            validate: (value: unknown): Promise<Outcome> =>
              new Promise((resolve) =>
                setTimeout(
                  () =>
                    resolve(value === "bad" ? { issues: [{ message: "not_allowed" }] } : { value }),
                  value === "bad" ? 30 : 1,
                ),
              ),
          },
        },
      ]),
    },
    { validation: true },
  );
  const validator = schema({ tables: [gate], validation: true }).input.gate.insert;
  const order: string[] = [];
  const first = (validator["~standard"].validate({ id: ID, code: "bad" }) as Promise<Outcome>).then(
    (result) => (order.push("first"), result),
  );
  const second = (
    validator["~standard"].validate({ id: ID, code: "fine" }) as Promise<Outcome>
  ).then((result) => (order.push("second"), result));
  const [one, two] = await Promise.all([first, second]);
  expect(order).toEqual(["second", "first"]);
  expect(one.issues).toEqual([{ path: ["code"], message: "not_allowed" }]);
  expect(two.issues).toBeUndefined();
  expect(two.value).toMatchObject({ code: "fine" });
  expect(Object.isFrozen(two.value)).toBe(true);
});

test("a slow async rule on a list of rows reports each row's own issues", async () => {
  const slow = asyncApp(2);
  const list = [
    { id: ID, code: "bad", title: "ok" },
    { id: ID, code: "x", title: "ok" },
  ];
  const results = await Promise.all(list.map((body) => Promise.resolve(slow.validate(body))));
  expect(results[0]?.issues?.map((issue) => issue.message)).toEqual(["not_allowed"]);
  expect(results[1]?.issues).toBeUndefined();
});

test("preloadValidation loads the engine so the first call is already synchronous", async () => {
  expect(
    await fresh(`
      import { schema, table, text } from ${here("../src/dialects/pg/index.js")};
      import { preloadValidation } from ${here("../src/runtime/validate/index.js")};
      const t = table("t", { title: text() }, { validation: true });
      const std = schema({ tables: [t], validation: true }).input.t.insert["~standard"];
      const before = std.validate({ title: "a" }) instanceof Promise;
      await preloadValidation();
      const after = std.validate({ title: "a" }) instanceof Promise;
      await preloadValidation();
      console.log(JSON.stringify({ before, after }));
    `),
  ).toEqual({ before: true, after: false });
});
