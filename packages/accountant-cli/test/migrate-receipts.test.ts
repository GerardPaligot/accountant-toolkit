import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { cmdInit } from "../src/commands/config.js";
import { cmdReceiptCheck } from "../src/commands/receipt.js";
import { cmdReceiptIndex, cmdReceiptList } from "../src/commands/receipt-store.js";
import { migrateTestHooks, runMigrate } from "../src/migrate.js";
import { scanStore } from "../src/receipt/store.js";
import { validateReceipt } from "../src/receipt/schema.js";
import { verify } from "../src/verify.js";
import { parseYaml } from "../src/yaml.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const NO_ENV = {} as NodeJS.ProcessEnv;
const TODAY = "2026-12-11";
// Fictitious company: placeholder name, textbook SIREN.
const FR_INIT = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };

let root: string;
let ws: string;

function put(rel: string, content: string) {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const has = (rel: string) => existsSync(join(ws, ...rel.split("/")));
const migrate = (extra: Record<string, unknown> = {}) =>
  runMigrate({ workspace: ws, force: true, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });
const plan = () => JSON.parse(migrate({ json: true }).lines[0]!);
const check = () => cmdReceiptCheck({ workspace: ws, env: NO_ENV, all: true, json: true, today: TODAY });

/** Every file under the workspace except the migration state dir, with its bytes. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (rel === "" && e.name === ".accountant") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), r);
      else out[r] = readFileSync(join(dir, e.name)).toString("base64");
    }
  };
  walk(ws, "");
  return out;
}

function v1(o: { name: string; merchant: string; date: string; incl: number; excl: number; vat: number; category?: string; alerts?: string }): string {
  return `file:
  name: ${o.name}
  type: invoice
  pages: 1
merchant:
  name: ${o.merchant}
  siret: 732 829 320 00074
  vat_number: fr44732829320
  country: FR
document:
  date: ${o.date}
amounts:
  currency: EUR
  total_incl_tax: ${o.incl}
  total_excl_tax: ${o.excl}
  vat:
    - { rate_pct: 20, base_excl_tax: ${o.excl}, amount: ${o.vat} }
  payment_method: card
nature:
  category: ${o.category ?? "supplies"}
  short_description: Office supplies for the team
tax_analysis:
  corporate_tax_deductibility: { status: "yes", reason: Business expense }
  vat_deductibility: { status: "yes", recoverable_amount: ${o.vat} }
alerts:${o.alerts ?? " []"}
summary: Fictitious test receipt
`;
}

/** A v1 workspace: 4 records (one orphan without source, one duplicate named only in a RECEIPT_PARTIAL message) and the 4 sync logs. */
function buildV1() {
  put("receipts/2026-11/2026-11-14_paper-shop.pdf", "%PDF-1.4 paper shop\n/Type /Page\n%%EOF\n");
  put("receipts/2026-11/2026-11-14_paper-shop.yaml", v1({ name: "2026-11-14_paper-shop.pdf", merchant: "Example Paper Shop", date: "2026-11-14", incl: 60, excl: 50, vat: 10 }));
  put("receipts/2026-11/2026-11-20_ink-store.pdf", "%PDF-1.4 ink store\n/Type /Page\n%%EOF\n");
  put("receipts/2026-11/2026-11-20_ink-store.yaml", v1({ name: "2026-11-20_ink-store.pdf", merchant: "Example Ink Store", date: "2026-11-20", incl: 24, excl: 20, vat: 4 }));
  // Different bytes (a rescan), so only the alert message tells it is a duplicate.
  put("receipts/2026-11/2026-11-20_ink-store-scan.pdf", "%PDF-1.4 ink store rescan\n/Type /Page\n%%EOF\n");
  put(
    "receipts/2026-11/2026-11-20_ink-store-scan.yaml",
    v1({
      name: "2026-11-20_ink-store-scan.pdf", merchant: "Example Ink Store", date: "2026-11-20", incl: 24, excl: 20, vat: 4,
      alerts: "\n  - { code: RECEIPT_PARTIAL, severity: warning, message: DUPLICATE of 2026-11-20_ink-store.pdf (same invoice scanned twice) }",
    }),
  );
  // Orphan: the source file is gone.
  put("receipts/2026-10/2026-10-05_taxi-ride.yaml", v1({ name: "2026-10-05_taxi-ride.pdf", merchant: "Example Taxi", date: "2026-10-05", incl: 36, excl: 30, vat: 6, category: "travel-transport" }));

  put("receipts/_tiime_uploaded.md", `# Tiime upload tracking — fictitious

## 2026-11 (session 2026-12-01) — 1/3

- [2026-12-01] 2026-11-14_paper-shop.yaml — label, comment and SIRET entered
`);
  put("receipts/_tiime_blockers.md", `# Tiime blockers

## 🔴 Unresolved documents

- [2026-12-01] 2026-11-20_ink-store.yaml — nonexistent label — create the label in Tiime
- [2026-12-01] no-such-receipt.yaml — document not found — ask the user
`);
  put("receipts/_revolut_uploaded.md", `# Revolut Business attachment tracking — fictitious

## 2026-11 (1 transaction)

- [2026-12-02] Example Paper Shop 60.00 € — 2026-11-14_paper-shop.yaml — Office supplies (3f2c9a10-1b2c-4d5e-8f90-a1b2c3d4e5f6)
`);
  put("receipts/_revolut_blockers.md", `# Revolut blockers

## 🔴 Transactions without a matching YAML

- [2026-12-02] Example Bakery 12.00 € — receipt to provide later

## Documented duplicates (audit)

- 2026-11-20_ink-store-scan.yaml is a rescan of 2026-11-20_ink-store.yaml
`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-migrate-receipts-")));
  ws = join(root, "ws");
  mkdirSync(ws);
  expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0);
  const p = join(ws, "accountant.yaml");
  const doc = parseDocument(readFileSync(p, "utf8"));
  doc.setIn(["providers"], { tiime: { enabled: true }, revolut: { enabled: true } });
  writeFileSync(p, doc.toString());
  // Settle the non-receipt steps first, so the snapshots below isolate 2026-receipts-2.
  migrate({ apply: true });
  rmSync(join(ws, ".accountant"), { recursive: true, force: true });
  buildV1();
});
afterEach(() => {
  delete migrateTestHooks.crashAfter;
  rmSync(root, { recursive: true, force: true });
});

describe("migrate step 2026-receipts-2", () => {
  it("dry-run reports the conversion and writes nothing", () => {
    const before = snapshot();
    const r = migrate();
    expect(r.exitCode).toBe(0);
    const out = r.lines.join("\n");
    expect(out).toContain("Receipts (2026-receipts-2)");
    expect(out).toContain("no-such-receipt.yaml");
    expect(snapshot()).toEqual(before);
    expect(has(".accountant/migrate-journal.json")).toBe(false);

    const p = plan();
    expect(p.receipts.converted).toHaveLength(4);
    expect(p.receipts.unparsed.map((u: { reason: string }) => u.reason)).toEqual(
      expect.arrayContaining([expect.stringContaining("no record named no-such-receipt.yaml"), "no record file name on the line", expect.stringContaining("informational section")]),
    );
    expect(p.conflicts).toEqual([]);
  });

  it("apply converts every record to a valid v2 record, folds the logs into sync, archives them and rebuilds the index", () => {
    const v1Text = read("receipts/2026-11/2026-11-14_paper-shop.yaml");
    const r = migrate({ apply: true });
    expect(r.exitCode, r.lines.join("\n")).toBe(0);

    const scan = scanStore(ws);
    expect(scan.legacy).toEqual([]);
    expect(scan.invalid).toEqual([]);
    expect(scan.records).toHaveLength(4);
    for (const rec of scan.records) expect(validateReceipt("record", rec.data), rec.rel).toEqual([]);

    const byName = (n: string) => scan.records.find((x) => x.rel.endsWith(n))!.data;
    const paper = byName("2026-11-14_paper-shop.yaml");
    const sha = (rel: string) => byName(rel).file.sha256!;
    expect(paper.id).toBe(`rcp_${sha("2026-11-14_paper-shop.yaml").slice(0, 12)}`);
    expect(paper.document_type).toBe("invoice");
    expect(paper.merchant).toMatchObject({ siren: "732829320", siret: "73282932000074", vat_number: "FR44732829320", country: "FR" });
    expect(paper.sync.tiime).toMatchObject({ state: "synced", external_ref: "legacy:_tiime_uploaded.md", at: "2026-12-01T00:00:00Z", note: "label, comment and SIRET entered" });
    expect(paper.sync.revolut).toMatchObject({ state: "synced", external_ref: "3f2c9a10-1b2c-4d5e-8f90-a1b2c3d4e5f6", note: "Office supplies" });
    expect(paper.provenance.extraction_file).toBeNull();
    expect(["validated", "needs_review"]).toContain(paper.status);

    const ink = byName("2026-11-20_ink-store.yaml");
    expect(ink.sync.tiime).toMatchObject({ state: "blocked", blocker: { reason: "nonexistent label", requested_action: "create the label in Tiime" } });
    // RECEIPT_PARTIAL "DUPLICATE of <file>" -> duplicate_of, resolved through the file name.
    expect(byName("2026-11-20_ink-store-scan.yaml").duplicate_of).toBe(ink.id);
    const orphan = byName("2026-10-05_taxi-ride.yaml");
    expect(orphan.file).toMatchObject({ missing: true, sha256: null });
    expect(orphan.id).toMatch(/^rcp_[0-9a-f]{12}$/);

    // No extraction sidecar, no record moved.
    expect(readdirSync(join(ws, "receipts", "2026-11")).filter((f) => f.endsWith(".json"))).toEqual([]);
    // Logs archived, unmatched lines kept, v1 copies archived verbatim.
    for (const log of ["_tiime_uploaded.md", "_tiime_blockers.md", "_revolut_uploaded.md", "_revolut_blockers.md"]) {
      expect(has(`receipts/${log}`)).toBe(false);
      expect(has(`_archived/receipt-logs/${log}`)).toBe(true);
    }
    const unparsed = read("_archived/receipt-logs/unparsed.md");
    expect(unparsed).toContain("no-such-receipt.yaml");
    expect(unparsed).toContain("Example Bakery");
    expect(read("_archived/receipts-v1/2026-11/2026-11-14_paper-shop.yaml")).toBe(v1Text);

    expect(cmdReceiptIndex({ workspace: ws, env: NO_ENV, check: true, json: true }).exitCode).toBe(0);
    const c = check();
    expect(JSON.parse(c.out[0]!).results.flatMap((x: { findings: { rule: string; level: string }[] }) => x.findings.filter((f) => f.level === "error"))).toEqual([]);
    const list = JSON.parse(cmdReceiptList({ workspace: ws, env: NO_ENV, json: true, sync: "tiime:synced" }).out[0]!);
    expect(list.count).toBe(1);
  });

  it("a second apply is a no-op", () => {
    expect(migrate({ apply: true }).exitCode).toBe(0);
    const before = snapshot();
    const again = migrate({ apply: true });
    expect(again.lines.join("\n")).toContain("Nothing to do");
    expect(snapshot()).toEqual(before);
  });

  it("rollback restores the v1 workspace byte for byte", () => {
    const before = snapshot();
    expect(migrate({ apply: true }).exitCode).toBe(0);
    expect(snapshot()).not.toEqual(before);
    const rb = migrate({ rollback: true, apply: true });
    expect(rb.exitCode, rb.lines.join("\n")).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  for (const phase of ["appends", "edits"] as const) {
    it(`resumes after a crash after the ${phase} phase, then rolls back byte for byte`, () => {
      const before = snapshot();
      migrateTestHooks.crashAfter = phase;
      expect(() => migrate({ apply: true })).toThrow();
      delete migrateTestHooks.crashAfter;
      expect(has(".accountant/migrate.lock")).toBe(false);
      expect(JSON.parse(read(".accountant/migrate-journal.json")).status).toBe("in-progress");

      const resumed = migrate({ apply: true });
      expect(resumed.exitCode, resumed.lines.join("\n")).toBe(0);
      expect(scanStore(ws).legacy).toEqual([]);
      expect(has("receipts/_tiime_uploaded.md")).toBe(false);
      expect(cmdReceiptIndex({ workspace: ws, env: NO_ENV, check: true, json: true }).exitCode).toBe(0);

      expect(migrate({ rollback: true, apply: true }).exitCode).toBe(0);
      expect(snapshot()).toEqual(before);
    });
  }

  it("verify exits 3 on a v1 workspace and points to accountant migrate; passes the receipt checks after it", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const run = () => verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });
      expect(run()).toBe(3);
      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("accountant migrate");
      log.mockClear();
      expect(migrate({ apply: true }).exitCode).toBe(0);
      const code = run();
      const out = log.mock.calls.map((c) => String(c[0])).join("\n");
      expect(code, out).toBe(0);
      expect(out).toContain("receipt_integrity (receipt)");
      expect(out).toContain("receipts_index_fresh (receipts_index)");
    } finally {
      log.mockRestore();
    }
  });
});

describe("receipt_integrity", () => {
  const recordPath = "receipts/2026-11/2026-11-14_paper-shop.yaml";
  const integrity = () =>
    JSON.parse(check().out[0]!).results.flatMap((x: { path: string; findings: { rule: string; path: string }[] }) => x.findings.filter((f) => f.rule === "integrity").map((f) => `${x.path} ${f.path}`));

  beforeEach(() => {
    expect(migrate({ apply: true }).exitCode).toBe(0);
    expect(integrity()).toEqual([]);
  });

  it("flags an id that does not match file.sha256", () => {
    const rec = parseYaml(read(recordPath)) as { id: string };
    put(recordPath, read(recordPath).replace(`id: ${rec.id}`, "id: rcp_000000000000"));
    expect(integrity()).toEqual([`${recordPath} /id`]);
    expect(check().exitCode).toBe(1);
  });

  const findings = () =>
    JSON.parse(check().out[0]!).results.flatMap((x: { path: string; findings: { rule: string; level: string; path: string }[] }) =>
      x.findings.filter((f) => f.rule === "integrity").map((f) => `${f.level} ${x.path} ${f.path}`),
    );
  const runVerify = () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });
      return { code, out: log.mock.calls.map((c) => String(c[0])).join("\n") };
    } finally {
      log.mockRestore();
    }
  };

  it("F1: a source overwritten after migration is an error for check and verify", () => {
    put("receipts/2026-11/2026-11-14_paper-shop.pdf", "%PDF-1.4 something else\n%%EOF\n");
    expect(findings()).toEqual([`error ${recordPath} /file/sha256`]);
    expect(check().exitCode).toBe(1);
    const v = runVerify();
    expect(v.code, v.out).toBe(1);
    expect(v.out).toContain("/file/sha256");
  });

  it("F1: a missing source, or a directory in its place, is an error unless file.missing", () => {
    rmSync(join(ws, "receipts/2026-11/2026-11-14_paper-shop.pdf"));
    expect(findings()).toEqual([`error ${recordPath} /file/name`]);
    mkdirSync(join(ws, "receipts/2026-11/2026-11-14_paper-shop.pdf"));
    expect(findings()).toEqual([`error ${recordPath} /file/name`]);
    // The orphan taxi record (file.missing) has no source and no finding.
    expect(findings().some((f: string) => f.includes("taxi"))).toBe(false);
  });

  it("F1: ids are unique across the store and duplicate_of names a record of the store", () => {
    put("receipts/2026-11/copy.yaml", read(recordPath));
    expect(findings()).toEqual([`error receipts/2026-11/2026-11-14_paper-shop.yaml /id`, `error receipts/2026-11/copy.yaml /id`]);
    rmSync(join(ws, "receipts/2026-11/copy.yaml"));
    const scan = "receipts/2026-11/2026-11-20_ink-store-scan.yaml";
    const doc = parseDocument(read(scan));
    doc.set("duplicate_of", "rcp_ffffffffffff");
    put(scan, doc.toString());
    expect(findings()).toContain(`error ${scan} /duplicate_of`);
  });

  it("F1: a record outside the month of its document date is a warning", () => {
    put("receipts/2026-12/2026-11-14_paper-shop.pdf", read("receipts/2026-11/2026-11-14_paper-shop.pdf"));
    put("receipts/2026-12/2026-11-14_paper-shop.yaml", read(recordPath));
    rmSync(join(ws, recordPath));
    expect(findings()).toEqual(["warning receipts/2026-12/2026-11-14_paper-shop.yaml /document/date"]);
    expect(check().exitCode).toBe(0);
  });

  it("F3: a record with an error finding must be needs_review: integrity is not skipped, and verify agrees", () => {
    // Break the arithmetic but keep the converted status: an error finding outside needs_review.
    const doc = parseDocument(read(recordPath));
    expect(doc.get("status")).toBe("validated");
    doc.setIn(["amounts", "total_incl_tax"], 61);
    put(recordPath, doc.toString());
    expect(findings()).toEqual([`error ${recordPath} /status`]);
    const v = runVerify();
    expect(v.code, v.out).toBe(1);
    expect(v.out).toContain("a record with an error finding is needs_review");
  });

  it("flags a stored status that is not the computed one", () => {
    // A schema-valid forgery: the hand edit claims a status evaluate() does not give.
    const doc = parseDocument(read(recordPath));
    expect(doc.get("status")).toBe("validated");
    doc.set("status", "filed");
    doc.set("review_reasons", []);
    put(recordPath, doc.toString());
    expect(integrity()).toEqual([`${recordPath} /status`]);
    expect(check().exitCode).toBe(1);
  });
});

describe("phase 4 review fixes: log parsing and conversion", () => {
  const rec = (rel: string) => parseYaml(read(rel)) as any;
  const INK = "receipts/2026-11/2026-11-20_ink-store.yaml";
  const SCAN = "receipts/2026-11/2026-11-20_ink-store-scan.yaml";
  const TAXI = "receipts/2026-10/2026-10-05_taxi-ride.yaml";

  it("F4: only explicit done markers sync a blockers line; negations and other headings stay blocked", () => {
    put("receipts/_tiime_blockers.md", `# Tiime blockers

## To be resolved

- [2026-12-01] 2026-11-20_ink-store.yaml — nonexistent label — create the label in Tiime

## Not resolved yet

- [2026-12-01] 2026-11-20_ink-store-scan.yaml — duplicate — decide

# Resolved and open items, by session

## Open

- [2026-12-01] 2026-10-05_taxi-ride.yaml — no source — find the receipt
`);
    expect(migrate({ apply: true }).exitCode).toBe(0);
    expect(rec(INK).sync.tiime.state).toBe("blocked");
    expect(rec(SCAN).sync.tiime.state).toBe("blocked");
    expect(rec(TAXI).sync.tiime.state).toBe("blocked");
  });

  it("F4: ✅, a heading starting with resolved, or already enriched mark done", () => {
    put("receipts/_tiime_blockers.md", `# Tiime blockers

## ✅ Done this session

- [2026-12-01] 2026-11-20_ink-store.yaml — label created

## Resolved in Tiime

- [2026-12-01] 2026-11-20_ink-store-scan.yaml — fixed

## Already enriched

- [2026-12-01] 2026-10-05_taxi-ride.yaml — comment added
`);
    expect(migrate({ apply: true }).exitCode).toBe(0);
    for (const r of [INK, SCAN, TAXI]) expect(rec(r).sync.tiime.state, r).toBe("synced");
  });

  it("F5: an undated event ranks below every dated one; alone, it keeps the log mtime", () => {
    // Undated "uploaded" line (would take the log mtime, today) against a dated blocker.
    put("receipts/_tiime_uploaded.md", `# Tiime upload tracking

- 2026-11-20_ink-store.yaml — uploaded
- 2026-10-05_taxi-ride.yaml — uploaded
`);
    expect(migrate({ apply: true }).exitCode).toBe(0);
    expect(rec(INK).sync.tiime).toMatchObject({ state: "blocked", at: "2026-12-01T00:00:00Z" });
    const taxi = rec(TAXI).sync.tiime;
    expect(taxi.state).toBe("synced");
    expect(taxi.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("F6: an invalid record under receipts/ blocks log archiving (a conflict naming it) and verify says migration incomplete", () => {
    put("receipts/2026-11/broken.yaml", "schema_version: 2\nid: nope\n");
    const p = plan();
    expect(p.conflicts.map((c: { path: string; message: string }) => `${c.path} ${c.message}`).join("\n")).toContain("receipts/2026-11/broken.yaml");
    expect(migrate({ apply: true }).exitCode).not.toBe(0);
    expect(has("receipts/_tiime_uploaded.md")).toBe(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });
      expect(code).toBe(3);
      expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("migration incomplete");
    } finally {
      log.mockRestore();
    }
  });

  it("F7: a log re-created after migration archives under a unique name, its lines applied; the next run is a no-op", () => {
    expect(migrate({ apply: true }).exitCode).toBe(0);
    const first = read("_archived/receipt-logs/_revolut_uploaded.md");
    put("receipts/_revolut_uploaded.md", "# Revolut\n\n- [2026-12-05] Example Ink Store 24.00 € — 2026-11-20_ink-store.yaml — Ink (4f2c9a10-1b2c-4d5e-8f90-a1b2c3d4e5f6)\n");
    const r = migrate({ apply: true });
    expect(r.exitCode, r.lines.join("\n")).toBe(0);
    expect(read("_archived/receipt-logs/_revolut_uploaded.md")).toBe(first);
    expect(read("_archived/receipt-logs/_revolut_uploaded.2.md")).toContain("2026-11-20_ink-store.yaml");
    expect(has("receipts/_revolut_uploaded.md")).toBe(false);
    expect(rec(INK).sync.revolut).toMatchObject({ state: "synced", external_ref: "4f2c9a10-1b2c-4d5e-8f90-a1b2c3d4e5f6" });
    const before = snapshot();
    expect(migrate({ apply: true }).lines.join("\n")).toContain("Nothing to do");
    expect(snapshot()).toEqual(before);
  });

  it("F8: several YAML names on a line go to unparsed; numbered items are parsed; a table row with a name goes to unparsed", () => {
    put("receipts/_tiime_uploaded.md", `# Tiime upload tracking

1. [2026-12-01] 2026-11-20_ink-store.yaml — uploaded
2) [2026-12-01] 2026-11-20_ink-store-scan.yaml and 2026-11-14_paper-shop.yaml — uploaded together

| file | state |
|---|---|
| 2026-10-05_taxi-ride.yaml | uploaded |
`);
    const p = plan();
    const reasons = p.receipts.unparsed.map((u: { line: string; reason: string }) => `${u.line} => ${u.reason}`).join("\n");
    expect(reasons).toMatch(/ink-store-scan\.yaml and .* => several record file names on the line/);
    expect(reasons).toMatch(/taxi-ride\.yaml \| uploaded \| => not a list item/);
    expect(migrate({ apply: true }).exitCode).toBe(0);
    expect(rec(INK).sync.tiime.state).toBe("synced");
    expect(rec(SCAN).sync.tiime).toBeUndefined();
    expect(rec(TAXI).sync.tiime).toBeUndefined();
  });

  it("F9: merchant.siren and amounts.rounding map to v2; unmapped sub-keys become Legacy field notes", () => {
    const rel = "receipts/2026-11/2026-11-14_paper-shop.yaml";
    put(rel, read(rel)
      .replace("  siret: 732 829 320 00074\n", "  siret: 732 829 320 00074\n  siren: '123456789'\n  loyalty_id: ABC-1\n")
      .replace("  total_incl_tax: 60\n", "  total_incl_tax: 60.01\n  rounding: 0.01\n")
      .replace("tax_analysis:\n", "tax_analysis:\n  fixed_asset: { required: false, threshold_exceeded: false }\n"));
    expect(migrate({ apply: true }).exitCode).toBe(0);
    const r = rec(rel);
    expect(r.merchant.siren).toBe("123456789");
    expect(r.amounts.rounding).toBe(0.01);
    expect(r.notes).toEqual(expect.arrayContaining(["Legacy field merchant.loyalty_id: ABC-1", "Legacy field tax_analysis.fixed_asset.threshold_exceeded: false"]));
  });

  it("F12: a missing total_excl_tax or VAT base is derived with a note, never set to 0; an underivable base blocks the record", () => {
    const rel = "receipts/2026-11/2026-11-14_paper-shop.yaml";
    put(rel, read(rel).replace("  total_excl_tax: 50\n", "").replace("base_excl_tax: 50, ", ""));
    const ink = "receipts/2026-11/2026-11-20_ink-store.yaml";
    put(ink, read(ink).replace("{ rate_pct: 20, base_excl_tax: 20, amount: 4 }", "{ rate_pct: 0, amount: 0 }"));
    const p = plan();
    expect(p.conflicts.map((c: { path: string; message: string }) => `${c.path} ${c.message}`).join("\n")).toMatch(/2026-11-20_ink-store\.yaml .*base_excl_tax is null on a 0% line/);
    migrate({ apply: true });
    const r = rec(rel);
    expect(r.amounts.total_excl_tax).toBe(50);
    expect(r.amounts.vat_lines[0].base_excl_tax).toBe(50);
    expect(r.notes).toEqual(expect.arrayContaining([expect.stringContaining("derived: amounts.vat_lines[0].base_excl_tax 50"), expect.stringContaining("derived: amounts.total_excl_tax 50")]));
    expect(rec(ink).schema_version).toBeUndefined(); // still v1
  });
});

describe("phase 4 review fixes: migrate journal (F11)", () => {
  const PAPER = "receipts/2026-11/2026-11-14_paper-shop.yaml";
  const journal = () => JSON.parse(read(".accountant/migrate-journal.json"));

  it("F11: a crash between a write and its journal record still rolls back without --force", () => {
    const before = snapshot();
    migrateTestHooks.crashAfterWrite = PAPER;
    expect(() => migrate({ apply: true })).toThrow();
    delete migrateTestHooks.crashAfterWrite;
    expect(journal().edits.find((e: { path: string }) => e.path === PAPER)).toMatchObject({ done: false });
    const rb = migrate({ rollback: true, apply: true, force: false });
    expect(rb.exitCode, rb.lines.join("\n")).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  it("F11: a resume rebuilds an index the crashed run left stale", () => {
    put("receipts/_index.yaml", "# stale index of an earlier store\nentries: []\n");
    migrateTestHooks.crashBeforeWrite = "receipts/_index.yaml";
    expect(() => migrate({ apply: true })).toThrow();
    delete migrateTestHooks.crashBeforeWrite;
    const resumed = migrate({ apply: true });
    expect(resumed.exitCode, resumed.lines.join("\n")).toBe(0);
    expect(cmdReceiptIndex({ workspace: ws, env: NO_ENV, check: true, json: true }).exitCode).toBe(0);
  });

  it("F11: a partial rollback keeps the v1 copy of a record it could not restore, and the next migrate keeps its journal", () => {
    expect(migrate({ apply: true }).exitCode).toBe(0);
    put(PAPER, `${read(PAPER)}# edited after migration\n`);
    const rb = migrate({ rollback: true, apply: true, force: false });
    expect(rb.exitCode).toBe(1);
    expect(rb.lines.join("\n")).toContain("kept: _archived/receipts-v1/2026-11/2026-11-14_paper-shop.yaml");
    expect(has("_archived/receipts-v1/2026-11/2026-11-14_paper-shop.yaml")).toBe(true);
    const partial = read(".accountant/migrate-journal.json");
    expect(JSON.parse(partial).status).toBe("partially-rolled-back");

    const again = migrate({ apply: true });
    expect(again.lines.join("\n")).toMatch(/partially rolled back journal archived to \.accountant\/migrate-journal\.partially-rolled-back-[^ ]+\.json/);
    const kept = readdirSync(join(ws, ".accountant")).filter((f) => f.startsWith("migrate-journal.partially-rolled-back-"));
    expect(kept).toHaveLength(1);
    expect(read(`.accountant/${kept[0]}`)).toBe(partial);
  });
});

describe("phase 4 review fixes: workspace schema copies (F13)", () => {
  it("F13: a leftover receipt-v2 schema is obsolete; a customized v1 receipt schema gets a note; verify never validates v2 records with it", () => {
    expect(migrate({ apply: true }).exitCode).toBe(0);
    put("schemas/receipt-v2.schema.yaml", readFileSync(join(pkgRoot, "schemas", "receipt.schema.yaml"), "utf8"));
    put("schemas/receipt.schema.yaml", `${readFileSync(join(pkgRoot, "schemas", "receipt-v1.schema.yaml"), "utf8")}# customized locally\n`);
    const notes: string[] = plan().notes;
    expect(notes.join("\n")).toContain("schemas/receipt-v2.schema.yaml: obsolete");
    expect(notes.join("\n")).toContain("schemas/receipt.schema.yaml: customized receipt v1 schema");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });
      const out = log.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("schemas/receipt.schema.yaml is a receipt v1 schema");
      expect(code, out).toBe(0);
    } finally {
      log.mockRestore();
    }
  });
});
