/**
 * `okm doctor --production` as a reporting role: select on a view, nothing on the tables behind it.
 *
 * The sequence probes read the user tables (`select max(id)` for a sequence, the highest counter
 * value, and the counter row). A role that may not select from them exited 5 with "Could not read
 * target". A probe the role may not run is a skipped finding with its reason, and the rest of the
 * report is the one any role gets, including the OKM1902 view-invoker check for the session role.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import type { ProductionReport } from "../src/tooling/migrate/doctor-production.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const tag = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const NAME = `zq_rep_${tag}`;
const PASSWORD = `zqpw_rep_${tag}`;

/** An identity sequence, and a counter with its own table. */
const SCHEMA = [
  `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
  `import { sequence } from ${JSON.stringify(join(root, "src/dialects/pg/seq/index.ts"))};`,
  'const invoiceNo = sequence("invoice_no");',
  'const invoices = table("invoices", { id: t.identity(), tenantId: t.uuid(), number: invoiceNo.column({ scope: ["tenantId"] }), total: t.numeric(12, 2) });',
  "export const app = schema({ tables: [invoices] });",
  "",
].join("\n");

type Ran = { readonly code: number; readonly report: ProductionReport; readonly out: string };

function okm(args: readonly string[], cwd: string) {
  const proc = spawnSync("bun", [join(root, "src/tooling/cli.ts"), ...args], {
    cwd,
    encoding: "utf8",
  });
  return { code: proc.status ?? -1, stdout: proc.stdout, stderr: proc.stderr };
}

function project(url: string, targets: string): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-doctor-reporting-"));
  writeFileSync(join(dir, "schema.ts"), SCHEMA);
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", ${targets.replace("URL", JSON.stringify(url))} });
`,
  );
  mkdirSync(join(dir, "migrations"));
  return dir;
}

/** Applies the schema as the admin, creates a view over `invoices`, and grants the view only. */
async function prepare(url: string, grants: readonly string[]): Promise<void> {
  const dir = project(url, "database: URL,");
  try {
    expect(okm(["generate", "init"], dir).code).toBe(0);
    const applied = okm(["migrate", "apply"], dir);
    expect(applied.code, applied.stderr + applied.stdout).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const sql = openPostgres(url);
  try {
    await sql.unsafe(`insert into invoices ("tenantId", total) values (gen_random_uuid(), 10)`);
    await sql.unsafe(`create view invoice_totals as select id, total from invoices`);
    for (const grant of grants) await sql.unsafe(grant.replaceAll("ROLE", NAME));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function asReporting(url: string): string {
  const next = new URL(url);
  next.username = NAME;
  next.password = PASSWORD;
  return next.href.replace(/\/$/, "");
}

function doctor(url: string): Ran {
  const dir = project(asReporting(url), "targets: { production: { url: URL, protected: true } },");
  try {
    const json = okm(["doctor", "--production", "--json", "--target", "production"], dir);
    const human = okm(["doctor", "--production", "--target", "production"], dir);
    expect(human.code).toBe(json.code);
    const parsed = JSON.parse(json.stdout) as {
      readonly data: { readonly production?: ProductionReport };
    };
    const report = parsed.data.production;
    if (report === undefined) throw new Error(`no report: ${json.stdout}${json.stderr}`);
    return { code: json.code, report, out: human.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withRole(
  grants: readonly string[],
  body: (url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres();
  try {
    await admin.unsafe(`create role ${NAME} login password '${PASSWORD}'`);
    await prepare(database.url, grants);
    await body(database.url);
  } finally {
    await admin.unsafe(`drop owned by ${NAME}`).catch(() => undefined);
    await database.close();
    await admin.unsafe(`drop role if exists ${NAME}`);
    await admin.end({ timeout: 5 });
  }
}

const VIEW_ONLY = ["grant select on invoice_totals to ROLE"];

postgresTest(
  gate,
  "doctor --production as a role with select on a view only reports and exits 0, with the table reads skipped",
  async () => {
    await withRole(VIEW_ONLY, async (url) => {
      const run = doctor(url);
      expect(run.code).toBe(0);
      const skipped = run.report.findings.filter((item) => item.severity === "skip");
      expect(skipped.map((item) => item.id)).toEqual(["sequence-read"]);
      expect(skipped[0]?.summary).toContain("invoices");
      expect(skipped[0]?.summary).toContain("select");
      expect(run.report.summary.fail).toBe(0);
      expect(run.report.summary.skip).toBe(1);
      expect(run.out).toContain("skip");
      expect(run.out).toMatch(/1 skip/);
      // The checks that read the catalog still ran.
      expect(run.report.findings.find((item) => item.id === "view-invoker")?.severity).toBe("ok");
      expect(run.report.findings.find((item) => item.id === "role-privilege")?.severity).toBe("ok");
    });
  },
  180_000,
);

postgresTest(
  gate,
  "a security-invoker view over tables the reporting role cannot select is still OKM1902",
  async () => {
    await withRole(
      [
        "create view invoice_invoker with (security_invoker = true) as select id from invoices",
        "grant select on invoice_invoker to ROLE",
      ],
      async (url) => {
        const run = doctor(url);
        expect(run.code).toBe(0);
        expect(run.report.findings.find((item) => item.id === "view-invoker")).toMatchObject({
          severity: "warn",
          code: "OKM1902",
        });
        expect(run.report.findings.some((item) => item.id === "sequence-read")).toBe(true);
      },
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a role that can select from the tables gets the sequence findings and no skipped check",
  async () => {
    await withRole(
      [...VIEW_ONLY, "grant select on invoices, okm_ctr_invoice_no, invoices_id_seq to ROLE"],
      async (url) => {
        const run = doctor(url);
        expect(run.code).toBe(0);
        expect(run.report.findings.some((item) => item.severity === "skip")).toBe(false);
        expect(run.report.summary.skip).toBeUndefined();
      },
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a role that cannot read the sequence skips it and still reads the tables",
  async () => {
    await withRole(
      [...VIEW_ONLY, "grant select on invoices, okm_ctr_invoice_no to ROLE"],
      async (url) => {
        const run = doctor(url);
        expect(run.code).toBe(0);
        const skipped = run.report.findings.find((item) => item.id === "sequence-read");
        expect(skipped?.severity).toBe("skip");
        expect(skipped?.summary).toContain("sequence invoices_id_seq");
        expect(skipped?.summary).not.toContain("table invoices");
      },
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a role that cannot read the counter table skips the counter and keeps the sequence check",
  async () => {
    await withRole(
      [...VIEW_ONLY, "grant select on invoices, invoices_id_seq to ROLE"],
      async (url) => {
        const run = doctor(url);
        expect(run.code).toBe(0);
        const skipped = run.report.findings.find((item) => item.id === "sequence-read");
        expect(skipped?.severity).toBe("skip");
        expect(skipped?.summary).toContain("okm_ctr_invoice_no");
        expect(skipped?.summary).not.toContain("sequence invoices_id_seq");
      },
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a sequence behind its rows is still found when the role can read them",
  async () => {
    await withRole(
      [...VIEW_ONLY, "grant select on invoices, okm_ctr_invoice_no, invoices_id_seq to ROLE"],
      async (url) => {
        const admin = openPostgres(url);
        try {
          await admin.unsafe(
            `insert into invoices (id, "tenantId", total) overriding system value values (500, gen_random_uuid(), 1)`,
          );
        } finally {
          await admin.end({ timeout: 5 });
        }
        const run = doctor(url);
        expect(run.report.findings.some((item) => item.code === "OKM2205")).toBe(true);
      },
    );
  },
  180_000,
);
