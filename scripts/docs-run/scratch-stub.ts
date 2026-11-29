/**
 * Browser stand-in for the scratch database.
 *
 * `planMigration` does not call this. The real module reaches `postgres`
 * through a dynamic import, and a browser bundle cannot load that package.
 * A call means the bundle reached a check it cannot run.
 *
 * @param statements - SQL the real checker would run
 */
export async function checkScratch(statements: string | readonly string[]): Promise<never> {
  const count = typeof statements === "string" ? 1 : statements.length;
  throw new Error(`The browser runner does not open a scratch database (${String(count)}).`);
}
