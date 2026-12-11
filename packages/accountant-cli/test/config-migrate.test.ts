import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrate } from "../src/migrate.js";
import { cmdCheck, cmdGet, cmdSet } from "../src/commands/config.js";
import { verify } from "../src/verify.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const EXAMPLE = readFileSync(join(pkgRoot, "examples", "accountant.example.yaml"), "utf8");

let ws: string;
const put = (rel: string, content: string) => {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const has = (rel: string) => existsSync(join(ws, ...rel.split("/")));
const text = (r: { lines: string[] }) => r.lines.join("\n");

/** Nothing left to plan but the conflict of a v1 receipt record too skeletal to convert to v2 (step 2026-receipts-2). */
function expectSettled(workspace: string) {
  const p = JSON.parse(runMigrate({ workspace, json: true }).lines[0]!);
  expect({ renames: p.renames, archives: p.archives, edits: p.edits, appends: p.appends }).toEqual({ renames: [], archives: [], edits: [], appends: [] });
  for (const c of p.conflicts) expect(c.message).toContain("receipt v1 record cannot be converted");
}
const NO_ENV = {} as NodeJS.ProcessEnv;
const migrate = (extra: Record<string, unknown> = {}) =>
  runMigrate({ workspace: ws, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });

/** A French-era workspace: PROJET.md, French headings/labels, French folder names, a household section. */
const FR_PROJET = `# PROJET — Dupont Conseil EURL

> Document méta du workspace. Lu en premier par toute nouvelle conversation Claude.

**Dernière mise à jour** : 2025-06-01

## 1. Vue d'ensemble

Société de conseil.

## 2. Profil société (constants)

| Champ | Valeur |
|---|---|
| Dénomination | Dupont Conseil EURL |
| SIREN | 732 829 320 |
| Forme juridique | EURL |
| Code APE | 6202A |
| Date de clôture | 31/12 |
| Premier exercice | 01/03/2024 → 31/12/2024 |
| Régime fiscal | IS réel simplifié |
| Régime TVA | CA3 trimestriel (régime réel) |
| TVA intracommunautaire | FR40732829320 |
| Salariés | Non |

### Gérant et associé unique

- Statut du gérant : gérant majoritaire TNS

### Activité commerciale

- Logiciel comptable : Tiime
- Banque : Revolut Business

## 3. Foyer fiscal — membres et employeurs

Jean Dupont, marié.

## 4. Structure du workspace

receipts/

## 5. Convention de mise à disposition du local

| Champ | Valeur |
|---|---|
| Ratio surface professionnelle | 12 % |
| Régime de la convention | A (gratuit) |
| Date de signature | 2024-03-15 |

## 6. Décisions arrêtées

- Les repas clients sont déductibles avec la liste des invités.

## 7. Questions ouvertes

- Seuil d'immobilisation pour l'ordinateur ?
`;

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), "accountant-cfgmig-")));
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("migrate config step (2026-config-1)", () => {
  beforeEach(() => {
    put("PROJET.md", FR_PROJET);
    put("receipts/2026-01/x.yaml", "nature:\n  category: restauration\n");
  });

  it("dry-run reports the draft and changes nothing", () => {
    const r = migrate();
    const out = text(r);
    expect(out).toContain("Config (2026-config-1)");
    expect(out).toContain("company.legal_name");
    expect(out).toContain("still missing (required): operator");
    expect(has("accountant.yaml")).toBe(false);
    expect(has("_archived")).toBe(false);
    expect(read("PROJET.md")).toBe(FR_PROJET);
  });

  it("French-era workspace: full chain (rename, translate, archive personal data, draft config) in one run", () => {
    const r = migrate({ apply: true, force: true, rewriteProjectHeadings: true });
    expect(r.exitCode).toBe(0);
    // english-1 chain
    expect(has("PROJET.md")).toBe(false);
    expect(read("receipts/2026-01/x.yaml")).toContain("category: restaurant");
    expect(has("_archived/PROJECT-personal.md")).toBe(true);
    // config step
    const yaml = read("accountant.yaml");
    expect(yaml).toContain("DRAFT");
    expect(yaml).not.toMatch(/Jean|Foyer|marié/);
    const get = (k: string) => cmdGet({ workspace: ws, env: NO_ENV, key: k, json: true }).out[0];
    expect(get("company.legal_name")).toBe('"Dupont Conseil EURL"');
    expect(get("company.siren")).toBe('"732829320"');
    expect(get("company.legal_form")).toBe('"EURL"');
    expect(get("company.vat_number")).toBe('"FR40732829320"');
    expect(get("company.manager_status")).toBe('"tns_majority"');
    expect(get("company.employees")).toBe("false");
    expect(get("fiscal.year_end")).toBe('{"month":12,"day":31}');
    expect(get("fiscal.first_year")).toBe('{"start":"2024-03-01","end":"2024-12-31"}');
    expect(get("fiscal.tax_regime")).toBe('"is_simplified"');
    expect(get("fiscal.vat_regime")).toBe('"ca3_quarterly"');
    expect(get("premises.professional_ratio")).toBe("0.12");
    expect(get("premises.regime")).toBe('"free"');
    expect(get("providers.tiime.enabled")).toBe("true");
    expect(get("providers.revolut.enabled")).toBe("true");
    expect(get("decisions[0].ref")).toBe('"PROJECT.md"');
    expect(get("open_questions[0].id")).toBe('"Q-001"');
    // PROJECT.md: prose untouched (headings translated on request), banner added
    const proj = read("PROJECT.md");
    expect(proj).toContain("accountant:config-banner");
    expect(proj).toContain("Société de conseil.");
    expect(proj).toContain("## 1. Overview");
    // original archived verbatim
    expect(read("_archived/PROJECT-pre-config.md")).toBe(FR_PROJET);
    expect(read(".accountant/workspace-layout.yaml")).toContain("config_migration: 2026-config-1");
    // operator is never imported: check reports it, then the draft completes
    const c = cmdCheck({ workspace: ws, env: NO_ENV });
    expect(c.exitCode).toBe(1);
    expect(c.out.join("\n")).toContain('missing required field "operator"');
    expect(cmdSet({ workspace: ws, env: NO_ENV, key: "operator", value: '{"role": "owner_manager", "expertise": "informed"}' }).exitCode).toBe(0);
    expect(cmdCheck({ workspace: ws, env: NO_ENV }).exitCode).toBe(0);
  });

  it("is idempotent: no second banner, no second draft", () => {
    migrate({ apply: true, force: true });
    const proj = read("PROJECT.md");
    const yaml = read("accountant.yaml");
    expectSettled(ws); // the bare v1 receipt stub stays a conflict of the receipts step
    migrate({ apply: true, force: true });
    expect(read("PROJECT.md")).toBe(proj);
    expect(read("accountant.yaml")).toBe(yaml);
    expect(proj.match(/accountant:config-banner/g)).toHaveLength(1);
  });

  it("--output-language wins over PROJECT.md and goes to accountant.yaml", () => {
    migrate({ apply: true, force: true, outputLanguage: "de" });
    expect(cmdGet({ workspace: ws, env: NO_ENV, key: "preferences.output_language" }).out).toEqual(["de"]);
    expect(read("PROJECT.md")).not.toContain("Output language");
  });

  it("rollback removes the created config and archive copy and restores PROJET.md byte for byte", () => {
    migrate({ apply: true, force: true });
    expect(has("accountant.yaml")).toBe(true);
    const dry = migrate({ rollback: true });
    expect(dry.exitCode).toBe(0);
    expect(has("accountant.yaml")).toBe(true); // dry-run
    const r = migrate({ rollback: true, apply: true });
    expect(r.exitCode).toBe(0);
    expect(has("accountant.yaml")).toBe(false);
    expect(has("_archived")).toBe(false);
    expect(has("PROJECT.md")).toBe(false);
    expect(read("PROJET.md")).toBe(FR_PROJET);
  });

  it("an existing accountant.yaml is skipped with a note and never overwritten", () => {
    put("accountant.yaml", EXAMPLE);
    const r = migrate({ apply: true, force: true });
    expect(text(r)).toContain("accountant.yaml already exists");
    expect(read("accountant.yaml")).toBe(EXAMPLE);
    expect(read("PROJECT.md")).not.toContain("accountant:config-banner");
    expect(has("_archived/PROJECT-pre-config.md")).toBe(false);
  });

  it("an existing accountant.yaml gets --output-language set (comments kept)", () => {
    put("accountant.yaml", EXAMPLE.replace("  output_language: en\n", ""));
    migrate({ apply: true, force: true, outputLanguage: "fr" });
    expect(read("accountant.yaml")).toContain("output_language: fr");
    expect(read("accountant.yaml")).toContain("# Example accountant.yaml");
  });

  it("a PROJECT.md with nothing recognizable still yields a (mostly empty) draft and a banner, never invented data", () => {
    rmSync(join(ws, "PROJET.md"));
    put("PROJECT.md", "# PROJECT — Mystery\n\nJust prose.\n");
    migrate({ apply: true, force: true });
    const c = cmdCheck({ workspace: ws, env: NO_ENV, json: true });
    expect(JSON.parse(c.out[0]!).exitCode).toBe(1);
    expect(read("accountant.yaml")).not.toContain("siren:");
    expect(read("PROJECT.md")).toContain("Just prose.");
  });
});

describe("verify integration (bundled manifest and schema)", () => {
  let out: string[];
  beforeEach(() => {
    put("receipts/.keep", "");
    vi.restoreAllMocks();
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });
  const run = () => verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });

  it("WARNs (not FAIL) when accountant.yaml is missing in a fresh workspace", () => {
    expect(run()).toBe(0);
    expect(out.join("\n")).toMatch(/\[WARN\].*workspace_config.*accountant config init/);
  });

  it("validates a good config with the same schema", () => {
    put("accountant.yaml", EXAMPLE);
    expect(run()).toBe(0);
    expect(out.join("\n")).toMatch(/\[OK\].*workspace_config/);
  });

  it("fails on schema errors and on semantic errors (Luhn)", () => {
    put("accountant.yaml", EXAMPLE.replace("legal_form: SARL", "legal_form: GmbH"));
    expect(run()).toBeGreaterThan(0);
    expect(out.join("\n")).toContain("/company/legal_form");
    out.length = 0;
    put("accountant.yaml", EXAMPLE.replace('"732829320"', '"732829321"'));
    expect(run()).toBeGreaterThan(0);
    expect(out.join("\n")).toContain("Luhn");
  });
});
