import { afterEach, expect, test } from "bun:test";

import { onTopologyPorts } from "./closed-loop.js";

const program = 'const a = "55433"; const b = "55434"; const dead = "1";';
const saved = { a: process.env.OKM_REPLICA_A_PORT, b: process.env.OKM_REPLICA_B_PORT };

afterEach(() => {
  for (const [key, value] of [
    ["OKM_REPLICA_A_PORT", saved.a],
    ["OKM_REPLICA_B_PORT", saved.b],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("a program keeps the default replica ports when the topology publishes them", () => {
  delete process.env.OKM_REPLICA_A_PORT;
  delete process.env.OKM_REPLICA_B_PORT;
  expect(onTopologyPorts(program)).toBe(program);
});

test("a program follows the replica ports the topology published, and leaves other ports alone", () => {
  process.env.OKM_REPLICA_A_PORT = "39659";
  process.env.OKM_REPLICA_B_PORT = "45281";
  expect(onTopologyPorts(program)).toBe('const a = "39659"; const b = "45281"; const dead = "1";');
});
