/**
 * Several statements under one `Sync` on a node-postgres client, or a Neon WebSocket one.
 *
 * The driver's own `pipeline` mode ends each statement with its own `Sync`, so a failed `BEGIN`
 * would let the statements behind it run outside a transaction. Here the server skips everything
 * after the first failure. It is a `submit` object, the interface `pg-cursor` uses: the client
 * queues it like a query and hands it the backend messages. Every statement is unnamed.
 */

import type { ExecuteResult, Notice, Statement } from "../../contracts/driver.js";
import { EMPTY_NOTICES, resultFrom } from "./result.js";
import type { WireQuery } from "./session.js";

/** The protocol writer of a client. `pg.native` has none. */
type Writer = {
  readonly stream?: { cork?(): void; uncork?(): void };
  parse(query: { text: string }): void;
  bind(config: { values: readonly (string | null)[] }): void;
  execute(config: object): void;
  sync(): void;
  sendCopyFail(message: string): void;
};

/**
 * Whether the client can write the messages itself.
 *
 * `pg.native` has no protocol writer, and a client in `pipeline` mode refuses a `submit` object.
 *
 * @param client - A checked-out client
 * @returns `false` when statements have to be sent one by one
 */
export function canSendUnit(client: object): boolean {
  if (Reflect.get(client, "pipeline") === true) return false;
  const connection: unknown = Reflect.get(client, "connection");
  return (
    typeof connection === "object" &&
    connection !== null &&
    typeof Reflect.get(connection, "parse") === "function"
  );
}

/**
 * Sends the statements and one `Sync`.
 *
 * @param client - The checked-out client
 * @param statements - Statements in order
 * @param failed - Receives the index of the statement the server refused
 * @returns The driver results in statement order
 */
export function sendUnit(
  client: object,
  statements: readonly Statement[],
  failed: ((index: number) => void) | undefined,
): WireQuery {
  const results: { rows: unknown[]; rowCount: number | null }[] = [];
  let rows: unknown[] = [];
  let resolve: (value: unknown) => void;
  let reject: (error: unknown) => void;
  const pending = new Promise((ok, no) => {
    resolve = ok;
    reject = no;
  }) as WireQuery;
  const complete = (tag: string): void => {
    // `SELECT 1`, `INSERT 0 1`: the last number is the count. `BEGIN` has none.
    const found = / (\d+)$/.exec(tag);
    results.push({ rows, rowCount: found === null ? null : Number(found[1]) });
    rows = [];
  };
  const query = {
    // Set by the client when the pool was opened with `query_timeout`.
    callback: undefined as ((error: unknown) => void) | undefined,
    submit(connection: Writer): void {
      connection.stream?.cork?.();
      try {
        for (const statement of statements) {
          connection.parse({ text: statement.text });
          connection.bind({ values: statement.params ?? [] });
          connection.execute({});
        }
        connection.sync();
      } finally {
        connection.stream?.uncork?.();
      }
    },
    handleRowDescription(): void {},
    handleDataRow(message: { fields: unknown[] }): void {
      rows.push(message.fields);
    },
    handleCommandComplete(message: { text: string }): void {
      complete(message.text);
    },
    handleEmptyQuery(): void {
      complete("");
    },
    handlePortalSuspended(): void {},
    handleCopyData(): void {},
    handleCopyInResponse(connection: Writer): void {
      connection.sendCopyFail("okmodel does not copy inside a read unit");
    },
    handleError(error: unknown): void {
      const statement = statements[results.length];
      failed?.(results.length);
      if (typeof error === "object" && error !== null && statement && !("query" in error))
        Reflect.set(error, "query", statement.text);
      query.callback?.(error);
      reject(error);
    },
    handleReadyForQuery(): void {
      query.callback?.(null);
      resolve(results);
    },
  };
  (client as { query(submittable: typeof query): unknown }).query(query);
  return pending;
}

/**
 * Turns a unit's driver results into wire results.
 *
 * @param value - What {@link sendUnit} resolved with
 * @param notices - Notices seen during the unit
 * @param at - The result that carries them
 * @returns One result per statement
 */
export function unitResults(
  value: unknown,
  notices: readonly Notice[],
  at: number,
): ExecuteResult[] {
  return (value as unknown[]).map((one, index) =>
    resultFrom(one, index === at ? notices : EMPTY_NOTICES),
  );
}
