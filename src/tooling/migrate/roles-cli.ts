/**
 * Dispatch for `okm roles` and `okm access`.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { OkmError } from "../../contracts/error.js";
import type { ParsedCli } from "../cli/parse.js";
import type { ProjectContext } from "./paths.js";
import { catalogNamespace } from "./export.js";
import { outsideSchemas } from "./namespaces.js";
import type { MigrateConfig } from "./config.js";
import { loadConfig } from "./project.js";
import { selectTarget } from "./policy.js";
import { migrationUrl } from "./purpose-url.js";
import { accessReport } from "./access-cmd.js";
import {
  applyRoles,
  generateRoles,
  roleStatus,
  setRolePassword,
  type ApplyFlags,
} from "./roles-cmd.js";

/** What {@link rolesCli} returns. Human text is already written when JSON is off. */
type Produced = {
  readonly text: string;
  readonly data: unknown;
  readonly warnings: readonly [];
  readonly outFile: null;
};

/**
 * Runs one roles or access command.
 *
 * @param id - Command id
 * @param project - Project context
 * @param parsed - Parsed flags
 * @param human - Human writer
 * @param terminal - Whether the process has a terminal
 * @returns The envelope payload. Secrets stay out of `data`
 */
export async function rolesCli(
  id: string,
  project: ProjectContext,
  parsed: ParsedCli,
  human: (text: string) => void,
  terminal: boolean,
): Promise<Produced> {
  const config = await loadConfig(project);
  const flags: ApplyFlags = {
    plain: parsed.plain,
    acceptWeakPassword: parsed.allowWeakPassword,
    generate: parsed.generate,
    ...(parsed.envFile !== undefined ? { envFile: parsed.envFile } : {}),
    json: parsed.json,
    transferSchemaOwnership: parsed.transferSchemaOwnership,
  };
  if (id === "roles generate") {
    const text = generateRoles(config, flags, terminal, project.cwd);
    human(text);
    return { text, data: { text: "generated" }, warnings: [], outFile: null };
  }
  if (id === "roles apply" || id === "roles set-password") {
    const admin = parsed.adminEnv;
    if (admin === undefined) {
      throw new OkmError("OKM1912", `${id} needs --admin-env NAME.`, {
        fix: { summary: "Pass --admin-env NAME. The URL is not an argument." },
      });
    }
    const text =
      id === "roles apply"
        ? await applyRoles(
            config,
            admin,
            flags,
            terminal,
            undefined,
            await namespacesOf(project, config),
          )
        : await setRolePassword(config, parsed.operands[0] ?? "", admin, flags, terminal);
    human(text);
    return { text, data: { text: text.trim() }, warnings: [], outFile: null };
  }
  const target = selectTarget(config, parsed.target);
  const url = migrationUrl(config, target);
  if (id === "access") {
    const report = await accessReport(config, url, parsed.operands[0] ?? "", project);
    const text = `${report.grants.map((grant) => `${grant.object} ${grant.privilege} ${grant.role} grantor ${grant.grantor}`).join("\n")}\n${report.eventTriggers}\n`;
    human(text);
    return { text, data: report, warnings: [], outFile: null };
  }
  const status = await roleStatus(config, url, await namespacesOf(project, config));
  const text = status.rows
    .map((row) => {
      const extra =
        row.strict !== undefined && row.strict.length > 0 ? ` strict ${row.strict.join(",")}` : "";
      const held =
        row.schema === undefined
          ? ""
          : ` schema ${row.schema.name} owner ${row.schema.owner} holds ${row.schema.privileges.length === 0 ? "nothing" : row.schema.privileges.join(",")}`;
      const outside = (row.namespaces ?? [])
        .map(
          (item) =>
            ` schema ${item.name} owner ${item.owner} holds ${item.privileges.length === 0 ? "nothing" : item.privileges.join(",")}`,
        )
        .join("");
      const member =
        row.membershipOptions === undefined || row.membershipOptions.length === 0
          ? ""
          : ` member-of ${row.membershipOptions.map((m) => `${m.role}(inherit ${String(m.inherit)}, set ${String(m.set)})`).join(", ")}`;
      const login = row.login === "nologin" ? "NOLOGIN" : `login ${row.login}`;
      return `${row.scope} ${row.name} exists ${String(row.exists)} ${login}${held}${outside}${member}${extra}`;
    })
    .join("\n");
  human(`${text}\n`);
  if (status.failed) {
    const offenders = status.rows.flatMap((row) =>
      (row.strict ?? []).map((attribute) => ({ role: row.name, attribute })),
    );
    const named = offenders.map((item) => `${item.role} (${item.attribute})`).join(", ");
    throw new OkmError(
      "OKM1914",
      `A managed role has an attribute this config does not allow: ${named}.`,
      {
        kind: "forbidden",
        fix: {
          summary:
            "The role was not changed. Remove the excess attribute outside okmodel, or declare bypassRls with a reason.",
        },
      },
    );
  }
  return {
    text: `${text}\n`,
    data: { roles: status.rows, failed: status.failed },
    warnings: [],
    outFile: null,
  };
}

/**
 * The schemas, besides the configured one, that the schema file's tables declare with `namespace`.
 *
 * @param project - Project context
 * @param config - Project config
 * @returns Schema names in name order. Empty when no table sets the option, or when there is no schema file
 */
async function namespacesOf(
  project: ProjectContext,
  config: MigrateConfig,
): Promise<readonly string[]> {
  // `roles` works on a project that has only a config, so a missing schema file is no namespace.
  if (!existsSync(resolve(project.cwd, config.schema))) return [];
  // import-once: allow CLI command, one per run
  const { loadBuiltSchema } = await import("./project.js");
  const built = await loadBuiltSchema(project.cwd, config);
  return [...outsideSchemas(built.catalog, catalogNamespace(config)).keys()].sort();
}
