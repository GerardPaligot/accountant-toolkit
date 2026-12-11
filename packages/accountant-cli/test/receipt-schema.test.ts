import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdReceiptSchema } from "../src/commands/receipt.js";
import { generateReceiptTypes, GENERATED_TYPES_FILE, validateReceipt } from "../src/receipt/schema.js";
import { loadYaml } from "../src/yaml.js";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(pkg, "test", "fixtures", "receipt");
const NO_ENV = {} as NodeJS.ProcessEnv;
const noWs = { cwd: "/", env: NO_ENV };

describe("receipt schema", () => {
  it("prints the record JSON Schema by default and other kinds on request", () => {
    const r = cmdReceiptSchema({ ...noWs });
    expect(r.exitCode).toBe(0);
    const s = JSON.parse(r.out.join("\n"));
    expect(s.title).toBe("ReceiptV2");
    expect(s.properties.schema_version.const).toBe(2);
    expect(JSON.parse(cmdReceiptSchema({ ...noWs, kind: "extraction" }).out.join("\n")).title).toBe("Extraction");
    expect(JSON.parse(cmdReceiptSchema({ ...noWs, kind: "index" }).out.join("\n")).title).toBe("ReceiptsIndexV2");
    expect(cmdReceiptSchema({ ...noWs, kind: "nope" }).exitCode).toBe(2);
    expect(cmdReceiptSchema({ ...noWs, format: "xml" }).exitCode).toBe(2);
  });

  it("md: field tables from descriptions plus every pack catalog when there is no workspace", () => {
    const md = cmdReceiptSchema({ ...noWs, format: "md" }).out.join("\n");
    expect(md).toMatch(/^# Receipt schema reference/);
    expect(md).toContain("## ReceiptV2 (`receipt.schema.yaml`)");
    expect(md).toContain("## Extraction (`receipt-extraction.schema.yaml`)");
    expect(md).toContain("## Judgment (`receipt-judgment.schema.yaml`)");
    expect(md).toMatch(/\| `amounts.vat_lines\[\]\.rate_pct` \| number \| yes \| VAT rate in percent\. \|/);
    expect(md).toMatch(/\| `fx` \| object \\\| null \| yes \|/);
    expect(md).toContain("## Pack `fr` (2026.1)");
    expect(md).toContain("## Pack `generic` (2026.1)");
    expect(md).toContain("| `TOTALS_MISMATCH` |");
    expect(md).toContain("| `software-saas` |");
  });

  it("golden fixtures validate (or not) against the schemas", () => {
    for (const f of ["fr-valid.yaml", "generic-valid.yaml", "fr-credit-note.yaml", "fr-foreign-settled.yaml", "fr-foreign-unsettled.yaml", "fr-totals-mismatch.yaml", "fr-bad-vat-rate.yaml", "fr-unknown-alert.yaml", "fr-la-poste-hq.yaml", "fr-dom-rate.yaml", "fr-credit-note-positive.yaml", "fr-asset-three-items.yaml"]) {
      expect(validateReceipt("record", loadYaml(join(FIX, f))), f).toEqual([]);
    }
    expect(validateReceipt("record", loadYaml(join(FIX, "fr-schema-invalid.yaml"))).map((i) => i.path).sort()).toEqual(["/", "/amounts/total_incl_tax"]);
    expect(validateReceipt("extraction", loadYaml(join(FIX, "extraction-valid.json")))).toEqual([]);
    expect(validateReceipt("judgment", loadYaml(join(FIX, "judgment-valid.json")))).toEqual([]);
  });

  it("status invariants are enforced by the schema", () => {
    const r = loadYaml(join(FIX, "fr-valid.yaml")) as any;
    expect(validateReceipt("record", { ...r, status: "needs_review" }).length).toBeGreaterThan(0);
    expect(validateReceipt("record", { ...r, status: "needs_review", review_reasons: ["TOTALS_MISMATCH"] })).toEqual([]);
    expect(validateReceipt("record", { ...r, status: "extracted" }).length).toBeGreaterThan(0);
    expect(validateReceipt("record", { ...r, status: "synced", judgment: null }).length).toBeGreaterThan(0);
    expect(validateReceipt("record", { ...r, file: { ...r.file, sha256: null } }).length).toBeGreaterThan(0);
    expect(validateReceipt("record", { ...r, file: { ...r.file, sha256: null, missing: true } })).toEqual([]);
  });

  it("sync states, judgment provenance and the filed state cannot be illegal", () => {
    const r = loadYaml(join(FIX, "fr-valid.yaml")) as any;
    const paths = (rec: unknown) => validateReceipt("record", rec).map((i) => i.path);
    expect(paths(loadYaml(join(FIX, "fr-sync-synced-no-ref.yaml")))).toEqual(["/sync/tiime/external_ref"]);
    const state = (over: object) => ({ ...r, sync: { tiime: { state: "pending", at: null, external_ref: null, note: null, blocker: null, pushed_fingerprint: null, ...over } } });
    expect(paths(state({ state: "synced", external_ref: "doc-1" }))).toEqual(["/sync/tiime/at"]);
    expect(paths(state({ state: "synced", at: "2026-11-16T10:00:00Z", external_ref: "doc-1" }))).toEqual([]);
    expect(paths(state({ state: "blocked" }))).toEqual(["/sync/tiime/blocker"]);
    expect(paths(state({ state: "blocked", blocker: { reason: "no invoice", requested_action: "upload it", at: "2026-11-16T10:00:00Z" } }))).toEqual([]);
    // judgment and provenance.judgment: both null or both set
    expect(paths({ ...r, provenance: { ...r.provenance, judgment: null } })).toEqual(["/provenance/judgment"]);
    expect(paths({ ...r, status: "extracted", judgment: null })).toEqual(["/provenance/judgment"]);
    expect(paths({ ...r, status: "extracted", judgment: null, provenance: { ...r.provenance, judgment: null } })).toEqual([]);
    // filed: no open critical alert, nothing left to complete
    const critical = { code: "LIKELY_PERSONAL_PURPOSE", severity: "critical", message: "x", origin: "judgment" };
    expect(paths({ ...r, status: "filed", alerts: [critical] })).toEqual(["/alerts/0/severity"]);
    expect(paths({ ...r, status: "validated", alerts: [critical] })).toEqual([]);
    expect(paths({ ...r, status: "filed", judgment: { ...r.judgment, info_to_complete: [{ code: "GUEST", question: "Who?" }] } })).toEqual(["/judgment/info_to_complete"]);
  });

  it("timestamps are real instants; money is finite and within 1e12", () => {
    const r = loadYaml(join(FIX, "fr-valid.yaml")) as any;
    const paths = (rec: unknown) => validateReceipt("record", rec).map((i) => i.path);
    expect(paths({ ...r, created_at: "2026-02-30T10:00:00Z" })).toEqual(["/created_at"]);
    expect(paths({ ...r, updated_at: "2026-11-15T24:00:00Z" })).toEqual(["/updated_at"]);
    expect(paths({ ...r, amounts: { ...r.amounts, total_incl_tax: 1e13 } })).toEqual(["/amounts/total_incl_tax"]);
    expect(paths({ ...r, amounts: { ...r.amounts, discounts: -2e12 } })).toEqual(["/amounts/discounts"]);
    expect(paths({ ...r, amounts: { ...r.amounts, total_incl_tax: Number.NaN } })).toEqual(["/amounts/total_incl_tax"]);
    expect(paths({ ...r, amounts: { ...r.amounts, total_excl_tax: Number.POSITIVE_INFINITY } })).toEqual(["/amounts/total_excl_tax"]);
  });

  it("a bad fx object reports its own errors, not the null branch's", () => {
    const r = loadYaml(join(FIX, "fr-foreign-settled.yaml")) as any;
    const issues = validateReceipt("record", { ...r, fx: { ...r.fx, source: "guess" } });
    expect(issues.map((i) => `${i.path}: ${i.message}`)).toEqual(["/fx/source: must be equal to one of the allowed values"]);
  });

  it("src/receipt/types.generated.ts is up to date (run `npm run gen:types`)", () => {
    expect(readFileSync(join(pkg, GENERATED_TYPES_FILE), "utf8")).toBe(generateReceiptTypes());
  });
});
