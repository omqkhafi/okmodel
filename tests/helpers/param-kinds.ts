/**
 * The JS value kinds a raw or fragment lane could be handed.
 *
 * `WireValue` says `string | null`. These are the values a caller can still pass, so a test can ask
 * what each lane does with every one of them.
 */

/** One kind of value, with a fresh instance on each call. */
export type Kind = { readonly name: string; readonly value: () => unknown };

export const KIND = {
  int: { name: "integer 42", value: () => 42 },
  negativeZero: { name: "integer -0", value: () => -0 },
  float: { name: "float 1.5", value: () => 1.5 },
  sum: { name: "float 0.1+0.2", value: () => 0.1 + 0.2 },
  big: { name: "float 1e21", value: () => 1e21 },
  nan: { name: "NaN", value: () => Number.NaN },
  bigint: { name: "bigint 2^53+1", value: () => 9_007_199_254_740_993n },
  yes: { name: "boolean true", value: () => true },
  no: { name: "boolean false", value: () => false },
  date: { name: "Date", value: () => new Date("2024-02-29T23:59:59.123Z") },
  badDate: { name: "Date invalid", value: () => new Date("nope") },
  bytes: { name: "Uint8Array", value: () => new Uint8Array([0xde, 0xad, 0x00, 0x27]) },
  buffer: { name: "Buffer", value: () => Buffer.from([0xde, 0xad, 0x00, 0x27]) },
  object: { name: "plain object", value: () => ({ a: 1, b: "it's" }) },
  numbers: { name: "array of numbers", value: () => [1, 2, 3] },
  strings: { name: "array of strings", value: () => ["a", 'b"c', "d,e", "{f}", "it's"] },
  empty: { name: "empty array", value: () => [] },
  nothing: { name: "null", value: () => null },
  missing: { name: "undefined", value: () => undefined },
  text: { name: "string x", value: () => "x" },
} satisfies Record<string, Kind>;
