/**
 * The site serves the packaged `okm.cli/1` documents, and each `$id` names the URL it is served at.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { GET, generateStaticParams } from "../app/schemas/cli-1/[file]/route";
import { CLI_SCHEMA_PATH, cliSchemaFiles, readCliSchema } from "./cli-schemas";
import { repoRoot } from "./repo";
import { proxy } from "../proxy";

const ORIGIN = "https://okm.omqkhafi.dev";

test("every packaged document has a static route", () => {
  const files = cliSchemaFiles();
  expect(files).toContain("doctor.json");
  expect(files).toContain("errors.json");
  expect(files).toHaveLength(39);
  expect(generateStaticParams().map((entry) => entry.file)).toEqual([...files]);
});

test("a served file equals the packaged one, byte for byte", async () => {
  for (const file of cliSchemaFiles()) {
    const response = await GET(new Request(`${ORIGIN}${CLI_SCHEMA_PATH}/${file}`), {
      params: Promise.resolve({ file }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("json");
    const packaged = readFileSync(join(repoRoot(), "schemas/cli-1", file));
    expect(Buffer.from(await response.arrayBuffer()).equals(packaged), file).toBe(true);
  }
});

test("a document's $id is the URL the site serves it at", () => {
  for (const file of cliSchemaFiles()) {
    const bytes = readCliSchema(file);
    if (bytes === undefined) throw new Error(`${file} is not readable`);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { $id?: string };
    expect(parsed.$id, file).toBe(`${ORIGIN}${CLI_SCHEMA_PATH}/${file}`);
  }
});

test("a file the package does not ship is a 404", async () => {
  const response = await GET(new Request(`${ORIGIN}${CLI_SCHEMA_PATH}/nope.json`), {
    params: Promise.resolve({ file: "nope.json" }),
  });
  expect(response.status).toBe(404);
  expect(readCliSchema("../../package.json")).toBeUndefined();
});

test("the proxy lets a schema document through to the route", () => {
  for (const file of cliSchemaFiles()) {
    const response = proxy(new NextRequest(`${ORIGIN}${CLI_SCHEMA_PATH}/${file}`));
    expect(response.headers.get("x-middleware-rewrite"), file).toBeNull();
  }
  // A path the package does not ship under another prefix is still rewritten to the 404 page.
  const other = proxy(new NextRequest(`${ORIGIN}/schemas/cli-2/doctor.json`));
  expect(other.headers.get("x-middleware-rewrite")).toContain("/missing/");
});
