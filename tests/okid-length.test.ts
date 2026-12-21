/**
 * `okid` returns exactly the requested length from an unbiased alphabet, for
 * every alphabet size. A size that is not a power of two uses rejection
 * sampling, and a batch of random bytes can run out before the id is full.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { okid } from "../src/runtime/ids/okid.js";
import { OKID_SORTABLE_ALPHABET } from "../src/runtime/ids/okid-shared.js";

const GROUPS = {
  numbers: "0123456789",
  lowercase: "abcdefghijklmnopqrstuvwxyz",
  uppercase: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  symbols: "-_",
} as const;
type Group = keyof typeof GROUPS;
const GROUP_NAMES = Object.keys(GROUPS) as Group[];
const LOOK_ALIKES = "1lI0Oouv5Ss";

const DRAWS = 20_000;
const LENGTHS = [8, 21, 64] as const;
const SORTABLE_LENGTHS = [16, 21, 64] as const;

/** The 15 non-empty combinations of the four groups. */
const COMBINATIONS: readonly (readonly Group[])[] = Array.from({ length: 15 }, (_, index) =>
  GROUP_NAMES.filter((_, bit) => ((index + 1) >> bit) & 1),
);

/** The alphabet a combination must draw from, in the documented order. */
function alphabetOf(groups: readonly Group[], lookAlikes: boolean): string {
  const chars = GROUP_NAMES.filter((name) => groups.includes(name))
    .map((name) => GROUPS[name])
    .join("");
  return lookAlikes
    ? chars
    : chars
        .split("")
        .filter((char) => !LOOK_ALIKES.includes(char))
        .join("");
}

function optionsOf(groups: readonly Group[], lookAlikes: boolean, length: number) {
  return {
    length,
    lookAlikes,
    numbers: groups.includes("numbers"),
    lowercase: groups.includes("lowercase"),
    uppercase: groups.includes("uppercase"),
    symbols: groups.includes("symbols"),
  };
}

/** The encoder from before the fix: only the first `length` bytes are random. */
function legacyEncode(chars: string, length: number): string {
  const size = chars.length;
  const mask = (1 << Math.ceil(Math.log2(size))) - 1;
  const bytes = new Uint8Array(length + Math.ceil(length >> 2));
  crypto.getRandomValues(bytes.subarray(0, length));
  let out = "";
  let index = 0;
  while (out.length < length && index < bytes.length) {
    const byte = bytes[index++]!;
    if ((byte & mask) < size) out += chars[byte & mask];
  }
  return out;
}

/** Pearson chi-square of `counts` against a uniform expectation. */
function chiSquare(counts: ReadonlyMap<string, number>, chars: string): number {
  let total = 0;
  for (const count of counts.values()) total += count;
  const expected = total / chars.length;
  let sum = 0;
  for (const char of chars) sum += ((counts.get(char) ?? 0) - expected) ** 2 / expected;
  return sum;
}

/**
 * A chi-square bound for `df` degrees of freedom that sampling noise cannot
 * cross: the probability of exceeding it is below 1e-12 for every df from 1 to
 * 63. A bias of one extra character per id is far above it.
 */
function chiBound(df: number): number {
  return df + 8 * Math.sqrt(2 * df) + 40;
}

function tally(ids: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) for (const char of id) counts.set(char, (counts.get(char) ?? 0) + 1);
  return counts;
}

describe("okid length and alphabet over every option combination", () => {
  for (const groups of COMBINATIONS) {
    for (const lookAlikes of [true, false]) {
      for (const length of LENGTHS) {
        const title = `${groups.join("+")} lookAlikes=${lookAlikes} length=${length}`;
        test(title, () => {
          const allowed = alphabetOf(groups, lookAlikes);
          const options = optionsOf(groups, lookAlikes, length);
          const counts = new Map<string, number>();
          for (let draw = 0; draw < DRAWS; draw += 1) {
            const id = okid(options);
            if (id.length !== length) expect(id).toHaveLength(length);
            for (const char of id) {
              if (!allowed.includes(char)) expect(allowed).toContain(char);
              counts.set(char, (counts.get(char) ?? 0) + 1);
            }
          }
          expect(counts.size).toBe(allowed.length);
          expect(chiSquare(counts, allowed)).toBeLessThan(chiBound(allowed.length - 1));
        });
      }
    }
  }
});

describe("okid sortable", () => {
  for (const lookAlikes of [true, false]) {
    for (const length of SORTABLE_LENGTHS) {
      test(`sortable lookAlikes=${lookAlikes} length=${length}`, () => {
        // Sortable ignores the alphabet toggles, so the narrowest set is passed.
        const options = {
          length,
          lookAlikes,
          sortable: true,
          numbers: false,
          uppercase: false,
          symbols: false,
        };
        const before = Date.now();
        for (let draw = 0; draw < DRAWS; draw += 1) {
          const id = okid(options);
          expect(id).toHaveLength(length);
          const stamp = id.slice(0, 8);
          const body = id.slice(8);
          if (body.length !== length - 8) expect(body).toHaveLength(length - 8);
          for (const char of id) {
            if (!OKID_SORTABLE_ALPHABET.includes(char)) {
              expect(OKID_SORTABLE_ALPHABET).toContain(char);
            }
          }
          if (draw === 0) {
            let ms = 0;
            for (const char of stamp) ms = ms * 64 + OKID_SORTABLE_ALPHABET.indexOf(char);
            expect(ms).toBeGreaterThanOrEqual(before);
            expect(ms).toBeLessThanOrEqual(Date.now());
          }
        }
      });
    }
  }
});

describe("okid when a draw from the byte pool is used up", () => {
  const real = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  afterEach(() => {
    globalThis.crypto.getRandomValues = real;
    // The stubbed pool still holds its fixed bytes: use them up so later tests draw real ones.
    for (let index = 0; index < 130; index += 1) okid(128);
  });

  /**
   * Replaces the random source and draws default ids until the pool refills from it.
   * That id took bytes 0 to 20, so the next draw starts at byte 21 of the stubbed pool.
   */
  function stubPool(fill: (index: number) => number): () => number {
    let calls = 0;
    globalThis.crypto.getRandomValues = ((view: Uint8Array) => {
      calls += 1;
      for (let index = 0; index < view.length; index += 1) view[index] = fill(index);
      return view;
    }) as typeof globalThis.crypto.getRandomValues;
    while (calls === 0) okid();
    return () => calls;
  }

  const digitsOnly = { length: 8, lowercase: false, uppercase: false, symbols: false };
  // Digits use mask 15, so 0xff is rejected. Eight digits ask the pool for 20 bytes at a time.
  const FIRST_DRAW_END = 41;

  test("a first draw that is all rejected bytes is replaced, no zero byte is read", () => {
    const calls = stubPool((index) => (index < FIRST_DRAW_END ? 0xff : ((index - 41) % 9) + 1));
    const id = okid(digitsOnly);
    expect(id).toBe("12345678");
    expect(id).not.toContain("0");
    expect(calls()).toBe(1);
  });

  test("accepted bytes of a used-up draw are kept and the id continues from the next bytes", () => {
    stubPool((index) => {
      if (index < 21) return 0;
      if (index < 24) return index - 21 + 1;
      return index < FIRST_DRAW_END ? 0xff : ((index - 41) % 9) + 1;
    });
    const id = okid(digitsOnly);
    expect(id).toBe("12312345");
    expect(id).toHaveLength(8);
    expect(id).not.toContain("0");
  });
});

describe("okid uniformity on an alphabet that is not a power of two", () => {
  // Numbers, lowercase and uppercase without look-alikes: 51 characters, the
  // closest the public options come to 50. The bound is 170 on 50 degrees of freedom.
  const CHARS = alphabetOf(["numbers", "lowercase", "uppercase"], false);
  const BOUND = chiBound(CHARS.length - 1);
  const IDS = 12_000;
  const LENGTH = 21;

  test("every character is equally likely over more than 200,000 characters", () => {
    expect(CHARS).toHaveLength(51);
    const options = optionsOf(["numbers", "lowercase", "uppercase"], false, LENGTH);
    const ids = Array.from({ length: IDS }, () => okid(options));
    expect(IDS * LENGTH).toBeGreaterThan(200_000);
    expect(chiSquare(tally(ids), CHARS)).toBeLessThan(BOUND);
  });

  test("control: the encoder from before the fix fails the same check", () => {
    const ids = Array.from({ length: IDS }, () => legacyEncode(CHARS, LENGTH));
    expect(chiSquare(tally(ids), CHARS)).toBeGreaterThan(BOUND);
    expect(ids.some((id) => id.length < LENGTH)).toBe(true);
  });
});
