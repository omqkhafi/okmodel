/**
 * What every rule `v` returns carries.
 *
 * The core holds a rule on the table model and calls the one member. It
 * never imports `okmodel/validate`, so the engine is in the graph of an app
 * that declares a rule, and in no other.
 */

import type { ValidateFeature } from "../../contracts/feature.js";
import { prepare } from "./engine.js";

/** The members of a rule that the core calls. */
export const CARRY: Pick<ValidateFeature, "~feature" | "prepare"> = {
  "~feature": "validate",
  prepare: prepare as ValidateFeature["prepare"],
};
