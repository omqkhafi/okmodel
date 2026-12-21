/**
 * The uuid codec on one value, in nanoseconds per call.
 *
 * `decode` is what every uuid read runs. The `before` row is the earlier decoder, which lowercased
 * every value before the test. Nothing fails on the numbers: they move with the machine.
 */

import { decodeUuid, encodeUuid } from "../../../src/dialects/pg/keys.js";

const LOWER = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const UPPER = LOWER.toUpperCase();
const PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function before(wire: string): string {
  const text = wire.toLowerCase();
  if (!PATTERN.test(text)) throw new Error("uuid");
  return text;
}

/** Median nanoseconds per call over several rounds. */
function measure(run: (value: string) => string, value: string, rounds = 9, ops = 400_000): number {
  let sink = 0;
  for (let i = 0; i < ops; i++) sink += run(value).length;
  const times: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const start = performance.now();
    for (let i = 0; i < ops; i++) sink += run(value).length;
    times.push(((performance.now() - start) * 1e6) / ops);
  }
  times.sort((a, b) => a - b);
  if (sink < 0) throw new Error("unreachable");
  return times[Math.floor(times.length / 2)] as number;
}

/** Prints one line per codec path. */
export function benchUuidCodec(): void {
  const rows: [string, number][] = [
    ["decode lowercase (before)", measure(before, LOWER)],
    ["decode lowercase", measure(decodeUuid, LOWER)],
    ["decode uppercase", measure(decodeUuid, UPPER)],
    ["encode lowercase", measure((value) => encodeUuid(value), LOWER)],
  ];
  for (const [name, ns] of rows) console.log(`uuid codec ${name.padEnd(26)} ${ns.toFixed(1)} ns`);
}

if (import.meta.main) benchUuidCodec();
