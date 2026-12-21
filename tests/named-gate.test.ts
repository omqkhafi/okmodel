/**
 * The shared gate behind `prepared: named()` (`src/adapters/pg/named-gate.ts`), without a database.
 *
 * Every adapter that names routes its statements through one gate per pool: the names it builds,
 * the 512-shape cap, and the answer to a pooler that refuses a name. The adapters themselves
 * run against a real server in `tests/named-adapters-pg.test.ts` and `tests/named-pooler-pg.test.ts`.
 */

import { expect, spyOn, test } from "bun:test";

import { createGate, SHAPES, TEXT } from "../src/adapters/pg/named-gate.js";

/** A sender that records the name each statement was sent under. */
function recorder(fail: (name: string | undefined, call: number) => unknown = () => undefined) {
  const sent: (string | undefined)[] = [];
  return {
    sent,
    send: (name: string | undefined): Promise<string> => {
      sent.push(name);
      const failure = fail(name, sent.length);
      return failure === undefined
        ? Promise.resolve(name ?? "unnamed")
        : Promise.reject(failure as Error);
    },
  };
}

const refused = (code: string): Error => Object.assign(new Error(`refused ${code}`), { code });

/** The first name a fresh gate builds in this process. */
function firstName(): Promise<unknown> {
  return createGate({ label: "test" }).guard("select $1", true, (name) => Promise.resolve(name));
}

test("a statement name has a random part, keeps its text, and stays under NAMEDATALEN", async () => {
  const gate = createGate({ label: "test" });
  const first = (await gate.guard("select $1", true, (name) => Promise.resolve(name))) as string;
  expect(first).toMatch(/^okm_[0-9a-z]{10}_0$/);
  // The same text is the same name, a new text is the next one.
  expect(await gate.guard("select $1", true, (name) => Promise.resolve(name))).toBe(first);
  const second = (await gate.guard("select $2", true, (name) => Promise.resolve(name))) as string;
  expect(second).toBe(`${first.slice(0, -1)}1`);
  const last = (await (async () => {
    let name: unknown;
    for (let index = 2; index < SHAPES; index += 1) {
      name = await gate.guard(`select ${String(index)} + $1`, true, (n) => Promise.resolve(n));
    }
    return name;
  })()) as string;
  expect(last.length).toBeLessThanOrEqual(63);
  expect(last.length).toBeLessThanOrEqual(18);
});

test("two pools in one process, and two processes, never build the same name", async () => {
  const a = await firstName();
  const b = await firstName();
  expect(a).not.toBe(b);
  const children = await Promise.all(
    [0, 1].map(async () => {
      const child = Bun.spawn(
        [
          "bun",
          "-e",
          'import { createGate } from "./src/adapters/pg/named-gate.ts";' +
            'console.log(await createGate({ label: "child" }).guard("select $1", true, (n) => Promise.resolve(n)));',
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const out = await new Response(child.stdout).text();
      await child.exited;
      return out.trim();
    }),
  );
  expect(children[0]).toMatch(/^okm_[0-9a-z]{10}_0$/);
  expect(children[1]).toMatch(/^okm_[0-9a-z]{10}_0$/);
  expect(children[0]).not.toBe(children[1]);
  expect(children).not.toContain(a as string);
});

test("a thousand shapes name exactly 512, and the rest run unnamed for cap", async () => {
  const gate = createGate({ label: "test" });
  const { sent, send } = recorder();
  for (let index = 0; index < 1_000; index += 1) {
    await gate.guard(`select ${String(index)} + $1`, true, send);
  }
  expect(sent.filter((name) => name !== undefined)).toHaveLength(512);
  expect(sent.slice(512).every((name) => name === undefined)).toBe(true);
  const report = gate.report();
  expect(report.routed).toEqual({ named: 512, unnamed: 488, fallback: 0 });
  expect(report.unnamedBecause).toEqual({ cap: 488 });
  // A named shape stays named after the cap is reached.
  sent.length = 0;
  await gate.guard("select 3 + $1", true, send);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toBeDefined();
});

test("a statement over 16 KiB runs unnamed for oversize and takes no shape", async () => {
  const gate = createGate({ label: "test" });
  const { sent, send } = recorder();
  await gate.guard(`select '${"x".repeat(TEXT)}' + $1`, true, send);
  expect(sent).toEqual([undefined]);
  expect(gate.report().unnamedBecause).toEqual({ oversize: 1 });
});

test("a statement with no parameter is never named and is not counted", async () => {
  const gate = createGate({ label: "test" });
  const { sent, send } = recorder();
  await gate.guard("begin", false, send);
  expect(sent).toEqual([undefined]);
  expect(gate.report().routed).toEqual({ named: 0, unnamed: 0, fallback: 0 });
});

test("42P05 runs the call unnamed, opens the breaker, and warns once", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const gate = createGate({ label: "node-postgres" });
    const { sent, send } = recorder((name) => (name === undefined ? undefined : refused("42P05")));
    expect(await gate.guard("select $1", true, send)).toBe("unnamed");
    expect(sent.map((name) => name !== undefined)).toEqual([true, false]);
    expect(gate.report().breaker).toBe("open");
    expect(gate.report().routed.fallback).toBe(1);
    // Later calls, new shapes or not, go unnamed without trying a name.
    sent.length = 0;
    await gate.guard("select $1", true, send);
    await gate.guard("select $2", true, send);
    expect(sent).toEqual([undefined, undefined]);
    expect(gate.report().unnamedBecause).toEqual({ breaker: 2 });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("okmodel: node-postgres named statements are off");
    expect(line).toContain("(42P05)");
    expect(line).toContain("max_prepared_statements");
  } finally {
    warn.mockRestore();
  }
});

test("refuse opens the breaker at once, warns once, and names what was seen", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let tripped = 0;
    const gate = createGate({ label: "Bun.sql", onTrip: () => (tripped += 1) });
    gate.refuse("an answer from another client's statement");
    gate.refuse("an answer from another client's statement");
    expect(gate.report().breaker).toBe("open");
    expect(tripped).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("okmodel: Bun.sql named statements are off");
    expect(line).toContain("an answer from another client's statement");
  } finally {
    warn.mockRestore();
  }
});

test("26000 runs the call unnamed, and the second inside a minute opens the breaker", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let clock = 0;
    const gate = createGate({ label: "Neon", now: () => clock });
    const { send } = recorder((name) => (name === undefined ? undefined : refused("26000")));
    expect(await gate.guard("select $1", true, send)).toBe("unnamed");
    expect(gate.report().breaker).toBe("closed");
    expect(warn).not.toHaveBeenCalled();
    // A second one a minute later does not open it: the first has aged out.
    clock = 61_000;
    await gate.guard("select $1", true, send);
    expect(gate.report().breaker).toBe("closed");
    clock = 62_000;
    await gate.guard("select $1", true, send);
    expect(gate.report().breaker).toBe("open");
    expect(gate.report().routed.fallback).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("(26000)");
  } finally {
    warn.mockRestore();
  }
});

test("a refusal that cannot run again throws the first error, not 25P02", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const gate = createGate({ label: "test" });
    const first = refused("42P05");
    const { send } = recorder((name) => (name === undefined ? refused("25P02") : first));
    expect(await gate.guard("select $1", true, send).catch((error: unknown) => error)).toBe(first);
    expect(gate.report().breaker).toBe("open");
  } finally {
    warn.mockRestore();
  }
});

test("any other error is thrown as it is and never falls back", async () => {
  const gate = createGate({ label: "test" });
  const failure = refused("23505");
  const { sent, send } = recorder(() => failure);
  expect(await gate.guard("select $1", true, send).catch((error: unknown) => error)).toBe(failure);
  expect(sent).toHaveLength(1);
  expect(gate.report().routed).toEqual({ named: 0, unnamed: 0, fallback: 0 });
  expect(gate.report().breaker).toBe("closed");
});

test("the breaker closes after its pause, and the third trip in an hour latches it", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let clock = 1_000;
    const gate = createGate({ label: "test", now: () => clock, random: () => 0.5 });
    const { send } = recorder((name) => (name === undefined ? undefined : refused("42P05")));
    await gate.guard("select $1", true, send);
    expect(gate.report().breaker).toBe("open");
    // 5 minutes at jitter 0.5, then a named call is tried again and is refused again.
    clock += 5 * 60_000 + 1;
    expect(gate.report().breaker).toBe("closed");
    await gate.guard("select $1", true, send);
    expect(gate.report().breaker).toBe("open");
    clock += 10 * 60_000 + 1;
    await gate.guard("select $1", true, send);
    expect(gate.report().breaker).toBe("latched");
    clock += 24 * 60 * 60_000;
    expect(gate.report().breaker).toBe("latched");
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});
