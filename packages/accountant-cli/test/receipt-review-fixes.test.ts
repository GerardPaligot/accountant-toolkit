/**
 * Behavior tests for the phase-3 review fixes of the receipt store: lock safety across processes,
 * resolvable alerts, writer refusal on unloadable records, judgment freshness in the status, the
 * judgment-inputs projection, crash-resume markers, inbox robustness, orphan adoption and the
 * smaller contract fixes. Every scenario goes through the command functions (or the real CLI in a
 * child process) and asserts on what a user sees: exit codes, records on disk, status and check.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { cmdInit, cmdSet } from "../src/commands/config.js";
import { cmdReceiptCheck } from "../src/commands/receipt.js";
import {
  addTestHooks, cmdReceiptAdd, cmdReceiptContext, cmdReceiptEnrich, cmdReceiptGaps, cmdReceiptIndex, cmdReceiptInbox, cmdReceiptIntake,
  cmdReceiptJudge, cmdReceiptList, cmdReceiptShow, cmdReceiptStatus, cmdReceiptSyncBatch, cmdReceiptSyncSet,
} from "../src/commands/receipt-store.js";
import { sha256File, withLock } from "../src/receipt/fsx.js";
import { parseYaml } from "../src/yaml.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(PKG, "test", "fixtures", "receipt");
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

function inbox(name: string, content: string | Buffer = `%PDF-1.4 ${name}\n/Type /Page\n%%EOF\n`): string {
  mkdirSync(receipts(), { recursive: true });
  writeFileSync(join(receipts(), name), content);
  return join("receipts", name);
}
const add = (file: string, extraction: unknown = EXTRACTION, extra: Record<string, unknown> = {}) =>
  cmdReceiptAdd({ ...common(), file, extraction: "-", stdin: JSON.stringify(extraction), json: true, ...extra });
const judge = (id: string, judgment: unknown = JUDGMENT, extra: Record<string, unknown> = {}) =>
  cmdReceiptJudge({ ...common(), id, input: "-", stdin: JSON.stringify(judgment), json: true, ...extra });
const enrich = (id: string, body: unknown) => cmdReceiptEnrich({ ...common(), id, input: "-", stdin: JSON.stringify(body), json: true });
const show = (id: string) => json(cmdReceiptShow({ ...common(), id, json: true }));
const status = () => json(cmdReceiptStatus({ ...common(), json: true }));
const checkAll = () => cmdReceiptCheck({ ...common(), all: true, json: true });
const recordFile = (id: string) => join(ws, show(id).path);
const listTree = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listTree(join(dir, e.name)).map((x) => `${e.name}/${x}`) : [e.name])).sort();
function editConfig(fn: (doc: ReturnType<typeof parseDocument>) => void) {
  const p = join(ws, "accountant.yaml");
  const doc = parseDocument(readFileSync(p, "utf8"));
  fn(doc);
  writeFileSync(p, doc.toString());
}
/** Status as every read view reports it: show, list, status counts. */
function viewsAgree(id: string, expected: string) {
  expect(show(id).record.status).toBe(expected);
  expect(json(cmdReceiptList({ ...common(), json: true })).records.find((x: any) => x.id === id).status).toBe(expected);
  expect(status().by_status[expected]).toBeGreaterThanOrEqual(1);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-fixes-")));
  ws = join(root, "ws");
  mkdirSync(ws);
  expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0);
  editConfig((d) => d.setIn(["providers"], { tiime: { enabled: true }, revolut: { enabled: false } }));
});
afterEach(() => {
  delete addTestHooks.crashAfter;
  rmSync(root, { recursive: true, force: true });
});

describe("B1: store lock", () => {
  const lockPath = () => join(receipts(), ".lock");
  const tryLock = (o: Record<string, unknown> = {}) => {
    const warnings: string[] = [];
    let ran = false;
    try {
      withLock(receipts(), () => (ran = true), warnings, { waitMs: 0, ...o });
    } catch {
      // LockError: ran stays false.
    }
    return { ran, warnings };
  };

  it("never takes over a fresh lock, even an unreadable or half-written one", () => {
    mkdirSync(receipts(), { recursive: true });
    writeFileSync(lockPath(), "");
    expect(tryLock()).toEqual({ ran: false, warnings: [] });
    writeFileSync(lockPath(), "{\"pid\": 12");
    expect(tryLock()).toEqual({ ran: false, warnings: [] });
    expect(existsSync(lockPath())).toBe(true);
  });

  it("takes over an unreadable lock only by mtime, and a non-date `at` falls back to mtime", () => {
    mkdirSync(receipts(), { recursive: true });
    writeFileSync(lockPath(), "garbage");
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(lockPath(), old, old);
    const a = tryLock();
    expect(a.ran).toBe(true);
    expect(a.warnings.join("\n")).toMatch(/stale store lock \(unreadable lock file\)/);
    // A live-looking lock with an unparseable date: the (fresh) mtime decides, so it is kept.
    writeFileSync(lockPath(), JSON.stringify({ pid: 1, at: "not a date", command: "receipt add" }));
    expect(tryLock().ran).toBe(false);
    utimesSync(lockPath(), old, old);
    expect(tryLock().ran).toBe(true);
  });

  it("takes over a fresh lock whose process is gone on this host; a live or foreign-host holder keeps it", () => {
    mkdirSync(receipts(), { recursive: true });
    const at = new Date().toISOString();
    writeFileSync(lockPath(), JSON.stringify({ pid: 2 ** 22 + 12345, at, command: "receipt add", host: hostname(), token: "x" }));
    const gone = tryLock();
    expect(gone.ran).toBe(true);
    expect(gone.warnings.join("\n")).toMatch(/process gone/);
    writeFileSync(lockPath(), JSON.stringify({ pid: process.ppid, at, command: "receipt add", host: hostname(), token: "x" }));
    expect(tryLock().ran).toBe(false);
    writeFileSync(lockPath(), JSON.stringify({ pid: 2 ** 22 + 12345, at, command: "receipt add", host: "another-host", token: "x" }));
    expect(tryLock().ran).toBe(false);
  });

  it("only removes its own lock on release", () => {
    const warnings: string[] = [];
    withLock(receipts(), () => writeFileSync(lockPath(), JSON.stringify({ pid: 1, at: new Date().toISOString(), command: "other", token: "theirs" })), warnings, { waitMs: 0 });
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).token).toBe("theirs");
  });

  /** Run the real CLI (from source through tsx) in a child process. */
  const tsxLoader = createRequire(join(PKG, "package.json")).resolve("tsx");
  function cli(args: string[]): Promise<{ code: number; err: string }> {
    return new Promise((done) => {
      const child = spawn(process.execPath, ["--import", tsxLoader, join(PKG, "src", "index.ts"), ...args], { cwd: ws, env: { ...process.env, ACCOUNTANT_WORKSPACE: ws } });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => done({ code: code ?? -1, err }));
    });
  }

  // Ten writers started together, three rounds in one workspace (30 contended adds, ~12 s with the tsx
  // start-up of each child). Against the pre-fix lock the same ten-writer probe reported takeovers of
  // live locks in several of 8 rounds; the rounds also accumulate records so later writers annotate
  // earlier ones (this caught writers stamping updated_at with a clock read before the lock wait).
  it("ten concurrent `receipt add` processes: no takeover, every record written, index consistent", async () => {
    const ext = join(root, "ext.json");
    writeFileSync(ext, JSON.stringify(EXTRACTION));
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 10; i++) inbox(`r${round}-f${i}.pdf`);
      const runs = await Promise.all(Array.from({ length: 10 }, (_, i) => cli(["receipt", "add", `receipts/r${round}-f${i}.pdf`, "--extraction", ext])));
      expect(runs.map((r) => r.code), runs.map((r) => r.err).join("\n")).toEqual(Array(10).fill(0));
      expect(runs.map((r) => r.err).join("\n")).not.toMatch(/took over/);
    }
    const tree = listTree(receipts());
    expect(tree.filter((x) => x.endsWith(".yaml") && x.startsWith("2026-11/"))).toHaveLength(30);
    expect(tree.filter((x) => !x.includes("/")).sort()).toEqual(["_index.yaml"]);
    const ic = cmdReceiptIndex({ ...common(), check: true });
    expect(ic.exitCode, text(ic)).toBe(0);
    const ca = checkAll();
    expect(ca.exitCode, text(ca)).toBe(0);
    expect(status().records).toBe(30);
  }, 60_000);
});

describe("B2: enrich resolve cannot clear finding-backed codes", () => {
  it("refuses to resolve TOTALS_MISMATCH; the record stays needs_review and check --all agrees", () => {
    const e = clone(EXTRACTION);
    e.amounts.total_incl_tax = 60; // Lines and VAT add up to 56.
    const r = add(inbox("a.pdf"), e);
    expect(r.exitCode, text(r)).toBe(0);
    const { id } = json(r);
    expect(json(r).status).toBe("needs_review");
    expect(json(r).review_reasons).toContain("TOTALS_MISMATCH");
    const refused = enrich(id, { resolve: [{ alert_code: "TOTALS_MISMATCH", resolution: "looks fine to me" }] });
    expect(refused.exitCode).toBe(1);
    expect(text(refused)).toContain("receipt add --reextract");
    expect(show(id).record).toMatchObject({ status: "needs_review", resolutions: [] });
    expect(checkAll().exitCode).toBe(1);
  });

  it("a resolution of a non-resolvable code written by hand is ignored by the status", () => {
    const e = clone(EXTRACTION);
    e.amounts.total_incl_tax = 60;
    const { id } = json(add(inbox("a.pdf"), e));
    const file = recordFile(id);
    const doc = parseDocument(readFileSync(file, "utf8"));
    doc.setIn(["resolutions"], [{ alert_code: "TOTALS_MISMATCH", resolution: "hand edit", by: "user", at: NOW }]);
    writeFileSync(file, doc.toString());
    expect(show(id).record.status).toBe("needs_review");
    expect(status().by_status.needs_review).toBe(1);
  });

  it("still resolves a warning-level code and a critical code the pack marks resolvable (DUPLICATE)", () => {
    const f = inbox("a.pdf");
    const { id } = json(add(f));
    inbox("copy.pdf", readFileSync(join(receipts(), "2026-11", "a.pdf")));
    const dup = add("receipts/copy.pdf", EXTRACTION, { keepDuplicate: true });
    expect(json(dup).status).toBe("needs_review");
    const ok = enrich(json(dup).id, { resolve: [{ alert_code: "DUPLICATE", resolution: "two copies of one purchase, kept on purpose" }] });
    expect(ok.exitCode, text(ok)).toBe(0);
    expect(json(ok).review_reasons).not.toContain("DUPLICATE");
    expect(id).toBeTruthy();
  });
});

describe("I1: writers refuse while a record cannot be loaded", () => {
  it("add, judge and index refuse with exit 6 (store blocked, not exit 1) and the path; read commands warn; no duplicate id is written", () => {
    const { id } = json(add(inbox("a.pdf")));
    const file = recordFile(id);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^id: .*$/m, "id: broken"));
    inbox("again.pdf", readFileSync(join(receipts(), "2026-11", "a.pdf")));
    const again = add("receipts/again.pdf");
    expect(again.exitCode).toBe(6);
    expect(json(again)).toMatchObject({ status: "store_blocked", invalid_records: [{ rel: "receipts/2026-11/a.yaml" }] });
    expect(text(again)).toContain("receipts/2026-11/a.yaml");
    expect(text(again)).toContain("receipt check --all");
    expect(existsSync(join(receipts(), "again.pdf"))).toBe(true);
    expect(cmdReceiptIndex({ ...common() }).exitCode).toBe(6);
    const st = cmdReceiptStatus({ ...common(), json: true });
    expect(st.exitCode).toBe(0);
    expect(json(st).invalid_records).toHaveLength(1);
    expect(text(st)).toMatch(/a\.yaml/);
    expect(cmdReceiptIndex({ ...common(), check: true }).err.join("\n")).toMatch(/a\.yaml/);
  });
});

describe("I2 + I3: judgment freshness drives the status; the inputs are the company profile", () => {
  it("a fiscal.vat_regime change stales the judgment and leaves filed; a re-judge files it again", () => {
    const { id } = json(add(inbox("a.pdf")));
    expect(json(judge(id)).status).toBe("filed");
    expect(cmdSet({ workspace: ws, env: NO_ENV, key: "fiscal.vat_regime", value: "ca12_annual" }).exitCode).toBe(0);
    expect(show(id).judgment_freshness).toBe("stale");
    viewsAgree(id, "validated");
    expect(json(cmdReceiptGaps({ ...common(), json: true })).themes.map((t: any) => t.theme)).toContain("stale_judgment");
    const idx = json(cmdReceiptIndex({ ...common(), json: true }));
    expect(idx.global_totals.count).toBe(1);
    expect(idx.global_totals.note).toMatch(/not filed yet/);
    expect(checkAll().exitCode).toBe(0);
    const again = judge(id, JUDGMENT, { rejudge: true });
    expect(json(again).status).toBe("filed");
    viewsAgree(id, "filed");
  });

  it("a synced record with a stale judgment is no longer reported synced", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    expect(json(cmdReceiptSyncSet({ ...common(), id, provider: "tiime", state: "synced", externalRef: "TX-1", json: true })).status).toBe("synced");
    expect(cmdSet({ workspace: ws, env: NO_ENV, key: "fiscal.vat_regime", value: "ca12_annual" }).exitCode).toBe(0);
    viewsAgree(id, "validated");
  });

  it("providers and operator changes do not stale a judgment", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const before = json(cmdReceiptContext({ ...common(), id, json: true })).inputs_fingerprint;
    editConfig((d) => {
      d.setIn(["providers"], { tiime: { enabled: false }, revolut: { enabled: true } });
      d.setIn(["operator", "expertise"], "expert");
    });
    expect(json(cmdReceiptContext({ ...common(), id, json: true })).inputs_fingerprint).toBe(before);
    expect(show(id).judgment_freshness).toBe("fresh");
  });

  it("adding a known merchant that matches the receipt stales its judgment and enters the context", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    editConfig((d) => d.setIn(["known_merchants"], [{ id: "bistro", name: "Bistro Example", category: "restaurant" }]));
    expect(show(id).judgment_freshness).toBe("stale");
    expect(json(cmdReceiptContext({ ...common(), id, json: true })).known_merchant).toMatchObject({ id: "bistro" });
  });
});

describe("I4: crash-resume markers", () => {
  const marker = (sha: string) => join(receipts(), `.add-pending-${sha.slice(0, 16)}.json`);

  it("ignores an empty-object marker and a marker planned for another id or month", () => {
    const f = inbox("a.pdf");
    const sha = sha256File(join(ws, f));
    writeFileSync(marker(sha), "{}");
    const a = add(f);
    expect(a.exitCode, text(a)).toBe(0);
    expect(json(a).warnings.join("\n")).toMatch(/ignored the add marker/);
    expect(existsSync(marker(sha))).toBe(false);

    const g = inbox("b.pdf");
    const shb = sha256File(join(ws, g));
    writeFileSync(marker(shb), JSON.stringify({ id: `rcp_${shb.slice(0, 12)}-d2`, sha256: shb, month: "2025-01", base: "zzz", ext: ".pdf", source: "b.pdf" }));
    const e = clone(EXTRACTION);
    e.document.number = "T-2";
    const b = add(g, e);
    expect(b.exitCode, text(b)).toBe(0);
    expect(json(b)).toMatchObject({ id: `rcp_${shb.slice(0, 12)}`, path: "receipts/2026-11/b.yaml" });
    expect(json(b).warnings.join("\n")).toMatch(/discarded the add marker/);
    expect(existsSync(join(receipts(), "2025-01"))).toBe(false);
    expect(checkAll().exitCode).toBe(0);
  });

  it("status reports an orphaned marker", () => {
    mkdirSync(receipts(), { recursive: true });
    writeFileSync(join(receipts(), ".add-pending-0123456789abcdef.json"), "{}");
    const st = status();
    expect(st.pending_markers).toEqual(["receipts/.add-pending-0123456789abcdef.json"]);
  });
});

describe("I5: non-regular entries in the inbox", () => {
  it("a dangling symlink is skipped with a warning by inbox, status and intake", () => {
    mkdirSync(receipts(), { recursive: true });
    symlinkSync(join(root, "missing.pdf"), join(receipts(), "ghost.pdf"));
    for (const r of [cmdReceiptInbox({ ...common(), json: true }), cmdReceiptStatus({ ...common(), json: true })]) {
      expect(r.exitCode, text(r)).toBe(0);
      expect(r.err.join("\n")).toMatch(/ghost\.pdf.*not a regular file/);
    }
    const src = join(root, "scan.pdf");
    writeFileSync(src, "%PDF-1.4 x\n");
    const intake = cmdReceiptIntake({ ...common(), paths: [src], json: true });
    expect(intake.exitCode, text(intake)).toBe(0);
    expect(json(cmdReceiptInbox({ ...common(), json: true })).count).toBe(1);
  });
});

describe("I6: orphan sources", () => {
  it("add adopts a month-folder copy of the same bytes; status and index --check report orphans", () => {
    mkdirSync(join(receipts(), "2026-11"), { recursive: true });
    const bytes = "%PDF-1.4 orphan\n/Type /Page\n%%EOF\n";
    writeFileSync(join(receipts(), "2026-11", "lost.pdf"), bytes);
    expect(status().orphan_sources).toEqual(["receipts/2026-11/lost.pdf"]);
    expect(cmdReceiptIndex({ ...common(), check: true }).err.join("\n")).toMatch(/lost\.pdf.*orphan/);
    const r = add(inbox("a.pdf", bytes));
    expect(r.exitCode, text(r)).toBe(0);
    expect(json(r)).toMatchObject({ path: "receipts/2026-11/lost.yaml" });
    expect(json(r).warnings.join("\n")).toMatch(/adopted/);
    expect(listTree(receipts())).toEqual(["2026-11/lost.extraction.json", "2026-11/lost.pdf", "2026-11/lost.yaml", "_index.yaml"]);
    expect(status().orphan_sources).toEqual([]);
  });
});

describe("I7: add reports findings as warnings", () => {
  it("--json carries the extraction findings and the possible-duplicate notice in warnings[]", () => {
    const e = clone(EXTRACTION);
    e.amounts.total_incl_tax = 60;
    const r = add(inbox("a.pdf"), e);
    expect(r.exitCode).toBe(0);
    expect(json(r).warnings.join("\n")).toMatch(/TOTALS_MISMATCH/);
    const twin = clone(EXTRACTION);
    twin.document.number = null;
    const base = add(inbox("b.pdf", "%PDF-1.4 b\n"), twin);
    const other = add(inbox("c.pdf", "%PDF-1.4 c\n"), twin);
    expect(json(other).warnings.join("\n")).toMatch(new RegExp(`POSSIBLE_DUPLICATE.*${json(base).id}`));
  });
});

describe("minor fixes", () => {
  it("fuzzy dedup: different document numbers are not duplicates; matches are recorded on both records", () => {
    const a = json(add(inbox("a.pdf", "%PDF-1.4 a\n")));
    const e = clone(EXTRACTION);
    e.document.number = "T-9999";
    const bAdd = json(add(inbox("b.pdf", "%PDF-1.4 b\n"), e));
    expect(bAdd.duplicate_candidates).toEqual([]);
    const same = clone(EXTRACTION);
    same.document.number = null;
    const c = json(add(inbox("c.pdf", "%PDF-1.4 c\n"), same));
    const b = show(bAdd.id).record;
    // c has no number, so it matches both a and b; a and b carry different numbers and do not match.
    expect(c.duplicate_candidates).toEqual([a.id, b.id].sort());
    expect(show(a.id).record.duplicate_candidates).toEqual([c.id]);
    expect(b.duplicate_candidates).toEqual([c.id]);
    expect(checkAll().exitCode).toBe(0);
  });

  it("sync set --force --reason un-syncs or changes the ref and logs it; without them it is refused", () => {
    const { id } = json(add(inbox("a.pdf")));
    judge(id);
    const set = (x: Record<string, unknown>) => cmdReceiptSyncSet({ ...common(), id, provider: "tiime", json: true, ...x });
    expect(set({ state: "synced", externalRef: "TX-1" }).exitCode).toBe(0);
    expect(set({ state: "synced", externalRef: "TX-2" }).exitCode).toBe(1);
    expect(set({ state: "pending" }).exitCode).toBe(1);
    expect(set({ state: "pending", force: true }).exitCode).toBe(1); // --force needs --reason
    const moved = set({ state: "synced", externalRef: "TX-2", force: true, reason: "pushed twice, kept the second entry" });
    expect(moved.exitCode, text(moved)).toBe(0);
    expect(show(id).record.sync.tiime).toMatchObject({ state: "synced", external_ref: "TX-2" });
    const un = set({ state: "pending", force: true, reason: "deleted at the provider" });
    expect(un.exitCode, text(un)).toBe(0);
    const rec = show(id).record;
    expect(rec.sync.tiime).toMatchObject({ state: "pending", external_ref: null });
    expect(rec.notes.join("\n")).toMatch(/TX-1.*pushed twice/s);
    expect(rec.notes.join("\n")).toMatch(/TX-2.*deleted at the provider/s);
    const batch = cmdReceiptSyncBatch({ ...common(), input: "-", stdin: `${JSON.stringify({ id, provider: "tiime", state: "synced", external_ref: "TX-3" })}\n`, json: true });
    expect(batch.exitCode, text(batch)).toBe(0);
    expect(checkAll().exitCode).toBe(0);
  });

  it("intake and add sanitize names: no leading dot, capped length", () => {
    const long = `..${"x".repeat(200)} name!.PDF`;
    const src = join(root, long);
    writeFileSync(src, "%PDF-1.4 long\n");
    const r = cmdReceiptIntake({ ...common(), paths: [src], json: true });
    expect(r.exitCode, text(r)).toBe(0);
    const dest: string = json(r).intake[0].dest;
    const name = dest.replace(/^receipts\//, "");
    expect(name.startsWith(".")).toBe(false);
    expect(name.endsWith(".pdf")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(120);
    const a = add(dest);
    expect(a.exitCode, text(a)).toBe(0);
    expect(json(a).path.length).toBeLessThanOrEqual(130);
  });

  it("add takes the inbox file when the same relative name also exists outside the inbox", () => {
    const f = inbox("a.pdf");
    // From the workspace's parent, receipts/a.pdf names a file outside the inbox first (cwd-relative),
    // then the inbox file (workspace-relative): the inbox one is filed.
    mkdirSync(join(root, "receipts"));
    writeFileSync(join(root, "receipts", "a.pdf"), "%PDF-1.4 other\n");
    const r = cmdReceiptAdd({ ...common(), cwd: root, file: "receipts/a.pdf", extraction: "-", stdin: JSON.stringify(EXTRACTION), json: true });
    expect(r.exitCode, text(r)).toBe(0);
    expect(existsSync(join(ws, f))).toBe(false);
    expect(existsSync(join(root, "receipts", "a.pdf"))).toBe(true);
    expect(show(json(r).id).record.file.sha256).toBe(sha256File(join(receipts(), "2026-11", "a.pdf")));
  });

  it("show <path> of a v1 record through a symlinked workspace path exits 3", () => {
    mkdirSync(join(receipts(), "2026-10"), { recursive: true });
    copyFileSync(join(FIX, "v1-record.yaml"), join(receipts(), "2026-10", "old.yaml"));
    const link = join(root, "link");
    symlinkSync(ws, link);
    const r = cmdReceiptShow({ ...common(), id: join(link, "receipts", "2026-10", "old.yaml") });
    expect(r.exitCode).toBe(3);
  });

  it("index currency comes from fiscal.currency, else the country default", () => {
    const { id } = json(add(inbox("a.pdf")));
    expect(json(cmdReceiptIndex({ ...common(), json: true })).path).toBe("receipts/_index.yaml");
    expect((parseYaml(readFileSync(join(receipts(), "_index.yaml"), "utf8")) as any).meta.currency).toBe("EUR");
    expect(id).toBeTruthy();
  });

  it("a reextract that moves months and crashes after the new record leaves a state status reports and writes refuse", () => {
    const { id } = json(add(inbox("a.pdf")));
    const e = clone(EXTRACTION);
    e.document.date = "2026-10-30";
    addTestHooks.crashAfter = "record";
    expect(() => cmdReceiptAdd({ ...common(), file: "receipts/2026-11/a.pdf", reextract: id, extraction: "-", stdin: JSON.stringify(e), json: true })).toThrow(/simulated crash/);
    delete addTestHooks.crashAfter;
    const st = status();
    expect(st.invalid_records.map((x: any) => x.message).join("\n")).toMatch(new RegExp(`duplicate id ${id}`));
    expect(existsSync(join(receipts(), "2026-11", "a.pdf"))).toBe(true); // The source was not moved yet.
    expect(judge(id).exitCode).toBe(6);
  });

  it("the enrich no-op payload has the same shape as a change", () => {
    const { id } = json(add(inbox("a.pdf")));
    const noop = json(enrich(id, {}));
    const change = json(enrich(id, { notes: ["n"] }));
    expect(Object.keys(noop).sort()).toEqual(Object.keys(change).sort());
  });
});
