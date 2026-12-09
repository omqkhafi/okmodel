/**
 * `statementFingerprint` is FNV-1a over UTF-16 code units, 64 bits wide.
 *
 * The implementation keeps the state in two 32-bit halves. This file holds it equal to the
 * `BigInt` definition, because the fingerprint is the `db.query.summary` of a span and a
 * dashboard groups by it.
 */

import { expect, test } from "bun:test";

import { statementFingerprint } from "../src/runtime/plan.js";

function reference(key: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `Q_${hash.toString(16).padStart(16, "0")}`;
}

test("the fingerprint of the empty text is the FNV-1a offset basis", () => {
  expect(statementFingerprint("")).toBe("Q_cbf29ce484222325");
});

test("a statement's fingerprint is the BigInt definition's", () => {
  const texts = [
    "a",
    'select t."id" from "wc_items" t where t."id" = $1 limit 2',
    'insert into "kv" ("namespace", "key", "value") values ($1::text, $2::text, $3::text) on conflict ("namespace", "key") do update set "value" = excluded."value" returning *',
    "ünï 日本 😀",
    "\u0000￿\ud800",
  ];
  for (const text of texts) expect(statementFingerprint(text)).toBe(reference(text));
});

test("a thousand pseudo-random texts, 7-bit, 8-bit and 16-bit, fingerprint as the BigInt definition does", () => {
  let seed = 0x2545f491;
  const next = (): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  for (let round = 0; round < 1_000; round += 1) {
    const width = [128, 256, 65_536][round % 3] as number;
    const units = Array.from({ length: next() % 400 }, () => next() % width);
    const text = String.fromCharCode(...units);
    expect(statementFingerprint(text)).toBe(reference(text));
  }
});
