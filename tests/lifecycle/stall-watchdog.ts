/**
 * Names what a stalled lifecycle call waits for.
 *
 * A generate, check, apply, or push call that runs longer than 30 seconds
 * prints one snapshot to the test output: every client backend of the server
 * and the lock waits with their blockers. It changes nothing and never fails
 * the run. Statement text is cut to 200 characters, with passwords and URLs
 * masked.
 */

import { openPostgres } from "../../packages/harness/src/postgres.js";
import type { LifecycleProject } from "../../packages/harness/src/lifecycle-project.js";

const STALL_MS = 30_000;

/**
 * Wraps `project.cli`, which `generateAllowing` calls too.
 *
 * @param project - The project whose commands are timed
 * @param last - Holds the latest call as `okm <argv> (<ms> ms, ok|failed)`, so a failure can name the command that ran
 * @returns The same project
 */
export function watchStall(
  project: LifecycleProject,
  last?: { command?: string },
): LifecycleProject {
  const cli = project.cli.bind(project);
  project.cli = async (argv) => {
    const timer = setTimeout(() => void snapshot(argv.join(" ")), STALL_MS);
    const started = Date.now();
    const elapsed = (): string => String(Date.now() - started);
    try {
      const out = await cli(argv);
      if (last !== undefined) last.command = `okm ${argv.join(" ")} (${elapsed()} ms, ok)`;
      return out;
    } catch (error) {
      if (last !== undefined) last.command = `okm ${argv.join(" ")} (${elapsed()} ms, failed)`;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  return project;
}

async function snapshot(command: string): Promise<void> {
  const sql = openPostgres();
  try {
    const activity = await sql`
      select pid, application_name, state, wait_event_type, wait_event,
        extract(epoch from now() - state_change)::int as seconds_in_state, left(query, 200) as query
      from pg_stat_activity
      where backend_type = 'client backend' and pid <> pg_backend_pid()
      order by pid`;
    const waits = await sql`
      select pid as blocked_pid, unnest(pg_blocking_pids(pid)) as blocking_pid, locktype, mode
      from pg_locks where not granted`;
    const mask = (text: string): string =>
      text
        .replace(/postgres(?:ql)?:\/\/\S+/gi, "<url>")
        .replace(/password\s+'[^']*'/gi, "password '***'");
    const rows = (list: readonly object[]): string =>
      list.map((row) => mask(JSON.stringify(row))).join("\n  ") || "none";
    console.warn(
      `[lifecycle] stall: "${command}" ran over ${String(STALL_MS / 1000)} s\n` +
        `pg_stat_activity:\n  ${rows(activity)}\nblocked by:\n  ${rows(waits)}`,
    );
  } catch (error) {
    console.warn(`[lifecycle] stall: "${command}" ran over 30 s; no snapshot: ${String(error)}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
