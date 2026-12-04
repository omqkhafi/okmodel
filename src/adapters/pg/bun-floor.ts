/**
 * The lowest Bun the Bun.sql adapter runs on.
 *
 * `package.json` `engines.bun` and `.bun-version` carry the same number; a test
 * holds the three equal. This module imports nothing from `bun`, so the check
 * runs offline and an error page can show it.
 */

import { OkmError } from "../../contracts/error.js";

/** The lowest Bun version `okmodel/pg/bun` opens on. */
export const BUN_FLOOR = "1.4.4";

/**
 * Whether `version` is at least `minimum` (major.minor.patch; a suffix such as `-canary` is ignored).
 *
 * @param version - `Bun.version`
 * @param minimum - Floor such as `1.4.4`
 * @returns `true` when version meets the floor, `false` when it is lower or not a version
 */
export function bunAtLeast(version: string, minimum: string): boolean {
  const left = parts(version);
  const right = parts(minimum);
  if (left === undefined || right === undefined) return false;
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] as number;
    const b = right[index] as number;
    if (a !== b) return a > b;
  }
  return true;
}

function parts(value: string): readonly [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Refuses a Bun below {@link BUN_FLOOR}.
 *
 * @param found - `Bun.version` of the running process
 * @throws OkmError OKM1947 when `found` is lower than the floor, or is not a version
 */
export function assertBunFloor(found: string): void {
  if (bunAtLeast(found, BUN_FLOOR)) return;
  throw new OkmError(
    "OKM1947",
    `okmodel/pg/bun needs Bun ${BUN_FLOOR} or newer and this is Bun ${found}.`,
    {
      kind: "invalid",
      fix: { summary: `Upgrade Bun to ${BUN_FLOOR} or newer with bun upgrade.` },
    },
  );
}
