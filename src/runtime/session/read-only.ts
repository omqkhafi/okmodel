/**
 * The hook of the client `connect({ readOnly })` opens: all a session loads for the option.
 *
 * It reads the option, refuses the calls that write (OKM1711), and stands in for the client's pool.
 * The `READ ONLY` pool and the startup check are in `read-only-check.ts`, imported only when the
 * option is set.
 * See decision:a-read-only-client-runs-every-unit-read-only.
 */

import type { DriverPool } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { ReadOnlyState } from "./read-only-check.js";

/** What a read-only client carries on its session. */
export type ReadOnly = {
  /** The view role `readOnly: { role }` named. */
  readonly role?: string;
  /** The check state, once its chunk has loaded. */
  readonly load: () => Promise<ReadOnlyState>;
  /** A pool that runs each unit of `inner` in a `READ ONLY` transaction. */
  readonly pool: (inner: DriverPool) => DriverPool;
  /** OKM1711 for one operation. */
  readonly refused: (operation: string) => OkmError;
  /** Replaces the methods of a finished table handle that write. */
  readonly table: (api: Record<string, unknown>, reject: (error: unknown) => unknown) => void;
};

// One `import()` per module: Bun can run the callbacks of two out of order.
let checkModule: Promise<typeof import("./read-only-check.js")> | undefined;

const WRITES = ["update", "delete", "sync", "move", "archive", "restore", "refresh", "until"];

/**
 * OKM1711. The client is read-only and nothing was sent.
 *
 * @param operation - The refused call, which `fields().operation` also holds
 */
export function refusedWrite(operation: string): OkmError {
  return new OkmError("OKM1711", `This client is read-only, so ${operation} is refused.`, {
    kind: "forbidden",
    fields: { operation },
    fix: { summary: "Use a client opened without readOnly to write. Read with this one." },
  });
}

function readRole(value: unknown): string | undefined {
  if (value === true) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue("connect()", "the option `readOnly`", value, "Pass true, or { role }.");
  }
  closedKeys("connect({ readOnly })", value, ["role"]);
  const role = (value as { readonly role?: unknown }).role;
  if (typeof role !== "string" || role.length === 0) {
    refuseValue(
      "connect({ readOnly })",
      "the option `role`",
      role,
      "Pass the SQL name of the reporting role.",
    );
  }
  return role;
}

/** The driver's pool, answering through the `READ ONLY` one once its chunk has loaded. */
function lazyPool(inner: DriverPool, load: () => Promise<ReadOnlyState>): DriverPool {
  let opened: Promise<DriverPool> | undefined;
  const real = (): Promise<DriverPool> => (opened ??= load().then((state) => state.pool(inner)));
  // Own copies of the pool's members, so a spread of this pool keeps them. The prototype keeps the rest.
  return Object.assign(Object.create(inner) as DriverPool, inner, {
    reserve: async () => (await real()).reserve!(),
    execute: async (...args: Parameters<DriverPool["execute"]>) => (await real()).execute(...args),
    batch: async (...args: Parameters<DriverPool["batch"]>) => (await real()).batch(...args),
    stream: (...args: Parameters<NonNullable<DriverPool["stream"]>>) =>
      (async function* () {
        yield* (await real()).stream!(...args);
      })(),
    listen: undefined,
  }) as DriverPool;
}

/**
 * Builds the read-only hook of one client and starts loading its check.
 *
 * @param value - `true`, or `{ role }`
 * @param model - The connected schema's tables
 * @returns What the client keeps on its session
 * @throws OkmError OKM1120 for another value
 */
export function openReadOnly(
  value: unknown,
  model: Readonly<Record<string, { readonly ref: string }>>,
): ReadOnly {
  const role = readRole(value);
  let loaded: Promise<ReadOnlyState> | undefined;
  const load = (): Promise<ReadOnlyState> =>
    (loaded ??= (checkModule ??= import("./read-only-check.js")).then((mod) =>
      mod.readOnlyState(role, model),
    ));
  return {
    ...(role !== undefined ? { role } : {}),
    load,
    pool: (inner) => lazyPool(inner, load),
    refused: refusedWrite,
    table(api, reject) {
      if (typeof api.insert === "function") {
        api.insert = (_data: unknown, options?: { readonly onConflict?: unknown }) =>
          reject(refusedWrite(options?.onConflict === undefined ? "insert" : "upsert"));
      }
      for (const name of WRITES) {
        if (typeof api[name] === "function") api[name] = () => reject(refusedWrite(name));
      }
      // A subscription cannot hold a refusal, so `watch` throws at the call.
      if (typeof api.watch === "function") {
        api.watch = () => {
          throw refusedWrite("watch");
        };
      }
    },
  };
}
