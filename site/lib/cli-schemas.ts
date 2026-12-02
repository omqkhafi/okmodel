/**
 * The `okm.cli/1` JSON Schema documents the package ships under `schemas/cli-1/`.
 *
 * The site serves those files from `/schemas/cli-1/<file>.json`, which is the host each document's
 * `$id` names. The bytes are read from the packaged files on every build, never copied by hand, so
 * a served file cannot differ from the one in the package.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./repo";

export { CLI_SCHEMA_PATH } from "./cli-schema-path";

function directory(): string {
  return join(repoRoot(), "schemas/cli-1");
}

/**
 * File names of the packaged documents, such as `doctor.json`.
 *
 * @returns Sorted names
 */
export function cliSchemaFiles(): readonly string[] {
  return readdirSync(directory())
    .filter((name) => name.endsWith(".json"))
    .sort();
}

/**
 * Bytes of one packaged document.
 *
 * @param file - File name from {@link cliSchemaFiles}
 * @returns The bytes, or undefined when the package has no such file
 */
export function readCliSchema(file: string): Uint8Array<ArrayBuffer> | undefined {
  if (!cliSchemaFiles().includes(file)) return undefined;
  return new Uint8Array(readFileSync(join(directory(), file)));
}
