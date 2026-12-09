/**
 * A frozen constant's members show their own documentation in completions.
 *
 * TypeScript 6.0.3 (`typescript-editor`) is the language service. TypeScript 7 has no stable
 * service. A string-literal union's members show none. Nothing in `src/` imports the compiler.
 */

import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";

const require = createRequire(import.meta.url);

type Doc = { readonly text: string };
type Entry = { readonly name: string; readonly source?: string; readonly data?: unknown };
type Service = {
  getCompletionsAtPosition(
    file: string,
    position: number,
    options?: object,
  ): { readonly entries: readonly Entry[] } | undefined;
  getCompletionEntryDetails(
    file: string,
    position: number,
    name: string,
    format: undefined,
    source: string | undefined,
    preferences: undefined,
    data: unknown,
  ): { readonly documentation?: readonly Doc[] } | undefined;
  dispose(): void;
};
type Compiler = {
  createLanguageService(host: object): Service;
  ScriptSnapshot: { fromString(text: string): unknown };
  getDefaultLibFilePath(options: object): string;
  sys: {
    fileExists(path: string): boolean;
    readFile(path: string): string | undefined;
    directoryExists(path: string): boolean;
    getDirectories(path: string): readonly string[];
    readDirectory(path: string): readonly string[];
  };
  ModuleKind: { readonly NodeNext: number };
  ModuleResolutionKind: { readonly NodeNext: number };
  ScriptTarget: { readonly ES2022: number };
};

const ts = require("typescript-editor") as Compiler;

const FIXTURE = join(repoRoot(), "tests/fixtures/closed-value-docs.fixture.ts");

const SOURCE = `
import { Lock, Wait, Version } from "../../src/runtime/lock-mode.js";
import { LostCommit } from "../../src/runtime/tx-outcome.js";
import { Deferrable } from "../../src/dialects/pg/column.js";
import { Ssl } from "../../src/runtime/connect-options.js";
import { Neon } from "../../src/adapters/pg/neon.js";
import { Guard, Enabled } from "../../src/dialects/pg/event/index.js";
import { From, Resync } from "../../src/runtime/watch-from.js";
import { Select, Consistency, Fallback } from "../../src/runtime/topology.js";
import { Compat } from "../../src/runtime/compat-words.js";
import { Moves } from "../../src/dialects/pg/series-counter.js";
import { Populate } from "../../src/dialects/pg/view/index.js";
import { MaxFailures } from "../../src/tooling/migrate/fleet-config.js";
const lock = Lock./*|Lock|*/
const wait = Wait./*|Wait|*/
const version = Version./*|Version|*/
const lost = LostCommit./*|LostCommit|*/
const deferrable = Deferrable./*|Deferrable|*/
const ssl = Ssl./*|Ssl|*/
const neon = Neon./*|Neon|*/
const guard = Guard./*|Guard|*/
const enabled = Enabled./*|Enabled|*/
const from = From./*|From|*/
const resync = Resync./*|Resync|*/
const select = Select./*|Select|*/
const consistency = Consistency./*|Consistency|*/
const fallback = Fallback./*|Fallback|*/
const compat = Compat./*|Compat|*/
const moves = Moves./*|Moves|*/
const populate = Populate./*|Populate|*/
const failures = MaxFailures./*|MaxFailures|*/
type Tone = "alpha" | "beta";
declare function take(tone: Tone): void;
take(/*|Tone|*/);
void lock; void wait; void version; void lost; void deferrable; void ssl; void neon;
void guard; void enabled; void from; void resync; void select; void consistency;
void fallback; void compat; void moves; void populate; void failures;
`;

/** Phrases that belong to that member and not to its neighbours. */
const EXPECTED: Record<string, Record<string, string>> = {
  Lock: { update: "FOR UPDATE", share: "FOR SHARE" },
  Wait: { nowait: "lock_timeout", skip: "SKIP LOCKED" },
  Version: { any: "Skip the version check" },
  LostCommit: { resolve: "Ask the primary", unknown: "outcome_unknown" },
  Deferrable: {
    initiallyImmediate: "INITIALLY IMMEDIATE",
    initiallyDeferred: "INITIALLY DEFERRED",
  },
  Ssl: {
    disable: "Do not use TLS",
    require: "do not verify",
    verifyCa: "skip the host",
    verifyFull: "check the host",
  },
  Neon: { http: "no interactive", ws: "WebSocket" },
  Guard: { roles: "Role boundary", drops: "allow_drop", rewrites: "allow_rewrite" },
  Enabled: {
    origin: "origin and local",
    off: "Does not fire",
    replica: "replica sessions",
    always: "every session",
  },
  From: { now: "Only changes committed", start: "still retains", snapshot: "whole table" },
  Resync: { restart: "oldest change" },
  Select: {
    weighted: "proportion",
    roundRobin: "in order",
    leastConnections: "fewest",
    latencyAware: "fastest",
  },
  Consistency: { session: "endpoint it wrote", eventual: "eligible replica" },
  Fallback: { primary: "Read the primary", error: "Fail the read" },
  Compat: {
    current: "files and the history agree",
    behind: "missing migrations",
    ahead: "expand history",
    diverged: "cannot be lined up",
  },
  Moves: { refuse: "Reject the change", renumber: "new number" },
  Populate: { now: "Fill the view", later: "no data" },
  MaxFailures: { all: "Do not stop scheduling" },
};

function prepare(text: string): { source: string; sites: { name: string; index: number }[] } {
  const sites: { name: string; index: number }[] = [];
  let source = "";
  let cursor = 0;
  for (const match of text.matchAll(/\/\*\|(\w+)\|\*\//g)) {
    const start = match.index ?? 0;
    source += text.slice(cursor, start);
    sites.push({ name: match[1] ?? "", index: source.length });
    cursor = start + match[0].length;
  }
  source += text.slice(cursor);
  return { source, sites };
}

test("each constant member shows its own documentation", () => {
  const prepared = prepare(SOURCE);
  const options = {
    strict: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
  };
  const files = new Map<string, string>([[FIXTURE, prepared.source]]);
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getScriptFileNames: () => [FIXTURE],
    getScriptVersion: () => "0",
    getScriptSnapshot: (file: string) => {
      const text = files.get(file) ?? (ts.sys.fileExists(file) ? ts.sys.readFile(file) : undefined);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => repoRoot(),
    getDefaultLibFileName: () => ts.getDefaultLibFilePath(options),
    fileExists: (file: string) => files.has(file) || ts.sys.fileExists(file),
    readFile: (file: string) => files.get(file) ?? ts.sys.readFile(file),
    readDirectory: (path: string) => ts.sys.readDirectory(path),
    directoryExists: (path: string) => ts.sys.directoryExists(path),
    getDirectories: (path: string) => ts.sys.getDirectories(path),
  });
  try {
    for (const site of prepared.sites) {
      const found = service.getCompletionsAtPosition(FIXTURE, site.index, {});
      const names = new Set((found?.entries ?? []).map((entry) => entry.name));
      if (site.name === "Tone") {
        const alpha = found?.entries.find(
          (entry) => entry.name === "alpha" || entry.name === '"alpha"',
        );
        expect(alpha).toBeDefined();
        const details = service.getCompletionEntryDetails(
          FIXTURE,
          site.index,
          alpha?.name ?? "alpha",
          undefined,
          alpha?.source,
          undefined,
          alpha?.data,
        );
        const text = (details?.documentation ?? []).map((part) => part.text).join("");
        expect(text).toBe("");
        continue;
      }
      const want = EXPECTED[site.name];
      expect(want).toBeDefined();
      for (const [member, phrase] of Object.entries(want ?? {})) {
        expect(names.has(member)).toBe(true);
        const entry = found?.entries.find((item) => item.name === member);
        const details = service.getCompletionEntryDetails(
          FIXTURE,
          site.index,
          member,
          undefined,
          entry?.source,
          undefined,
          entry?.data,
        );
        const text = (details?.documentation ?? []).map((part) => part.text).join("\n");
        expect(text).toContain(phrase);
      }
    }
  } finally {
    service.dispose();
  }
}, 30_000);
