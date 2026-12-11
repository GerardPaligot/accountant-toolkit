import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdAdd, cmdCheck, cmdSet, cmdUnset, cmdShow } from "../src/commands/config.js";
import { loadPack } from "../src/receipt/pack.js";
import { loadYaml } from "../src/yaml.js";
import {
  indexMerchants,
  legacyMerchantsToObjects,
  matchMerchant,
  merchantChecks,
  merchantKey,
  slugify,
  type KnownMerchant,
} from "../src/receipt/merchants.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const EXAMPLE = readFileSync(join(pkgRoot, "examples", "accountant.example.yaml"), "utf8");
const NO_ENV = {} as NodeJS.ProcessEnv;

describe("merchantKey (normalization)", () => {
  it.each([
    ["Café Dupont", "cafe dupont"],
    ["CAFE  DUPONT", "cafe dupont"],
    ["café-dupont!", "cafe dupont"],
    ["Café Dupont SAS", "cafe dupont"],
    ["Café Dupont S.A.R.L.", "cafe dupont"],
    ["SARL Café Dupont", "cafe dupont"],
    ["Müller GmbH", "muller"],
    ["Muller GmbH & Co. KG", "muller"],
    ["Example Cloud Ltd.", "example cloud"],
    ["McDonald's", "mcdonalds"],
    ["Amazon.fr", "amazon fr"],
    ["A.B.C. Shop", "abc shop"],
  ])("%s -> %s", (input, key) => expect(merchantKey(input)).toBe(key));

  it("keeps a name made only of legal-form tokens, and does not strip short ambiguous forms at the start", () => {
    expect(merchantKey("SAS")).toBe("sas");
    expect(merchantKey("AS Adventure")).toBe("as adventure");
  });

  it("is empty when there is no letter or digit", () => expect(merchantKey(" -- ")).toBe(""));
});

describe("KnownMerchant type", () => {
  it("lists exactly the fields of the schema's $defs/known_merchant", () => {
    const schema = loadYaml(join(pkgRoot, "schemas", "accountant-config.schema.yaml")) as { $defs: { known_merchant: { properties: object } } };
    const full: Required<KnownMerchant> = { id: "", name: "", aliases: [], country: "", siren: "", vat_number: "", category: "", gl_account: "", allow_custom_gl: false, vat_rate_pct: 0, reverse_charge: false, business_link: "", notes: "" };
    expect(Object.keys(full).sort()).toEqual(Object.keys(schema.$defs.known_merchant.properties).sort());
  });
});

describe("slugify", () => {
  it("makes lowercase ASCII ids", () => {
    expect(slugify("Café Dupont S.A.R.L.")).toBe("cafe-dupont-s-a-r-l");
    expect(slugify("McDonald's")).toBe("mcdonalds");
    expect(slugify("!!!")).toBe("merchant");
    expect(slugify("x".repeat(80))).toHaveLength(64);
  });
});

const M: KnownMerchant[] = [
  { id: "cafe-dupont", name: "Café Dupont SARL", aliases: ["Dupont Coffee"] },
  { id: "example-cloud", name: "Example Cloud", vat_number: "IE6388047V", siren: "732829320" },
];

describe("matchMerchant", () => {
  const idx = indexMerchants(M);
  it("matches by name, ignoring accents, case, punctuation and legal form", () => {
    expect(matchMerchant(idx, "CAFE DUPONT")).toMatchObject({ merchant: { id: "cafe-dupont" }, by: "name" });
  });
  it("then by trade name, VAT number, SIREN, then alias", () => {
    expect(matchMerchant(idx, { name: "Unknown", trade_name: "café dupont" })?.by).toBe("trade_name");
    expect(matchMerchant(idx, { name: "Unknown", vat_number: "ie 6388047v" })).toMatchObject({ merchant: { id: "example-cloud" }, by: "vat_number" });
    expect(matchMerchant(idx, { name: "Unknown", siren: "732 829 320" })?.by).toBe("siren");
    expect(matchMerchant(idx, "dupont-coffee")).toMatchObject({ merchant: { id: "cafe-dupont" }, by: "alias" });
  });
  it("a name match wins over an identifier match", () => {
    expect(matchMerchant(idx, { name: "Café Dupont", vat_number: "IE6388047V" })?.merchant.id).toBe("cafe-dupont");
  });
  it("returns null when nothing matches", () => expect(matchMerchant(idx, { name: "Other", vat_number: null })).toBeNull());
});

describe("legacyMerchantsToObjects", () => {
  it("strings become {id, name} only; slug collisions get -2; normalized duplicates are dropped and reported", () => {
    const r = legacyMerchantsToObjects(["Acme", "acme!", "Café Dupont", { id: "cafe-dupont", name: "Other Café" }, " Zeta Ltd "]);
    expect(r.entries).toEqual([
      { id: "acme", name: "Acme" },
      { id: "cafe-dupont-2", name: "Café Dupont" },
      { id: "cafe-dupont", name: "Other Café" },
      { id: "zeta-ltd", name: "Zeta Ltd" },
    ]);
    expect(r.dropped).toEqual([{ index: 1, from: "acme!", duplicateOf: "acme" }]);
    expect(legacyMerchantsToObjects(r.entries).converted).toEqual([]); // idempotent
  });
  it("a string matching an existing entry's alias is dropped", () => {
    expect(legacyMerchantsToObjects([{ id: "a", name: "Alpha", aliases: ["Beta"] }, "BETA SAS"]).dropped).toEqual([{ index: 1, from: "BETA SAS", duplicateOf: "a" }]);
  });
});

describe("merchantChecks (against the pack)", () => {
  const fr = loadPack("FR");
  const generic = loadPack("generic");
  const check = (list: unknown[], pack = fr) => merchantChecks(list, pack, pack === fr ? "FR" : "US");

  it("a valid FR entry passes", () => {
    expect(check([{ id: "x", name: "X", country: "FR", siren: "732829320", vat_number: "FR44732829320", category: "software-saas", gl_account: "651100", vat_rate_pct: 20 }])).toEqual({ errors: [], warnings: [] });
  });
  it("aliases are unique across merchants, case- and accent-insensitive", () => {
    const r = check([{ id: "a", name: "Café", aliases: ["Le Bistrot"] }, { id: "b", name: "Other", aliases: ["LE BISTRÔT SARL"] }]);
    expect(r.errors).toEqual([expect.stringMatching(/^\/known_merchants\/1\/aliases\/0: "le bistrot" \(normalized\) is already a name or alias of merchant "a"/)]);
  });
  it("an alias repeating the entry's own name is fine", () => {
    expect(check([{ id: "a", name: "Café", aliases: ["CAFE"] }]).errors).toEqual([]);
  });
  it("duplicate ids, VAT numbers and SIRENs are refused", () => {
    const r = check([{ id: "a", name: "A", vat_number: "FR44732829320" }, { id: "a", name: "B", vat_number: "FR44732829320" }]);
    expect(r.errors.join("\n")).toMatch(/\/known_merchants\/1\/id: id "a" is already used/);
    expect(r.errors.join("\n")).toMatch(/\/known_merchants\/1\/vat_number: vat_number FR44732829320 is already set/);
  });
  it("category must be in the taxonomy", () => {
    expect(check([{ id: "a", name: "A", category: "snacks" }]).errors[0]).toMatch(/^\/known_merchants\/0\/category: unknown category "snacks"/);
  });
  it("GL must be in the pack chart, unless allow_custom_gl (then a GL_CUSTOM warning)", () => {
    expect(check([{ id: "a", name: "A", gl_account: "999999" }]).errors[0]).toMatch(/gl_account: account 999999 is not in the fr chart; use a chart account or set allow_custom_gl: true/);
    const ok = check([{ id: "a", name: "A", gl_account: "999999", allow_custom_gl: true }]);
    expect(ok.errors).toEqual([]);
    expect(ok.warnings[0]).toMatch(/GL_CUSTOM/);
    expect(check([{ id: "a", name: "A", gl_account: "651100" }], generic).errors[0]).toMatch(/generic pack has no chart of accounts/);
  });
  it("VAT rate: domestic must be a listed rate, foreign within the plausible range (warnings)", () => {
    expect(check([{ id: "a", name: "A", vat_rate_pct: 20 }]).warnings).toEqual([]);
    expect(check([{ id: "a", name: "A", vat_rate_pct: 7 }]).warnings[0]).toMatch(/vat_rate_pct: 7% is not a listed FR VAT rate/);
    expect(check([{ id: "a", name: "A", country: "DE", vat_rate_pct: 19 }]).warnings).toEqual([]);
    expect(check([{ id: "a", name: "A", country: "DE", vat_rate_pct: 45 }]).warnings[0]).toMatch(/outside the plausible range/);
  });
  it("identifiers use the shared Luhn and EU VAT helpers", () => {
    const r = check([{ id: "a", name: "A", siren: "732829321", vat_number: "FR00732829320" }]);
    expect(r.errors.join("\n")).toMatch(/\/known_merchants\/0\/siren: SIREN 732829321 fails the Luhn checksum/);
    expect(r.errors.join("\n")).toMatch(/\/known_merchants\/0\/vat_number: FR00732829320: check key should be 44/);
  });
  it("plain strings get one deprecation warning", () => {
    const r = check(["Acme", "Beta"]);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([expect.stringMatching(/^\/known_merchants: 2 plain-string merchants are deprecated; run `accountant migrate` \(2026-merchants-1\)/)]);
  });
});

describe("accountant config edits of known_merchants", () => {
  let ws: string;
  const common = () => ({ workspace: ws, env: NO_ENV });
  const text = () => readFileSync(join(ws, "accountant.yaml"), "utf8");
  beforeEach(() => {
    ws = realpathSync(mkdtempSync(join(tmpdir(), "accountant-merchants-")));
    writeFileSync(join(ws, "accountant.yaml"), EXAMPLE);
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it("the bundled example passes check with structured merchants", () => expect(cmdCheck(common()).exitCode).toBe(0));

  it("add / set / unset structured entries, keeping comments", () => {
    expect(cmdAdd({ ...common(), key: "known_merchants", value: '{id: cafe-dupont, name: "Café Dupont", aliases: [Dupont Coffee], category: restaurant, gl_account: "625610"}' }).exitCode).toBe(0);
    expect(cmdAdd({ ...common(), key: "known_merchants[1].aliases", value: "Dupont Kaffee" }).exitCode).toBe(0);
    expect(cmdSet({ ...common(), key: "known_merchants[1].vat_rate_pct", value: "10" }).exitCode).toBe(0);
    expect(cmdUnset({ ...common(), key: "known_merchants[1].gl_account" }).exitCode).toBe(0);
    const data = loadYaml(join(ws, "accountant.yaml")) as { known_merchants: KnownMerchant[] };
    expect(data.known_merchants[1]).toEqual({ id: "cafe-dupont", name: "Café Dupont", aliases: ["Dupont Coffee", "Dupont Kaffee"], category: "restaurant", vat_rate_pct: 10 });
    expect(text()).toContain("# Recurring merchants");
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdShow(common()).out.join("\n")).toContain("- Café Dupont (cafe-dupont): aliases Dupont Coffee, Dupont Kaffee; category restaurant; VAT 10%");
  });

  it("refuses a duplicate alias, a bad GL, an unknown category and a plain string; the file is untouched", () => {
    const before = text();
    const dup = cmdAdd({ ...common(), key: "known_merchants", value: "{id: other, name: Other, aliases: [example-cloud]}" });
    expect(dup.exitCode).toBe(1);
    expect(dup.err.join("\n")).toMatch(/already a name or alias of merchant "example-cloud-provider"/);
    const gl = cmdAdd({ ...common(), key: "known_merchants", value: '{id: other, name: Other, gl_account: "999999"}' });
    expect(gl.exitCode).toBe(1);
    expect(gl.err.join("\n")).toMatch(/999999 is not in the fr chart/);
    expect(cmdSet({ ...common(), key: "known_merchants[0].category", value: "snacks" }).exitCode).toBe(1);
    const str = cmdAdd({ ...common(), key: "known_merchants", value: "Plain Shop" });
    expect(str.exitCode).toBe(1);
    expect(str.err.join("\n")).toMatch(/plain-string merchant "Plain Shop": write an object instead, e.g. \{id: plain-shop, name: "Plain Shop"\}/);
    expect(text()).toBe(before);
  });

  it("accepts a custom GL with allow_custom_gl and reports GL_CUSTOM as a warning", () => {
    expect(cmdAdd({ ...common(), key: "known_merchants", value: '{id: other, name: Other, gl_account: "999999", allow_custom_gl: true}' }).exitCode).toBe(0);
    const c = cmdCheck(common());
    expect(c.exitCode).toBe(0);
    expect(c.out.join("\n")).toContain("GL_CUSTOM");
  });

  it("a legacy string list still loads (warning) and stays editable elsewhere; no new string can be added", () => {
    writeFileSync(join(ws, "accountant.yaml"), EXAMPLE.replace(/known_merchants:\n(  .*\n)+/, "known_merchants:\n  - Old Shop\n  - Other Shop\n"));
    const c = cmdCheck(common());
    expect(c.exitCode).toBe(0);
    expect(c.out.join("\n")).toMatch(/2 plain-string merchants are deprecated/);
    expect(cmdSet({ ...common(), key: "company.employees", value: "true" }).exitCode).toBe(0);
    expect(cmdUnset({ ...common(), key: "known_merchants[0]" }).exitCode).toBe(0);
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "New Shop" }).exitCode).toBe(1);
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "{id: new-shop, name: New Shop}" }).exitCode).toBe(0);
  });

  it("the schema rejects malformed entries (bad id, unknown field, missing name)", () => {
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "{id: Bad Id, name: X}" }).exitCode).toBe(1);
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "{id: x, name: X, colour: red}" }).exitCode).toBe(1);
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "{id: x}" }).exitCode).toBe(1);
  });
});
