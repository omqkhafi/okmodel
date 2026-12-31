/**
 * A pool that records every statement sent to the driver.
 *
 * `expectQueries` counts this log. Transaction control is left out (D199).
 * The runtime logger records errors only, and `observe` records notices and
 * transaction phases, not statement text, so the count wraps the pool.
 */

import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import { forwardDiscard } from "../../runtime/discard.js";

/** One statement that reached the driver. */
type Recorded = {
  readonly text: string;
  readonly params: readonly WireValue[];
};

/** A recording pool and its log. */
type Recording = {
  readonly pool: DriverPool;
  /** Every statement since the pool was wrapped, in the order sent. */
  readonly log: Recorded[];
};

/**
 * Every member of `T`, `undefined` where the inner object has none.
 *
 * A wrapper is written as this type, so a member added to the driver contract fails to compile
 * here until the wrapper passes it on.
 */
type EveryMember<T> = { readonly [K in keyof T]-?: T[K] | undefined };

/** The members the inner object has. An absent optional member stays absent. */
function present<T extends object>(members: EveryMember<T>): T {
  return Object.fromEntries(
    Object.entries(members).filter(([, member]) => member !== undefined),
  ) as T;
}

/**
 * Reports whether `text` only frames a transaction.
 *
 * Not counted: `BEGIN`, `START TRANSACTION`, `COMMIT`, `END`, `ROLLBACK`,
 * `ROLLBACK TO`, `SAVEPOINT`, `RELEASE SAVEPOINT`, `SET TRANSACTION`,
 * `SET LOCAL`, and `SET SESSION CHARACTERISTICS`. A data statement is counted,
 * including one that runs inside a transaction.
 *
 * @param text - Statement text
 * @returns Whether the statement is transaction control
 */
export function isTransactionControl(text: string): boolean {
  const command = text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim()
    .replace(/;\s*$/, "")
    .trim()
    .toLowerCase();
  if (/^(?:begin|start\s+transaction)(?:\s|$)/.test(command)) return true;
  if (command === "commit" || command === "commit work" || command === "end") return true;
  if (command === "rollback" || command === "rollback work") return true;
  if (command.startsWith("rollback to")) return true;
  if (command.startsWith("savepoint ") || command === "savepoint") return true;
  if (command.startsWith("release savepoint ") || command.startsWith("release ")) return true;
  if (/^set\s+transaction\b/.test(command)) return true;
  if (/^set\s+local\b/.test(command)) return true;
  if (/^set\s+session\s+characteristics\b/.test(command)) return true;
  return false;
}

/**
 * Reports whether `text` is the `set_config(..., true)` statement a scoped unit starts with.
 *
 * `rlsTenancy` and `sessionSettings` send it. It is not a query of the test.
 *
 * @param text - Statement text
 * @returns Whether every column of the `select` is a transaction-local `set_config`
 */
export function isScopePrelude(text: string): boolean {
  return PRELUDE.test(text);
}

const SET_CONFIG = String.raw`set_config\((?:\$\d+|'app\.[a-z]+'), (?:\$\d+|'on'), true\)`;
const PRELUDE = new RegExp(`^select ${SET_CONFIG}(?:, ${SET_CONFIG})*$`);

/**
 * Wraps a pool so each statement is logged.
 *
 * Symbol markers on the pool are copied onto the wrapper. Bun.sql keeps the
 * named-statement feature on `Symbol.for("okm.statements")`, and the client
 * reads that marker from the pool it is given
 * (decision:testing-keeps-a-named-pool-and-okm2132-follows-scope).
 *
 * @param pool - The real pool
 * @returns The wrapped pool and its log
 */
export function record(pool: DriverPool): Recording {
  const log: Recorded[] = [];
  const note = (statement: Statement): void => {
    log.push({ text: statement.text, params: statement.params ?? [] });
  };
  const wrapConnection = (connection: DriverConnection): DriverConnection =>
    forwardDiscard(
      {
        ...connection,
        ...present<DriverConnection>({
          execute(text: string, params?: readonly WireValue[], options?: ExecuteOptions) {
            note({ text, ...(params !== undefined ? { params } : {}) });
            return connection.execute(text, params, options);
          },
          batch(statements: readonly Statement[], options?: ExecuteOptions) {
            for (const statement of statements) note(statement);
            return connection.batch(statements, options);
          },
          release: () => connection.release(),
          cancel: connection.cancel && (() => connection.cancel!()),
        }),
      },
      connection,
    );
  const wrapped = present<DriverPool>({
    capabilities: pool.capabilities,
    execute(
      text: string,
      params?: readonly WireValue[],
      options?: ExecuteOptions,
    ): Promise<ExecuteResult> {
      note({ text, ...(params !== undefined ? { params } : {}) });
      return pool.execute(text, params, options);
    },
    batch(statements: readonly Statement[], options?: ExecuteOptions) {
      for (const statement of statements) note(statement);
      return pool.batch(statements, options);
    },
    reserve: pool.reserve && (async () => wrapConnection(await pool.reserve!())),
    describe:
      pool.describe &&
      ((text: string, params?: readonly WireValue[]) => pool.describe!(text, params)),
    stream:
      pool.stream &&
      ((text: string, params?: readonly WireValue[]) => {
        note({ text, ...(params !== undefined ? { params } : {}) });
        return pool.stream!(text, params);
      }),
    listen:
      pool.listen &&
      ((channel: string, onNotify: (payload: string) => void) => pool.listen!(channel, onNotify)),
    cancel: pool.cancel && (() => pool.cancel!()),
    outcome: pool.outcome && ((id: string, timeout: number) => pool.outcome!(id, timeout)),
    stats: () => pool.stats(),
    close: () => pool.close(),
  });
  copyMarkers(pool, wrapped);
  return { pool: wrapped, log };
}

/**
 * Copies symbol markers onto the wrapped pool.
 *
 * A fresh object drops them. The named-statement marker is one of those
 * symbols, so a client built on the wrapper would otherwise stay unnamed.
 *
 * @param pool - The pool that was opened
 * @param wrapped - The recording wrapper
 */
function copyMarkers(pool: DriverPool, wrapped: DriverPool): void {
  for (const key of Object.getOwnPropertySymbols(pool)) {
    const descriptor = Object.getOwnPropertyDescriptor(pool, key);
    if (descriptor !== undefined) Object.defineProperty(wrapped, key, descriptor);
  }
}
