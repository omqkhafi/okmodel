/**
 * `open()` takes `idleTimeout` and refuses a key it does not take.
 *
 * These checks throw before a connection is opened.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { mappedIdleSeconds } from "../src/adapters/pg/bunsql.js";
import { open as openBun } from "../src/runtime/pg/bun.js";
import { Neon, open as openNeon } from "../src/runtime/pg/neon.js";
import { open as openPg } from "../src/runtime/pg/pg.js";
import { open as openPostgres } from "../src/runtime/pg/postgresjs.js";

const url = "postgres://okm:okm@127.0.0.1:1/none";

test("open() refuses an unknown key and idleTimeoutMs", () => {
  for (const open of [openPostgres, openPg, openBun]) {
    const unknown = { url, bogusKey: true } as { url: string };
    const renamed = { url, idleTimeoutMs: 1_000 } as { url: string };
    expect(() => open(unknown)).toThrow(OkmError);
    try {
      open(unknown);
    } catch (error) {
      expect(error).toBeInstanceOf(OkmError);
      if (error instanceof OkmError) expect(error.code).toBe("OKM1120");
    }
    try {
      open(renamed);
    } catch (error) {
      expect(error).toBeInstanceOf(OkmError);
      if (!(error instanceof OkmError)) continue;
      expect(error.code).toBe("OKM1120");
      expect(error.message).toContain("`idleTimeoutMs`");
      expect(error.fix.summary).toContain("`idleTimeout`");
    }
    expect(() => open({ url, idleTimeout: "nope" })).toThrow(OkmError);
  }
});

test("open() accepts idleTimeout as a duration without opening a socket", () => {
  const postgres = openPostgres({ url, idleTimeout: "30s" });
  const pg = openPg({ url, idleTimeout: 0 });
  const bun = openBun({ url, idleTimeout: "1s" });
  void postgres.close();
  void pg.close();
  void bun.close();
});

test("Neon HTTP open refuses idleTimeout with OKM1111 and an unknown key with OKM1120", async () => {
  const idle = await openNeon({
    url,
    transport: Neon.http,
    idleTimeout: "1s",
  }).then(
    () => {
      throw new Error("expected OKM1111");
    },
    (error: unknown) => error,
  );
  expect(idle).toBeInstanceOf(OkmError);
  if (idle instanceof OkmError) {
    expect(idle.code).toBe("OKM1111");
    expect(idle.message).toContain("`idleTimeout`");
  }
  const unknown = await openNeon({ url, transport: Neon.http, bogusKey: true } as {
    url: string;
    transport: typeof Neon.http;
  }).then(
    () => {
      throw new Error("expected OKM1120");
    },
    (error: unknown) => error,
  );
  expect(unknown).toBeInstanceOf(OkmError);
  if (unknown instanceof OkmError) expect(unknown.code).toBe("OKM1120");
});

test("Bun.sql maps idleTimeout onto seconds", () => {
  expect(mappedIdleSeconds({ url, idleTimeout: "2s" })).toBe(2);
  expect(mappedIdleSeconds({ url, idleTimeout: 1_500 })).toBe(1.5);
  expect(mappedIdleSeconds({ url, idleTimeout: 0 })).toBe(0);
  expect(mappedIdleSeconds({ url })).toBe(30);
});
