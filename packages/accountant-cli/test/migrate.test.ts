import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrate, detectLegacyLayout } from "../src/migrate.js";

let ws: string;

function put(rel: string, content: string) {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
}
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const has = (rel: string) => existsSync(join(ws, ...rel.split("/")));
const text = (r: { lines: string[] }) => r.lines.join("\n");

/** Nothing left to plan but the conflict of a v1 receipt record too skeletal to convert to v2 (step 2026-receipts-2). */
function expectSettled(workspace: string) {
  const p = JSON.parse(runMigrate({ workspace, json: true }).lines[0]!);
  expect({ renames: p.renames, archives: p.archives, edits: p.edits, appends: p.appends }).toEqual({ renames: [], archives: [], edits: [], appends: [] });
  for (const c of p.conflicts) expect(c.message).toContain("receipt v1 record cannot be converted");
}

const TAX_NOTICE = `# tax notice (legacy personal data, archived untouched)
document_type: income-tax-notice
tax_household:
  marital_status: "M"   # married, French code
file:
  normalized_name: 2024_avis-ir.yaml
`;

const HOUSEHOLD_SECTION = `## 3. Foyer fiscal — membres et employeurs

### Clés canoniques des membres du foyer

| Personne | Clé |
|---|---|
| Jean Dupont | jean |

### Employeurs connus

- Employer A
`;

const RECEIPT = `# receipt record
nature:
  category: restauration   # keep this comment
  short_description: "Lunch with a client"
amounts:
  payment_method: CB
business_context:
  reason: "À documenter"
alerts:
  - code: RECEIPT_PARTIAL
    severity: warning
    message: "DOUBLON CONFIRMÉ avec 2026-01/other.yaml, free text stays"
  # personal-tax alert, removed by the migration
  - code: TAXPAYER_POSITION   # inline comment
    severity: critical
    message: "Position du contribuable"
  - code: FIXED_ASSET_THRESHOLD
    severity: info
    message: "kept"
summary: >
  See PROJET.md for context; the rest stays French: très bien.
`;

function buildFixture() {
  put("PROJET.md", "# PROJET — ACME EURL\n\n> Document méta du workspace. Lu en premier par toute nouvelle conversation Claude.\n\n## 1. Vue d'ensemble\n\nSee PROJET.md#item-3.\n\n" + HOUSEHOLD_SECTION + "\n## 4. Structure du workspace\n\nreceipts/\n");
  put("accountant/_index.yaml", "topics:\n  - id: convention-locaux\n    path: accountant/convention-locaux/_sujet.yaml\n    project_todo: PROJET.md#item-3\n");
  put("accountant/convention-locaux/_sujet.yaml", "# topic\ntopic:\n  id: convention-locaux\nfiles:\n  emails_sent:\n    - mail-2026-01-02-envoi.md\n  attachments:\n    - annexe-regularisation.xlsx\n  working_attachments: annexes/\nlinks:\n  project_todo: PROJET.md#item-3\n");
  put("accountant/convention-locaux/mail-2026-01-02-envoi.md", "Hello\n");
  put("accountant/convention-locaux/annexe-regularisation.xlsx", "bin");
  put("accountant/convention-locaux/annexes/draft.png", "bin");
  put("income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.yaml", "file:\n  normalized_name: 2025-11_employer-a_solde.yaml\n");
  put("income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.pdf", "pdf");
  put("income-tax/tax-notices/2024_avis-ir.yaml", TAX_NOTICE);
  put("income-tax/tax-notices/2024_avis-ir.pdf", "pdf");
  put("receipts/2026-01/lunch.yaml", RECEIPT);
  put("receipts/_index.yaml", "by_category:\n  restauration:\n    entries: 1\n  telecom:\n    entries: 2\nby_month:\n  2026-01:\n    categories:\n      restauration: 1\n");
  put("receipts/_revolut_uploaded.md", "# Suivi attachements Revolut Business — session 2026-01-05\n\n- [2026-01-05] Shop 12.00 — lunch.yaml — x\n\n## Total session\n\n1\n");
  put("inbox/bulletin_solde.pdf", "keep me");
  put("inbox/_unknown/avis_d_impot.yaml", "nature:\n  category: restauration\n");
}

function git(...args: string[]) {
  return execFileSync("git", ["-C", ws, ...args], { stdio: "pipe" }).toString();
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "accountant-migrate-"));
  buildFixture();
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

describe("migrate dry-run", () => {
  it("prints the plan and changes nothing", () => {
    const r = runMigrate({ workspace: ws });
    const out = text(r);
    expect(r.exitCode).toBe(0);
    expect(out).toContain("DRY RUN");
    expect(out).toContain("PROJET.md -> PROJECT.md");
    expect(out).toContain("accountant/convention-locaux/_sujet.yaml -> accountant/convention-locaux/_topic.yaml");
    // legacy personal data is archived directly, never renamed first
    expect(out).toContain("income-tax/ -> _archived/income-tax/");
    expect(out).not.toContain("final-settlement");
    expect(out).not.toContain("marital_status");
    expect(out).toContain("project-personal-archived");
    expect(out).toContain("alert-archived: TAXPAYER_POSITION");
    expect(out).toContain("category: restauration -> restaurant");
    expect(out).toContain("Dry run only");
    // nothing touched
    expect(has("PROJET.md")).toBe(true);
    expect(has("PROJECT.md")).toBe(false);
    expect(read("receipts/2026-01/lunch.yaml")).toBe(RECEIPT);
    expect(has(".accountant")).toBe(false);
    expect(has("_archived")).toBe(false);
    expect(has("income-tax/tax-notices/2024_avis-ir.yaml")).toBe(true);
  });

  it("--check exits 1 while changes are pending", () => {
    expect(runMigrate({ workspace: ws, check: true }).exitCode).toBe(1);
  });

  it("errors with a hint on a non-workspace directory", () => {
    const other = mkdtempSync(join(tmpdir(), "not-a-ws-"));
    try {
      const r = runMigrate({ workspace: other });
      expect(r.exitCode).toBe(2);
      expect(text(r)).toContain("--workspace");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("detectLegacyLayout lists legacy names (used by verify)", () => {
    const found = detectLegacyLayout(ws);
    expect(found).toContain("PROJET.md");
    expect(found).toContain("accountant/convention-locaux/_sujet.yaml");
  });
});

describe("migrate --apply", () => {
  it("refuses outside a git repository without --force", () => {
    const r = runMigrate({ workspace: ws, apply: true });
    expect(r.exitCode).toBe(2);
    expect(text(r)).toContain("not a git repository");
    expect(has("PROJET.md")).toBe(true);
  });

  it("applies renames, value maps, tokens, preserving comments and untouched text", () => {
    const r = runMigrate({ workspace: ws, apply: true, force: true, rewriteProjectHeadings: true, outputLanguage: "fr", toolVersion: "9.9.9" });
    expect(r.exitCode).toBe(0);

    // renames
    expect(has("PROJECT.md")).toBe(true);
    expect(has("PROJET.md")).toBe(false);
    expect(has("accountant/convention-locaux/_topic.yaml")).toBe(true);
    expect(has("accountant/convention-locaux/mail-2026-01-02-sent.md")).toBe(true);
    expect(has("accountant/convention-locaux/attachment-regularisation.xlsx")).toBe(true);
    expect(has("accountant/convention-locaux/attachments/draft.png")).toBe(true);

    // legacy personal data archived byte-for-byte (not translated, not renamed)
    expect(has("income-tax")).toBe(false);
    expect(read("_archived/income-tax/tax-notices/2024_avis-ir.yaml")).toBe(TAX_NOTICE);
    expect(has("_archived/income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.pdf")).toBe(true);
    expect(has("_archived/income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.yaml")).toBe(true);

    const receipt = read("receipts/2026-01/lunch.yaml");
    expect(receipt).toContain("category: restaurant   # keep this comment");
    expect(receipt).toContain("payment_method: card");
    expect(receipt).toContain('reason: "To be documented"');
    expect(receipt).toContain("DUPLICATE CONFIRMED avec 2026-01/other.yaml, free text stays");
    expect(receipt).toContain("See PROJECT.md for context; the rest stays French: très bien.");
    expect(receipt).toContain("short_description: \"Lunch with a client\"");
    // personal-tax alert removed, neighbours and comments kept
    expect(receipt).not.toContain("TAXPAYER_POSITION");
    expect(receipt).not.toContain("Position du contribuable");
    expect(receipt).toContain("# personal-tax alert, removed by the migration");
    expect(receipt).toContain("code: FIXED_ASSET_THRESHOLD");
    expect(read("_archived/removed-alerts.yaml")).toContain("record: receipts/2026-01/lunch.yaml");
    expect(read("_archived/removed-alerts.yaml")).toContain("code: TAXPAYER_POSITION");
    expect(read("_archived/removed-alerts.yaml")).toContain("Position du contribuable");

    // household section moved out of PROJECT.md
    expect(read("_archived/PROJECT-personal.md")).toContain("## 3. Foyer fiscal — membres et employeurs");
    expect(read("_archived/PROJECT-personal.md")).toContain("| Jean Dupont | jean |");
    expect(read("PROJECT.md")).not.toContain("Foyer fiscal");
    expect(read("PROJECT.md")).not.toContain("Jean Dupont");
    expect(read("PROJECT.md")).toContain("## 3. Workspace structure");

    // index paths/keys
    const idx = read("receipts/_index.yaml");
    expect(idx).toContain("  restaurant:\n    entries: 1");
    expect(idx).toContain("  telecom:");
    expect(idx).toContain("      restaurant: 1");
    const topicIdx = read("accountant/_index.yaml");
    expect(topicIdx).toContain("accountant/convention-locaux/_topic.yaml");
    expect(topicIdx).toContain("project_todo: PROJECT.md#item-3");
    const topic = read("accountant/convention-locaux/_topic.yaml");
    expect(topic).toContain("- mail-2026-01-02-sent.md");
    expect(topic).toContain("- attachment-regularisation.xlsx");
    expect(topic).toContain("working_attachments: attachments/");

    // markdown
    const rev = read("receipts/_revolut_uploaded.md");
    expect(rev).toContain("# Revolut Business attachment tracking — session 2026-01-05");
    expect(rev).toContain("## Session total");
    const proj = read("PROJECT.md");
    expect(proj).toContain("# PROJECT — ACME EURL");
    expect(proj).toContain("## 1. Overview");
    expect(proj).toContain("## 3. Workspace structure");
    expect(proj).not.toContain("## 4. Workspace structure");
    expect(proj).toContain("See PROJECT.md#item-3.");
    // facts moved to accountant.yaml: language goes there, PROJECT.md only gets the banner
    expect(proj).not.toContain("Output language");
    expect(proj).toContain("accountant:config-banner");
    expect(read("accountant.yaml")).toContain("output_language: fr");

    // inbox untouched
    expect(read("inbox/bulletin_solde.pdf")).toBe("keep me");
    expect(read("inbox/_unknown/avis_d_impot.yaml")).toContain("restauration");

    // journal, backups, marker
    const journal = JSON.parse(read(".accountant/migrate-journal.json"));
    expect(journal.status).toBe("complete");
    expect(journal.renames.length).toBeGreaterThan(5);
    expect(journal.renames.some((r: { to: string }) => r.to === "_archived/income-tax")).toBe(true);
    expect(journal.appends.map((a: { path: string }) => a.path).sort()).toEqual(["_archived/PROJECT-personal.md", "_archived/PROJECT-pre-config.md", "_archived/removed-alerts.yaml", "accountant.yaml"]);
    expect(readdirSync(join(ws, ".accountant")).some((f) => f.startsWith("backup-"))).toBe(true);
    expect(read(".accountant/workspace-layout.yaml")).toContain("layout: english-1");
    expect(read(".accountant/workspace-layout.yaml")).toContain("tool_version: '9.9.9'");
    expect(has(".accountant/migrate.lock")).toBe(false);
  });

  it("without --rewrite-project-headings only lists them; no Preferences inserted by default", () => {
    const r = runMigrate({ workspace: ws, apply: true, force: true });
    expect(text(r)).toContain("legacy heading line(s) found");
    const proj = read("PROJECT.md");
    expect(proj).toContain("## 1. Vue d'ensemble");
    expect(proj).not.toContain("Preferences");
  });

  it("is idempotent: a second run is a no-op", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    const snapshot = read("receipts/2026-01/lunch.yaml");
    // The fixture's receipt is a bare v1 stub (no date, no currency): the receipts step reports it as a
    // conflict on every run, and nothing else is left to do.
    expectSettled(ws);
    const again = runMigrate({ workspace: ws, apply: true });
    expect(text(again)).toContain("No applicable change");
    expect(read("receipts/2026-01/lunch.yaml")).toBe(snapshot);
    expectSettled(ws);
  });

  it("reports conflicts when both old and new exist, and does not overwrite", () => {
    put("PROJECT.md", "# PROJECT — already here\n");
    const r = runMigrate({ workspace: ws, apply: true, force: true });
    expect(r.exitCode).toBe(1);
    expect(text(r)).toContain("Conflicts");
    expect(read("PROJECT.md")).toBe("# PROJECT — already here\n");
    expect(has("PROJET.md")).toBe(true);
    expect(has(".accountant/workspace-layout.yaml")).toBe(false);
  });

  it("keeps unmapped user-defined values and reports them", () => {
    put("receipts/2026-02/x.yaml", "nature:\n  category: cadeaux-clients\n");
    const r = runMigrate({ workspace: ws });
    const out = text(r);
    expect(out).toContain("Unmapped values");
    expect(out).toContain('"cadeaux-clients"');
  });

  it("skips unparsable YAML and reports it", () => {
    put("receipts/2026-03/bad.yaml", "a: [unclosed\n");
    const r = runMigrate({ workspace: ws });
    expect(text(r)).toContain("receipts/2026-03/bad.yaml: unparsable YAML");
  });

  it("falls back to a re-render for block scalars in edited positions", () => {
    put("receipts/2026-04/block.yaml", "alerts:\n  - code: X\n    message: |\n      DOUBLON confirmed\n      second line\n");
    runMigrate({ workspace: ws, apply: true, force: true });
    expect(read("receipts/2026-04/block.yaml")).toContain("DUPLICATE confirmed");
    expect(read("receipts/2026-04/block.yaml")).toContain("second line");
  });
});

describe("migrate in a git workspace", () => {
  function initRepo() {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
  }

  it("refuses --apply on a dirty tree unless --force", () => {
    initRepo();
    put("receipts/2026-01/dirty.yaml", "a: 1\n");
    const r = runMigrate({ workspace: ws, apply: true });
    expect(r.exitCode).toBe(2);
    expect(text(r)).toContain("uncommitted changes");
    expect(has("PROJET.md")).toBe(true);
    const forced = runMigrate({ workspace: ws, apply: true, force: true });
    expect(forced.exitCode).toBe(0);
    expect(has("PROJECT.md")).toBe(true);
  });

  it("applies on a clean tree and uses git mv (history kept)", () => {
    initRepo();
    const r = runMigrate({ workspace: ws, apply: true });
    expect(r.exitCode).toBe(0);
    const status = git("status", "--porcelain");
    expect(status).toMatch(/R[M ] +PROJET\.md -> PROJECT\.md/);
  });
});

describe("migrate --rollback", () => {
  it("restores renames and edited content", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    const dry = runMigrate({ workspace: ws, rollback: true });
    expect(text(dry)).toContain("[DRY RUN]");
    expect(has("PROJECT.md")).toBe(true);
    const r = runMigrate({ workspace: ws, rollback: true, apply: true });
    expect(r.exitCode).toBe(0);
    expect(has("PROJET.md")).toBe(true);
    expect(has("PROJECT.md")).toBe(false);
    expect(read("PROJET.md")).toContain("Foyer fiscal");
    expect(read("receipts/2026-01/lunch.yaml")).toBe(RECEIPT);
    expect(read("income-tax/tax-notices/2024_avis-ir.yaml")).toBe(TAX_NOTICE);
    expect(has("income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.pdf")).toBe(true);
    expect(has("_archived")).toBe(false); // created by the migration, removed when empty
    expect(has(".accountant/workspace-layout.yaml")).toBe(false);
  });

  it("restores a pre-existing archive file instead of deleting it", () => {
    put("_archived/removed-alerts.yaml", "# mine\n- record: old\n");
    runMigrate({ workspace: ws, apply: true, force: true });
    expect(read("_archived/removed-alerts.yaml")).toContain("- record: old");
    expect(read("_archived/removed-alerts.yaml")).toContain("code: TAXPAYER_POSITION");
    runMigrate({ workspace: ws, rollback: true, apply: true });
    expect(read("_archived/removed-alerts.yaml")).toBe("# mine\n- record: old\n");
    expect(has("_archived/income-tax")).toBe(false);
  });
});

describe("migrate --rollback modified-file protection", () => {
  it("dry-run lists no modified file after an unmodified migration; journal carries hashes", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    const j = JSON.parse(read(".accountant/migrate-journal.json"));
    expect(j.edits.every((e: { sha256?: string }) => /^[0-9a-f]{64}$/.test(e.sha256 ?? ""))).toBe(true);
    expect(j.appends.every((a: { sha256?: string }) => /^[0-9a-f]{64}$/.test(a.sha256 ?? ""))).toBe(true);
    const dry = runMigrate({ workspace: ws, rollback: true });
    expect(text(dry)).not.toContain("modified since migration");
    expect(text(dry)).not.toContain("cannot verify");
  });

  it("a file modified after the migration blocks its restore without --force, others proceed", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    put("PROJECT.md", read("PROJECT.md") + "\nMy later edit.\n");
    const dry = runMigrate({ workspace: ws, rollback: true });
    expect(text(dry)).toContain("modified since migration: PROJECT.md");
    const r = runMigrate({ workspace: ws, rollback: true, apply: true });
    expect(r.exitCode).toBe(1);
    expect(text(r)).toContain("Partially rolled back");
    // renames and other files went back; the modified file keeps the user's edit
    expect(has("PROJET.md")).toBe(true);
    expect(has("PROJECT.md")).toBe(false);
    expect(read("PROJET.md")).toContain("My later edit.");
    expect(read("PROJET.md")).not.toContain("Foyer fiscal");
    expect(read("receipts/2026-01/lunch.yaml")).toBe(RECEIPT);
    expect(JSON.parse(read(".accountant/migrate-journal.json")).status).toBe("partially-rolled-back");
    // a retry still sees the file as modified (not as a restored one)
    expect(text(runMigrate({ workspace: ws, rollback: true }))).toContain("modified since migration: PROJET.md");
  });

  it("--force restores a modified file", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    put("PROJECT.md", read("PROJECT.md") + "\nMy later edit.\n");
    const r = runMigrate({ workspace: ws, rollback: true, apply: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(text(r)).toContain("FORCED");
    expect(read("PROJET.md")).toContain("Foyer fiscal");
    expect(read("PROJET.md")).not.toContain("My later edit.");
    expect(JSON.parse(read(".accountant/migrate-journal.json")).status).toBe("rolled-back");
  });

  it("a journal without hashes is unverifiable: blocked without --force, restored with it", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    const jp = ".accountant/migrate-journal.json";
    const j = JSON.parse(read(jp));
    for (const e of [...j.edits, ...j.appends]) {
      delete e.sha256; // a journal written before hashes (neither the recorded nor the planned one)
      delete e.planned;
    }
    put(jp, JSON.stringify(j));
    const dry = runMigrate({ workspace: ws, rollback: true });
    expect(text(dry)).toContain("cannot verify (journal has no hash): PROJECT.md");
    const r = runMigrate({ workspace: ws, rollback: true, apply: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(read("PROJET.md")).toContain("Foyer fiscal");
  });
});

describe("income-tax symlink", () => {
  it("is not moved or followed; a plan note explains", () => {
    const real = mkdtempSync(join(tmpdir(), "accountant-real-it-"));
    try {
      writeFileSync(join(real, "keep.txt"), "x");
      rmSync(join(ws, "income-tax"), { recursive: true });
      symlinkSync(real, join(ws, "income-tax"));
      const r = runMigrate({ workspace: ws, apply: true, force: true });
      expect(text(r)).toContain("income-tax is a symlink; not archived — move it manually");
      expect(text(r)).not.toContain("income-tax/ -> _archived");
      expect(has("_archived/income-tax")).toBe(false);
      expect(readFileSync(join(real, "keep.txt"), "utf8")).toBe("x");
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe("PROJECT.md heading renumbering", () => {
  it("renumbers old-numbered English headings idempotently with --rewrite-project-headings", () => {
    rmSync(join(ws, "PROJET.md"));
    const doc = "# PROJECT — X\n\n## 1. Overview\n\n## 2. Company profile (constants)\n\n## 4. Workspace structure\n\n## 5. Premises use agreement\n\n## 6. Settled decisions\n\n## 7. Open questions\n\n## Preferences\n\nOutput language: en\n";
    put("PROJECT.md", doc);
    const pending = runMigrate({ workspace: ws });
    expect(text(pending)).toContain("legacy heading line(s) found");
    runMigrate({ workspace: ws, apply: true, force: true, rewriteProjectHeadings: true });
    const proj = read("PROJECT.md");
    for (const h of ["## 3. Workspace structure", "## 4. Premises use agreement", "## 5. Settled decisions", "## 6. Open questions", "## Preferences"]) expect(proj).toContain(h);
    expect(proj).not.toMatch(/## 7\./);
    const again = runMigrate({ workspace: ws, rewriteProjectHeadings: true });
    expect(text(again)).not.toContain("project-heading");
  });

  it("French headings map straight to the template numbering", () => {
    put("PROJET.md", "# PROJET — X\n\n## 4. Structure du workspace\n\n## 5. Convention de mise à disposition du local\n\n## 6. Décisions arrêtées\n\n## 7. Questions ouvertes\n");
    runMigrate({ workspace: ws, apply: true, force: true, rewriteProjectHeadings: true });
    const proj = read("PROJECT.md");
    expect(proj).toContain("## 3. Workspace structure\n");
    expect(proj).toContain("## 4. Premises use agreement\n");
    expect(proj).toContain("## 5. Settled decisions\n");
    expect(proj).toContain("## 6. Open questions");
  });
});

describe("bundled copies", () => {
  it("replaces an unmodified legacy schema copy and only reports customized ones", () => {
    const bundled = mkdtempSync(join(tmpdir(), "bundled-"));
    try {
      writeFileSync(join(bundled, "receipt.schema.yaml"), "title: new\n");
      writeFileSync(join(bundled, "receipts-index.schema.yaml"), "title: new index\n");
      // customized copy containing a legacy token
      put("schemas/receipts-index.schema.yaml", "title: mine\n# see PROJET.md\n");
      // a copy identical to the bundled one: untouched
      put("schemas/receipt.schema.yaml", "title: new\n");
      // schema of a removed feature: reported as obsolete
      put("schemas/payslip.schema.yaml", "title: old\n");
      const r = runMigrate({ workspace: ws, bundledSchemasDir: bundled });
      const out = text(r);
      expect(out).toContain("schemas/receipts-index.schema.yaml: customized copy not overwritten");
      expect(out).toContain("schemas/payslip.schema.yaml: schema of a removed personal feature");
      expect(out).not.toContain("refresh-bundled");
    } finally {
      rmSync(bundled, { recursive: true, force: true });
    }
  });
});

describe("archiving data of removed personal features", () => {
  it("moves income-tax/ whole, preserving structure, and leaves a no-op second run", () => {
    const r = runMigrate({ workspace: ws, apply: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(text(r)).toContain("archive move(s)");
    expect(has("income-tax")).toBe(false);
    expect(has("_archived/income-tax/payslips/2025/jdupont/2025-11_employer-a_solde.yaml")).toBe(true);
    expectSettled(ws);
  });

  it("migrates and archives an old French-era workspace in a single run", () => {
    // fixture already is French-era (PROJET.md, _sujet.yaml, *_solde, restauration ...)
    runMigrate({ workspace: ws, apply: true, force: true, rewriteProjectHeadings: true });
    expect(has("PROJECT.md")).toBe(true);
    expect(has("accountant/convention-locaux/_topic.yaml")).toBe(true);
    expect(has("_archived/income-tax")).toBe(true);
    expectSettled(ws);
  });

  it("reports a conflict and skips when _archived/income-tax already exists", () => {
    put("_archived/income-tax/keep.txt", "x");
    const r = runMigrate({ workspace: ws, apply: true, force: true });
    expect(r.exitCode).toBe(1);
    expect(text(r)).toContain('cannot archive to "_archived/income-tax": it already exists');
    expect(has("income-tax/tax-notices/2024_avis-ir.yaml")).toBe(true);
    expect(read("_archived/income-tax/keep.txt")).toBe("x");
  });

  it("uses git mv for the archive move in a git repository", () => {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const r = runMigrate({ workspace: ws, apply: true });
    expect(r.exitCode).toBe(0);
    expect(git("status", "--porcelain")).toMatch(/R +income-tax\/tax-notices\/2024_avis-ir\.yaml -> _archived\/income-tax\/tax-notices\/2024_avis-ir\.yaml/);
  });
});

describe("PROJECT.md personal section extraction", () => {
  const ENGLISH = "# PROJECT — X\n\n## 1. Overview\n\nok\n\n## 3. Tax household — members and employers\n\n### Known employers\n\n- A\n\n---\n\n## 4. Workspace structure\n\nrcpt/\n\n## Preferences\n\nOutput language: en\n";

  it("extracts an English household section up to the next H2, keeping the rest", () => {
    rmSync(join(ws, "PROJET.md"));
    put("PROJECT.md", ENGLISH);
    runMigrate({ workspace: ws, apply: true, force: true });
    const proj = read("PROJECT.md");
    expect(proj).toContain("## 1. Overview");
    expect(proj).toContain("## 4. Workspace structure");
    expect(proj).toContain("Output language: en");
    expect(proj).not.toContain("Tax household");
    expect(proj).not.toContain("Known employers");
    const arch = read("_archived/PROJECT-personal.md");
    expect(arch).toContain("## 3. Tax household — members and employers");
    expect(arch).toContain("### Known employers");
    expect(arch).not.toContain("Workspace structure");
  });

  it("leaves PROJECT.md prose untouched (banner only) and reports when no known heading matches", () => {
    rmSync(join(ws, "PROJET.md"));
    const doc = "# PROJECT — X\n\n## 2. Profile\n\nMarital status: married, spouse: A\n";
    put("PROJECT.md", doc);
    const r = runMigrate({ workspace: ws, apply: true, force: true });
    expect(read("PROJECT.md").replace(/\n<!-- accountant:config-banner -->\n>[^\n]*\n/, "")).toBe(doc);
    expect(has("_archived/PROJECT-personal.md")).toBe(false);
    expect(text(r)).toContain("possible personal/household data not auto-archived");
    expect(text(r)).toContain("PROJECT.md:5:");
  });
});

describe("removed personal-tax alerts in receipt records", () => {
  it("removes every removed alert, keeps comments, archives record path + content", () => {
    put("receipts/2026-05/a.yaml", "# head\nalerts:\n  - code: TAXPAYER_POSITION\n    severity: critical\n    message: m1\n  - code: RECEIPT_INCOMPLETE # keep\n    severity: warning\n    message: m2\nsummary: s\n");
    put("receipts/2026-05/b.yaml", "alerts:   # only one\n  - code: TAXPAYER_POSITION\n    severity: info\n    message: only\nnext: 1\n");
    runMigrate({ workspace: ws, apply: true, force: true });
    expect(read("receipts/2026-05/a.yaml")).toBe("# head\nalerts:\n  - code: RECEIPT_INCOMPLETE # keep\n    severity: warning\n    message: m2\nsummary: s\n");
    expect(read("receipts/2026-05/b.yaml")).toBe("alerts: []   # only one\nnext: 1\n");
    const arch = read("_archived/removed-alerts.yaml");
    expect(arch).toContain("record: receipts/2026-05/a.yaml");
    expect(arch).toContain("record: receipts/2026-05/b.yaml");
    expect(arch).toContain("message: only");
  });

  it("handles flow-style alert lists through a re-render", () => {
    put("receipts/2026-06/f.yaml", "alerts: [{code: TAXPAYER_POSITION, severity: info, message: x}, {code: KEEP, severity: info, message: y}]\n");
    runMigrate({ workspace: ws, apply: true, force: true });
    const out = read("receipts/2026-06/f.yaml");
    expect(out).not.toContain("TAXPAYER_POSITION");
    expect(out).toContain("KEEP");
  });

  it("does not touch alerts outside receipt records or other alert codes", () => {
    put("accountant/x.yaml", "alerts:\n  - code: TAXPAYER_POSITION\n");
    put("receipts/2026-07/k.yaml", "alerts:\n  - code: POSSIBLE_DOUBLE_BILLING\n    severity: info\n    message: m\n");
    const r = runMigrate({ workspace: ws });
    expect(text(r)).not.toContain("accountant/x.yaml");
    expect(text(r)).not.toContain("receipts/2026-07/k.yaml");
  });

  it("second run does not duplicate archived alerts", () => {
    runMigrate({ workspace: ws, apply: true, force: true });
    const once = read("_archived/removed-alerts.yaml");
    runMigrate({ workspace: ws, apply: true, force: true });
    expect(read("_archived/removed-alerts.yaml")).toBe(once);
  });
});
