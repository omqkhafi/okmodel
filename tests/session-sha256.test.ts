/** The signed session's own SHA-256 and HMAC against `node:crypto`, which it does not use. */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { expect, test } from "bun:test";

import { hex, hmac, pads, sha256 } from "../src/runtime/session/sha256.js";
import { createSigner } from "../src/runtime/session/signed.js";

// Shorter than a block, one block, and longer than a block, which is hashed first.
const KEYS = [32, 64, 65, 200].map((length) => randomBytes(length));

function check(data: Uint8Array, key: Uint8Array = KEYS[0] as Uint8Array): void {
  expect(hex(sha256(data))).toBe(createHash("sha256").update(data).digest("hex"));
  expect(hex(hmac(pads(key))(data))).toBe(createHmac("sha256", key).update(data).digest("hex"));
}

test("every length from 0 to 200, and 1,000 and 10,000 bytes", () => {
  const lengths = [...Array.from({ length: 201 }, (_, at) => at), 1_000, 10_000];
  for (const length of lengths) {
    const data = randomBytes(length);
    for (const key of KEYS) check(data, key);
  }
});

test("multi-byte text", () => {
  for (const text of ["é", "مرحبا بالعالم", "日本語".repeat(30), "a👩‍👩‍👧b".repeat(17)]) {
    check(new TextEncoder().encode(text));
  }
});

test("1,000 random inputs, some of them views into a larger buffer", () => {
  for (let at = 0; at < 1_000; at += 1) {
    const [skip = 0, a = 0, b = 0] = randomBytes(3);
    const data = randomBytes(skip + a + b).subarray(skip);
    check(data, KEYS[at % KEYS.length] as Uint8Array);
  }
});

test("two signers used in turn do not disturb each other", () => {
  const keys = ["first-signing-key-0123456789abcdefgh", "second-signing-key-0123456789abcdefg"];
  const signers = keys.map((key) => createSigner({ keys: [key], maxAge: 30_000 }, new Set()));
  for (let at = 0; at < 20; at += 1) {
    const which = at % 2;
    const text = signers[which]?.sign({ value: "t".repeat(at * 11 + 1) }, undefined, at) ?? "";
    const [, signature, ...body] = text.split(".");
    expect(signature).toBe(
      createHmac("sha256", keys[which] as string)
        .update(body.join("."))
        .digest("hex"),
    );
  }
});
