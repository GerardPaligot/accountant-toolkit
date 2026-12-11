import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { loadYaml } from "../src/yaml.js";
import { availablePacks, bundledPacksDir, loadPack, mergePack, PackError } from "../src/receipt/pack.js";
import type { ChecksFile, CountryPack, EuVatFormatsFile, TaxonomyFile } from "../src/receipt/types.generated.js";

const dir = bundledPacksDir();
const raw = (code: string) => ({
  code,
  requestedCountry: code === "generic" ? "DE" : code.toUpperCase(),
  pack: loadYaml(join(dir, code, "pack.yaml")) as CountryPack,
  checks: loadYaml(join(dir, "_common", "checks.yaml")) as ChecksFile,
  taxonomy: loadYaml(join(dir, "_common", "taxonomy.yaml")) as TaxonomyFile,
  euVat: loadYaml(join(dir, "_common", "eu-vat-formats.yaml")) as EuVatFormatsFile,
});

describe("bundled packs", () => {
  it("ships fr and generic, both valid", () => {
    expect(availablePacks()).toEqual(["fr", "generic"]);
    for (const c of availablePacks()) expect(() => loadPack(c)).not.toThrow();
  });

  it("selects by workspace country, falling back to generic", () => {
    expect(loadPack("FR")).toMatchObject({ code: "fr", fallback: false });
    expect(loadPack("fr").pack.pack_version).toBe("2026.1");
    expect(loadPack("DE")).toMatchObject({ code: "generic", fallback: true, requestedCountry: "DE" });
    expect(loadPack("generic").fallback).toBe(false);
  });

  it("every taxonomy category has an FR default account in the chart", () => {
    const fr = loadPack("FR");
    const chart = fr.pack.chart_of_accounts!;
    const numbers = new Set(chart.accounts.map((a) => a.number));
    for (const c of fr.taxonomy) expect(numbers.has(chart.defaults[c.id]), c.id).toBe(true);
  });

  it("alert catalogs are unique and the generic pack carries no tax-only alerts", () => {
    const fr = loadPack("FR");
    const all = [...raw("fr").checks.alerts, ...raw("fr").pack.alerts].map((a) => a.code);
    expect(new Set(all).size).toBe(all.length);
    expect(fr.alerts.has("ASSET_THRESHOLD_EXCEEDED")).toBe(true);
    const generic = loadPack("DE");
    expect([...generic.alerts.values()].some((a) => a.tax_only)).toBe(false);
    expect(generic.pack.chart_of_accounts).toBeNull();
    expect(generic.pack.asset).toBeNull();
  });

  it("pack tolerances override the shared defaults", () => {
    const p = raw("fr");
    p.pack.tolerances = { total_abs: 0.05 };
    const m = mergePack(p);
    expect(m.tolerances.total_abs).toBe(0.05);
    expect(m.tolerances.fx_rel).toBe(p.checks.tolerances.fx_rel);
  });

  it("EU VAT table: 27 member states, Greece uses EL", () => {
    const fr = loadPack("FR");
    expect(fr.euVat.memberStates.size).toBe(27);
    expect(fr.euVat.formats.get("EL")?.country).toBe("GR");
    expect(fr.euVat.formats.get("FR")!.pattern.test("FR44732829320")).toBe(true);
  });
});

describe("mergePack invariants", () => {
  const broken = (mutate: (p: ReturnType<typeof raw>) => void) => {
    const p = raw("fr");
    mutate(p);
    return () => mergePack(p);
  };
  it("rejects duplicate alerts, uncovered categories, dangling defaults and a mismatched country", () => {
    expect(broken((p) => p.pack.alerts.push({ ...p.checks.alerts[0] }))).toThrow(/defined twice/);
    expect(broken((p) => delete p.pack.chart_of_accounts!.defaults.restaurant)).toThrow(/no account for category restaurant/);
    expect(broken((p) => (p.pack.chart_of_accounts!.defaults.restaurant = "000000"))).toThrow(/not in the chart/);
    expect(broken((p) => (p.pack.country = "BE"))).toThrow(PackError);
  });
  it("a pack without tax advice cannot carry tax data", () => {
    const p = raw("generic");
    p.pack.asset = { threshold: 500, basis: "excl_tax", scope: "line", currency: "EUR" };
    expect(() => mergePack(p)).toThrow(/without tax_advice/);
  });
});
