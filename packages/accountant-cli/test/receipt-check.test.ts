import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { cmdInit } from "../src/commands/config.js";
import { cmdReceiptCheck } from "../src/commands/receipt.js";
import { checkConfig } from "../src/config/check.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "receipt");
const NO_ENV = {} as NodeJS.ProcessEnv;
const TODAY = "2026-12-11";
const FR_INIT = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };

let root: string;
let ws: string;
const common = () => ({ workspace: ws, env: NO_ENV, cwd: ws, today: TODAY });
/**
 * File a rule fixture as a record of the store: its own source bytes next to it, with file.sha256 and the
 * id derived from them (the fixtures share one placeholder hash), so receipt_integrity holds and the
 * tests see the rules. v1 and schema-invalid fixtures are copied as they are.
 */
const place = (fixture: string, month = "2026-11", as = fixture) => {
  mkdirSync(join(ws, "receipts", month), { recursive: true });
  const dest = join(ws, "receipts", month, as);
  const doc = parseDocument(readFileSync(join(FIX, fixture), "utf8"));
  if (doc.get("schema_version") === 2 && typeof doc.getIn(["file", "sha256"]) === "string") {
    const source = `${as.replace(/\.ya?ml$/, "")}.pdf`;
    const bytes = `%PDF-1.4 ${month}/${as}\n%%EOF\n`;
    const sha = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(ws, "receipts", month, source), bytes);
    doc.setIn(["file", "name"], source);
    doc.setIn(["file", "sha256"], sha);
    doc.set("id", `rcp_${sha.slice(0, 12)}`);
    writeFileSync(dest, doc.toString());
  } else copyFileSync(join(FIX, fixture), dest);
  return join("receipts", month, as);
};
const check = (o: Parameters<typeof cmdReceiptCheck>[0]) => {
  const r = cmdReceiptCheck({ ...common(), ...o });
  return { ...r, json: o.json ? JSON.parse(r.out[0]) : null, text: [...r.out, ...r.err].join("\n") };
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-receipt-")));
  ws = join(root, "ws");
  mkdirSync(ws);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("receipt check (FR workspace)", () => {
  beforeEach(() => expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0));

  it("valid records exit 0", () => {
    for (const f of ["fr-valid.yaml", "fr-credit-note.yaml", "fr-foreign-settled.yaml"]) {
      const r = check({ targets: [place(f)] });
      expect(r.exitCode, `${f}\n${r.text}`).toBe(0);
    }
    const r = check({ targets: [place("fr-valid.yaml")] });
    expect(r.out[0]).toBe("pack: fr 2026.1");
  });

  it("JSON shape", () => {
    const p = place("fr-totals-mismatch.yaml");
    const r = check({ targets: [p], json: true });
    expect(r.exitCode).toBe(1);
    expect(r.json).toMatchObject({
      status: "invalid",
      exitCode: 1,
      workspace: ws,
      pack: { code: "fr", version: "2026.1", country: "FR", fallback: false },
      fiscal: { country: "FR", currency: "EUR" },
      summary: { files: 1, not_found: 0, errors: 2, warnings: 0 },
    });
    expect(r.json.results[0]).toMatchObject({ path: p, kind: "record", status: "invalid", errors: 2, warnings: 0 });
    expect(r.json.results[0].findings[0]).toEqual(expect.objectContaining({ rule: "arithmetic", level: "error", code: "TOTALS_MISMATCH", path: "/amounts/total_incl_tax" }));
    // The fixture says validated: an error finding outside needs_review is an impossible state.
    expect(r.json.results[0].findings[1]).toEqual(expect.objectContaining({ rule: "integrity", level: "error", path: "/status" }));
  });

  it("arithmetic failure, bad VAT rate, unknown alert code and schema violations exit 1", () => {
    expect(check({ targets: [place("fr-totals-mismatch.yaml")] }).text).toMatch(/TOTALS_MISMATCH .*total_incl_tax is 57.00 EUR but .* = 56.00 EUR/);
    const rate = check({ targets: [place("fr-bad-vat-rate.yaml")] });
    expect(rate.exitCode).toBe(0); // an unlisted domestic rate is a warning
    expect(rate.text).toContain("warning: vat VAT_RATE_IMPLAUSIBLE");
    expect(check({ targets: [place("fr-credit-note-positive.yaml")] }).exitCode).toBe(1);
    expect(check({ targets: [place("fr-sync-synced-no-ref.yaml")] }).exitCode).toBe(1);
    const alert = check({ targets: [place("fr-unknown-alert.yaml")] });
    expect(alert.exitCode).toBe(1);
    expect(alert.text).toContain("unknown alert code NOT_IN_CATALOG for the fr pack");
    const schema = check({ targets: [place("fr-schema-invalid.yaml")], json: true });
    expect(schema.exitCode).toBe(1);
    expect(schema.json.results[0].findings.every((f: any) => f.rule === "schema")).toBe(true);
  });

  it("warnings pass unless --strict, which marks the file FAIL", () => {
    const p = place("fr-foreign-unsettled.yaml");
    const r = check({ targets: [p] });
    expect(r.exitCode).toBe(0);
    expect(r.text).toContain("FX_SETTLEMENT_MISSING");
    expect(r.text).toContain(`OK   ${p} (record): 0 error(s), 1 warning(s)`);
    const strict = check({ targets: [p], strict: true });
    expect(strict.exitCode).toBe(1);
    expect(strict.text).toContain(`FAIL ${p} (record): 0 error(s), 1 warning(s)`);
    expect(strict.text).not.toMatch(/^OK /m);
    expect(check({ targets: [p], strict: true, json: true }).json.results[0].status).toBe("invalid");
  });

  it("a missing target next to checked files: every file is reported, exit follows 2 > 3 > 1 > 0", () => {
    const bad = place("fr-totals-mismatch.yaml");
    const good = place("fr-valid.yaml");
    const r = check({ targets: [bad, "receipts/nope.yaml", good], json: true });
    expect(r.exitCode).toBe(2);
    expect(r.json.results.map((x: any) => [x.path, x.status])).toEqual([[bad, "invalid"], [good, "ok"]]);
    expect(r.json.summary).toEqual({ files: 2, not_found: 1, errors: 2, warnings: 0 });
    expect(r.json.usage_errors).toHaveLength(1);
    const text = check({ targets: [bad, "receipts/nope.yaml"] });
    expect(text.text).toContain(`FAIL ${bad}`);
    expect(text.text).toContain("1 file(s) checked, 1 target(s) not found, 2 error(s), 0 warning(s)");
    place("v1-record.yaml", "2026-10");
    expect(check({ targets: [bad, join("receipts", "2026-10", "v1-record.yaml")] }).exitCode).toBe(3);
    expect(check({ targets: ["receipts/nope.yaml", join("receipts", "2026-10", "v1-record.yaml")] }).exitCode).toBe(2);
  });

  it("--all walks receipts/YYYY-MM, skips _files, finds records by id; v1 records exit 3", () => {
    place("fr-valid.yaml", "2026-11", "a.yaml");
    place("fr-foreign-settled.yaml", "2026-11", "b.yaml");
    place("fr-totals-mismatch.yaml", "2026-11", "_ignored.yaml");
    mkdirSync(join(ws, "receipts", "misc"), { recursive: true });
    writeFileSync(join(ws, "receipts", "misc", "x.yaml"), "not: a receipt\n");
    const all = check({ all: true, json: true });
    expect(all.exitCode).toBe(0);
    expect(all.json.results.map((r: any) => r.path)).toEqual([join("receipts", "2026-11", "a.yaml"), join("receipts", "2026-11", "b.yaml")]);
    const aId = parseDocument(readFileSync(join(ws, "receipts", "2026-11", "a.yaml"), "utf8")).get("id") as string;
    expect(check({ targets: [aId] }).exitCode).toBe(0);
    expect(check({ targets: ["rcp_000000000000"] }).exitCode).toBe(2);
    place("v1-record.yaml", "2026-10");
    const v1 = check({ all: true });
    expect(v1.exitCode).toBe(3);
    expect(v1.text).toContain("accountant migrate");
  });

  it("--file checks a standalone extraction or judgment; --only narrows the rules", () => {
    expect(check({ file: join(FIX, "extraction-valid.json") }).exitCode).toBe(0);
    expect(check({ file: join(FIX, "judgment-valid.json"), json: true }).json.results[0].kind).toBe("judgment");
    const p = place("fr-totals-mismatch.yaml");
    expect(check({ targets: [p], only: "vat,dates" }).exitCode).toBe(0);
    expect(check({ targets: [p], only: "bogus" }).exitCode).toBe(2);
  });

  it("usage and IO errors exit 2", () => {
    expect(check({}).exitCode).toBe(2);
    expect(check({ all: true, file: "x.json" }).exitCode).toBe(2);
    expect(check({ targets: ["receipts/nope.yaml"] }).exitCode).toBe(2);
    mkdirSync(join(ws, "receipts", "2026-11"), { recursive: true });
    writeFileSync(join(ws, "receipts", "2026-11", "bad.yaml"), "a: [unclosed\n");
    expect(check({ all: true }).exitCode).toBe(2);
  });
});

describe("receipt check (other workspaces)", () => {
  it("a DE workspace selects the generic pack", () => {
    expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT, siren: undefined, legalForm: "GmbH", country: "DE", taxRegime: undefined, vatRegime: undefined }).exitCode).toBe(0);
    const r = check({ targets: [place("generic-valid.yaml")], json: true });
    expect(r.exitCode).toBe(0);
    expect(r.json.pack).toMatchObject({ code: "generic", country: "DE", fallback: true });
    expect(check({ targets: [place("generic-valid.yaml")] }).out[0]).toBe("pack: generic 2026.1 (no pack for DE)");
    // a FR-judged record is not acceptable under the generic pack
    expect(check({ targets: [place("fr-valid.yaml")] }).exitCode).toBe(1);
  });

  it("config check warns when the workspace country has no pack, and not for FR", () => {
    expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT, siren: undefined, legalForm: "GmbH", country: "DE", taxRegime: undefined, vatRegime: undefined }).exitCode).toBe(0);
    const de = checkConfig({ flag: ws, env: NO_ENV });
    expect(de.exitCode).toBe(0);
    expect(de.warnings.filter((w) => w.startsWith("/country:"))).toEqual([expect.stringContaining("no country pack for DE; receipt checks use the generic pack")]);
    rmSync(join(ws, "accountant.yaml"));
    expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0);
    expect(checkConfig({ flag: ws, env: NO_ENV }).warnings.filter((w) => w.startsWith("/country:"))).toEqual([]);
  });

  it("no config: exit 2, or 3 with a legacy PROJECT.md", () => {
    expect(check({ all: true }).exitCode).toBe(2);
    writeFileSync(join(ws, "PROJECT.md"), "# Project\n");
    expect(check({ all: true }).exitCode).toBe(3);
  });
});
