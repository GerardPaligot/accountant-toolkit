import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { copyFileSync, existsSync, mkdirSync, symlinkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { cmdInit } from "../src/commands/config.js";
import { checkConfig } from "../src/config/check.js";
import { cmdReceiptCheck } from "../src/commands/receipt.js";
import {
  cmdReceiptAdd, cmdReceiptContext, cmdReceiptEnrich, cmdReceiptGaps, cmdReceiptInbox, cmdReceiptIndex, cmdReceiptIntake,
  cmdReceiptJudge, cmdReceiptList, cmdReceiptShow, cmdReceiptStatus, cmdReceiptSyncBatch, cmdReceiptSyncSet, addTestHooks,
} from "../src/commands/receipt-store.js";
import { parseYaml } from "../src/yaml.js";
import { validateReceipt } from "../src/receipt/schema.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "receipt");
const NO_ENV = {} as NodeJS.ProcessEnv;
const TODAY = "2026-12-11";
const NOW = "2026-12-11T10:00:00Z";
const FR_INIT = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };
const EXTRACTION = JSON.parse(readFileSync(join(FIX, "extraction-valid.json"), "utf8"));
const JUDGMENT = JSON.parse(readFileSync(join(FIX, "judgment-valid.json"), "utf8"));

let root: string;
let ws: string;
const common = () => ({ workspace: ws, env: NO_ENV, cwd: ws, today: TODAY, now: NOW, lockWaitMs: 0 });
const receipts = () => join(ws, "receipts");
const json = (r: { out: string[] }) => JSON.parse(r.out[0]!);
const text = (r: { out: string[]; err: string[] }) => [...r.out, ...r.err].join("\n");
const clone = <T>(x: T): T => structuredClone(x);

/** Drop a file straight into the inbox. */
function inbox(name: string, content: string | Buffer = `%PDF-1.4 ${name}\n/Type /Page\n%%EOF\n`): string {
  mkdirSync(receipts(), { recursive: true });
  writeFileSync(join(receipts(), name), content);
  return join("receipts", name);
}

function add(file: string, extraction: unknown = EXTRACTION, extra: Record<string, unknown> = {}) {
  return cmdReceiptAdd({ ...common(), file, extraction: "-", stdin: JSON.stringify(extraction), json: true, ...extra });
}
function judge(id: string, judgment: unknown = JUDGMENT, extra: Record<string, unknown> = {}) {
  return cmdReceiptJudge({ ...common(), id, input: "-", stdin: JSON.stringify(judgment), json: true, ...extra });
}
const show = (id: string) => json(cmdReceiptShow({ ...common(), id, json: true }));
const recordFile = (id: string) => join(ws, show(id).path);

/** Edit accountant.yaml in place (comment-preserving). */
function editConfig(fn: (doc: ReturnType<typeof parseDocument>) => void) {
  const p = join(ws, "accountant.yaml");
  const doc = parseDocument(readFileSync(p, "utf8"));
  fn(doc);
  writeFileSync(p, doc.toString());
}
const listTree = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listTree(join(dir, e.name)).map((x) => `${e.name}/${x}`) : [e.name])).sort();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-store-")));
  ws = join(root, "ws");
  mkdirSync(ws);
  expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0);
  editConfig((d) => d.setIn(["providers"], { tiime: { enabled: true }, revolut: { enabled: false } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("receipt intake / inbox / add", () => {
  it("files an inbox document: source copy, raw extraction, record, index; inbox emptied", () => {
    const src = join(root, "scan.pdf");
    writeFileSync(src, "%PDF-1.4 lunch\n/Type /Page\n%%EOF\n");
    const intake = cmdReceiptIntake({ ...common(), paths: [src], json: true });
    expect(intake.exitCode, text(intake)).toBe(0);
    expect(json(intake).intake[0]).toMatchObject({ status: "added", dest: "receipts/scan.pdf" });
    expect(json(cmdReceiptInbox({ ...common(), json: true }))).toMatchObject({ count: 1, inbox: [{ name: "scan.pdf", duplicate_of: null }] });

    const r = add("receipts/scan.pdf");
    expect(r.exitCode, text(r)).toBe(0);
    const out = json(r);
    expect(out.id).toMatch(/^rcp_[0-9a-f]{12}$/);
    expect(out).toMatchObject({ path: "receipts/2026-11/scan.yaml", status: "extracted", review_reasons: [], duplicate_of: null, duplicate_candidates: [] });
    expect(listTree(receipts())).toEqual(["2026-11/scan.extraction.json", "2026-11/scan.pdf", "2026-11/scan.yaml", "_index.yaml"]);
    const rec = parseYaml(readFileSync(join(receipts(), "2026-11/scan.yaml"), "utf8")) as any;
    expect(rec).toMatchObject({ schema_version: 2, id: out.id, file: { name: "scan.pdf", original_name: "scan.pdf", mime: "application/pdf", pages: 1 }, merchant: { name: "Bistro Example SAS" }, judgment: null, sync: {} });
    expect(JSON.parse(readFileSync(join(receipts(), "2026-11/scan.extraction.json"), "utf8"))).toEqual(EXTRACTION);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
    // Same bytes again through intake: skipped.
    const again = cmdReceiptIntake({ ...common(), paths: [src], json: true });
    expect(json(again).intake[0]).toMatchObject({ status: "duplicate", duplicate_of: out.id });
  });

  it("intake resolves a relative path against the cwd, else against the workspace root", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(join(ws, "inbox"), { recursive: true });
    mkdirSync(join(elsewhere, "inbox"), { recursive: true });
    writeFileSync(join(ws, "inbox", "ws-only.pdf"), "%PDF-1.4 ws only\n%%EOF\n");
    writeFileSync(join(ws, "inbox", "both.pdf"), "%PDF-1.4 ws copy\n%%EOF\n");
    writeFileSync(join(elsewhere, "inbox", "both.pdf"), "%PDF-1.4 cwd copy\n%%EOF\n");
    const r = cmdReceiptIntake({ ...common(), cwd: elsewhere, paths: ["inbox/ws-only.pdf", "inbox/both.pdf"], move: true, json: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r).intake.map((x: any) => [x.status, x.dest])).toEqual([["added", "receipts/ws-only.pdf"], ["added", "receipts/both.pdf"]]);
    expect(existsSync(join(ws, "inbox", "ws-only.pdf"))).toBe(false);
    // The cwd copy wins when both exist.
    expect(readFileSync(join(receipts(), "both.pdf"), "utf8")).toContain("cwd copy");
    expect(existsSync(join(ws, "inbox", "both.pdf"))).toBe(true);
    const missing = cmdReceiptIntake({ ...common(), cwd: elsewhere, paths: ["inbox/nothing.pdf"], json: true });
    expect(missing.exitCode).toBe(2);
    expect(json(missing).intake[0]).toMatchObject({ status: "error", message: "no such file" });
  });

  it("accepts the inbox file when the workspace is reached through a symlink (e.g. /tmp on macOS)", () => {
    const link = join(root, "link");
    symlinkSync(ws, link);
    inbox("a.pdf");
    const r = cmdReceiptAdd({ ...common(), workspace: link, cwd: ws, file: "receipts/a.pdf", extraction: "-", stdin: JSON.stringify(EXTRACTION), json: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r).path).toBe("receipts/2026-11/a.yaml");
    expect(cmdReceiptShow({ ...common(), workspace: link, id: join(ws, "receipts/2026-11/a.yaml") }).exitCode).toBe(0);
  });

  it("refuses a file outside the inbox and an invalid extraction, writing nothing", () => {
    writeFileSync(join(root, "elsewhere.pdf"), "x");
    expect(add(join(root, "elsewhere.pdf")).exitCode).toBe(2);
    const f = inbox("a.pdf");
    const bad = add(f, { ...EXTRACTION, amounts: { ...EXTRACTION.amounts, currency: "euro" } });
    expect(bad.exitCode).toBe(1);
    expect(json(bad).status).toBe("invalid");
    expect(listTree(receipts())).toEqual(["a.pdf"]);
  });

  it("exact duplicate: exit 4 and the file stays in the inbox; --keep-duplicate files it with a -d2 id", () => {
    const first = json(add(inbox("a.pdf", "same bytes")));
    const dup = add(inbox("b.pdf", "same bytes"));
    expect(dup.exitCode).toBe(4);
    expect(json(dup)).toMatchObject({ status: "duplicate", duplicate_of: first.id, file: "receipts/b.pdf" });
    expect(readFileSync(join(receipts(), "b.pdf"), "utf8")).toBe("same bytes");
    const kept = add("receipts/b.pdf", EXTRACTION, { keepDuplicate: true });
    expect(kept.exitCode, text(kept)).toBe(0);
    expect(json(kept)).toMatchObject({ id: `${first.id}-d2`, duplicate_of: first.id, status: "needs_review" });
    expect(json(kept).alerts.map((a: any) => a.code)).toContain("DUPLICATE");
    expect(existsSync(join(receipts(), "b.pdf"))).toBe(false);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("fuzzy duplicate: same merchant, date and total with different bytes raises POSSIBLE_DUPLICATE", () => {
    const first = json(add(inbox("a.pdf")));
    const second = add(inbox("a-photo.jpg", "jpeg bytes"));
    expect(second.exitCode, text(second)).toBe(0);
    const out = json(second);
    expect(out.duplicate_candidates).toEqual([first.id]);
    expect(out.alerts.map((a: any) => a.code)).toContain("POSSIBLE_DUPLICATE");
    expect(out.path).toBe("receipts/2026-11/a-photo.yaml");
  });

  it("an arithmetic error files the record as needs_review", () => {
    const e = clone(EXTRACTION);
    e.amounts.total_incl_tax = 57;
    const r = add(inbox("a.pdf"), e);
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r).status).toBe("needs_review");
    expect(json(r).review_reasons).toContain("TOTALS_MISMATCH");
  });

  it("an unreadable field lowers confidence and asks for review", () => {
    const e = clone(EXTRACTION);
    e.unreadable = ["document.number"];
    const out = json(add(inbox("a.pdf"), e));
    expect(out.status).toBe("needs_review");
    expect(out.review_reasons).toContain("LOW_EXTRACTION_CONFIDENCE");
  });

  it("names collide deterministically and ids are content-derived", () => {
    const a = json(add(inbox("Receipt Lunch.PDF", "one")));
    const e = clone(EXTRACTION);
    e.document.number = "T-2";
    e.amounts = { ...e.amounts, total_incl_tax: 11, total_excl_tax: 10, vat_lines: [{ rate_pct: 10, base_excl_tax: 10, amount: 1 }] };
    e.lines = [];
    mkdirSync(join(root, "other"));
    const b = json(add(inbox("receipt-lunch.pdf", "two"), e));
    expect(a.path).toBe("receipts/2026-11/receipt-lunch.yaml");
    expect(b.path).toBe("receipts/2026-11/receipt-lunch-2.yaml");
    expect(a.id).not.toBe(b.id);
  });

  it("--reextract replaces the facts, keeps every extraction, moves the files on a month change and stales the judgment", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const e = clone(EXTRACTION);
    e.document.date = "2026-10-30";
    const r = add("receipts/2026-11/a.pdf", e, { reextract: id });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r)).toMatchObject({ id, path: "receipts/2026-10/a.yaml" });
    expect(listTree(receipts())).toEqual(["2026-10/a.extraction.2.json", "2026-10/a.extraction.json", "2026-10/a.pdf", "2026-10/a.yaml", "_index.yaml"]);
    const s = show(id);
    expect(s.record.document.date).toBe("2026-10-30");
    expect(s.record.provenance.extraction_file).toBe("a.extraction.2.json");
    expect(s.record.judgment).not.toBeNull();
    expect(s.judgment_freshness).toBe("stale");
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("v1 records block writes (exit 3) and are skipped by reads with a hint", () => {
    mkdirSync(join(receipts(), "2026-10"), { recursive: true });
    copyFileSync(join(FIX, "v1-record.yaml"), join(receipts(), "2026-10", "old.yaml"));
    const f = inbox("a.pdf");
    const r = add(f);
    expect(r.exitCode).toBe(3);
    expect(text(r)).toContain("accountant migrate");
    expect(existsSync(join(receipts(), "a.pdf"))).toBe(true);
    expect(cmdReceiptIndex({ ...common() }).exitCode).toBe(3);
    const list = cmdReceiptList({ ...common(), json: true });
    expect(list.exitCode).toBe(0);
    expect(json(list)).toMatchObject({ count: 0, legacy: 1 });
    expect(text(list)).toContain("accountant migrate");
    const shown = cmdReceiptShow({ ...common(), id: "receipts/2026-10/old.yaml" });
    expect(shown.exitCode).toBe(3);
  });
});

describe("crash safety and locking", () => {
  for (const step of ["copy", "extraction", "record"] as const) {
    it(`an add interrupted after ${step} is finished by re-running it`, () => {
      const f = inbox("a.pdf");
      addTestHooks.crashAfter = step;
      try {
        expect(() => add(f)).toThrow(`simulated crash after ${step}`);
      } finally {
        delete addTestHooks.crashAfter;
      }
      expect(existsSync(join(receipts(), "a.pdf"))).toBe(true);
      expect(existsSync(join(receipts(), ".lock"))).toBe(false);
      const r = add(f);
      expect(r.exitCode, text(r)).toBe(0);
      expect(listTree(receipts())).toEqual(["2026-11/a.extraction.json", "2026-11/a.pdf", "2026-11/a.yaml", "_index.yaml"]);
      expect(readdirSync(receipts()).filter((x) => x.startsWith("."))).toEqual([]);
      expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
    });
  }

  it("a held lock makes a writer fail with exit 2 and writes nothing; a stale lock is taken over with a warning", () => {
    const f = inbox("a.pdf");
    writeFileSync(join(receipts(), ".lock"), JSON.stringify({ pid: 1, at: new Date().toISOString(), command: "receipt add" }));
    const busy = add(f);
    expect(busy.exitCode).toBe(2);
    expect(text(busy)).toMatch(/lock/i);
    expect(existsSync(join(receipts(), "a.pdf"))).toBe(true);
    writeFileSync(join(receipts(), ".lock"), JSON.stringify({ pid: 1, at: "2020-01-01T00:00:00Z", command: "receipt add" }));
    const ok = add(f);
    expect(ok.exitCode, text(ok)).toBe(0);
    expect(text(ok)).toMatch(/stale store lock/i);
    expect(existsSync(join(receipts(), ".lock"))).toBe(false);
  });
});

describe("judge / context / freshness", () => {
  it("applies a judgment, stores a fingerprint, and a decision change makes it stale", () => {
    const { id } = json(add(inbox("a.pdf")));
    const ctx = json(cmdReceiptContext({ ...common(), id, json: true }));
    expect(Object.keys(ctx)).toEqual(expect.arrayContaining(["record", "company_profile", "decisions", "open_questions", "known_merchant", "pack", "inputs_fingerprint"]));
    const r = judge(id);
    expect(r.exitCode, text(r)).toBe(0);
    const out = json(r);
    expect(out).toMatchObject({ id, status: "filed", gl_account: { number: "625710", source: "llm" } }); // a chart account other than the category default
    expect(out.inputs_fingerprint).toBe(ctx.inputs_fingerprint);
    expect(show(id).judgment_freshness).toBe("fresh");
    expect(judge(id).exitCode).toBe(1); // already judged without --rejudge
    writeFileSync(join(ws, "decisions.yaml"), "schema_version: 1\ndecisions:\n  - id: D-001\n    date: \"2026-12-01\"\n    topic: meals\n    decision: Client meals need the guest list.\n    status: settled\n");
    expect(show(id).judgment_freshness).toBe("stale");
    expect(json(cmdReceiptStatus({ ...common(), json: true })).stale_judgments).toBe(1);
    const again = judge(id, JUDGMENT, { rejudge: true });
    expect(again.exitCode, text(again)).toBe(0);
    expect(show(id).judgment_freshness).toBe("fresh");
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("rejects an unknown alert code and a GL account outside the chart unless --allow-custom-gl", () => {
    const { id } = json(add(inbox("a.pdf")));
    expect(judge(id, { ...JUDGMENT, alerts: [{ code: "NOT_A_CODE", message: "x" }] }).exitCode).toBe(1);
    const custom = { ...JUDGMENT, gl_account: { number: "625799" } };
    const refused = judge(id, custom);
    expect(refused.exitCode).toBe(1);
    expect(text(refused)).toContain("--allow-custom-gl");
    const ok = judge(id, custom, { allowCustomGl: true });
    expect(ok.exitCode, text(ok)).toBe(0);
    expect(json(ok).gl_account).toMatchObject({ number: "625799", source: "llm" });
    expect(json(ok).alerts.map((a: any) => a.code)).toContain("GL_CUSTOM");
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("known merchant: prefill sets known_merchant and carries an allowed custom GL account", () => {
    editConfig((d) => d.setIn(["known_merchants"], [{ id: "bistro", name: "Bistro Example", siren: "732829320", category: "restaurant", gl_account: "625799", allow_custom_gl: true, business_link: "Client meals near the office." }]));
    const { id } = json(add(inbox("a.pdf")));
    expect(show(id).record.merchant).toMatchObject({ known_merchant: "bistro", name: "Bistro Example", trade_name: "Bistro Example SAS" });
    const { gl_account: _omit, ...noGl } = JUDGMENT;
    const ctx = json(cmdReceiptContext({ ...common(), id, json: true }));
    expect(ctx.known_merchant).toMatchObject({ id: "bistro" });
    const r = judge(id, noGl);
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r).gl_account).toMatchObject({ number: "625799", source: "known_merchant" });
    expect(json(r).alerts.map((a: any) => a.code)).toContain("GL_CUSTOM");
    expect(show(id).record.judgment.business_context.link).toBe("Client meals near the office.");
    expect(json(r).inputs_fingerprint).toBe(ctx.inputs_fingerprint);
    expect(show(id).judgment_freshness).toBe("fresh");
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });
});

describe("sync", () => {
  it("legal and illegal transitions; synced on every enabled provider makes the record synced", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const set = (o: Record<string, unknown>) => cmdReceiptSyncSet({ ...common(), id, provider: "tiime", json: true, ...o });
    expect(set({ state: "synced" }).exitCode).toBe(1); // no external ref
    expect(set({ state: "blocked", blockerReason: "missing" }).exitCode).toBe(1); // no requested action
    expect(cmdReceiptSyncSet({ ...common(), id, provider: "revolut", state: "synced", externalRef: "R" }).exitCode).toBe(1); // not enabled
    const blocked = set({ state: "blocked", blockerReason: "no matching transaction", requestedAction: "attach manually" });
    expect(blocked.exitCode, text(blocked)).toBe(0);
    expect(json(blocked)).toMatchObject({ provider: "tiime", sync: { state: "blocked" }, status: "filed" });
    const ok = set({ state: "synced", externalRef: "TX-1" });
    expect(ok.exitCode, text(ok)).toBe(0);
    expect(json(ok)).toMatchObject({ sync: { state: "synced", external_ref: "TX-1" }, status: "synced" });
    expect(json(ok).sync.pushed_fingerprint).toMatch(/^sha256:/);
    expect(readFileSync(recordFile(id), "utf8")).toMatch(/^sync:\n  tiime:\n    state: synced$/m); // block style, not `{ ... }`
    expect(set({ state: "pending" }).exitCode).toBe(1); // never un-sync
    expect(json(cmdReceiptList({ ...common(), sync: "tiime:synced", json: true })).count).toBe(1);
    expect(json(cmdReceiptList({ ...common(), sync: "tiime:pending", json: true })).count).toBe(0);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("batch applies good lines and reports bad ones", () => {
    const a = json(add(inbox("a.pdf", "one"))).id;
    const e = clone(EXTRACTION);
    e.document.date = "2026-10-02";
    const b = json(add(inbox("b.pdf", "two"), e)).id;
    const stdin = [
      JSON.stringify({ id: a, provider: "tiime", state: "synced", external_ref: "TX-A" }),
      JSON.stringify({ id: b, provider: "tiime", state: "synced" }),
      JSON.stringify({ id: "rcp_000000000000", provider: "tiime", state: "skipped" }),
      "not json",
    ].join("\n");
    const r = cmdReceiptSyncBatch({ ...common(), input: "-", stdin, json: true });
    expect(r.exitCode).toBe(5);
    const out = json(r);
    expect(out).toMatchObject({ applied: 1, failed: 3 });
    expect(out.results.map((x: any) => x.ok)).toEqual([true, false, false, false]);
    expect(show(a).record.sync.tiime).toMatchObject({ state: "synced", external_ref: "TX-A" });
    expect(cmdReceiptIndex({ ...common(), check: true }).exitCode).toBe(0);
  });

  it("show --for projects what a sync skill pushes", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const r = cmdReceiptShow({ ...common(), id, for: "tiime", json: true });
    expect(r.exitCode, text(r)).toBe(0);
    const p = json(r);
    // Contract: the provider skills read exactly these keys.
    expect(Object.keys(p).sort()).toEqual([
      "amount", "category", "category_label", "comment", "company_amount", "company_currency", "date", "document_number", "document_type",
      "file", "fx", "fx_tolerance_rel", "gl_account", "id", "label", "merchant", "provider", "pushed_fingerprint_now", "review", "short_description", "status", "sync", "vat_lines", "vat_recoverable",
    ]);
    expect(Object.keys(p.merchant).sort()).toEqual(["country", "name", "siren", "siret", "trade_name", "vat_number"]);
    expect(Object.keys(p.review).sort()).toEqual(["blockers", "questions", "warnings"]);
    expect(p).toMatchObject({
      id, provider: "tiime", file: "receipts/2026-11/a.pdf", status: "filed", label: "RESTAURANT", comment: "Client lunch",
      amount: { currency: "EUR", total_incl_tax: 56, total_excl_tax: 50, vat: 6 }, company_amount: 56, company_currency: "EUR", gl_account: "625710",
      review: { blockers: [], questions: [] }, sync: { state: "pending" },
    });
    expect(p.pushed_fingerprint_now).toMatch(/^sha256:/);
    // Revolut needs no enabled provider to preview; an unknown provider is a usage error.
    expect(json(cmdReceiptShow({ ...common(), id, for: "revolut", json: true }))).toMatchObject({ provider: "revolut", label: null });
    expect(cmdReceiptShow({ ...common(), id, for: "qonto", json: true }).exitCode).toBe(2);
    // sync set stores the fingerprint show --for announced: a later edit makes them differ.
    const synced = json(cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "synced", externalRef: "TI-1", json: true }));
    expect(synced.sync.pushed_fingerprint).toBe(p.pushed_fingerprint_now);
    expect(json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true })).pushed_fingerprint_now).toBe(p.pushed_fingerprint_now);
  });

  it("blocked with an external ref keeps the ref (an upload that the provider holds but could not finish)", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const r = cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "blocked", externalRef: "DOC-7", blockerReason: "uploaded, OCR failed", requestedAction: "fill the fields by hand", json: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(show(id).record.sync.tiime).toMatchObject({ state: "blocked", external_ref: "DOC-7", blocker: { reason: "uploaded, OCR failed" } });
    // A later block without a ref keeps the one already stored.
    cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "blocked", blockerReason: "still failing", requestedAction: "retry later" });
    expect(show(id).record.sync.tiime).toMatchObject({ state: "blocked", external_ref: "DOC-7" });
  });

  it("a label override in accountant.yaml changes the label, not the pushed fingerprint", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const before = json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true }));
    editConfig((d) => d.setIn(["providers", "tiime", "labels"], { restaurant: "REPAS AFFAIRES" }));
    expect(checkConfig({ flag: ws, env: NO_ENV }).errors).toEqual([]);
    const after = json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true }));
    expect(after.label).toBe("REPAS AFFAIRES");
    expect(after.pushed_fingerprint_now).toBe(before.pushed_fingerprint_now);
    editConfig((d) => d.setIn(["providers", "tiime", "labels"], { "no-such-category": "X" }));
    expect(checkConfig({ flag: ws, env: NO_ENV }).errors).toEqual(["/providers/tiime/labels/no-such-category: not a taxonomy id"]);
  });

  it("show --for on a record not yet judged: blocked, no label or comment", () => {
    const { id } = json(add(inbox("a.pdf")));
    const p = json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true }));
    expect(p).toMatchObject({ label: null, comment: null, category: null, review: { blockers: ["status_extracted"] } });
  });
});

describe("receipt_integrity: stale versus impossible status (F2)", () => {
  const integrity = () =>
    json(cmdReceiptCheck({ ...common(), all: true, json: true })).results.flatMap((x: { findings: { rule: string; level: string; path: string; message: string }[] }) =>
      x.findings.filter((f) => f.rule === "integrity").map((f) => ({ level: f.level, path: f.path, message: f.message })),
    );

  it("a provider enabled after synced leaves a stale status: a warning, exit 0, refreshed by the next write", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    expect(json(cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "synced", externalRef: "TX-1", json: true })).status).toBe("synced");
    editConfig((d) => d.setIn(["providers", "revolut", "enabled"], true));
    expect(integrity()).toEqual([{ level: "warning", path: "/status", message: expect.stringContaining("stored status synced is stale (today: filed); any receipt write refreshes it") }]);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
    // Any write refreshes it.
    expect(cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ notes: ["checked"] }), json: true }).exitCode).toBe(0);
    expect(integrity()).toEqual([]);
  });

  it("a known merchant added after filing (with a VAT rate the document does not show) leaves a stale status: a warning", () => {
    const { id } = json(add(inbox("a.pdf")));
    expect(json(judge(id)).status).toBe("filed");
    editConfig((d) => d.setIn(["known_merchants"], [{ id: "bistro", name: "Bistro Example", siren: "732829320", vat_rate_pct: 5.5 }]));
    expect(integrity()).toEqual([{ level: "warning", path: "/status", message: expect.stringContaining("stored status filed is stale") }]);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("an impossible status stays an error: synced with no provider synced", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const f = recordFile(id);
    const doc = parseDocument(readFileSync(f, "utf8"));
    doc.set("status", "synced");
    writeFileSync(f, doc.toString());
    expect(integrity()).toEqual([{ level: "error", path: "/status", message: "status synced needs at least one provider with sync state synced" }]);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(1);
  });
});

describe("enrich / gaps", () => {
  it("appends notes and resolutions, keeps YAML comments, and resolves an open alert", () => {
    const e = clone(EXTRACTION);
    e.unreadable = ["document.number"];
    const { id } = json(add(inbox("a.pdf"), e));
    judge(id);
    const file = recordFile(id);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^status:/m, "# checked by hand on paper\nstatus:"));
    const r = cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ notes: ["Guest: a client"], resolve: [{ alert_code: "LOW_EXTRACTION_CONFIDENCE", resolution: "number checked on the paper copy" }] }), json: true });
    expect(r.exitCode, text(r)).toBe(0);
    // Notes and resolutions are judgment inputs: the judgment is now stale, so the record is no longer filed.
    expect(json(r)).toMatchObject({ status: "validated", judgment_freshness: "stale" });
    const rj = judge(id, JUDGMENT, { rejudge: true });
    expect(rj.exitCode, text(rj)).toBe(0);
    expect(json(rj).status).toBe("filed");
    const after = readFileSync(file, "utf8");
    expect(after).toContain("# checked by hand on paper");
    const rec = show(id).record;
    expect(rec.notes).toContain("Guest: a client");
    expect(rec.resolutions).toEqual([expect.objectContaining({ alert_code: "LOW_EXTRACTION_CONFIDENCE", by: "user", at: NOW })]);
    // A second enrich appends, never rewrites history.
    cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ notes: ["Second note"] }) });
    const rec2 = show(id).record;
    expect(rec2.notes.slice(-2)).toEqual(["Guest: a client", "Second note"]);
    expect(rec2.resolutions).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toContain("# checked by hand on paper");
    expect(cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ amounts: {} }) }).exitCode).toBe(1);
    expect(cmdReceiptCheck({ ...common(), all: true }).exitCode).toBe(0);
  });

  it("fx_settlement sets the amount charged: a filed record stays filed and the Tiime question clears", () => {
    const usd = { ...clone(EXTRACTION), merchant: { name: "Example Cloud Inc", country: "US" }, document: { date: "2026-11-04", number: "INV-9" }, amounts: { currency: "USD", total_incl_tax: 108, total_excl_tax: 108, vat_lines: [], payment_method: "card" }, lines: [], fx: null };
    const { id } = json(add(inbox("usd.pdf", "usd"), usd));
    const j = { ...clone(JUDGMENT), category: "software-saas", short_description: "Hosting", gl_account: { number: "651100" }, vat: { status: "no", recoverable_amount: 0 }, alerts: [] };
    const jr = judge(id, j);
    expect(jr.exitCode, text(jr)).toBe(0);
    expect(json(jr).status).toBe("filed");
    const before = json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true }));
    expect(before).toMatchObject({ company_amount: null, review: { questions: ["fx_settlement_missing"] } });

    const enrich = (input: unknown) => cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify(input), json: true });
    const r = enrich({ fx_settlement: { amount: 99.36, source: "bank" } });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r)).toMatchObject({ status: "filed", judgment_freshness: "fresh", changes: ["fx.settlement_amount: null -> 99.36 (bank)"] });
    expect(show(id).record.fx).toMatchObject({ settlement_amount: 99.36, source: "bank" });
    const after = json(cmdReceiptShow({ ...common(), id, for: "tiime", json: true }));
    expect(after).toMatchObject({ company_amount: 99.36, review: { questions: [] } });
    // Same value again: nothing to change. Bad shapes, extra decimals and EUR records are refused.
    expect(json(enrich({ fx_settlement: { amount: 99.36, source: "bank" } })).changes).toEqual([]);
    expect(enrich({ fx_settlement: { amount: 99.36, source: "ecb" } }).exitCode).toBe(1);
    expect(enrich({ fx_settlement: { amount: 99.365, source: "user" } }).exitCode).toBe(1);
    const eur = json(add(inbox("eur.pdf", "eur"))).id;
    expect(cmdReceiptEnrich({ ...common(), id: eur, input: "-", stdin: JSON.stringify({ fx_settlement: { amount: 1, source: "user" } }) }).exitCode).toBe(1);
  });

  it("a re-extraction keeps a settlement learnt from the bank when the document prints none", () => {
    const usd = { ...clone(EXTRACTION), merchant: { name: "Example Cloud Inc", country: "US" }, document: { date: "2026-11-04", number: "INV-9" }, amounts: { currency: "USD", total_incl_tax: 108, total_excl_tax: 108, vat_lines: [], payment_method: "card" }, lines: [], fx: null };
    const { id, path } = json(add(inbox("usd.pdf", "usd"), usd));
    expect(cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ fx_settlement: { amount: 99.36, source: "bank" } }) }).exitCode).toBe(0);
    const again = { ...usd, document: { date: "2026-11-04", number: "INV-9B" } };
    const r = add(path.replace(/\.yaml$/, ".pdf"), again, { reextract: id });
    expect(r.exitCode, text(r)).toBe(0);
    expect(show(id).record).toMatchObject({ document: { number: "INV-9B" }, fx: { settlement_amount: 99.36, source: "bank" } });
  });

  it("gaps groups open questions by theme", () => {
    const e = clone(EXTRACTION);
    e.amounts.total_incl_tax = 57;
    const a = json(add(inbox("a.pdf", "one"), e)).id;
    const b = json(add(inbox("b.pdf", "two"))).id;
    const r = cmdReceiptGaps({ ...common(), json: true });
    expect(r.exitCode).toBe(0);
    const out = json(r);
    const themes = Object.fromEntries(out.themes.map((t: any) => [t.theme, t]));
    expect(themes.TOTALS_MISMATCH.receipts.map((x: any) => x.id)).toEqual([a]);
    expect(themes.not_judged.receipts.map((x: any) => x.id).sort()).toEqual([a, b].sort());
    expect(out.summary).toEqual({ themes: out.themes.length, receipts: 2 });
    expect(json(cmdReceiptGaps({ ...common(), theme: "TOTALS_MISMATCH", json: true })).themes).toHaveLength(1);
  });
});

describe("index", () => {
  it("totals in the company currency; a foreign receipt counts via settlement, an unsettled one is listed", () => {
    const { id } = json(add(inbox("a.pdf", "eur")));
    judge(id);
    const usd = { ...clone(EXTRACTION), merchant: { name: "Example Cloud Inc", country: "US" }, document: { date: "2026-11-04", number: "INV-9" }, amounts: { currency: "USD", total_incl_tax: 108, total_excl_tax: 108, vat_lines: [], payment_method: "card" }, lines: [], fx: { settlement_amount: 99.36, rate: 0.92, rate_date: "2026-11-04" } };
    const settled = add(inbox("usd.pdf", "usd"), usd);
    expect(settled.exitCode, text(settled)).toBe(0);
    const unsettled = { ...clone(usd), document: { date: "2026-11-05", number: "INV-10" }, amounts: { ...usd.amounts, total_incl_tax: 50, total_excl_tax: 50 }, fx: null };
    const u = json(add(inbox("usd2.pdf", "usd2"), unsettled));

    const r = cmdReceiptIndex({ ...common(), json: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r)).toMatchObject({ path: "receipts/_index.yaml", entries: 3, unconverted: 1 });
    const idx = parseYaml(readFileSync(join(receipts(), "_index.yaml"), "utf8")) as any;
    expect(validateReceipt("index", idx)).toEqual([]);
    expect(idx.meta).toMatchObject({ schema_version: "2", currency: "EUR", entries_count: 3 });
    expect(idx.global_totals).toMatchObject({ count: 2, gross_incl_tax: 155.36, vat: 6 });
    expect(idx.unconverted).toEqual([{ id: u.id, currency: "USD", amount: 50 }]);
    expect(cmdReceiptIndex({ ...common(), check: true }).exitCode).toBe(0);
    writeFileSync(join(receipts(), "_index.yaml"), "meta: {}\n");
    expect(cmdReceiptIndex({ ...common(), check: true }).exitCode).toBe(1);
  });
});

describe("list", () => {
  it("--fields with path returns the stored file path, never null", () => {
    const { id } = json(add(inbox("a.pdf")));
    const r = cmdReceiptList({ ...common(), fields: "id,path", json: true });
    expect(json(r).records).toEqual([{ path: "receipts/2026-11/a.yaml", id }]);
    expect(text(cmdReceiptList({ ...common(), fields: "path,id" }))).toContain(`receipts/2026-11/a.yaml  ${id}`);
  });
});

describe("JSON shapes", () => {
  it("every command prints one JSON document with --json", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const shapes: [string, { exitCode: number; out: string[] }, string[]][] = [
      ["inbox", cmdReceiptInbox({ ...common(), json: true }), ["inbox", "count"]],
      ["list", cmdReceiptList({ ...common(), json: true }), ["records", "count", "legacy"]],
      ["show", cmdReceiptShow({ ...common(), id, json: true }), ["path", "judgment_freshness", "record"]],
      ["context", cmdReceiptContext({ ...common(), id, json: true }), ["record", "inputs_fingerprint"]],
      ["status", cmdReceiptStatus({ ...common(), json: true }), ["records", "by_status", "inbox", "stale_judgments", "not_judged", "sync", "legacy", "invalid"]],
      ["gaps", cmdReceiptGaps({ ...common(), json: true }), ["themes", "summary"]],
      ["enrich", cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify({ notes: ["n"] }), json: true }), ["id", "path", "status", "changes", "judgment_freshness"]],
      ["sync set", cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "skipped", json: true }), ["id", "path", "provider", "sync", "status"]],
      ["sync batch", cmdReceiptSyncBatch({ ...common(), input: "-", stdin: "", json: true }), ["results", "applied", "failed"]],
      ["index", cmdReceiptIndex({ ...common(), json: true }), ["path", "entries", "global_totals", "unconverted", "duplicates_excluded"]],
      ["intake", cmdReceiptIntake({ ...common(), paths: [join(root, "nothing.pdf")], json: true }), ["intake", "dry_run"]],
    ];
    for (const [name, r, keys] of shapes) {
      expect(r.out, name).toHaveLength(1);
      expect(Object.keys(JSON.parse(r.out[0]!)), name).toEqual(expect.arrayContaining(keys));
    }
  });

  it("--dry-run writes nothing", () => {
    const f = inbox("a.pdf");
    const r = add(f, EXTRACTION, { dryRun: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r).dry_run).toBe(true);
    expect(listTree(receipts())).toEqual(["a.pdf"]);
  });
});
