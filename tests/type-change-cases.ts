/**
 * The type changes audited for `typeChangeKeepsStorage`, one for each type and direction.
 *
 * The Postgres test measures each on a server and the unit test reads the weight the plan gives it.
 */

export type Case = {
  /** The type family, as the test title names it. */
  readonly type: string;
  readonly direction: string;
  readonly from: string;
  readonly to: string;
  /** SQL literals stored before the change. Each has to be valid in `from`. */
  readonly values: readonly string[];
};

export const CASES: readonly Case[] = [
  {
    type: "timetz(n)",
    direction: "precision increase",
    from: "timetz(2)",
    to: "timetz(4)",
    values: ["'10:11:12.12+03'", "'01:02:03.5+00'"],
  },
  {
    type: "timetz(n)",
    direction: "precision decrease",
    from: "timetz(4)",
    to: "timetz(2)",
    values: ["'10:11:12.1234+03'", "'01:02:03.5+00'"],
  },
  {
    type: "interval(n)",
    direction: "precision increase",
    from: "interval(2)",
    to: "interval(4)",
    values: ["'1 day 02:03:04.12'", "'00:00:01.5'"],
  },
  {
    type: "interval(n)",
    direction: "precision decrease",
    from: "interval(4)",
    to: "interval(2)",
    values: ["'1 day 02:03:04.1234'", "'00:00:01.5'"],
  },
  {
    type: "timestamp(n)",
    direction: "precision increase",
    from: "timestamp(2)",
    to: "timestamp(4)",
    values: ["'2026-01-01 10:11:12.12'", "'2026-01-02 01:02:03.5'"],
  },
  {
    type: "timestamp(n)",
    direction: "precision decrease",
    from: "timestamp(4)",
    to: "timestamp(2)",
    values: ["'2026-01-01 10:11:12.1234'", "'2026-01-02 01:02:03.5'"],
  },
  {
    type: "timestamptz(n)",
    direction: "precision increase",
    from: "timestamptz(2)",
    to: "timestamptz(4)",
    values: ["'2026-01-01 10:11:12.12+00'", "'2026-01-02 01:02:03.5+00'"],
  },
  {
    type: "timestamptz(n)",
    direction: "precision decrease",
    from: "timestamptz(4)",
    to: "timestamptz(2)",
    values: ["'2026-01-01 10:11:12.1234+00'", "'2026-01-02 01:02:03.5+00'"],
  },
  {
    type: "time(n)",
    direction: "precision increase",
    from: "time(2)",
    to: "time(4)",
    values: ["'10:11:12.12'", "'01:02:03.5'"],
  },
  {
    type: "time(n)",
    direction: "precision decrease",
    from: "time(4)",
    to: "time(2)",
    values: ["'10:11:12.1234'", "'01:02:03.5'"],
  },
  {
    type: "varchar(n)",
    direction: "widening",
    from: "varchar(5)",
    to: "varchar(10)",
    values: ["'abc'", "'abcde'"],
  },
  {
    type: "varchar(n)",
    direction: "narrowing",
    from: "varchar(10)",
    to: "varchar(5)",
    values: ["'abc'", "'abcde'"],
  },
  {
    type: "numeric(p,s)",
    direction: "precision increase at the same scale",
    from: "numeric(10,2)",
    to: "numeric(14,2)",
    values: ["1.50", "2.25"],
  },
  {
    type: "numeric(p,s)",
    direction: "scale change",
    from: "numeric(10,2)",
    to: "numeric(10,3)",
    values: ["1.50", "2.25"],
  },
  {
    type: "bit(n)",
    direction: "widening",
    from: "bit(8)",
    to: "bit(16)",
    values: ["B'10101010'", "B'00001111'"],
  },
  {
    type: "varbit(n)",
    direction: "widening",
    from: "varbit(8)",
    to: "varbit(16)",
    values: ["B'1010'", "B'00001111'"],
  },
  // The listed changes to a type with no limit are measured too, so a family joins the list whole.
  {
    type: "timetz(n)",
    direction: "precision removed",
    from: "timetz(2)",
    to: "timetz",
    values: ["'10:11:12.12+03'", "'01:02:03.5+00'"],
  },
  {
    type: "interval(n)",
    direction: "precision removed",
    from: "interval(2)",
    to: "interval",
    values: ["'1 day 02:03:04.12'", "'00:00:01.5'"],
  },
  {
    type: "varbit(n)",
    direction: "limit removed",
    from: "varbit(8)",
    to: "varbit",
    values: ["B'1010'", "B'00001111'"],
  },
  {
    type: "varbit(n)",
    direction: "narrowing",
    from: "varbit(16)",
    to: "varbit(8)",
    values: ["B'1010'", "B'00001111'"],
  },
];
