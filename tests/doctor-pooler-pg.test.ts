/**
 * `okm doctor --production` flags a PgBouncer transaction pool the way `okm doctor` does.
 *
 * It said "ok pooler: The target URL does not look like a pooler" for a pool on a plain
 * host and port, because it read only the URL. The detector `okm doctor`, `okm check`, and
 * `okm migrate verify` use also opens eight clients at once. Both run here against a real
 * PgBouncer, and the direct primary stays ok.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { doctorProduction } from "../src/tooling/migrate/doctor-production.js";
import { resolvePooler } from "../src/tooling/migrate/pooler-probe.js";
import { pgbouncerVersion, withPgbouncer } from "./pgbouncer.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");

/** A project whose only target is `url`. */
function project(url: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-doctor-pooler-"));
  writeFileSync(
    join(cwd, "schema.ts"),
    `import { schema } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};\nexport default schema({ tables: [] });\n`,
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(url)} });\n`,
  );
  return cwd;
}

postgresTest(
  gate,
  "doctor --production warns about a PgBouncer transaction pool that has no URL signal, as doctor does",
  async () => {
    if ((await pgbouncerVersion()) === undefined) return;
    await withPgbouncer(0, async (url) => {
      expect(url).not.toMatch(/pgbouncer|:6543|:6432/);
      expect((await resolvePooler(url)).pooled).toBe(true);
      const cwd = project(url);
      try {
        const report = await doctorProduction(cwd, {
          allowProtected: false,
          allowPooler: false,
        } as never);
        const finding = report.findings.find((item) => item.id === "pooler");
        expect(finding?.severity).toBe("warn");
        expect(finding?.code).toBe("OKM2203");
        expect(finding?.summary).toContain("behaves like a pooler");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  300_000,
);

postgresTest(
  gate,
  "doctor --production says the direct primary is a direct connection",
  async () => {
    const cwd = project(primaryUrl());
    try {
      const report = await doctorProduction(cwd, {
        allowProtected: false,
        allowPooler: false,
      } as never);
      const finding = report.findings.find((item) => item.id === "pooler");
      expect(finding?.severity).toBe("ok");
      expect(finding?.summary).toContain("direct connection");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);
