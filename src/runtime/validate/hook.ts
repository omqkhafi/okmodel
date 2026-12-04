/**
 * Table methods validation adds through the shared client hook.
 *
 * Core does not name `insert.validate`. The engine loads on the first call.
 */

import type { SchemaHookCtx } from "../../dialects/pg/model.js";
import { queryHandle } from "../client.js";
import { baseOf, validator, type Base, type Built } from "./boundary.js";
import { loadEngine, settled } from "./load.js";
import { validationGate } from "./places.js";

type Handle = Promise<unknown> & {
  sql: () => Promise<unknown>;
  expect: (count: number) => Handle;
  all: (reason: string) => Handle;
  /** Plans the write without running it. `batch` reads this. */
  "~plan": () => Promise<unknown>;
  /** Present when the underlying write exposes it. */
  inspect?: () => unknown;
};

type Write = (data: unknown, options?: object) => Handle;

/** Registration mark the write chunk reads. Absent when this module never loaded. */
const VALIDATION_HOOK = 1;

/**
 * Adds `insert.validate`, `check`, `pick`, `omit`, and the Standard Schema
 * surface when this table's validation is on.
 *
 * A client-level call has no table and does nothing. A table with validation
 * off is left as core built it.
 *
 * @param target - The table handle being built
 * @param ctx - Table name and the session
 */
export function attachValidation(target: Record<string, unknown>, ctx: SchemaHookCtx): void {
  if ((attachValidation as { readonly "~v"?: number })["~v"] !== VALIDATION_HOOK) return;
  const name = ctx.table;
  const session = ctx.session as { readonly schema?: Built } | undefined;
  const schema = session?.schema;
  if (name === undefined || schema === undefined) return;
  const base = baseOf(schema, name);
  if (base === undefined || validationGate(schema.validation, base.source) === undefined) return;
  const insert = target.insert;
  const update = target.update;
  if (typeof insert !== "function" || typeof update !== "function") return;
  target.insert = Object.assign(
    guardWrite(insert as Write, "insert", base),
    validator(base, "insert"),
  );
  target.update = Object.assign(
    guardWrite(update as Write, "update", base),
    validator(base, "update", {}, true),
  );
}

type Deliver = (ok: (handle: Handle) => void, fail: (error: unknown) => void) => void;

function guardWrite(original: Write, op: "insert" | "update", base: Base): Write {
  const wrapped = (data: unknown, options: object = {}): Handle => {
    const rest = dropValidate(options);
    if (skipped(options)) return original(data, rest);
    return chain((ok, fail) => {
      void loadEngine().then((mod) => {
        void settled(() =>
          mod.prepare(base.model, base.source, base.flag, op, data, base.tenant),
        ).then((next) => ok(original(next, rest)), fail);
      }, fail);
    });
  };
  return wrapped;
}

/**
 * A write handle that waits for validation, then forwards to the real handle.
 *
 * The real handle is a thenable. A native promise would unwrap it, so the
 * handle is stored in a slot and never passed to `resolve`. `batch` plans
 * through `~plan` after the same validation step, before any statement runs.
 *
 * @param start - Delivers the handle after validation
 * @returns A handle with `~plan`, `sql`, `expect`, and `all`
 */
function chain(start: Deliver): Handle {
  let slot: Handle | undefined;
  let pending: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    pending ??= new Promise((resolve, reject) => {
      start((handle) => {
        slot = handle;
        resolve();
      }, reject);
    });
    return pending;
  };
  const taken = (): Handle => {
    if (slot === undefined) throw new Error("Validation did not produce a write.");
    return slot;
  };
  return queryHandle(() => ready().then(() => taken()), {
    "~plan": () => ready().then(() => taken()["~plan"]()),
    sql: () => ready().then(() => taken().sql()),
    inspect() {
      return ready().then(() => {
        const inspect = taken().inspect;
        if (typeof inspect !== "function") {
          return taken().sql();
        }
        return inspect.call(taken());
      });
    },
    expect(count: number) {
      return chain((ok, fail) => {
        void ready().then(() => ok(taken().expect(count)), fail);
      });
    },
    all(reason: string) {
      return chain((ok, fail) => {
        void ready().then(() => ok(taken().all(reason)), fail);
      });
    },
  }) as Handle;
}

(attachValidation as { "~v"?: number })["~v"] = VALIDATION_HOOK;

function skipped(options: object): boolean {
  return (options as { readonly validate?: unknown }).validate === false;
}

function dropValidate(options: object): object {
  if (!("validate" in options)) return options;
  const record = options as { validate?: unknown };
  const { validate: _drop, ...rest } = record;
  return rest;
}
