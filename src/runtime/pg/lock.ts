/**
 * Row locks and the version claim (`okmodel/pg/lock`).
 *
 * `Lock`, `Wait`, and `Version` are frozen constants. A string is OKM1120.
 * An app that does not import this module does not load it.
 */

export {
  Lock,
  Version,
  Wait,
  type LockMode,
  type VersionAny,
  type WaitMode,
} from "../lock-mode.js";
