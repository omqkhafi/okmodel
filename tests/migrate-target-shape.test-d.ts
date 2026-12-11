/**
 * `baseline`, `provision`, and `ensureHead` take one options object.
 */

import { expectTypeOf } from "expect-type";

import {
  baseline,
  ensureHead,
  provision,
  type BaselineOptions,
  type EnsureHeadOptions,
  type EnsureHeadResult,
  type ProvisionOptions,
} from "../src/tooling/migrate/index.js";

expectTypeOf<NonNullable<Parameters<typeof baseline>[0]>>().toEqualTypeOf<BaselineOptions>();
expectTypeOf<ReturnType<typeof baseline>>().resolves.toBeString();

expectTypeOf<NonNullable<Parameters<typeof provision>[0]>>().toEqualTypeOf<ProvisionOptions>();
expectTypeOf<ReturnType<typeof provision>>().resolves.toBeString();

expectTypeOf<Parameters<typeof ensureHead>[0]>().toEqualTypeOf<EnsureHeadOptions>();
expectTypeOf<ReturnType<typeof ensureHead>>().resolves.toEqualTypeOf<EnsureHeadResult>();

const baselineOptions = {
  target: "prod",
  project: ".",
  allowProtected: true,
} satisfies BaselineOptions;

const provisionOptions = { target: "prod", project: "." } satisfies ProvisionOptions;

const head = { url: "postgres://localhost/db", allowProtected: true } satisfies EnsureHeadOptions;

// @ts-expect-error a string is the old positional target
const _oldBaseline: Parameters<typeof baseline>[0] = "prod";

// @ts-expect-error a string is the old positional target
const _oldProvision: Parameters<typeof provision>[0] = "prod";

// @ts-expect-error ensureHead takes url inside the object
const _oldHead: Parameters<typeof ensureHead>[0] = "postgres://localhost/db";

void baselineOptions;
void provisionOptions;
void head;
void _oldBaseline;
void _oldProvision;
void _oldHead;
