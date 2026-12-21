/**
 * `okid` and `crypto.randomUUID` on one call, in nanoseconds per call.
 *
 * `okid` draws bytes from a 16 KiB pool that one `crypto.getRandomValues` call refills, so the
 * default form runs near `randomUUID`. The `before` row is the earlier minter, which asked the
 * CSPRNG for a new array on every call. Nothing fails on the numbers: they move with the machine.
 */

import { okid } from "../../../src/runtime/ids/okid.js";
import { OKID_DEFAULT_CHARS } from "../../../src/runtime/ids/okid-shared.js";

function before(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) out += OKID_DEFAULT_CHARS[bytes[i]! & 63]!;
  return out;
}

/** Median nanoseconds per call over several rounds. */
function measure(run: () => string, rounds = 9, ops = 300_000): number {
  let sink = 0;
  for (let i = 0; i < ops; i++) sink += run().length;
  const times: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const start = performance.now();
    for (let i = 0; i < ops; i++) sink += run().length;
    times.push(((performance.now() - start) * 1e6) / ops);
  }
  times.sort((a, b) => a - b);
  if (sink < 0) throw new Error("unreachable");
  return times[Math.floor(times.length / 2)] as number;
}

/** Prints one line per id form. */
export function benchOkid(): void {
  const rows: [string, number][] = [
    ["crypto.randomUUID", measure(() => crypto.randomUUID())],
    ["okid() (before)", measure(() => before(21))],
    ["okid()", measure(() => okid())],
    ["okid(32)", measure(() => okid(32))],
    ["okid({ prefix })", measure(() => okid({ prefix: "usr_" }))],
    ["okid({ sortable })", measure(() => okid({ sortable: true }))],
    ["okid({ lookAlikes: false })", measure(() => okid({ lookAlikes: false }))],
  ];
  for (const [name, ns] of rows) console.log(`okid ${name.padEnd(28)} ${ns.toFixed(1)} ns`);
}

if (import.meta.main) benchOkid();
