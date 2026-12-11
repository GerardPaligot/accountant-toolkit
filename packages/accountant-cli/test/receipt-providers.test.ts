import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { fileURLToPath } from "node:url";
import { loadYaml } from "../src/yaml.js";
import { loadPack, PackError } from "../src/receipt/pack.js";
import { bundledProvidersDir, loadProviderMapping, mappingProblems, renderComment } from "../src/receipt/providers.js";
import { validateReceipt } from "../src/receipt/schema.js";
import { projection, projectionFingerprint } from "../src/receipt/sync.js";
import { PROVIDERS } from "../src/receipt/status.js";
import type { ProviderMappingFile, ReceiptV2 } from "../src/receipt/types.generated.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "receipt");
const fixture = (name: string): ReceiptV2 => loadYaml(join(FIX, name)) as ReceiptV2;
const FR = loadPack("FR");
const REF = "country-pack.schema.yaml#/$defs/provider_mapping_file";
const raw = (p: string) => loadYaml(join(bundledProvidersDir(), `${p}.yaml`)) as ProviderMappingFile;
const project = (r: ReceiptV2, provider: "tiime" | "revolut" = "tiime", companyCurrency: string | null = "EUR") =>
  projection(r, provider, { pack: FR, mapping: loadProviderMapping(provider, FR), companyCurrency, path: "receipts/2026-11/a.pdf" });
const filed = (name: string): ReceiptV2 => ({ ...fixture(name), status: "filed" });

describe("bundled provider mappings", () => {
  it.each(PROVIDERS)("%s.yaml matches the schema and maps every taxonomy id, nothing else", (p) => {
    expect(validateReceipt(REF, raw(p))).toEqual([]);
    expect(mappingProblems(raw(p), p, FR.taxonomy)).toEqual([]);
    expect(Object.keys(raw(p).categories).sort()).toEqual(FR.taxonomy.map((c) => c.id).sort());
  });

  it("holds no account number (gl_account comes from the record, per country pack)", () => {
    for (const p of PROVIDERS) expect(JSON.stringify(raw(p).categories), p).not.toMatch(/\d{4,}/);
  });

  it("reports a missing id, an unknown id, an unknown placeholder and a provider mismatch", () => {
    const m = structuredClone(raw("tiime"));
    delete m.categories.restaurant;
    m.categories["made-up"] = { label: null, comment_template: "{short_description}" };
    m.categories.groceries!.comment_template = "{amount} spent";
    expect(mappingProblems(m, "revolut", FR.taxonomy)).toEqual([
      "provider is tiime, expected revolut",
      "no mapping for taxonomy id restaurant",
      "groceries: unknown placeholder {amount}",
      "made-up is not a taxonomy id",
    ]);
  });

  it("the schema rejects an empty label, a missing template and an unknown key", () => {
    const m = structuredClone(raw("revolut")) as any;
    m.categories.restaurant = { label: "", extra: 1 };
    const paths = validateReceipt(REF, m).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["/categories/restaurant", "/categories/restaurant/label"]));
  });

  describe("loading", () => {
    let dir: string;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const tmp = () => (dir = mkdtempSync(join(tmpdir(), "accountant-providers-")));

    it("any load failure is a PackError: missing file, YAML syntax, schema", () => {
      tmp();
      expect(() => loadProviderMapping("tiime", FR, dir)).toThrow(PackError);
      writeFileSync(join(dir, "tiime.yaml"), "provider: tiime\ncategories: [\n");
      expect(() => loadProviderMapping("tiime", FR, dir)).toThrow(PackError);
      writeFileSync(join(dir, "revolut.yaml"), "provider: revolut\n");
      expect(() => loadProviderMapping("revolut", FR, dir)).toThrow(PackError);
    });

    it("a mapping checked against one taxonomy version is checked again for another", () => {
      tmp();
      writeFileSync(join(dir, "tiime.yaml"), stringify(raw("tiime")));
      expect(loadProviderMapping("tiime", FR, dir).provider).toBe("tiime");
      const v2 = { taxonomy: [...FR.taxonomy, { id: "new-category", label_en: "New" }], taxonomyVersion: "2" };
      expect(() => loadProviderMapping("tiime", v2, dir)).toThrow(/no mapping for taxonomy id new-category/);
    });
  });

  it("renders the known placeholders", () => {
    expect(renderComment("{short_description} at {merchant} ({category_label})", { short_description: "Lunch", merchant: "Bistro", category_label: "Restaurant" })).toBe("Lunch at Bistro (Restaurant)");
  });
});

describe("provider projection (show --for)", () => {
  it("carries the mapped label and comment, merchant identity, VAT lines and an empty review for a filed record", () => {
    const p = project(filed("fr-valid.yaml"));
    expect(p).toMatchObject({
      label: "RESTAURANT",
      comment: "Client lunch",
      category: "restaurant",
      category_label: "Restaurant and meals",
      merchant: { trade_name: "Bistro Example", country: "FR" },
      fx: null,
      company_amount: p.amount.total_incl_tax,
      review: { blockers: [], questions: [], warnings: [] },
    });
    expect(p.vat_lines.length).toBeGreaterThan(0);
    const rev = project(filed("fr-valid.yaml"), "revolut");
    expect(rev).toMatchObject({ provider: "revolut", label: null, comment: "Client lunch" });
  });

  it("blocks a record that is not filed, has no source file or is a duplicate", () => {
    const r = fixture("fr-valid.yaml");
    r.file.missing = true;
    r.duplicate_of = "rcp_000000000000";
    expect(project(r).review.blockers).toEqual(["status_validated", "file_missing", "duplicate"]);
    expect(project({ ...r, status: "synced" }).review.blockers).toEqual(["file_missing", "duplicate"]);
  });

  it("asks before a Tiime push: no settlement amount, non-deductible, conditional without a decision", () => {
    expect(project(filed("fr-foreign-unsettled.yaml")).review.questions).toEqual(["fx_settlement_missing"]);
    expect(project(filed("fr-foreign-unsettled.yaml"), "revolut").review.questions).toEqual([]);
    const no = filed("fr-valid.yaml");
    no.judgment!.corporate_tax.status = "no";
    expect(project(no).review.questions).toEqual(["corporate_tax_no"]);
    const cond = filed("fr-valid.yaml");
    cond.judgment!.corporate_tax.status = "conditional";
    expect(project(cond).review.questions).toEqual(["corporate_tax_conditional_undecided"]);
    cond.judgment!.prior_decision = { id: "meals-policy", position: "deductible when a client attends", date: null };
    expect(project(cond).review.questions).toEqual([]);
  });

  it("the fingerprint ignores sync, status and review, and follows what is pushed", () => {
    const r = filed("fr-valid.yaml");
    const base = projectionFingerprint(project(r));
    const synced: ReceiptV2 = { ...r, status: "synced", alerts: [{ code: "POSSIBLE_DUPLICATE", severity: "warning", message: "m", origin: "check" }], sync: { tiime: { state: "synced", at: "2026-12-11T10:00:00Z", external_ref: "T-1", note: null, blocker: null, pushed_fingerprint: base } } };
    expect(projectionFingerprint(project(synced))).toBe(base);
    const edited = structuredClone(r);
    edited.judgment!.short_description = "Team lunch";
    expect(projectionFingerprint(project(edited))).not.toBe(base);
  });

  it("the fingerprint leaves out what the mapping derives: a new template or label is not a record change", () => {
    const r = filed("fr-valid.yaml");
    const base = project(r);
    const mapping = structuredClone(loadProviderMapping("tiime", FR));
    mapping.mapping_version = "99";
    mapping.categories.restaurant = { label: "REPAS", comment_template: "{short_description} - {merchant}" };
    const other = projection(r, "tiime", { pack: FR, mapping, companyCurrency: "EUR", path: "receipts/2026-11/a.pdf" });
    expect(other.label).toBe("REPAS");
    expect(other.comment).not.toBe(base.comment);
    expect(projectionFingerprint(other)).toBe(projectionFingerprint(base));
  });

  it("carries the pack FX tolerance for bank matching", () => {
    expect(project(filed("fr-foreign-unsettled.yaml")).fx_tolerance_rel).toBe(FR.tolerances.fx_rel);
  });
});
