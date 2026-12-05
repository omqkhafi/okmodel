/**
 * Call guards (`okmodel/calls`).
 *
 * Importing this module installs the code behind `db.guarded(fn)`. It also
 * exports `callKinds`, the table that says whether each client method reads,
 * writes, or runs raw SQL. The application startup graph does not import it,
 * so a client nobody guarded does not pay for the table or the wrapping.
 */

import { armGuards } from "./guard.js";

export { callKinds } from "../contracts/calls.js";
export type { Call, CallGuard, CallKind } from "../contracts/calls.js";

armGuards();
