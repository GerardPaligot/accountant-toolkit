import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrate } from "../src/migrate.js";
import { cmdAdd, cmdCheck, cmdGet, cmdInit, cmdSet, cmdShow, cmdUnset } from "../src/commands/config.js";
import { findSecrets } from "../src/config/secrets.js";
import { parseProjectMd } from "../src/config/from-project-md.js";
import { withDefaults } from "../src/config/model.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const EXAMPLE = readFileSync(join(pkgRoot, "examples", "accountant.example.yaml"), "utf8");
const NO_ENV = {} as NodeJS.ProcessEnv;

let root: string;
let ws: string;
const put = (rel: string, content: string) => {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const common = () => ({ workspace: ws, env: NO_ENV });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-review-")));
  ws = join(root, "ws");
  mkdirSync(ws);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("country-neutral schema", () => {
  const base = { legalName: "Beispiel GmbH", legalForm: "GmbH", yearEnd: "12-31", role: "owner_manager", expertise: "informed" };

  it("a minimal DE config passes init + check (no siren, free-text regimes optional)", () => {
    const r = cmdInit({ ...common(), ...base, country: "DE" });
    expect(r.exitCode).toBe(0);
    expect(r.out.join("\n")).toContain("config is complete");
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "fiscal.currency" }).out).toEqual(["EUR"]);
  });

  it("a minimal US config passes init + check; currency derives to USD; registration_id and free regimes accepted", () => {
    const r = cmdInit({ ...common(), ...base, legalName: "Example Inc", legalForm: "LLC", country: "US", registrationId: "12-3456789", taxRegime: "c_corp", vatRegime: "sales_tax" });
    expect(r.exitCode).toBe(0);
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "fiscal.currency" }).out).toEqual(["USD"]);
    expect(cmdGet({ ...common(), brief: true }).out[0]).toContain("company: Example Inc (LLC, registration 12-3456789)");
    expect(cmdGet({ ...common(), brief: true }).out[0]).not.toContain("SIREN");
  });

  it("an FR config without siren fails check and init reports it missing", () => {
    const r = cmdInit({ ...common(), ...base, legalForm: "SARL", country: "FR", taxRegime: "micro", vatRegime: "franchise" });
    expect(r.out.join("\n")).toContain("company.siren");
    const c = cmdCheck(common());
    expect(c.exitCode).toBe(1);
    expect(c.out.join("\n")).toContain('missing required field "siren"');
  });

  it("an FR config still requires tax and VAT regimes", () => {
    cmdInit({ ...common(), ...base, legalForm: "SARL", country: "FR", siren: "732829320" });
    const c = cmdCheck(common()).out.join("\n");
    expect(c).toContain('"tax_regime"');
    expect(c).toContain('"vat_regime"');
  });

  it("FR-only identifiers are rejected for other countries", () => {
    const r = cmdInit({ ...common(), ...base, country: "DE", siren: "732829320" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("/company/siren");
  });

  it("currency is left unset for countries with no obvious currency, never wrong", () => {
    expect(withDefaults({ country: "BR", fiscal: {} }).fiscal.currency).toBeUndefined();
    expect(withDefaults({ country: "GB", fiscal: {} }).fiscal.currency).toBe("GBP");
    expect(withDefaults({ country: "DE", fiscal: { currency: "CHF" } }).fiscal.currency).toBe("CHF");
  });

  it("brief shows SIREN for FR only", () => {
    put("accountant.yaml", EXAMPLE);
    expect(cmdGet({ ...common(), brief: true }).out[0]).toContain("SIREN 732829320");
  });
});

describe("secrets guard", () => {
  const flagged = (v: string) => findSecrets({ x: v }).length > 0;

  it.each([
    ["Anthropic-style key", "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
    ["underscore key", "sk_live_51HabcdefGHIJKLmnop"],
    ["Google key", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
    ["GitLab token", "glpat-abcdefghij0123456789"],
    ["GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["Basic auth", "Basic dXNlcjpwYXNzd29yZA=="],
    ["URL credentials", "https://admin:hunter2@example.com/path"],
    ["lowercase IBAN", "fr76 3000 6000 0112 3456 7890 189"],
    ["hyphenated IBAN", "FR76-3000-6000-0112-3456-7890-189"],
    ["compact IBAN", "DE89370400440532013000"],
    ["card with spaces", "4111 1111 1111 1111"],
    ["card with hyphens", "4111-1111-1111-1111"],
    ["Amex card", "378282246310005"],
  ])("flags %s", (_n, v) => expect(flagged(v)).toBe(true));

  it.each([
    ["SIREN", "732829320"],
    ["SIREN with spaces", "732 829 320"],
    ["Luhn-valid SIRET", "73282932000074"],
    ["SIRET with spaces", "732 829 320 00074"],
    ["FR VAT number", "FR40732829320"],
    ["DE VAT number", "DE123456789"],
    ["long merchant name", "The Very Long Merchant Name For Cloud Hosting And Related Services Ltd"],
    ["hyphenated name", "Sk-Interactive Consulting Services"],
    ["Basic as a word", "Basic Subscription Plan"],
    ["plain URL", "https://example.com/path?q=1"],
    ["date", "2026-01-15"],
    ["Luhn-invalid 16 digits", "4111 1111 1111 1112"],
  ])("does not flag %s", (_n, v) => expect(flagged(v)).toBe(false));

  it("messages use correct articles", () => {
    expect(findSecrets({ a: "DE89370400440532013000" })[0]!.reason).toBe("value looks like an IBAN-like number");
    expect(findSecrets({ a: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" })[0]!.reason).toBe("value looks like an access token");
    expect(findSecrets({ a: "4111 1111 1111 1111" })[0]!.reason).toBe("value looks like a payment card number");
  });
});

describe("migrate never imports secrets from PROJECT.md", () => {
  const IBAN = "FR76 3000 6000 0112 3456 7890 189";
  const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const PROJECT = `# PROJECT — Foo SARL

## Profile

| Field | Value |
|---|---|
| Company name | Foo SARL |
| SIREN | 732 829 320 |

## Settled decisions

- Client meals are deductible with the guest list.
- Refunds go to account ${IBAN}.
- Deploy with token ${TOKEN} from CI.
`;
  const migrate = (extra: Record<string, unknown> = {}) =>
    runMigrate({ workspace: ws, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    put("PROJECT.md", PROJECT);
  });

  it("dry-run warns about the skipped decisions and never echoes the values", () => {
    const out = migrate().lines.join("\n");
    expect(out).toContain("2 decisions skipped");
    expect(out).toContain("IBAN-like number");
    expect(out).toContain("access token");
    expect(out).not.toContain(IBAN);
    expect(out).not.toContain(TOKEN);
  });

  it("--apply writes accountant.yaml with only the clean decision", () => {
    migrate({ apply: true, force: true });
    const yaml = read("accountant.yaml");
    const decisions = read("decisions.yaml");
    expect(decisions).toContain("Client meals are deductible");
    expect(yaml).not.toContain("Client meals"); // accountant.yaml stays a profile
    for (const text of [yaml, decisions]) {
      expect(text).not.toContain("FR76");
      expect(text).not.toContain("ghp_");
    }
    expect(cmdGet({ ...common(), key: "decisions", json: true }).out[0]).toContain("D-001");
  });

  it("parseProjectMd drops secret-looking merchants and decisions and reports counts", () => {
    const r = parseProjectMd(`## Known merchants\n\n- Good Shop\n- ${IBAN}\n\n## Settled decisions\n\n- ${TOKEN}\n`, "2026-01-01");
    expect(r.config.known_merchants).toEqual([{ id: "good-shop", name: "Good Shop" }]);
    expect(r.config.decisions).toBeUndefined();
    expect(r.found).not.toContain("decisions");
    expect(r.notes.join("\n")).toMatch(/1 known merchant skipped.*IBAN/);
    expect(r.notes.join("\n")).toMatch(/1 decision skipped.*access token/);
    expect(JSON.stringify(r)).not.toContain("FR76");
  });
});

describe("vatRegime parsing", () => {
  it("quarterly wins over annual when both words appear", () => {
    const r = parseProjectMd("| Field | Value |\n|---|---|\n| VAT regime | CA3 trimestriel, déclaration annuelle |\n", "2026-01-01");
    expect(r.config.fiscal.vat_regime).toBe("ca3_quarterly");
    const a = parseProjectMd("| Field | Value |\n|---|---|\n| VAT regime | CA12 annual |\n", "2026-01-01");
    expect(a.config.fiscal.vat_regime).toBe("ca12_annual");
  });
});

describe("init --force backup and nested workspaces", () => {
  const flags = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };

  it("--force keeps the old file as accountant.yaml.bak, then a timestamped backup, and prints the path", () => {
    cmdInit({ ...common(), ...flags });
    const r1 = cmdInit({ ...common(), ...flags, legalName: "SECOND SARL", force: true });
    expect(r1.exitCode).toBe(0);
    expect(r1.out.join("\n")).toContain(join(ws, "accountant.yaml.bak"));
    expect(read("accountant.yaml.bak")).toContain("ACME SARL");
    const r2 = cmdInit({ ...common(), ...flags, legalName: "THIRD SARL", force: true });
    expect(read("accountant.yaml.bak")).toContain("ACME SARL"); // the first backup is not clobbered
    const baks = readdirSync(ws).filter((f) => f.startsWith("accountant.yaml.bak-"));
    expect(baks).toHaveLength(1);
    expect(r2.out.join("\n")).toContain(baks[0]!);
    expect(readFileSync(join(ws, baks[0]!), "utf8")).toContain("SECOND SARL");
  });

  it("refuses to init in a subfolder of an existing workspace unless --workspace or --force", () => {
    put("accountant.yaml", EXAMPLE);
    const sub = join(ws, "receipts");
    mkdirSync(sub);
    const r = cmdInit({ cwd: sub, env: NO_ENV, ...flags });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain(ws);
    expect(r.err.join("\n")).toContain("hint:");
    expect(existsSync(join(sub, "accountant.yaml"))).toBe(false);
    expect(cmdInit({ cwd: sub, env: NO_ENV, workspace: sub, ...flags }).exitCode).toBe(0);
    const sub2 = join(ws, "other");
    mkdirSync(sub2);
    expect(cmdInit({ cwd: sub2, env: NO_ENV, force: true, ...flags }).exitCode).toBe(0);
  });
});

describe("unset, draft header, edit validation", () => {
  beforeEach(() => {
    put("accountant.yaml", "# keep this header\n" + EXAMPLE.replace("  employees: false", "  employees: false   # no payroll"));
    put("open-questions.yaml", readFileSync(join(pkgRoot, "examples", "open-questions.example.yaml"), "utf8"));
  });
  const text = () => read("accountant.yaml");

  it("unset removes a key and preserves comments", () => {
    const r = cmdUnset({ ...common(), key: "company.employees" });
    expect(r.exitCode).toBe(0);
    expect(text()).toContain("# keep this header");
    expect(text()).not.toContain("employees");
    expect(cmdCheck(common()).exitCode).toBe(0);
  });

  it("unset removes an array item, in bracket and dot form", () => {
    expect(cmdAdd({ ...common(), key: "known_merchants", value: "{id: second-shop, name: Second Shop}" }).exitCode).toBe(0);
    expect(cmdUnset({ ...common(), key: "known_merchants[0]" }).exitCode).toBe(0);
    expect(JSON.parse(cmdGet({ ...common(), key: "known_merchants", json: true }).out[0]!)).toEqual([{ id: "second-shop", name: "Second Shop" }]);
    expect(cmdUnset({ ...common(), key: "open_questions.0" }).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "open_questions", json: true }).out).toEqual(["[]"]);
  });

  it("unset refuses to remove a required field and leaves the file untouched", () => {
    const before = text();
    for (const k of ["company.siren", "company", "fiscal.year_end", "country"]) {
      const r = cmdUnset({ ...common(), key: k });
      expect(r.exitCode).toBe(1);
      expect(r.err.join("\n")).toContain("missing required field");
    }
    expect(text()).toBe(before);
  });

  it("unset on an unknown key fails cleanly", () => {
    const r = cmdUnset({ ...common(), key: "company.nope" });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toContain("key not found");
  });

  it("the DRAFT header disappears once a set/add/unset makes the config valid", () => {
    cmdInit({ ...common(), legalName: "ACME SARL", legalForm: "SARL", yearEnd: "12-31", taxRegime: "micro", vatRegime: "franchise", role: "other", expertise: "expert", force: true });
    expect(text()).toContain("DRAFT: required fields still missing: company.siren");
    expect(cmdSet({ ...common(), key: "preferences.output_language", value: "fr" }).exitCode).toBe(0);
    expect(text()).toContain("DRAFT"); // still incomplete
    expect(cmdSet({ ...common(), key: "company.siren", value: "732829320" }).exitCode).toBe(0);
    expect(text()).not.toContain("DRAFT");
    expect(text()).not.toContain("fill missing fields");
    expect(text()).toContain("accountant.yaml - managed with");
    expect(cmdCheck(common()).exitCode).toBe(0);
  });

  it("an edit unrelated to the missing fields is allowed on a draft and keeps the header", () => {
    cmdInit({ ...common(), legalName: "ACME SARL", force: true });
    expect(cmdSet({ ...common(), key: "preferences.output_language", value: "fr" }).exitCode).toBe(0);
    expect(text()).toContain("DRAFT");
  });

  it("show renders the markdown summary", () => {
    expect(cmdShow(common()).out[0]).toContain("# ACME SARL - configuration");
  });
});

describe("workspace resolution and symlinks", () => {
  it("walk-up keeps the symlinked path (no realpath), matching the Python resolver", async () => {
    const { symlinkSync } = await import("node:fs");
    const { resolveWorkspace } = await import("../src/workspace.js");
    put("accountant.yaml", EXAMPLE);
    const link = join(root, "link");
    symlinkSync(ws, link, "dir");
    expect(resolveWorkspace({ cwd: link, env: NO_ENV })?.workspace).toBe(link);
    expect(resolveWorkspace({ env: { ACCOUNTANT_WORKSPACE: link } as NodeJS.ProcessEnv, cwd: root })?.workspace).toBe(link);
  });
});
