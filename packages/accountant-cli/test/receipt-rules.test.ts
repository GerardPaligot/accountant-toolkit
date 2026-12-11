import { describe, it, expect } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadYaml } from "../src/yaml.js";
import { loadPack } from "../src/receipt/pack.js";
import { checkExtraction, checkJudgment, checkRecord, regionOf, type Finding, type RuleContext } from "../src/receipt/rules.js";
import { frVatKey, isSiren, isSiret, luhn } from "../src/luhn.js";
import { fitsMinorUnits, minorDigits, toMinor, tolMinor } from "../src/receipt/money.js";
import type { Extraction, Judgment, ReceiptV2 } from "../src/receipt/types.generated.js";
import { statusContradictions } from "../src/receipt/status.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "receipt");
const fixture = <T = ReceiptV2>(name: string): T => loadYaml(join(FIX, name)) as T;
const FR = loadPack("FR");
const DE = loadPack("DE");
const ctx = (over: Partial<RuleContext> = {}): RuleContext => ({ pack: FR, fiscal: { country: "FR", currency: "EUR", yearEnd: { month: 12, day: 31 } }, today: "2026-12-11", ...over });
const deCtx = (): RuleContext => ctx({ pack: DE, fiscal: { country: "DE", currency: "EUR", yearEnd: { month: 12, day: 31 } } });
const codes = (fs: Finding[]) => fs.map((f) => `${f.level}:${f.code ?? f.rule}`);
const valid = () => fixture("fr-valid.yaml");

describe("money", () => {
  it("uses ISO 4217 minor units", () => {
    expect(minorDigits("EUR")).toBe(2);
    expect(minorDigits("JPY")).toBe(0);
    expect(minorDigits("BHD")).toBe(3);
    expect(toMinor(0.1 + 0.2, "EUR")).toBe(30);
    expect(tolMinor(0.001, "EUR")).toBe(1);
    expect(fitsMinorUnits(12.34, "EUR")).toBe(true);
    expect(fitsMinorUnits(12.345, "EUR")).toBe(false);
    expect(fitsMinorUnits(1000.5, "JPY")).toBe(false);
  });
});

describe("identifiers", () => {
  it("Luhn, SIREN, SIRET (including the La Poste exception) and the FR VAT key", () => {
    expect(luhn("79927398713")).toBe(true);
    expect(luhn("79927398710")).toBe(false);
    expect(isSiren("732829320")).toBe(true);
    expect(isSiren("732829321")).toBe(false);
    expect(isSiret("73282932000074")).toBe(true);
    expect(isSiret("73282932000075")).toBe(false);
    expect(isSiret("35600000049837")).toBe(true); // La Poste establishment: digit sum multiple of 5, fails Luhn
    expect(isSiret("35600000049838")).toBe(false);
    expect(isSiret("35600000000048")).toBe(true); // La Poste headquarters: passes Luhn, digit sum 26
    expect(isSiret("35600000000001")).toBe(true); // fails Luhn, digit sum 15
    expect(isSiret("35600000000002")).toBe(false); // fails Luhn, digit sum 16
    expect(isSiret("73282932000086")).toBe(false); // digit sum 50 but not La Poste, fails Luhn
    expect(frVatKey("732829320")).toBe("44");
    expect(frVatKey("000000000")).toBe("12");
  });
});

describe("checkRecord on golden fixtures", () => {
  it("valid FR record, credit note and settled foreign invoice have no findings", () => {
    for (const f of ["fr-valid.yaml", "fr-credit-note.yaml", "fr-foreign-settled.yaml"]) expect(checkRecord(fixture(f), ctx()), f).toEqual([]);
  });

  it("generic pack record has no findings", () => {
    expect(checkRecord(fixture("generic-valid.yaml"), deCtx())).toEqual([]);
  });

  it("a wrong total_incl_tax is one TOTALS_MISMATCH error naming both amounts", () => {
    const fs = checkRecord(fixture("fr-totals-mismatch.yaml"), ctx());
    expect(codes(fs)).toEqual(["error:TOTALS_MISMATCH"]);
    expect(fs[0].path).toBe("/amounts/total_incl_tax");
    expect(fs[0].message).toContain("57.00 EUR");
    expect(fs[0].message).toContain("56.00 EUR");
  });

  it("an unlisted rate on a domestic FR document is a warning (regional rates exist)", () => {
    expect(codes(checkRecord(fixture("fr-bad-vat-rate.yaml"), ctx()))).toEqual(["warning:VAT_RATE_IMPLAUSIBLE"]);
    const dom = checkRecord(fixture("fr-dom-rate.yaml"), ctx()); // 8.5 %, on the VAT line and on the item line
    expect(dom.map((f) => `${f.level}:${f.code}:${f.path}`)).toEqual(["warning:VAT_RATE_IMPLAUSIBLE:/amounts/vat_lines/0/rate_pct", "warning:VAT_RATE_IMPLAUSIBLE:/lines/0/vat_rate_pct"]);
  });

  it("La Poste headquarters SIRET passes", () => {
    expect(checkRecord(fixture("fr-la-poste-hq.yaml"), ctx())).toEqual([]);
  });

  it("foreign currency without settlement is a warning", () => {
    expect(codes(checkRecord(fixture("fr-foreign-unsettled.yaml"), ctx()))).toEqual(["warning:FX_SETTLEMENT_MISSING"]);
  });

  it("an alert code outside the pack catalog is an error", () => {
    expect(codes(checkRecord(fixture("fr-unknown-alert.yaml"), ctx()))).toEqual(["error:catalog"]);
  });
});

describe("arithmetic", () => {
  it("tolerance boundary: 0.02 passes, 0.03 fails (two VAT lines)", () => {
    const r = valid();
    r.lines = [];
    r.amounts.total_incl_tax = 56.02;
    r.amounts.total_excl_tax = 50.02;
    expect(checkRecord(r, ctx({ only: new Set(["arithmetic"]) }))).toEqual([]);
    r.amounts.total_incl_tax = 56.03;
    r.amounts.total_excl_tax = 50.03;
    expect(codes(checkRecord(r, ctx({ only: new Set(["arithmetic"]) })))).toEqual(["error:TOTALS_MISMATCH"]);
  });

  it("small gaps on a low-confidence record stay errors unless it is in needs_review", () => {
    const r = valid();
    r.lines = [];
    r.provenance.confidence.overall = 0.5;
    r.amounts.total_incl_tax = 56.05;
    r.amounts.total_excl_tax = 50.05;
    const only = new Set(["arithmetic"] as const);
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["error:TOTALS_MISMATCH"]);
    r.status = "needs_review";
    r.review_reasons = ["LOW_EXTRACTION_CONFIDENCE"];
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:TOTALS_MISMATCH"]);
  });

  it("small gaps on a low-confidence extraction are warnings", () => {
    const e = fixture<Extraction>("extraction-valid.json");
    e.confidence.overall = 0.5;
    e.amounts.total_incl_tax += 0.05;
    if (e.amounts.total_excl_tax !== null) e.amounts.total_excl_tax += 0.05;
    expect(codes(checkExtraction(e, ctx({ only: new Set(["arithmetic"]) })))).toEqual(["warning:TOTALS_MISMATCH"]);
  });

  it("a wrong total_excl_tax alone is reported on total_excl_tax; independent errors are both reported", () => {
    const r = valid();
    r.lines = [];
    r.amounts.total_excl_tax = 51;
    const only = new Set(["arithmetic"] as const);
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).toEqual(["/amounts/total_excl_tax"]);
    r.amounts.vat_lines[0].base_excl_tax = 41; // bases now disagree too, by a different amount
    r.amounts.total_excl_tax = 53;
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).toEqual(["/amounts/total_incl_tax", "/amounts/total_excl_tax"]);
  });

  it("lines that match the expected total do not restate a TOTALS_MISMATCH", () => {
    const r = fixture("fr-totals-mismatch.yaml");
    expect(codes(checkRecord(r, ctx({ only: new Set(["arithmetic"]) })))).toEqual(["error:TOTALS_MISMATCH"]);
    r.lines[0].total_incl_tax = 50; // lines now off for their own reason
    expect(codes(checkRecord(r, ctx({ only: new Set(["arithmetic"]) })))).toEqual(["error:TOTALS_MISMATCH", "warning:LINES_MISMATCH"]);
  });

  it("credit notes carry totals <= 0, other documents totals >= 0", () => {
    const only = new Set(["arithmetic"] as const);
    expect(codes(checkRecord(fixture("fr-credit-note-positive.yaml"), ctx({ only })))).toEqual(["error:arithmetic", "error:arithmetic"]);
    const r = fixture("fr-credit-note.yaml");
    r.document_type = "invoice";
    expect(checkRecord(r, ctx({ only })).map((f) => `${f.level}:${f.path}`)).toEqual(["error:/amounts/total_incl_tax", "error:/amounts/total_excl_tax"]);
    const zero = valid();
    zero.document_type = "credit_note";
    zero.amounts = { ...zero.amounts, total_incl_tax: 0, total_excl_tax: 0, vat_lines: [] };
    zero.lines = [];
    expect(checkRecord(zero, ctx({ only }))).toEqual([]);
  });

  it("discounts and rounding enter the equation", () => {
    const r = valid();
    r.lines = [];
    r.amounts.discounts = 5;
    r.amounts.rounding = 0.01;
    r.amounts.total_incl_tax = 51.01;
    r.amounts.total_excl_tax = 45;
    expect(checkRecord(r, ctx({ only: new Set(["arithmetic"]) }))).toEqual([]);
  });

  it("amounts finer than the currency allows are errors (JPY)", () => {
    const r = valid();
    r.amounts = { currency: "JPY", total_incl_tax: 1100.5, total_excl_tax: 1000.5, discounts: null, rounding: null, vat_lines: [], payment_method: "card" };
    r.lines = [];
    const fs = checkRecord(r, ctx({ only: new Set(["arithmetic"]) }));
    expect(fs.map((f) => f.path)).toEqual(["/amounts/total_incl_tax", "/amounts/total_excl_tax", "/amounts/total_excl_tax"]);
  });

  it("lines that do not add up are a LINES_MISMATCH warning", () => {
    const r = valid();
    r.lines[0].total_incl_tax = 40;
    expect(codes(checkRecord(r, ctx({ only: new Set(["arithmetic"]) })))).toEqual(["warning:LINES_MISMATCH"]);
  });
});

describe("vat", () => {
  it("VAT amount must be rate x base within tolerance", () => {
    const r = valid();
    r.amounts.vat_lines[0].amount = 4.02;
    r.amounts.total_incl_tax = 56.02;
    r.amounts.total_excl_tax = 50;
    expect(codes(checkRecord(r, ctx({ only: new Set(["vat"]) })))).toEqual(["error:VAT_MISMATCH"]);
    r.amounts.vat_lines[0].amount = 4.01;
    expect(checkRecord(r, ctx({ only: new Set(["vat"]) }))).toEqual([]);
  });

  it("foreign rates use the plausible range; the generic pack has no domestic list", () => {
    const r = fixture("generic-valid.yaml");
    expect(checkRecord(r, deCtx())).toEqual([]);
    r.amounts.vat_lines[0] = { rate_pct: 45, base_excl_tax: 20, amount: 9 };
    expect(codes(checkRecord(r, { ...deCtx(), only: new Set(["vat"]) }))).toEqual(["warning:VAT_RATE_IMPLAUSIBLE"]);
    r.amounts.vat_lines[0] = { rate_pct: 120, base_excl_tax: 20, amount: 24 };
    expect(codes(checkRecord(r, { ...deCtx(), only: new Set(["vat"]) }))).toEqual(["error:VAT_RATE_IMPLAUSIBLE"]);
  });
});

describe("ids", () => {
  const only = new Set(["ids"] as const);
  it("FR pack: Luhn failures and VAT key mismatches are errors", () => {
    const r = valid();
    r.merchant.siren = "732829321";
    r.merchant.siret = null;
    r.merchant.vat_number = "FR00732829320";
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["error:MERCHANT_ID_INVALID", "error:VAT_NUMBER_INVALID"]);
  });

  it("SIRET must extend the SIREN; VAT must contain it", () => {
    const r = valid();
    r.merchant.siret = "35600000049837";
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["error:MERCHANT_ID_INVALID"]);
    const v = valid();
    v.merchant.vat_number = `FR${frVatKey("356000000")}356000000`;
    expect(codes(checkRecord(v, ctx({ only })))).toEqual(["error:VAT_NUMBER_INVALID"]);
  });

  it("EU VAT format mismatch is a warning; region must follow country", () => {
    const r = valid();
    r.merchant.vat_number = "DE12";
    r.merchant.region = "eu";
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:VAT_NUMBER_INVALID", "error:REGION_INCONSISTENT"]);
  });

  it("GR is not a VAT prefix: flagged with the EL hint", () => {
    const r = valid();
    r.merchant = { ...r.merchant, country: "GR", region: "eu", siren: null, siret: null, vat_number: "GR123456789" };
    const fs = checkRecord(r, ctx({ only }));
    expect(codes(fs)).toEqual(["warning:VAT_NUMBER_INVALID"]);
    expect(fs[0].message).toContain("EL123456789");
    r.merchant.vat_number = "EL123456789";
    expect(checkRecord(r, ctx({ only }))).toEqual([]);
  });

  it("region follows EU membership; an unknown fiscal country never makes a seller domestic", () => {
    const members = FR.euVat.memberStates;
    expect(regionOf("FR", "FR", members)).toBe("domestic");
    expect(regionOf("EL", "GR", members)).toBe("domestic");
    expect(regionOf("DE", "FR", members)).toBe("eu");
    expect(regionOf("US", "FR", members)).toBe("non_eu");
    expect(regionOf(null, "FR", members)).toBe("unknown");
    expect(regionOf("FR", "", members)).toBe("eu");
    expect(regionOf("CH", "", members)).toBe("non_eu");
    expect(regionOf("FR", "US", members)).toBe("eu");
  });

  it("generic pack: malformed FR ids are only warnings", () => {
    const r = fixture("generic-valid.yaml");
    r.merchant.siren = "12";
    expect(codes(checkRecord(r, { ...deCtx(), only }))).toEqual(["warning:MERCHANT_ID_INVALID"]);
  });
});

describe("dates", () => {
  const only = new Set(["dates"] as const);
  const at = (date: string, name = "doc.pdf") => {
    const r = valid();
    r.document.date = date;
    r.file.name = name;
    return codes(checkRecord(r, ctx({ only })));
  };
  it("rejects impossible, ancient and future dates", () => {
    expect(at("2026-02-30")).toEqual(["error:DATE_IMPLAUSIBLE"]);
    expect(at("1989-12-31")).toEqual(["error:DATE_IMPLAUSIBLE"]);
    expect(at("2026-12-13")).toEqual(["error:DATE_IMPLAUSIBLE"]);
    expect(at("2026-12-12")).toEqual([]);
  });
  it("warns before the previous fiscal year and on a file-name date mismatch", () => {
    expect(at("2025-01-01")).toEqual([]);
    expect(at("2024-12-31")).toEqual(["warning:DATE_IMPLAUSIBLE"]);
    expect(at("2026-11-14", "2026-11-15_bistro.pdf")).toEqual(["warning:DATE_IMPLAUSIBLE"]);
    expect(at("2026-11-14", "20261114_bistro.pdf")).toEqual([]);
  });
  it("handles a non-calendar fiscal year", () => {
    const r = valid();
    r.document.date = "2025-06-30";
    r.file.name = "doc.pdf";
    const c = ctx({ only, fiscal: { country: "FR", currency: "EUR", yearEnd: { month: 6, day: 30 } } });
    // current FY 2026-07-01..2027-06-30, previous starts 2025-07-01
    expect(codes(checkRecord(r, c))).toEqual(["warning:DATE_IMPLAUSIBLE"]);
    r.document.date = "2025-07-01";
    expect(checkRecord(r, c)).toEqual([]);
  });
});

describe("assets", () => {
  const only = new Set(["assets"] as const);
  it("flags a single item above 500 EUR excl. tax unless already a fixed asset", () => {
    const r = valid();
    r.lines[0] = { ...r.lines[0], quantity: 1, total_excl_tax: 600, total_incl_tax: 660 };
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:ASSET_THRESHOLD_EXCEEDED"]);
    r.judgment!.fixed_asset.required = true;
    expect(checkRecord(r, ctx({ only }))).toEqual([]);
  });
  it("compares per item: 3 x 300 EUR is not an asset, 2 x 600 EUR is", () => {
    const r = fixture("fr-asset-three-items.yaml");
    expect(checkRecord(r, ctx())).toEqual([]);
    r.lines[0] = { ...r.lines[0], quantity: 2, total_excl_tax: 1200 };
    const fs = checkRecord(r, ctx({ only }));
    expect(codes(fs)).toEqual(["warning:ASSET_THRESHOLD_EXCEEDED"]);
    expect(fs[0].message).toContain("600.00 EUR excl. tax per item");
  });
  it("uses the incl.-tax cost when VAT is not recoverable, or when the pack basis says so", () => {
    const r = valid();
    r.lines[0] = { ...r.lines[0], quantity: 1, total_excl_tax: 450, total_incl_tax: 540, vat_rate_pct: 20 };
    expect(checkRecord(r, ctx({ only }))).toEqual([]);
    r.judgment!.vat.status = "no";
    const fs = checkRecord(r, ctx({ only }));
    expect(fs.map((f) => f.path)).toEqual(["/lines/0/total_incl_tax"]);
    expect(fs[0].message).toContain("540.00 EUR incl. tax");
    // no incl. amount on the line: excl. tax x (1 + rate)
    r.lines[0].total_incl_tax = null;
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).toEqual(["/lines/0/total_excl_tax"]);
    const incl = { ...FR, pack: { ...FR.pack, asset: { ...FR.pack.asset!, basis: "incl_tax" as const } } };
    const v = valid();
    v.lines[0] = { ...v.lines[0], quantity: 1, total_excl_tax: 450, total_incl_tax: 540, vat_rate_pct: 20 };
    expect(codes(checkRecord(v, ctx({ only, pack: incl })))).toEqual(["warning:ASSET_THRESHOLD_EXCEEDED"]);
  });
  it("converts foreign amounts with the settlement ratio; generic pack has no threshold", () => {
    const r = fixture("fr-foreign-settled.yaml");
    r.amounts.total_incl_tax = r.amounts.total_excl_tax = r.fx!.original_amount = 600;
    r.fx!.settlement_amount = 552;
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:ASSET_THRESHOLD_EXCEEDED"]);
    r.fx!.settlement_amount = 480;
    expect(checkRecord(r, ctx({ only }))).toEqual([]);
    const g = fixture("generic-valid.yaml");
    g.amounts.total_excl_tax = 5000;
    expect(checkRecord(g, { ...deCtx(), only })).toEqual([]);
  });
});

describe("fx", () => {
  const only = new Set(["fx"] as const);
  it("rate x total must be close to the settlement", () => {
    const r = fixture("fr-foreign-settled.yaml");
    r.fx!.rate = 0.8;
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:FX_RATE_MISMATCH"]);
    r.fx!.rate = 0.93; // 1.1 % off, under fx_rel
    expect(checkRecord(r, ctx({ only }))).toEqual([]);
  });
  it("opposite signs, missing block and broken mirrors", () => {
    const r = fixture("fr-foreign-settled.yaml");
    r.fx!.settlement_amount = -99.36;
    expect(codes(checkRecord(r, ctx({ only })))).toEqual(["warning:FX_RATE_MISMATCH"]);
    const missing = fixture("fr-foreign-settled.yaml");
    missing.fx = null;
    expect(codes(checkRecord(missing, ctx({ only })))).toEqual(["error:fx"]);
    const mirror = fixture("fr-foreign-settled.yaml");
    mirror.fx!.original_amount = 100;
    expect(codes(checkRecord(mirror, ctx({ only })))).toEqual(["error:fx"]);
    const domestic = valid();
    domestic.fx = { original_amount: 56, original_currency: "EUR", rate: 1, settlement_amount: 56, source: "document", rate_date: null };
    expect(codes(checkRecord(domestic, ctx({ only })))).toEqual(["error:fx"]);
  });
  it("a zero settlement for a non-zero foreign total is flagged", () => {
    const r = fixture("fr-foreign-settled.yaml");
    r.fx!.settlement_amount = 0;
    const fs = checkRecord(r, ctx({ only }));
    expect(codes(fs)).toEqual(["warning:FX_RATE_MISMATCH"]);
    expect(fs[0].message).toContain("settlement is 0");
  });
  it("credit note in a foreign currency with a negative settlement is fine", () => {
    const r = fixture("fr-foreign-settled.yaml");
    r.document_type = "credit_note";
    r.amounts.total_incl_tax = r.amounts.total_excl_tax = r.fx!.original_amount = -108;
    r.fx!.settlement_amount = -99.36;
    expect(checkRecord(r, ctx())).toEqual([]);
  });
});

describe("record invariants (always run)", () => {
  const only = new Set(["vat"] as const);
  it("status synced needs a synced provider (statusContradictions, the one status predicate)", () => {
    const r = valid();
    r.status = "synced";
    r.sync = { tiime: { state: "pending", at: null, external_ref: null, note: null, blocker: null, pushed_fingerprint: null } };
    expect(statusContradictions(r, checkRecord(r, ctx({ only }))).map((c) => c.path)).toEqual(["/status"]);
    r.sync.tiime = { state: "synced", at: "2026-11-16T10:00:00Z", external_ref: "doc-1", note: null, blocker: null, pushed_fingerprint: null };
    expect(statusContradictions(r, checkRecord(r, ctx({ only })))).toEqual([]);
  });
  it("an error finding outside needs_review is a contradiction; in needs_review it is not", () => {
    const r = valid();
    r.amounts.total_incl_tax += 1;
    const findings = checkRecord(r, ctx());
    expect(findings.some((f) => f.level === "error")).toBe(true);
    expect(statusContradictions(r, findings).map((c) => c.path)).toEqual(["/status"]);
    expect(statusContradictions({ ...r, status: "needs_review", review_reasons: ["TOTALS_MISMATCH"] }, findings)).toEqual([]);
  });
  it("duplicate_of cannot be the record itself; updated_at cannot precede created_at", () => {
    const r = valid();
    r.duplicate_of = r.id;
    r.updated_at = "2026-11-15T09:11:59Z";
    expect(checkRecord(r, ctx({ only })).map((f) => `${f.rule}:${f.path}`)).toEqual(["integrity:/duplicate_of", "integrity:/updated_at"]);
  });
});

describe("catalog", () => {
  const only = new Set(["catalog"] as const);
  it("generic pack forbids tax statuses, references, accounts and fixed assets", () => {
    const r = fixture("generic-valid.yaml");
    r.judgment!.corporate_tax = { status: "yes", reason: "x", references: ["cgi-39-1"] };
    r.judgment!.gl_account = { number: "625610", label: null, source: "llm" };
    r.judgment!.fixed_asset.required = true;
    expect(checkRecord(r, { ...deCtx(), only }).map((f) => f.path)).toEqual(["/judgment/corporate_tax/status", "/judgment/corporate_tax/references", "/judgment/gl_account", "/judgment/fixed_asset"]);
  });
  it("FR pack checks references, accounts (unless llm) and categories", () => {
    const r = valid();
    r.judgment!.corporate_tax.references = ["cgi-0-0"];
    r.judgment!.gl_account.number = "999999";
    r.judgment!.category = "yachts";
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).toEqual(["/judgment/category", "/judgment/corporate_tax/references/0", "/judgment/gl_account/number"]);
    r.judgment!.gl_account.source = "llm";
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).not.toContain("/judgment/gl_account/number");
  });
  it("alert severity must match the catalog; resolutions need known codes", () => {
    const r = valid();
    r.alerts = [{ code: "FX_SETTLEMENT_MISSING", severity: "critical", message: "x", origin: "check" }];
    r.resolutions = [{ alert_code: "NOPE", resolution: "ignored", at: "2026-11-16T00:00:00Z", by: "user" }];
    expect(checkRecord(r, ctx({ only })).map((f) => f.path)).toEqual(["/alerts/0/severity", "/resolutions/0/alert_code"]);
  });
});

describe("pass contracts", () => {
  it("extraction: rules run on printed facts, null bases skip the base checks", () => {
    const e = fixture<Extraction>("extraction-valid.json");
    expect(checkExtraction(e, ctx())).toEqual([]);
    e.amounts.vat_lines[0].base_excl_tax = null;
    expect(checkExtraction(e, ctx())).toEqual([]);
    e.amounts.total_incl_tax = 60;
    expect(codes(checkExtraction(e, ctx())).filter((c) => c.includes("TOTALS"))).toEqual(["error:TOTALS_MISMATCH"]);
    e.confidence.overall = 0.4;
    expect(codes(checkExtraction(e, ctx()))).toContain("warning:LOW_EXTRACTION_CONFIDENCE");
  });
  it("judgment: alerts must be judgment-origin codes of the pack", () => {
    const j = fixture<Judgment>("judgment-valid.json");
    expect(checkJudgment(j, ctx())).toEqual([]);
    j.alerts.push({ code: "TOTALS_MISMATCH", message: "x" });
    expect(codes(checkJudgment(j, ctx()))).toEqual(["error:catalog"]);
    expect(checkJudgment(fixture<Judgment>("judgment-valid.json"), deCtx()).length).toBeGreaterThan(0);
  });
});
