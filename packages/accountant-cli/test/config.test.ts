import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadYaml } from "../src/yaml.js";
import { validateConfig } from "../src/config/schema.js";
import { resolveWorkspace } from "../src/workspace.js";
import { cmdAdd, cmdCheck, cmdGet, cmdInit, cmdPath, cmdSet, cmdShow } from "../src/commands/config.js";
import { findSecrets } from "../src/config/secrets.js";
import { parseProjectMd } from "../src/config/from-project-md.js";

const here = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = join(here, "..", "examples", "accountant.example.yaml");

let root: string;
let ws: string;
const NO_ENV = {} as NodeJS.ProcessEnv;
const exampleText = () => readFileSync(EXAMPLE, "utf8");
const put = (rel: string, content: string) => {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const common = () => ({ workspace: ws, env: NO_ENV });
const exampleRecords = (name: "decisions" | "open-questions") => readFileSync(join(here, "..", "examples", `${name}.example.yaml`), "utf8");
const putRecords = () => {
  put("decisions.yaml", exampleRecords("decisions"));
  put("open-questions.yaml", exampleRecords("open-questions"));
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-config-")));
  ws = join(root, "ws");
  mkdirSync(ws);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("config schema", () => {
  const example = () => loadYaml(EXAMPLE) as Record<string, any>;

  it("accepts the example config", () => {
    expect(validateConfig(example())).toEqual([]);
  });

  it("rejects unknown keys, bad enums and bad formats", () => {
    const c = example();
    c.surprise = 1;
    c.company.siren = "12";
    c.fiscal.vat_regime = "monthly";
    c.operator.expertise = "guru";
    const msgs = validateConfig(c).map((i) => `${i.path} ${i.message}`).join("\n");
    expect(msgs).toContain("/surprise");
    expect(msgs).toContain("/company/siren");
    expect(msgs).toContain("/fiscal/vat_regime");
    expect(msgs).toContain("/operator/expertise");
  });

  it("reports missing required sections by name", () => {
    const issues = validateConfig({ schema_version: 1, country: "FR" });
    expect(issues.map((i) => i.message)).toEqual(expect.arrayContaining(['missing required field "company"', 'missing required field "fiscal"', 'missing required field "operator"']));
  });

  it("FR enums apply only to country FR (other countries: free text)", () => {
    const c = example();
    c.country = "DE";
    delete c.company.siren;
    delete c.company.manager_status;
    c.company.legal_form = "GmbH";
    c.fiscal.vat_regime = "monthly";
    expect(validateConfig(c)).toEqual([]);
    c.country = "FR";
    expect(validateConfig(c).length).toBeGreaterThan(0);
  });
});

describe("workspace resolution", () => {
  it("--workspace beats env beats walk-up", () => {
    put("accountant.yaml", exampleText());
    const other = join(root, "other");
    mkdirSync(other);
    const env = { ACCOUNTANT_WORKSPACE: other } as NodeJS.ProcessEnv;
    expect(resolveWorkspace({ flag: ws, env, cwd: ws })).toMatchObject({ workspace: ws, source: "flag" });
    expect(resolveWorkspace({ env, cwd: ws })).toMatchObject({ workspace: other, source: "env" });
    expect(resolveWorkspace({ env: NO_ENV, cwd: ws })).toMatchObject({ workspace: ws, source: "walk-up" });
  });

  it("walks up from a subfolder to accountant.yaml, preferring it over a nearer legacy marker", () => {
    put("accountant.yaml", exampleText());
    put("receipts/2026-01/x.yaml", "a: 1\n");
    put("receipts/PROJECT.md", "# nested\n");
    const r = resolveWorkspace({ env: NO_ENV, cwd: join(ws, "receipts", "2026-01") });
    expect(r).toMatchObject({ workspace: ws, source: "walk-up" });
  });

  it("falls back to legacy markers when there is no accountant.yaml", () => {
    put("PROJECT.md", "# P\n");
    mkdirSync(join(ws, "sub"));
    expect(resolveWorkspace({ env: NO_ENV, cwd: join(ws, "sub") })).toMatchObject({ workspace: ws, source: "legacy-walk-up" });
  });

  it("uses the deprecated workspace.properties last, with a warning", () => {
    const plugin = join(root, "plugin");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "workspace.properties"), `# c\nACCOUNTANT_WORKSPACE=${ws}\n`);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const r = resolveWorkspace({ env: NO_ENV, cwd: elsewhere, pluginRoot: plugin });
    expect(r).toMatchObject({ workspace: ws, source: "properties" });
    expect(r!.warnings[0]).toContain("deprecated");
    // a found workspace wins over the properties file
    put("accountant.yaml", exampleText());
    expect(resolveWorkspace({ env: NO_ENV, cwd: ws, pluginRoot: plugin })!.source).toBe("walk-up");
  });

  it("returns null when nothing identifies a workspace", () => {
    const e = join(root, "empty");
    mkdirSync(e);
    expect(resolveWorkspace({ env: NO_ENV, cwd: e, pluginRoot: join(root, "nope") })).toBeNull();
  });
});

describe("config check exit codes", () => {
  it("2 when no config and no workspace", () => {
    const e = join(root, "empty");
    mkdirSync(e);
    const r = cmdCheck({ cwd: e, env: NO_ENV, pluginRoot: join(root, "nope") });
    expect(r.exitCode).toBe(2);
    expect(cmdCheck({ workspace: e, env: NO_ENV }).exitCode).toBe(2);
  });

  it("0 on the example, silent with --quiet, JSON with --json", () => {
    put("accountant.yaml", exampleText());
    expect(cmdCheck(common()).exitCode).toBe(0);
    const q = cmdCheck({ ...common(), quiet: true });
    expect(q.exitCode).toBe(0);
    expect(q.out).toEqual([]);
    expect(q.err).toEqual([]);
    const j = JSON.parse(cmdCheck({ ...common(), json: true }).out[0]!);
    expect(j).toMatchObject({ status: "ok", exitCode: 0, workspace: ws });
  });

  it("1 when invalid (schema, Luhn, secrets, bad YAML) with clear messages", () => {
    put("accountant.yaml", exampleText().replace('"732829320"', '"732829321"'));
    let r = cmdCheck(common());
    expect(r.exitCode).toBe(1);
    expect(r.out.join("\n")).toContain("Luhn");
    const q = cmdCheck({ ...common(), quiet: true });
    expect(q.exitCode).toBe(1);
    expect(q.err.join("\n")).toContain("Luhn");

    put("accountant.yaml", exampleText().replace("providers:", "api_token: abc\nproviders:"));
    r = cmdCheck(common());
    expect(r.exitCode).toBe(1);
    expect(r.out.join("\n")).toContain("api_token");

    put("accountant.yaml", "a: [unclosed\n");
    expect(cmdCheck(common()).exitCode).toBe(1);
  });

  it("1 when a secret-looking value hides under an allowed key", () => {
    put("accountant.yaml", exampleText().replace("Example Accounting Firm", "FR7630006000011234567890189"));
    const r = cmdCheck(common());
    expect(r.exitCode).toBe(1);
    expect(r.out.join("\n")).toContain("IBAN");
  });

  it("3 when a legacy PROJECT.md exists without accountant.yaml", () => {
    put("PROJECT.md", "# PROJECT — X\n");
    const r = cmdCheck(common());
    expect(r.exitCode).toBe(3);
    expect(r.out.join("\n")).toContain("accountant migrate");
  });

  it("1 with a clear message for any schema_version other than 1 (no migrate hint)", () => {
    for (const v of [0, 2]) {
      put("accountant.yaml", exampleText().replace("schema_version: 1", `schema_version: ${v}`));
      const r = cmdCheck(common());
      expect(r.exitCode).toBe(1);
      expect(r.out.join("\n")).toContain(`unsupported schema_version ${v}; this CLI supports 1`);
      expect(r.out.join("\n")).not.toContain("migrate");
    }
  });

  it("prints resolver warnings once: only in the JSON with --json, only on stderr otherwise", () => {
    const plugin = join(root, "plugin");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "workspace.properties"), `ACCOUNTANT_WORKSPACE=${ws}\n`);
    put("accountant.yaml", exampleText());
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const opts = { cwd: elsewhere, env: NO_ENV, pluginRoot: plugin };
    const j = cmdCheck({ ...opts, json: true });
    expect(j.err).toEqual([]);
    expect(JSON.parse(j.out[0]!).warnings.join("\n")).toContain("deprecated");
    const t = cmdCheck(opts);
    expect(t.err.filter((l) => l.includes("deprecated"))).toHaveLength(1);
    expect(t.out.filter((l) => l.includes("deprecated"))).toHaveLength(1);
  });

  it("--strict turns warnings (missing decision ref) into errors", () => {
    put("accountant.yaml", exampleText());
    put("decisions.yaml", exampleRecords("decisions").replace("status: settled", "status: settled\n    ref: decisions/D-001.md"));
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdCheck({ ...common(), strict: true }).exitCode).toBe(1);
    put("decisions/D-001.md", "# why\n");
    expect(cmdCheck({ ...common(), strict: true }).exitCode).toBe(0);
  });
});

describe("config path/get/show", () => {
  beforeEach(() => {
    put("accountant.yaml", exampleText());
    putRecords();
  });

  it("path prints the workspace; --json adds details", () => {
    expect(cmdPath(common()).out).toEqual([ws]);
    expect(JSON.parse(cmdPath({ ...common(), json: true }).out[0]!)).toMatchObject({ workspace: ws, config: join(ws, "accountant.yaml"), source: "flag", config_exists: true });
    expect(cmdPath({ cwd: join(root, "nowhere-" + Date.now()), env: NO_ENV, pluginRoot: root }).exitCode).toBe(2);
  });

  it("get returns dotted values with defaults applied; --json; missing key exits 1", () => {
    expect(cmdGet({ ...common(), key: "company.legal_name" }).out).toEqual(["ACME SARL"]);
    expect(cmdGet({ ...common(), key: "preferences.explanation_depth" }).out).toEqual(["standard"]); // derived from expertise=informed
    expect(cmdGet({ ...common(), key: "fiscal.year_end", json: true }).out).toEqual(['{"month":12,"day":31}']);
    expect(cmdGet({ ...common(), key: "decisions[0].id" }).out).toEqual(["D-001"]);
    expect(cmdGet({ ...common(), key: "nope.nothing" }).exitCode).toBe(1);
    expect(cmdGet({ workspace: join(root, "none"), env: NO_ENV }).exitCode).toBe(2);
  });

  it("get --brief: stable compact text and JSON", () => {
    const t = cmdGet({ ...common(), brief: true }).out[0]!;
    expect(t).toBe(
      [
        `workspace: ${ws}`,
        "company: ACME SARL (SARL, SIREN 732829320)",
        "operator: role=owner_manager expertise=informed",
        "preferences: output_language=en conversation_language=match_user confirmation=external_writes explanation_depth=standard",
        "providers: tiime=enabled revolut=disabled",
      ].join("\n"),
    );
    const j = JSON.parse(cmdGet({ ...common(), brief: true, json: true }).out[0]!);
    expect(j.providers).toEqual({ tiime: { enabled: true }, revolut: { enabled: false } });
    expect(j.preferences.explanation_depth).toBe("standard");
  });

  it("show renders markdown", () => {
    const md = cmdShow(common()).out[0]!;
    expect(md).toContain("# ACME SARL - configuration");
    expect(md).toContain("- **SIREN**: 732829320");
    expect(md).toContain("D-001");
  });
});

describe("config set/add", () => {
  beforeEach(() => {
    put("accountant.yaml", "# keep this header\n" + exampleText().replace("  output_language: en", "  output_language: en   # text for Tiime/Revolut"));
    putRecords();
  });
  const text = () => readFileSync(join(ws, "accountant.yaml"), "utf8");

  it("sets a value, preserving comments, and the result still checks", () => {
    const r = cmdSet({ ...common(), key: "preferences.output_language", value: "fr" });
    expect(r.exitCode).toBe(0);
    expect(text()).toContain("# keep this header");
    expect(text()).toContain("output_language: fr # text for Tiime/Revolut");
    expect(cmdCheck(common()).exitCode).toBe(0);
  });

  it("creates missing sections, keeps numeric-looking strings as strings, takes JSON for arrays/objects", () => {
    expect(cmdSet({ ...common(), key: "company.siret", value: "73282932000074" }).exitCode).toBe(0);
    expect(text()).toMatch(/siret: ["']?73282932000074/);
    expect(cmdSet({ ...common(), key: "premises", value: '{"enabled": true, "professional_ratio": 0.12, "regime": "free"}' }).exitCode).toBe(0);
    expect(cmdSet({ ...common(), key: "known_merchants", value: '[{"id": "a-shop", "name": "A Shop"}, {"id": "b-shop", "name": "B Shop", "aliases": ["B-Shop SARL"]}]' }).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "premises.professional_ratio", json: true }).out).toEqual(["0.12"]);
    expect(cmdCheck(common()).exitCode).toBe(0);
  });

  it("refuses schema-invalid values and leaves the file untouched", () => {
    const before = text();
    const r = cmdSet({ ...common(), key: "fiscal.vat_regime", value: "weekly" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("/fiscal/vat_regime");
    expect(cmdSet({ ...common(), key: "unknown.key", value: "1" }).exitCode).toBe(1);
    expect(text()).toBe(before);
  });

  it("refuses secrets by key, by nested key and by value", () => {
    const before = text();
    expect(cmdSet({ ...common(), key: "providers.revolut.refresh_token", value: "x" }).exitCode).toBe(1);
    expect(cmdSet({ ...common(), key: "accounting_firm", value: '{"name": "F", "password": "p"}' }).exitCode).toBe(1);
    const r = cmdSet({ ...common(), key: "accounting_firm.name", value: "FR76 3000 6000 0112 3456 7890 189" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("IBAN");
    expect(cmdSet({ ...common(), key: "operator.display_name", value: "-----BEGIN PRIVATE KEY-----" }).exitCode).toBe(1);
    expect(text()).toBe(before);
  });

  it("does not flag normal values (VAT number, merchants)", () => {
    expect(findSecrets({ vat_number: "FR40732829320", known_merchants: ["Example Cloud Provider"] })).toEqual([]);
  });

  it("add appends to arrays (decisions)", () => {
    const r = cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-002", "date": "2026-03-01", "decision": "Mileage allowance is not claimed."}' });
    expect(r.exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "decisions", json: true }).out[0]).toContain("D-002");
    expect(cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-003"}' }).exitCode).toBe(1); // missing decision/date
    expect(cmdAdd({ ...common(), key: "company", value: "x" }).exitCode).toBe(1);
  });

  it("add refuses a duplicate decision id (semantic checks run before writing); check still reports hand-edited ones", () => {
    const rec = () => readFileSync(join(ws, "decisions.yaml"), "utf8");
    const before = rec();
    const r = cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-001", "date": "2026-03-01", "decision": "dup"}' });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("duplicate id");
    expect(rec()).toBe(before);
    put("decisions.yaml", rec() + '  - id: D-001\n    date: "2026-03-02"\n    decision: dup\n');
    expect(cmdCheck(common()).out.join("\n")).toContain("duplicate id");
  });

  it("set refuses a bad SIREN checksum before writing", () => {
    const before = text();
    const r = cmdSet({ ...common(), key: "company.siren", value: "732829321" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("Luhn");
    expect(text()).toBe(before);
  });

  it("set surfaces the pattern error (not a type error) for a digit-only wrong-length SIREN", () => {
    const r = cmdSet({ ...common(), key: "company.siren", value: "7328293" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toMatch(/pattern/);
    expect(r.err.join("\n")).not.toMatch(/must be string/);
  });

  it("set refuses null/~ with a hint to use unset", () => {
    for (const v of ["null", "~"]) {
      const r = cmdSet({ ...common(), key: "company.activity.description", value: v });
      expect(r.exitCode).toBe(1);
      expect(r.err.join("\n")).toContain("accountant config unset company.activity.description");
    }
  });

  it("refuses switching to a non-FR country while FR-only identifiers are present", () => {
    const r = cmdSet({ ...common(), key: "country", value: "DE" });
    expect(r.exitCode).toBe(1);
  });

  it("exits 2 without a config", () => {
    rmSync(join(ws, "accountant.yaml"));
    expect(cmdSet({ ...common(), key: "country", value: "FR" }).exitCode).toBe(2);
  });
});

describe("config init", () => {
  const flags = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };

  it("creates a valid config from flags; check passes; brief shows defaults", () => {
    const r = cmdInit({ ...common(), ...flags });
    expect(r.exitCode).toBe(0);
    expect(r.out.join("\n")).toContain("config is complete");
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "preferences.explanation_depth" }).out).toEqual(["teach"]);
  });

  it("refuses to overwrite without --force", () => {
    cmdInit({ ...common(), ...flags });
    expect(cmdInit({ ...common(), ...flags }).exitCode).toBe(1);
    expect(cmdInit({ ...common(), ...flags, legalName: "OTHER SARL", force: true }).exitCode).toBe(0);
    expect(readFileSync(join(ws, "accountant.yaml"), "utf8")).toContain("OTHER SARL");
  });

  it("writes an incomplete draft listing missing fields (check then exits 1)", () => {
    const r = cmdInit({ ...common(), legalName: "ACME SARL" });
    expect(r.exitCode).toBe(0);
    expect(r.out.join("\n")).toContain("still missing required fields");
    expect(r.out.join("\n")).toContain("company.siren");
    expect(cmdCheck(common()).exitCode).toBe(1);
  });

  it("refuses invalid enum values and secret-looking input", () => {
    expect(cmdInit({ ...common(), ...flags, vatRegime: "daily" }).exitCode).toBe(1);
    expect(existsSync(join(ws, "accountant.yaml"))).toBe(false);
    expect(cmdInit({ ...common(), ...flags, displayName: "FR7630006000011234567890189" }).exitCode).toBe(1);
  });

  it("merges --answers under the flags", () => {
    put("answers.yaml", "company:\n  legal_name: From Answers\n  legal_form: SAS\n  siren: '732829320'\n");
    const r = cmdInit({ ...common(), answers: join(ws, "answers.yaml"), legalForm: "SARL", yearEnd: "06-30", taxRegime: "micro", vatRegime: "franchise", role: "other", expertise: "expert" });
    expect(r.exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "company.legal_name" }).out).toEqual(["From Answers"]);
    expect(cmdGet({ ...common(), key: "company.legal_form" }).out).toEqual(["SARL"]);
  });

  it("--from-project-md drafts from an English-template PROJECT.md", () => {
    put("PROJECT.md", EN_PROJECT);
    const r = cmdInit({ ...common(), fromProjectMd: true, role: "bookkeeper", expertise: "expert", today: "2026-12-11" });
    expect(r.exitCode).toBe(0);
    const get = (k: string) => cmdGet({ ...common(), key: k, json: true }).out[0];
    expect(get("company.legal_name")).toBe('"ACME SARL"');
    expect(get("company.siren")).toBe('"732829320"');
    expect(get("fiscal.year_end")).toBe('{"month":12,"day":31}');
    expect(get("fiscal.tax_regime")).toBe('"is_simplified"');
    expect(get("fiscal.vat_regime")).toBe('"ca3_quarterly"');
    expect(get("preferences.output_language")).toBe('"fr"');
    expect(get("providers.tiime.enabled")).toBe("true");
    expect(get("decisions[0].decision")).toContain("Client meals");
    expect(cmdCheck(common()).exitCode).toBe(0);
    // personal data is never imported
    const yaml = readFileSync(join(ws, "accountant.yaml"), "utf8");
    expect(yaml).not.toContain("Jane");
    expect(yaml).not.toMatch(/FR76|IBAN/);
  });
});

const EN_PROJECT = `# PROJECT — ACME SARL

> Workspace meta document.

**Last updated**: 2026-01-01

## 1. Overview

Consulting company.

## 2. Company profile (constants)

| Field | Value |
|---|---|
| Company name | ACME SARL |
| SIREN | 732 829 320 |
| Legal form | SARL (limited liability company) |
| APE code | 6202A |
| Annual closing | 31/12 |
| First fiscal year | 2025-01-01 → 2025-12-31 |
| Tax regime | Simplified real corporate-tax regime (IS réel simplifié) |
| VAT regime | Quarterly CA3 return (régime réel) |
| Intra-EU VAT number | FR40 732829320 |
| Employees | No |

### Manager and sole shareholder

- Full name: Jane Doe
- Manager status: Self-employed majority manager (TNS)

### Business activity

- Bank: Revolut Business, IBAN FR76 3000 6000 0112 3456 7890 189
- Accounting software: Tiime
- Accounting firm: Example Firm, monthly fee 100 EUR

## 5. Settled decisions

- Client meals are deductible with the guest list noted.
- Mileage allowance is not claimed.

## 6. Open questions

- Fixed-asset threshold for the laptop?

## Preferences

Output language: fr
`;

describe("from-project-md parser", () => {
  it("fills only what it understands and never invents", () => {
    const r = parseProjectMd("# PROJECT — Foo EURL\n\nSome prose only.\n", "2026-12-11");
    expect(r.config.company).toEqual({ legal_name: "Foo EURL", legal_form: "EURL" });
    expect(r.config.fiscal).toBeUndefined();
    expect(r.config.operator).toBeUndefined();
  });

  it("understands French-era labels and unfilled placeholders", () => {
    const r = parseProjectMd(
      "## 2. Profil société (constants)\n\n| Champ | Valeur |\n|---|---|\n| Dénomination | Dupont Conseil EURL |\n| SIREN | 123 456 782 |\n| Forme juridique | EURL |\n| Clôture annuelle | 31 décembre |\n| Régime TVA | Franchise en base |\n| Salariés | Oui / Non |\n",
      "2026-12-11",
    );
    expect(r.config.company).toMatchObject({ legal_name: "Dupont Conseil EURL", siren: "123456782", legal_form: "EURL" });
    expect(r.config.fiscal).toEqual({ year_end: { month: 12, day: 31 }, vat_regime: "franchise" });
    expect(r.config.company.employees).toBeUndefined();
  });
});
