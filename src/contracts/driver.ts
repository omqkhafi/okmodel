/**
 * Driver contract (spec §4.2). Types only: this module has no runtime.
 *
 * Adapters implement these shapes. Values cross the boundary as wire text.
 * Codecs stay in the dialect.
 */

/** How a driver runs transactions. Atomic `batch` is not a mode. */
export type TransactionSupport = "interactive" | "batch" | "none";

/**
 * Execution capabilities for one driver.
 *
 * The fields follow spec §4. Atomic `batch` is required on every driver and
 * is not a flag.
 */
export type DriverCapabilities = {
  /** `reserve` exists only when this is `"interactive"`. */
  readonly transactions: TransactionSupport;
  /** The driver can open a server cursor. `.stream()` does not read this flag. */
  readonly stream: boolean;
  /** `LISTEN` / `NOTIFY`. */
  readonly listen: boolean;
  /** An in-flight statement can be aborted. */
  readonly cancel: boolean;
};

/** A Postgres wire value. Null is SQL NULL. */
export type WireValue = string | null;

/** One statement. `$1` is `params[0]`. */
export type Statement = {
  readonly text: string;
  /** Wire parameters. Omitted when the statement has none. */
  readonly params?: readonly WireValue[];
};

/** A server notice, normalised from the driver's own notice object. */
export type Notice = {
  readonly severity: string;
  readonly code?: string;
  readonly message: string;
};

/**
 * Result of one statement.
 *
 * `count` is the affected-row count the caller sees. `reported` is the
 * command-tag count the driver gave, or null when the driver gave none.
 * Absent on fixtures that only set `count`. `rows` are wire text.
 */
export type ExecuteResult = {
  readonly rows: readonly (readonly WireValue[])[];
  readonly count: number;
  /** Command-tag count. Null when the driver reported none. */
  readonly reported?: number | null;
  readonly notices: readonly Notice[];
};

/**
 * Per-call cancellation and deadline.
 *
 * The fields follow spec §4.2 and §15.
 */
export type ExecuteOptions = {
  /** Abort the call. An abort is kind `cancelled`. */
  readonly signal?: AbortSignal;
  /**
   * Milliseconds for the whole call.
   *
   * A deadline is kind `timeout`.
   */
  readonly timeout?: number;
  /**
   * Read routing hint.
   *
   * Drivers ignore it. A topology router reads it. Absent, the router
   * classifies the statement.
   */
  readonly route?: "primary" | "replica";
  /**
   * The caller declares this statement a typed read that may be sent again
   * after a lost connection.
   *
   * Only Bun.sql reads it. Absent, a statement is sent once.
   */
  readonly replay?: true;
};

/**
 * One result field from a describe.
 *
 * `tableOid` and `attnum` are zero when the output is not a simple column
 * reference. The name is the server's name, including an `!` or `?` suffix.
 */
export type DescribeField = {
  /** Result column name. */
  readonly name: string;
  /** Column type OID. */
  readonly typeOid: number;
  /** Source table OID. Zero when the output is not a simple column reference. */
  readonly tableOid: number;
  /** `pg_attribute.attnum`. Zero when `tableOid` is zero. */
  readonly attnum: number;
};

/**
 * Column names, parameter OIDs, and result fields from a describe.
 *
 * `columns` and `parameterCount` stay. `parameters` are type OIDs in `$1`
 * order. `fields` is one entry per result column.
 */
export type DescribeResult = {
  readonly columns: readonly string[];
  readonly parameterCount: number;
  /** Parameter type OIDs, in `$1` order. */
  readonly parameters: readonly number[];
  /** Result fields, including table OID and attnum. */
  readonly fields: readonly DescribeField[];
};

/**
 * Pool counters for selection strategies.
 *
 * The counters follow spec §4.2.
 */
export type DriverStats = {
  readonly size: number;
  readonly idle: number;
  readonly inflight: number;
  readonly waiting: number;
};

/**
 * Why a call ended before a statement result.
 *
 * D124 records the three kinds. `outcome_unknown` means a commit was sent and
 * the result never arrived.
 * The dialect maps it to OKM1401. Adapters do not construct `OkmError`.
 */
export type DriverFailureKind = "timeout" | "cancelled" | "outcome_unknown";

/**
 * Fields on {@link DriverError}.
 *
 * `batchIndex` is the failing statement, or `null` when the failure is the
 * commit itself (a deferred constraint). `kind` is set for a timeout, an
 * abort, or a commit whose result never arrived, and is absent on a database
 * error.
 */
export type DriverErrorFields = {
  readonly sqlstate?: string;
  readonly constraint?: string;
  readonly table?: string;
  readonly column?: string;
  readonly detail?: string;
  /** Server HINT. */
  readonly hint?: string;
  readonly cause?: unknown;
  readonly batchIndex?: number | null;
  readonly kind?: DriverFailureKind;
};

/**
 * A connection checked out of a pool.
 *
 * Present when `transactions` is `"interactive"`. `batch` on a connection
 * that already has a transaction uses a savepoint and does not commit the
 * outer transaction (D124).
 */
export type DriverConnection = {
  /** Runs one statement on this connection. */
  execute(
    text: string,
    params?: readonly WireValue[],
    options?: ExecuteOptions,
  ): Promise<ExecuteResult>;

  /** Atomic batch. Inside a transaction this is a savepoint and does not commit the outer one. */
  batch(
    statements: readonly Statement[],
    options?: ExecuteOptions,
  ): Promise<readonly ExecuteResult[]>;

  /**
   * Returns the connection after `RESET ALL` and `pg_advisory_unlock_all()`.
   *
   * A pool opened with a `search_path` (a non-public namespace or an explicit `searchPath`) gets
   * that path back in the same message as the reset. A pool with none sends only the reset.
   */
  release(): Promise<void>;

  /** Aborts the in-flight statement. Present when `cancel` is set. */
  cancel?(): void;
};

/**
 * What the server says about a transaction whose COMMIT was sent and never answered.
 *
 * `unknown` is every answer that is not a plain `committed` or `rolled_back`: the transaction is still
 * running, the server no longer remembers it, or it could not be asked.
 */
export type TransactionOutcome = "committed" | "rolled_back" | "unknown";

/**
 * One endpoint's pool.
 *
 * `reserve` is present when `transactions` is `"interactive"`. `stream`,
 * `listen`, and `cancel` are present when that flag is set. `describe` is
 * present when the driver can describe a statement. Prepared-statement mode
 * is a connect option, not a capability flag.
 */
export type DriverPool = {
  /** Declared execution capabilities. */
  readonly capabilities: DriverCapabilities;

  /** Runs one statement on some connection. */
  execute(
    text: string,
    params?: readonly WireValue[],
    options?: ExecuteOptions,
  ): Promise<ExecuteResult>;

  /** Atomic batch. All statements commit, or none do. */
  batch(
    statements: readonly Statement[],
    options?: ExecuteOptions,
  ): Promise<readonly ExecuteResult[]>;

  /** Checks out one connection. Present when `transactions` is `"interactive"`. */
  reserve?(): Promise<DriverConnection>;

  /** Describes a statement without running it, when the driver can. */
  describe?(text: string, params?: readonly WireValue[]): Promise<DescribeResult>;

  /** Yields row chunks. Present when `stream` is set. */
  stream?(
    text: string,
    params?: readonly WireValue[],
  ): AsyncIterable<readonly (readonly WireValue[])[]>;

  /** Listens on a channel. Present when `listen` is set. The returned function stops listening. */
  listen?(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>;

  /** Aborts in-flight statements on this pool. Present when `cancel` is set. */
  cancel?(): void;

  /**
   * Asks the server whether a transaction committed, on a fresh connection to this pool's own endpoint.
   *
   * `id` is what the runtime read before COMMIT (`pg_current_xact_id_if_assigned()`). The connection is
   * never one of the pool's, so a pool that lost its connections can still ask. It rejects when the
   * question could not be asked (no connection in `timeout` ms, a refused login, a lost answer); the
   * runtime keeps `outcome_unknown`. Present on a driver that can lose a connection to its server and
   * can ask. A driver that cannot lose one, such as an in-process database, answers `unknown` and is
   * never asked.
   */
  outcome?(id: string, timeout: number): Promise<TransactionOutcome>;

  /** Pool counters. */
  stats(): DriverStats;

  /** Closes every connection. */
  close(): Promise<void>;
};

/**
 * Pool options shared by adapters.
 *
 * One `open` is one endpoint. The runtime does not share a pool across
 * endpoints.
 */
export type DriverPoolConfig = {
  /** Connections in the pool. PGlite is always one. */
  readonly max?: number;
  /**
   * Options for the underlying driver library, passed through as written.
   *
   * Okmodel does not read these keys. A typo at the top level of `connect` is OKM1120. A library
   * option okmodel does not model, such as postgres.js `prepare`, goes here.
   * See decision:connect-closes-its-keys-per-driver.
   */
  readonly driver?: Readonly<Record<string, unknown>>;
  /**
   * Ceilings in milliseconds. An adapter reads `acquire`: it waits for a
   * connection up to that long, then fails with OKM1846. Omitted means the
   * adapter default (10 s on postgres.js and node-postgres). The other keys
   * belong to the runtime.
   */
  readonly timeouts?: DriverTimeouts;
};

/**
 * Ceilings from `connect({ timeouts })`, in milliseconds (spec §15).
 *
 * `acquire` bounds the wait for a connection (OKM1846). `statement` is the
 * default `timeout` of a call that sets none. `transaction` bounds a whole
 * `tx()`. `idleInTransaction` bounds the time a `tx()` waits between
 * statements. Every one but `acquire` fails as kind `timeout`.
 */
export type DriverTimeouts = {
  readonly acquire?: number;
  readonly statement?: number;
  readonly transaction?: number;
  readonly idleInTransaction?: number;
};
