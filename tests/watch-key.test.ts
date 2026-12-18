/** The key a live read shares and hashes by tells every filter and value apart. */

import { expect, test } from "bun:test";

import { between, eq, gte, inList, lt, notIn } from "../src/dialects/pg/index.js";
import { keyOf } from "../src/runtime/watch-key.js";

test("the same value under a different operator gives a different key", () => {
  expect(keyOf({ id: gte(2) })).not.toBe(keyOf({ id: lt(2) }));
  expect(keyOf({ id: inList([1, 2]) })).not.toBe(keyOf({ id: notIn([1, 2]) }));
  expect(keyOf({ id: eq(2) })).not.toBe(keyOf({ id: gte(2) }));
  expect(keyOf({ id: gte(2) })).toBe(keyOf({ id: gte(2) }));
  expect(keyOf({ id: between(1, 2) })).not.toBe(keyOf({ id: between(1, 3) }));
});

test("dates and bigints keep their value", () => {
  expect(keyOf({ at: gte(new Date(1000)) })).not.toBe(keyOf({ at: gte(new Date(2000)) }));
  expect(keyOf({ at: gte(new Date(1000)) })).toBe(keyOf({ at: gte(new Date(1000)) }));
  expect(keyOf({ n: 1n })).not.toBe(keyOf({ n: 2n }));
  expect(keyOf({ n: 1n })).not.toBe(keyOf({ n: 1 }));
  expect(keyOf({ n: 1n })).not.toBe(keyOf({ n: "1" }));
  expect(keyOf(new Date(Number.NaN))).toBe("DNaN");
});

test("bytes are hex, toJSON values are their JSON, other instances are never shared", () => {
  expect(keyOf(Buffer.from([1, 2]))).toBe(keyOf(new Uint8Array([1, 2])));
  expect(keyOf(new Uint8Array([1, 2]))).not.toBe(keyOf(new Uint8Array([1, 3])));
  class Money {
    readonly v: string;
    constructor(v: string) {
      this.v = v;
    }
    toJSON(): string {
      return this.v;
    }
  }
  expect(keyOf(new Money("1.5"))).toBe(keyOf(new Money("1.5")));
  expect(keyOf(new Money("1.5"))).not.toBe(keyOf(new Money("2")));
  class Opaque {}
  const one = new Opaque();
  expect(keyOf(one)).toBe(keyOf(one));
  expect(keyOf(new Opaque())).not.toBe(keyOf(new Opaque()));
});

test("object key order does not matter, and nesting is kept", () => {
  expect(keyOf({ a: 1, b: [1, { c: 2 }] })).toBe(keyOf({ b: [1, { c: 2 }], a: 1 }));
  expect(keyOf({ a: [1, 2] })).not.toBe(keyOf({ a: [2, 1] }));
});
