/**
 * Receipt store commands (design §5, phase 3): the CLI is the only writer of receipt records.
 * Every write takes receipts/.lock, writes atomically, recomputes status through receipt/status.ts
 * and regenerates receipts/_index.yaml (unless --no-index or --dry-run).
 *
 * Exit codes: 0 ok; 1 validation error (nothing written); 2 usage or I/O; 3 needs migrate (v1
 * records present); 4 exact duplicate refused; 5 id not found; 6 store blocked (a record cannot be loaded).
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { EXIT } from "../config/check.js";
import { defaultCurrency, getPath } from "../config/model.js";
import { loadRecords, recordList } from "../config/records.js";
import { indexMerchants, isKnownMerchant, matchMerchant, type KnownMerchant, type MerchantIndex } from "../receipt/merchants.js";
import { validateReceipt } from "../receipt/schema.js";
import { checkExtraction } from "../receipt/rules.js";
import { atomicCopy, atomicWrite, LockError, sha256File, sha256Of, withLock } from "../receipt/fsx.js";
import { duplicateId, ID_PATTERN, mimeOf, normalizedExt, pageCount, recordId, safeFileName, sanitizeBase, uniqueBase } from "../receipt/ids.js";
import { findRecord, inboxEntries, realPath, storeHealth, INDEX_FILE, MONTH_DIR, receiptsDir, renderRecord, resolveTarget, scanStore, updateRecordText, type StoreScan, type StoredRecord } from "../receipt/store.js";
import { enabledProviders, evaluate, isResolvable, PROVIDERS, type Provider, type StatusContext } from "../receipt/status.js";
import { factsFromExtraction } from "../receipt/build.js";
import { contextBundle, inputsFingerprint, judgmentProfile, type JudgmentFreshness, type WorkspaceInputs } from "../receipt/context.js";
import { applyJudgment, judgmentInputErrors } from "../receipt/judge.js";
import { addCandidate, exactDuplicates, fuzzyDuplicates } from "../receipt/dedup.js";
import { buildIndex, indexIsCurrent, renderIndex } from "../receipt/index-builder.js";
import { applyEnrich, enrichInputErrors, type EnrichInput } from "../receipt/enrich.js";
import { collectGaps } from "../receipt/gaps.js";
import { PackError } from "../receipt/pack.js";
import { loadProviderMapping } from "../receipt/providers.js";
import { forcedNote, needsForce, nextSyncState, projection, projectionFingerprint, SYNC_STATES, type SyncRequest, type SyncStateName } from "../receipt/sync.js";
import { done, isEnv, loadEnv, todayUtc, type Common, type ReceiptEnv } from "./receipt.js";
import type { CmdResult } from "./config.js";
import type { Extraction, Judgment, ReceiptV2 } from "../receipt/types.generated.js";

// ─── Session ───────────────────────────────────────────────────────────────

export interface StoreOptions extends Common {
  json?: boolean;
  dryRun?: boolean;
  noIndex?: boolean;
  /** Text of stdin when an input is "-" (read by the CLI entry point). */
  stdin?: string;
  /** Test overrides. */
  today?: string;
  now?: string;
  lockWaitMs?: number;
}

export interface Session {
  env: ReceiptEnv;
  ws: string;
  cwd: string;
  today: string;
  now: string;
  merchantList: KnownMerchant[];
  merchants: MerchantIndex;
  inputs: WorkspaceInputs;
  decisions: { id: string; decision: string; date?: string }[];
  enabled: Provider[];
}

export function openSession(o: StoreOptions): Session | CmdResult {
  const env = loadEnv(o);
  if (!isEnv(env)) return env;
  const cfg = env.config;
  const merchantList = (Array.isArray(cfg.known_merchants) ? cfg.known_merchants : []).filter(isKnownMerchant);
  let decisions: any[] = [];
  let openQuestions: any[] = [];
  try {
    decisions = recordList(loadRecords(env.workspace, cfg, "decisions").data, "decisions");
    openQuestions = recordList(loadRecords(env.workspace, cfg, "open_questions").data, "open_questions");
  } catch (e) {
    return done(EXIT.notFound, [], [`error: cannot read the decisions / open questions files: ${(e as Error).message.split("\n")[0]}`]);
  }
  const now = o.now ?? clockNow();
  return {
    env,
    ws: env.workspace,
    cwd: o.cwd ?? process.cwd(),
    today: o.today ?? todayUtc(),
    now,
    merchantList,
    merchants: indexMerchants(merchantList),
    inputs: { profile: judgmentProfile(cfg), decisions, openQuestions },
    decisions,
    enabled: enabledProviders(cfg),
  };
}

export const isSession = (x: Session | CmdResult): x is Session => "inputs" in x;

/**
 * The known merchant of a record: the stored match when it still exists in accountant.yaml, else a
 * fresh match of the record's merchant facts against the current known_merchants (I3), so adding a
 * matching merchant changes the context bundle and the fingerprint of the records it matches.
 */
export function merchantOf(s: Session, r: ReceiptV2): KnownMerchant | null {
  const stored = r.merchant.known_merchant ? s.merchantList.find((m) => m.id === r.merchant.known_merchant) : undefined;
  if (stored) return stored;
  const m = r.merchant;
  return matchMerchant(s.merchants, { name: m.name, trade_name: m.trade_name, vat_number: m.vat_number, siren: m.siren })?.merchant ?? null;
}

/** Status context of a record; with `fresh` the judgment counts as fresh (judge stores the new fingerprint). */
export function statusCtx(s: Session, r: ReceiptV2, fresh = false): StatusContext {
  const merchant = merchantOf(s, r);
  return {
    pack: s.env.pack,
    fiscal: s.env.fiscal,
    today: s.today,
    enabledProviders: s.enabled,
    merchant,
    ...(fresh ? {} : { fingerprint: (x: ReceiptV2) => inputsFingerprint(x, s.inputs, merchant, s.env.pack) }),
  };
}
const legacyHint = (n: number) => `${n} receipt v1 record(s) found: run \`accountant migrate\` to convert them`;

/** Recompute status, then validate the full record against the v2 schema. */
function finalize(s: Session, r: ReceiptV2, fresh = false): { record: ReceiptV2; issues: string[]; freshness: JudgmentFreshness } {
  const ev = evaluate(r, statusCtx(s, r, fresh));
  return { record: ev.record, freshness: ev.freshness, issues: validateReceipt("record", ev.record).map((i) => `${i.path || "/"} ${i.message}`) };
}

/** The record as the current workspace sees it (status, alerts, freshness recomputed in memory). */
export const current = (s: Session, r: ReceiptV2) => evaluate(r, statusCtx(s, r));

/** Text of an input file, or of stdin when the path is "-". */
function readText(o: StoreOptions, path: string | undefined, what: string): { text: string } | CmdResult {
  if (!path) return done(EXIT.notFound, [], [`error: ${what} is required (a file, or - for stdin)`]);
  if (path === "-") {
    if (o.stdin === undefined) return done(EXIT.notFound, [], [`error: ${what} is - but nothing was given on stdin`]);
    return { text: o.stdin };
  }
  const p = resolve(o.cwd ?? process.cwd(), path);
  if (!existsSync(p)) return done(EXIT.notFound, [], [`error: ${p}: no such file`]);
  return { text: readFileSync(p, "utf8") };
}

function readInput(o: StoreOptions, path: string | undefined, what: string): { value: unknown } | CmdResult {
  const t = readText(o, path, what);
  if (isResult(t)) return t;
  try {
    return { value: JSON.parse(t.text) };
  } catch (e) {
    return done(EXIT.invalid, [], [`error: ${what} is not valid JSON: ${(e as Error).message}`]);
  }
}

const isResult = (x: unknown): x is CmdResult => !!x && typeof x === "object" && "exitCode" in x;

/** Company currency of the index: fiscal.currency, else the country default, else the pack asset currency, else null. */
export const companyCurrency = (s: Session): string | null => s.env.fiscal.currency ?? defaultCurrency(s.env.fiscal.country) ?? s.env.pack.pack.asset?.currency ?? null;

/** Build the index from a scan, on statuses recomputed for the current workspace (same view as `status`). */
function rebuildIndex(s: Session, scan: StoreScan) {
  const records = scan.records.map((r) => ({ rel: r.rel, data: current(s, r.data).record }));
  return buildIndex(records, { currency: companyCurrency(s), pack: s.env.pack, generatedAt: s.now });
}

/** Rescan (under the lock held by the caller) and write receipts/_index.yaml. */
function writeIndex(s: Session) {
  const idx = rebuildIndex(s, scanStore(s.ws));
  atomicWrite(join(receiptsDir(s.ws), INDEX_FILE), renderIndex(idx));
  return idx;
}

const invalidList = (scan: StoreScan) => scan.invalid.map((i) => `  ${i.rel}: ${i.message}`);

/**
 * Run a write under the store lock. v1 records block every write (exit 3); records that fail to load
 * (unparsable, schema-invalid, duplicate id) block every write too (exit 6, I1), since a writer that
 * cannot see them could file a second record with the same id or bytes. Exit 6 is distinct from exit 1
 * so a caller never mistakes a blocked store for an input to fix and retry. The index is regenerated
 * after a successful, non-dry-run write unless --no-index.
 */
export const clockNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function writeOp(o: StoreOptions, command: string, body: (s: Session, scan: StoreScan, warnings: string[]) => CmdResult): CmdResult {
  const opened = openSession(o);
  if (!isSession(opened)) return opened;
  const warnings: string[] = [];
  try {
    const r = withLock(receiptsDir(opened.ws), () => {
      // Read the clock once the lock is held: a writer that waited must not stamp updated_at earlier
      // than the created_at of a record another writer filed meanwhile.
      const s: Session = o.now ? opened : { ...opened, now: clockNow() };
      const scan = scanStore(s.ws);
      if (scan.legacy.length > 0) return done(EXIT.needsMigrate, [], [`error: ${legacyHint(scan.legacy.length)} before writing receipts.`]);
      if (scan.invalid.length > 0) {
        return done(EXIT.storeBlocked, o.json ? [JSON.stringify({ status: "store_blocked", invalid_records: scan.invalid })] : [], [`error: ${scan.invalid.length} receipt record(s) cannot be loaded; fix or remove them before writing (see \`accountant receipt check --all\`):`, ...invalidList(scan)]);
      }
      const res = body(s, scan, warnings);
      if (res.exitCode === EXIT.ok && !o.dryRun && !o.noIndex) writeIndex(s);
      return res;
    }, warnings, { waitMs: o.lockWaitMs, command: `receipt ${command}` });
    return { ...r, err: [...warnings, ...r.err] };
  } catch (e) {
    if (e instanceof LockError) return done(EXIT.notFound, [], [...warnings, `error: ${e.message}`]);
    throw e;
  }
}

function emitJsonOrText(o: StoreOptions, exitCode: number, payload: unknown, text: string[], err: string[] = []): CmdResult {
  return done(exitCode, o.json ? [JSON.stringify(payload)] : text, err);
}

/** Workspace-relative path; through realpath when p was given via another spelling of a symlinked root. */
const relTo = (s: Session, p: string) => (p.startsWith(`${s.ws}/`) ? relative(s.ws, p) : relative(realPath(s.ws), realPath(p)));

// ─── intake / inbox ────────────────────────────────────────────────────────

export interface IntakeOptions extends StoreOptions {
  paths: string[];
  move?: boolean;
}

/** Copy (or move) files into the receipts/ inbox. Exact duplicates of a record or an inbox file are skipped. */
export function cmdReceiptIntake(o: IntakeOptions): CmdResult {
  if (!o.paths?.length) return done(EXIT.notFound, [], ["error: give at least one file to intake"]);
  return writeOp({ ...o, noIndex: true }, "intake", (s, scan, warnings) => {
    const root = receiptsDir(s.ws);
    const known = new Map<string, string>(scan.records.flatMap((r) => (r.data.file.sha256 ? [[r.data.file.sha256, r.data.id] as [string, string]] : [])));
    const inbox = inboxEntries(s.ws);
    warnings.push(...skippedWarnings(inbox.skipped));
    for (const f of inbox.files) known.set(sha256File(join(root, f)), `inbox:${f}`);
    const results: { source: string; dest: string | null; status: "added" | "duplicate" | "error"; duplicate_of?: string; message?: string }[] = [];
    for (const p of o.paths) {
      // Relative to the cwd, else to the workspace root (as `add` resolves its file).
      const src = [resolve(s.cwd, p), resolve(s.ws, p)].find(isFile);
      if (!src) {
        results.push({ source: p, dest: null, status: "error", message: "no such file" });
        continue;
      }
      const sha = sha256File(src);
      const dup = known.get(sha);
      if (dup) {
        results.push({ source: p, dest: null, status: "duplicate", duplicate_of: dup });
        continue;
      }
      const name = safeFileName(basename(src));
      let dest = join(root, name);
      for (let n = 2; existsSync(dest); n++) dest = join(root, name.replace(/(\.[^.]*)?$/, `-${n}$1`));
      if (!o.dryRun) {
        atomicCopy(src, dest);
        if (o.move) unlinkSync(src);
      }
      known.set(sha, `inbox:${basename(dest)}`);
      results.push({ source: p, dest: relTo(s, dest), status: "added" });
    }
    const failed = results.some((r) => r.status === "error");
    return emitJsonOrText(o, failed ? EXIT.notFound : EXIT.ok, { intake: results, dry_run: !!o.dryRun }, results.map((r) => `${r.status.padEnd(9)} ${r.source}${r.dest ? ` -> ${r.dest}` : ""}${r.duplicate_of ? ` (same bytes as ${r.duplicate_of})` : ""}${r.message ? `: ${r.message}` : ""}`));
  });
}

const skippedWarnings = (skipped: string[]) => skipped.map((f) => `warning: receipts/${f} is not a regular file (dangling symlink?); skipped`);

/** List inbox files with their sha256 and any record that already has the same bytes. */
export function cmdReceiptInbox(o: StoreOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const { s, scan } = r;
  const root = receiptsDir(s.ws);
  const inbox = inboxEntries(s.ws);
  const items = inbox.files.map((f) => {
    const p = join(root, f);
    const sha = sha256File(p);
    return { name: f, path: relTo(s, p), bytes: statSync(p).size, mime: mimeOf(f), sha256: sha, duplicate_of: exactDuplicates(scan.records, sha)[0]?.data.id ?? null };
  });
  const err = [...r.err, ...skippedWarnings(inbox.skipped)];
  return emitJsonOrText(o, EXIT.ok, { inbox: items, count: items.length }, [...items.map((i) => `${i.path}  ${i.bytes} B${i.duplicate_of ? `  duplicate of ${i.duplicate_of}` : ""}`), `${items.length} file(s) in the inbox`], err);
}

// ─── add ───────────────────────────────────────────────────────────────────

export interface AddOptions extends StoreOptions {
  file: string;
  extraction?: string;
  keepDuplicate?: boolean;
  reextract?: string;
}

/** Test seam: simulate a crash after a step of the add sequence. Never set outside tests. */
export const addTestHooks: { crashAfter?: "copy" | "extraction" | "record" | "move" } = {};

function crash(step: NonNullable<typeof addTestHooks.crashAfter>): void {
  if (addTestHooks.crashAfter === step) throw new Error(`simulated crash after ${step}`);
}

interface PendingAdd {
  id: string;
  sha256: string;
  month: string;
  base: string;
  ext: string;
  source: string;
}

const pendingPath = (root: string, sha: string) => join(root, `.add-pending-${sha.slice(0, 16)}.json`);

/** The crash-resume marker for these bytes: a well-formed plan, a problem (malformed), or nothing. */
function readPending(root: string, sha: string): { plan: PendingAdd | null; problem: string | null } {
  const path = pendingPath(root, sha);
  if (!existsSync(path)) return { plan: null, problem: null };
  let v: any;
  try {
    v = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { plan: null, problem: "not valid JSON" };
  }
  const str = (k: string) => typeof v?.[k] === "string";
  if (!v || typeof v !== "object" || !["id", "sha256", "month", "base", "ext", "source"].every(str)) return { plan: null, problem: "missing or non-string fields" };
  if (v.sha256 !== sha) return { plan: null, problem: "sha256 does not match the file" };
  if (!ID_PATTERN.test(v.id) || !MONTH_DIR.test(v.month) || !/^[a-z0-9][a-z0-9._-]{0,119}$/.test(v.base) || !/^(\.[a-z0-9]{1,10})?$/.test(v.ext)) return { plan: null, problem: "id, month, base or ext out of range" };
  return { plan: v as PendingAdd, problem: null };
}

/** A month-folder file with these bytes and extension that no record references (adopted by `add`, I6). */
function orphanBase(monthDir: string, sha: string, ext: string, scan: StoreScan): string | null {
  if (!existsSync(monthDir)) return null;
  const referenced = new Set(scan.records.filter((r) => r.dir === monthDir).map((r) => r.data.file.name));
  for (const f of readdirSync(monthDir).sort()) {
    if (f.startsWith(".") || referenced.has(f) || normalizedExt(f) !== ext || f.length === ext.length) continue;
    const base = f.slice(0, f.length - ext.length);
    if (existsSync(join(monthDir, `${base}.yaml`))) continue;
    try {
      if (statSync(join(monthDir, f)).isFile() && sha256File(join(monthDir, f)) === sha) return base;
    } catch {
      // Unreadable entry: not adoptable.
    }
  }
  return null;
}

/** Record `id` as a possible duplicate on each candidate too (symmetric relation); idempotent. */
function annotateCandidates(s: Session, scan: StoreScan, id: string, candidates: readonly string[], notices: string[]): void {
  for (const c of candidates) {
    const rec = findRecord(scan, c);
    if (!rec) continue;
    const next = addCandidate(rec.data.duplicate_candidates, id);
    if (!next) continue;
    const fin = finalize(s, { ...structuredClone(rec.data), duplicate_candidates: next, updated_at: s.now });
    if (fin.issues.length > 0) {
      notices.push(`warning: could not mark ${c} as a possible duplicate of ${id}: ${fin.issues[0]}`);
      continue;
    }
    const text = updateRecordText(rec.text, fin.record);
    atomicWrite(rec.path, text);
    rec.text = text;
    rec.data = fin.record;
  }
}

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * File one inbox document with its pass-1 extraction. Order: write a plan marker, copy the source into
 * the month folder (verified by sha256), write the raw extraction, write the record, mark the
 * candidates, remove the marker, remove the inbox file. A re-run after a crash finishes the same plan:
 * the marker is used only when it matches what this run computes (id, month, ext and a base whose
 * file is absent or has these bytes); an unreferenced month-folder copy of the same bytes is adopted.
 * A record with error findings is filed as needs_review (exit 0): `add` files it, `check` flags it.
 */
export function cmdReceiptAdd(o: AddOptions): CmdResult {
  if (!o.file) return done(EXIT.notFound, [], ["error: give the inbox file to add"]);
  return writeOp(o, "add", (s, scan) => {
    const root = receiptsDir(s.ws);
    const notices: string[] = [];
    // Relative to the cwd, else to the workspace root (as record targets are): the first candidate in the inbox wins.
    const existing = [...new Set([resolve(s.cwd, o.file), resolve(s.ws, o.file)])].filter(isFile);
    const inInbox = (p: string) => realPath(dirname(p)) === realPath(root);
    const src = o.reextract ? existing[0] : existing.find(inInbox);
    if (!src) {
      if (existing.length > 0) return done(EXIT.notFound, [], [`error: ${existing[0]} is not in the inbox (${root}/); run \`accountant receipt intake ${o.file}\` first`]);
      return done(EXIT.notFound, [], [`error: ${o.file}: no such file (relative to ${s.cwd} or the workspace)`]);
    }
    const input = readInput(o, o.extraction, "--extraction");
    if (isResult(input)) return input;
    const issues = validateReceipt("extraction", input.value);
    if (issues.length > 0) return done(EXIT.invalid, o.json ? [JSON.stringify({ status: "invalid", errors: issues })] : [], issues.map((i) => `error: extraction ${i.path || "/"}: ${i.message}`));
    const extraction = input.value as Extraction;
    const built = factsFromExtraction(extraction, { pack: s.env.pack, fiscal: s.env.fiscal, merchants: s.merchants });
    if (built.errors.length > 0) return done(EXIT.invalid, [], built.errors.map((e) => `error: ${e}`));
    for (const f of checkExtraction(extraction, { pack: s.env.pack, fiscal: s.env.fiscal, today: s.today })) {
      notices.push(`${f.level}: extraction ${f.rule}${f.code ? ` ${f.code}` : ""} ${f.path || "/"}: ${f.message}`);
    }

    const bytes = readFileSync(src);
    const sha = sha256Of(bytes);
    const month = extraction.document.date.slice(0, 7);
    if (!MONTH_DIR.test(month)) return done(EXIT.invalid, [], [`error: document.date ${extraction.document.date} has no valid month`]);
    if (o.reextract) return reextract(o, s, scan, src, sha, extraction, built, notices);

    const marker = readPending(root, sha);
    if (marker.problem) notices.push(`warning: ignored the add marker ${relTo(s, pendingPath(root, sha))} (${marker.problem}); re-planned`);
    const plan = marker.plan;
    const resumed = plan ? findRecord(scan, plan.id) : null;
    if (plan && resumed && resumed.data.file.sha256 === sha) {
      // A previous run wrote the record and crashed before removing the inbox file: finish it.
      if (!o.dryRun) {
        annotateCandidates(s, scan, resumed.data.id, resumed.data.duplicate_candidates, notices);
        unlinkSync(pendingPath(root, sha));
        unlinkSync(src);
      }
      notices.push(`warning: finished an interrupted add of ${plan.id}`);
      return addResult(o, s, resumed.data, resumed.path, notices, true, !!o.dryRun);
    }
    const dups = exactDuplicates(scan.records, sha);
    let duplicateOf: string | null = null;
    let id: string;
    if (dups.length > 0) {
      if (!o.keepDuplicate) {
        const d = dups[0]!;
        const msg = `exact duplicate of ${d.data.id} (${d.rel}); ${relTo(s, src)} stays in the inbox. Pass --keep-duplicate to file it anyway.`;
        return done(EXIT.duplicate, o.json ? [JSON.stringify({ status: "duplicate", duplicate_of: d.data.id, path: d.rel, file: relTo(s, src) })] : [], [`error: ${msg}`]);
      }
      const original = dups.find((d) => d.data.duplicate_of === null) ?? dups[0]!;
      duplicateOf = original.data.duplicate_of ?? original.data.id;
      id = duplicateId(duplicateOf, (x) => !!findRecord(scan, x));
    } else id = recordId(sha, (x) => findRecord(scan, x)?.data.file.sha256 ?? null);

    const monthDir = join(root, month);
    const ext = normalizedExt(src);
    const fileOk = (b: string) => !existsSync(join(monthDir, `${b}.yaml`)) && (!existsSync(join(monthDir, `${b}${ext}`)) || sha256File(join(monthDir, `${b}${ext}`)) === sha);
    let base: string;
    if (plan && plan.id === id && plan.month === month && plan.ext === ext && fileOk(plan.base)) base = plan.base;
    else {
      if (plan) notices.push(`warning: discarded the add marker for ${plan.id} (${plan.month}/${plan.base}${plan.ext}): it does not match this add (${id}, ${month}); re-planned`);
      const adopted = orphanBase(monthDir, sha, ext, scan);
      if (adopted) notices.push(`warning: adopted ${relTo(s, join(monthDir, `${adopted}${ext}`))} (same bytes, no record) as the source of ${id}`);
      base = adopted ?? uniqueBase(monthDir, sanitizeBase(basename(src)), ext);
    }
    const mime = mimeOf(src);
    const record: ReceiptV2 = {
      schema_version: 2,
      id,
      status: "extracted",
      review_reasons: [],
      created_at: s.now,
      updated_at: s.now,
      file: { name: `${base}${ext}`, original_name: basename(src), sha256: sha, bytes: bytes.length, pages: pageCount(bytes, mime), mime },
      ...built.facts,
      provenance: { source: "llm-extraction", extraction_file: `${base}.extraction.json`, extractor: { model: extraction.extractor?.model ?? null, run_at: s.now }, confidence: built.confidence, judgment: null },
      judgment: null,
      alerts: [],
      duplicate_of: duplicateOf,
      duplicate_candidates: [],
      resolutions: [],
      notes: built.notes,
      sync: {},
    };
    record.duplicate_candidates = duplicateOf ? [] : fuzzyDuplicates(scan.records, record);
    if (record.duplicate_candidates.length > 0) notices.push(`warning: POSSIBLE_DUPLICATE: same merchant, date and total as ${record.duplicate_candidates.join(", ")}`);
    const fin = finalize(s, record);
    if (fin.issues.length > 0) return done(EXIT.invalid, [], fin.issues.map((i) => `error: record ${i}`));
    const recPath = join(monthDir, `${base}.yaml`);
    if (o.dryRun) return addResult(o, s, fin.record, recPath, notices, false, true);

    const next: PendingAdd = { id, sha256: sha, month, base, ext, source: basename(src) };
    atomicWrite(pendingPath(root, sha), JSON.stringify(next));
    const dest = join(monthDir, `${base}${ext}`);
    if (!existsSync(dest)) atomicCopy(src, dest);
    if (sha256File(dest) !== sha) throw new Error(`copy of ${src} to ${dest} does not match its sha256`);
    crash("copy");
    atomicWrite(join(monthDir, `${base}.extraction.json`), `${JSON.stringify(extraction, null, 2)}\n`);
    crash("extraction");
    atomicWrite(recPath, renderRecord(fin.record));
    crash("record");
    annotateCandidates(s, scan, id, fin.record.duplicate_candidates, notices);
    // Marker first: a crash now leaves the inbox file, which a re-run refuses as an exact duplicate.
    unlinkSync(pendingPath(root, sha));
    unlinkSync(src);
    return addResult(o, s, fin.record, recPath, notices, !!plan && base === plan.base);
  });
}

/** `add` result. `notices` (extraction findings, POSSIBLE_DUPLICATE, resume notes) go to warnings[] with --json, to stderr otherwise. */
function addResult(o: StoreOptions, s: Session, r: ReceiptV2, path: string, notices: string[], resumed: boolean, dryRun = false): CmdResult {
  const payload = { id: r.id, path: relTo(s, path), status: r.status, review_reasons: r.review_reasons, alerts: r.alerts, warnings: notices, duplicate_of: r.duplicate_of, duplicate_candidates: r.duplicate_candidates, ...(resumed ? { resumed: true } : {}), ...(dryRun ? { dry_run: true } : {}) };
  const text = [
    `${dryRun ? "would file" : "filed"} ${r.id} -> ${relTo(s, path)} (${r.status}${r.review_reasons.length ? `: ${r.review_reasons.join(", ")}` : ""})`,
    ...r.alerts.map((a) => `  ${a.severity} ${a.code}: ${a.message}`),
  ];
  return emitJsonOrText(o, EXIT.ok, payload, text, o.json ? [] : notices);
}

/**
 * --reextract <id>: new facts for the same bytes; the judgment is kept (it becomes stale). On a month
 * change the new record is written first, then the source and earlier extractions move, then the old
 * record goes: a crash in between leaves two records with one id, reported by every command (and
 * blocking writes) rather than a record whose source is missing.
 */
function reextract(o: AddOptions, s: Session, scan: StoreScan, src: string, sha: string, extraction: Extraction, built: ReturnType<typeof factsFromExtraction>, notices: string[]): CmdResult {
  const rec = findRecord(scan, o.reextract!);
  if (!rec) return done(EXIT.idNotFound, [], [`error: no record with id ${o.reextract}`]);
  if (rec.data.file.sha256 !== sha) return done(EXIT.invalid, [], [`error: ${src} is not the source of ${rec.data.id} (sha256 differs)`]);
  const old = rec.data;
  const oldBase = old.file.name.replace(/\.[^.]*$/, "");
  const ext = old.file.name.slice(oldBase.length);
  const month = extraction.document.date.slice(0, 7);
  const moving = basename(rec.dir) !== month;
  const destDir = moving ? join(receiptsDir(s.ws), month) : rec.dir;
  const base = moving ? uniqueBase(destDir, oldBase, ext) : oldBase;
  let n = 2;
  const extName = (k: number) => `${base}.extraction.${k}.json`;
  while (existsSync(join(rec.dir, extName(n))) || existsSync(join(destDir, extName(n)))) n++;
  const next: ReceiptV2 = {
    ...structuredClone(old),
    ...built.facts,
    file: { ...old.file, name: `${base}${ext}` },
    provenance: { ...old.provenance, source: "llm-extraction", extraction_file: extName(n), extractor: { model: extraction.extractor?.model ?? null, run_at: s.now }, confidence: built.confidence },
    notes: [...old.notes, ...built.notes.filter((x) => !old.notes.includes(x)), `re-extracted on ${s.now.slice(0, 10)} (${extName(n)})`],
    updated_at: s.now,
  };
  // A settlement learnt from the bank or the user (`enrich fx_settlement`) is not on the document:
  // a re-extraction that prints none keeps it.
  if (next.fx && next.fx.settlement_amount === null && old.fx && (old.fx.source === "bank" || old.fx.source === "user")) {
    next.fx = { ...next.fx, settlement_amount: old.fx.settlement_amount, source: old.fx.source };
  }
  next.duplicate_candidates = next.duplicate_of ? [] : fuzzyDuplicates(scan.records, next);
  const fin = finalize(s, next);
  if (fin.issues.length > 0) return done(EXIT.invalid, [], fin.issues.map((i) => `error: record ${i}`));
  const recPath = join(destDir, `${base}.yaml`);
  if (!o.dryRun) {
    atomicWrite(join(destDir, extName(n)), `${JSON.stringify(extraction, null, 2)}\n`);
    atomicWrite(recPath, updateRecordText(rec.text, fin.record));
    if (moving) {
      crash("record");
      renameSync(join(rec.dir, old.file.name), join(destDir, `${base}${ext}`));
      for (const f of [`${oldBase}.extraction.json`, ...Array.from({ length: n - 2 }, (_, i) => `${oldBase}.extraction.${i + 2}.json`)]) {
        if (existsSync(join(rec.dir, f))) renameSync(join(rec.dir, f), join(destDir, f.replace(oldBase, base)));
      }
      crash("move");
      unlinkSync(rec.path);
    }
    annotateCandidates(s, scan, old.id, fin.record.duplicate_candidates, notices);
    if (realPath(dirname(src)) === realPath(receiptsDir(s.ws))) unlinkSync(src);
  }
  if (fin.freshness === "stale") notices.push(`warning: ${old.id} re-extracted; its judgment is now stale: run \`receipt context ${old.id}\` and \`receipt judge ${old.id} --rejudge\``);
  return addResult(o, s, fin.record, recPath, notices, false, !!o.dryRun);
}

// ─── context / judge ───────────────────────────────────────────────────────

export interface IdOptions extends StoreOptions {
  id: string;
}

interface ReadView {
  s: Session;
  scan: StoreScan;
  err: string[];
  /** Stored status by id, when it differs from the recomputed one (refreshed by the next write of the record). */
  drift: Map<string, string>;
  freshness: Map<string, JudgmentFreshness>;
}

/**
 * Read-only view: records with status, alerts and judgment freshness recomputed for the current
 * workspace (config, decisions, merchants, today), so every view agrees with `gaps`. Unloadable records
 * are skipped with a warning.
 */
function readOp(o: StoreOptions): ReadView | CmdResult {
  const s = openSession(o);
  if (!isSession(s)) return s;
  const scan = scanStore(s.ws);
  const err = [
    ...(scan.legacy.length ? [`warning: ${legacyHint(scan.legacy.length)}; they are skipped`] : []),
    ...scan.invalid.map((i) => `warning: ${i.rel}: ${i.message} (skipped; writes are refused until it is fixed, see \`receipt check --all\`)`),
  ];
  const drift = new Map<string, string>();
  const freshness = new Map<string, JudgmentFreshness>();
  for (const rec of scan.records) {
    const ev = current(s, rec.data);
    if (ev.record.status !== rec.data.status) drift.set(rec.data.id, rec.data.status);
    freshness.set(rec.data.id, ev.freshness);
    rec.data = ev.record;
  }
  return { s, scan, err, drift, freshness };
}

function target(s: Session, scan: StoreScan, id: string): StoredRecord | CmdResult {
  const r = resolveTarget(scan, s.ws, s.cwd, id);
  if (r) return r;
  const want = realPath(resolve(s.cwd, id));
  const legacy = scan.legacy.find((l) => basename(l).replace(/\.ya?ml$/, "") === id || realPath(resolve(s.ws, l)) === want);
  if (legacy) return done(EXIT.needsMigrate, [], [`error: ${legacy} is a receipt v1 record: run \`accountant migrate\``]);
  return done(EXIT.idNotFound, [], [`error: no record ${id} under ${receiptsDir(s.ws)}`]);
}

/** Print the pass-2 context bundle (JSON) for one record. */
export function cmdReceiptContext(o: IdOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const t = target(r.s, r.scan, o.id);
  if (isResult(t)) return t;
  const bundle = contextBundle(t.data, r.s.inputs, merchantOf(r.s, t.data), r.s.env.pack);
  return done(EXIT.ok, [JSON.stringify(bundle, null, o.json ? undefined : 2)], r.err);
}

export interface JudgeOptions extends IdOptions {
  input?: string;
  rejudge?: boolean;
  allowCustomGl?: boolean;
}

/** Validate and apply a pass-2 judgment; recompute alerts and status; store the inputs fingerprint. */
export function cmdReceiptJudge(o: JudgeOptions): CmdResult {
  return writeOp(o, "judge", (s, scan, warnings) => {
    const t = target(s, scan, o.id);
    if (isResult(t)) return t;
    const old = t.data;
    if (old.judgment && !o.rejudge) return done(EXIT.invalid, [], [`error: ${old.id} is already judged; pass --rejudge to replace the judgment`]);
    const input = readInput(o, o.input, "--input");
    if (isResult(input)) return input;
    const issues = validateReceipt("judgment", input.value);
    if (issues.length > 0) return done(EXIT.invalid, o.json ? [JSON.stringify({ status: "invalid", errors: issues })] : [], issues.map((i) => `error: judgment ${i.path || "/"}: ${i.message}`));
    const j = input.value as Judgment;
    const merchant = merchantOf(s, old);
    const jctx = { pack: s.env.pack, fiscal: s.env.fiscal, today: s.today, merchant, decisions: s.decisions, allowCustomGl: !!o.allowCustomGl };
    const catalog = judgmentInputErrors(j, jctx);
    if (catalog.length > 0) return done(EXIT.invalid, o.json ? [JSON.stringify({ status: "invalid", errors: catalog })] : [], catalog.map((f) => `error: judgment ${f.path || "/"}: ${f.message}${f.path === "/gl_account/number" ? " (pass --allow-custom-gl to keep it)" : ""}`));
    const applied = applyJudgment(old, j, jctx);
    if (applied.errors.length > 0) return done(EXIT.invalid, [], applied.errors.map((e) => `error: ${e}`));
    for (const n of applied.notes) warnings.push(`note: ${n}`);
    const next: ReceiptV2 = {
      ...structuredClone(old),
      judgment: applied.judgment,
      alerts: [...old.alerts.filter((a) => a.origin === "enrich"), ...applied.alerts],
      notes: [...old.notes, ...applied.notes.filter((n) => !old.notes.includes(n))],
      provenance: { ...old.provenance, judgment: { model: j.judge?.model ?? null, run_at: s.now, inputs_fingerprint: "pending", pack_version: s.env.pack.pack.pack_version } },
      updated_at: s.now,
    };
    // Judged now against the current inputs: fresh by construction, the stored fingerprint is that of the written record.
    const fin = finalize(s, next, true);
    fin.record.provenance.judgment!.inputs_fingerprint = inputsFingerprint(fin.record, s.inputs, merchant, s.env.pack);
    if (fin.issues.length > 0) return done(EXIT.invalid, [], fin.issues.map((i) => `error: record ${i}`));
    if (!o.dryRun) atomicWrite(t.path, updateRecordText(t.text, fin.record));
    const r = fin.record;
    return emitJsonOrText(o, EXIT.ok, { id: r.id, path: t.rel, status: r.status, review_reasons: r.review_reasons, alerts: r.alerts, gl_account: r.judgment!.gl_account, inputs_fingerprint: r.provenance.judgment!.inputs_fingerprint, ...(o.dryRun ? { dry_run: true } : {}) }, [
      `${o.dryRun ? "would judge" : "judged"} ${r.id} (${r.status}${r.review_reasons.length ? `: ${r.review_reasons.join(", ")}` : ""}) category=${r.judgment!.category} gl=${r.judgment!.gl_account.number ?? "-"} (${r.judgment!.gl_account.source})`,
      ...r.alerts.map((a) => `  ${a.severity} ${a.code}: ${a.message}`),
    ]);
  });
}

// ─── show / list / status ──────────────────────────────────────────────────

export interface ShowOptions extends IdOptions {
  for?: string;
}

export function cmdReceiptShow(o: ShowOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const { s, scan } = r;
  const t = target(s, scan, o.id);
  if (isResult(t)) return t;
  if (o.for !== undefined) {
    if (!(PROVIDERS as readonly string[]).includes(o.for)) return done(EXIT.notFound, [], [`error: --for takes ${PROVIDERS.join(" or ")}`]);
    const p = projectFor(s, t, o.for as Provider);
    if (typeof p === "string") return done(EXIT.notFound, [], [p]);
    const payload = { ...p, pushed_fingerprint_now: projectionFingerprint(p) };
    return done(EXIT.ok, [JSON.stringify(payload, null, o.json ? undefined : 2)], r.err);
  }
  const fresh = r.freshness.get(t.data.id)!;
  const stored = r.drift.get(t.data.id);
  if (o.json) return done(EXIT.ok, [JSON.stringify({ path: t.rel, judgment_freshness: fresh, ...(stored ? { stored_status: stored } : {}), record: t.data })], r.err);
  const head = `# ${t.rel} (status: ${t.data.status}${stored ? `, stored ${stored} until the next write` : ""}; judgment: ${fresh})`;
  return done(EXIT.ok, [head, t.text.trimEnd()], r.err);
}

export interface ListOptions extends StoreOptions {
  status?: string;
  month?: string;
  merchant?: string;
  sync?: string;
  fields?: string;
}

const DEFAULT_FIELDS = ["id", "status", "document.date", "merchant.name", "amounts.total_incl_tax", "amounts.currency", "judgment.category"];

export function cmdReceiptList(o: ListOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const { scan } = r;
  if (o.month !== undefined && !MONTH_DIR.test(o.month)) return done(EXIT.notFound, [], ["error: --month takes YYYY-MM"]);
  let syncFilter: { provider: Provider; state: SyncStateName } | null = null;
  if (o.sync !== undefined) {
    const [p, st] = o.sync.split(":");
    if (!(PROVIDERS as readonly string[]).includes(p ?? "") || !(SYNC_STATES as readonly string[]).includes(st ?? "")) return done(EXIT.notFound, [], [`error: --sync takes <provider>:<state> (${PROVIDERS.join("|")}:${SYNC_STATES.join("|")})`]);
    syncFilter = { provider: p as Provider, state: st as SyncStateName };
  }
  const statuses = o.status?.split(",").map((x) => x.trim()).filter(Boolean);
  const mkey = o.merchant?.toLowerCase();
  const rows = scan.records.filter(({ data: d }) =>
    (!statuses || statuses.includes(d.status)) &&
    (!o.month || d.document.date.startsWith(o.month)) &&
    (!mkey || d.merchant.name.toLowerCase().includes(mkey) || d.merchant.known_merchant === o.merchant || (d.merchant.trade_name ?? "").toLowerCase().includes(mkey)) &&
    (!syncFilter || (d.sync[syncFilter.provider]?.state ?? "pending") === syncFilter.state),
  );
  const shown = o.fields ? o.fields.split(",").map((x) => x.trim()).filter(Boolean) : DEFAULT_FIELDS;
  // path is always present (the stored file); a "path" field would read a record key that does not exist.
  const fields = shown.filter((f) => f !== "path");
  const pick = (rec: StoredRecord) => Object.fromEntries([["path", rec.rel], ...fields.map((f) => [f, (() => { const v = getPath(rec.data, f); return v === undefined ? null : v; })()])]);
  const items = rows.map(pick);
  if (o.json) return done(EXIT.ok, [JSON.stringify({ records: items, count: items.length, legacy: scan.legacy.length })], r.err);
  const out = items.map((it) => shown.map((f) => { const v = it[f]; return v === null ? "-" : typeof v === "object" ? JSON.stringify(v) : String(v); }).join("  "));
  out.push(`${items.length} record(s)`);
  return done(EXIT.ok, out, r.err);
}

/** One-screen summary: counts by status, inbox, stale judgments, sync backlog per enabled provider. */
export function cmdReceiptStatus(o: StoreOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const { s, scan } = r;
  const byStatus: Record<string, number> = {};
  let stale = 0;
  let notJudged = 0;
  for (const rec of scan.records) {
    byStatus[rec.data.status] = (byStatus[rec.data.status] ?? 0) + 1;
    const f = r.freshness.get(rec.data.id);
    if (f === "stale") stale++;
    if (f === "not_judged") notJudged++;
  }
  const sync = Object.fromEntries(s.enabled.map((p) => [p, Object.fromEntries(SYNC_STATES.map((st) => [st, scan.records.filter((x) => (x.data.sync[p]?.state ?? "pending") === st).length]))]));
  const inbox = inboxEntries(s.ws);
  const health = storeHealth(s.ws, scan);
  const payload = {
    records: scan.records.length,
    by_status: byStatus,
    inbox: inbox.files.length,
    stale_judgments: stale,
    not_judged: notJudged,
    sync,
    legacy: scan.legacy.length,
    invalid: scan.invalid.length,
    invalid_records: scan.invalid,
    orphan_sources: health.orphanSources,
    pending_markers: health.markers,
    stored_status_drift: r.drift.size,
  };
  const text = [
    `records: ${payload.records} (${Object.entries(byStatus).map(([k, v]) => `${k} ${v}`).join(", ") || "none"})`,
    `inbox: ${payload.inbox} file(s)`,
    `judgments: ${notJudged} not judged, ${stale} stale`,
    ...s.enabled.map((p) => `sync ${p}: ${SYNC_STATES.map((st) => `${st} ${(sync as any)[p][st]}`).join(", ")}`),
    ...(scan.legacy.length ? [`legacy: ${scan.legacy.length} v1 record(s), run \`accountant migrate\``] : []),
    ...(scan.invalid.length ? [`invalid: ${scan.invalid.length} record(s) cannot be loaded (writes are refused until fixed):`, ...invalidList(scan)] : []),
    ...(health.orphanSources.length ? [`orphan sources: ${health.orphanSources.length} file(s) in month folders without a record (\`receipt add\` of the same bytes adopts them):`, ...health.orphanSources.map((x) => `  ${x}`)] : []),
    ...(health.markers.length ? [`pending adds: ${health.markers.length} interrupted add marker(s); re-run \`receipt add\` on the inbox file, or delete the marker if that file is gone:`, ...health.markers.map((x) => `  ${x}`)] : []),
    ...(r.drift.size ? [`${r.drift.size} record(s) show a status recomputed for the current workspace (stored one refreshed by the next write)`] : []),
  ];
  return emitJsonOrText(o, EXIT.ok, payload, text, [...r.err, ...skippedWarnings(inbox.skipped)]);
}

// ─── gaps / enrich ─────────────────────────────────────────────────────────

export interface GapsOptions extends StoreOptions {
  theme?: string;
}

export function cmdReceiptGaps(o: GapsOptions): CmdResult {
  const r = readOp(o);
  if (isResult(r)) return r;
  const { s, scan } = r;
  const recs = scan.records.map((rec) => ({ rel: rec.rel, data: rec.data, freshness: r.freshness.get(rec.data.id)! }));
  let themes = collectGaps(recs, s.env.pack);
  if (o.theme) themes = themes.filter((t) => t.theme.toLowerCase() === o.theme!.toLowerCase());
  const receipts = new Set(themes.flatMap((t) => t.receipts.map((x) => x.id))).size;
  const text = themes.flatMap((t) => [`${t.theme}${t.severity ? ` (${t.severity})` : ""}: ${t.title} [${t.receipts.length}]`, `  ${t.question}`, ...t.receipts.map((x) => `  - ${x.id} ${x.date} ${x.merchant} ${x.amount}${x.detail ? `: ${x.detail}` : ""}`)]);
  text.push(`${themes.length} theme(s), ${receipts} receipt(s) with something to answer`);
  return emitJsonOrText(o, EXIT.ok, { themes, summary: { themes: themes.length, receipts } }, text, r.err);
}

export interface EnrichOptions extends IdOptions {
  input?: string;
}

export function cmdReceiptEnrich(o: EnrichOptions): CmdResult {
  return writeOp(o, "enrich", (s, scan) => {
    const t = target(s, scan, o.id);
    if (isResult(t)) return t;
    const input = readInput(o, o.input, "--input");
    if (isResult(input)) return input;
    const shape = enrichInputErrors(input.value);
    if (shape.length > 0) return done(EXIT.invalid, [], shape.map((e) => `error: ${e}`));
    const findings = current(s, t.data).findings;
    const out = applyEnrich(t.data, input.value as EnrichInput, { now: s.now, pack: s.env.pack, companyCurrency: s.env.fiscal.currency, resolvable: (code) => isResolvable(code, s.env.pack, findings) });
    if (out.errors.length > 0) return done(EXIT.invalid, [], out.errors.map((e) => `error: ${e}`));
    if (out.changes.length === 0) {
      const now = current(s, t.data);
      return emitJsonOrText(o, EXIT.ok, { id: t.data.id, path: t.rel, status: now.record.status, review_reasons: now.record.review_reasons, changes: [], judgment_freshness: now.freshness, ...(o.dryRun ? { dry_run: true } : {}) }, [`${t.data.id}: nothing to change`]);
    }
    const fin = finalize(s, { ...out.record, updated_at: s.now });
    if (fin.issues.length > 0) return done(EXIT.invalid, [], fin.issues.map((i) => `error: record ${i}`));
    if (!o.dryRun) atomicWrite(t.path, updateRecordText(t.text, fin.record));
    const fresh = fin.freshness;
    return emitJsonOrText(o, EXIT.ok, { id: fin.record.id, path: t.rel, status: fin.record.status, review_reasons: fin.record.review_reasons, changes: out.changes, judgment_freshness: fresh, ...(o.dryRun ? { dry_run: true } : {}) }, [
      `${o.dryRun ? "would update" : "updated"} ${fin.record.id} (${fin.record.status}): ${out.changes.join("; ")}`,
      ...(fresh === "stale" ? [`judgment is now stale: run \`receipt context ${fin.record.id}\` then \`receipt judge ${fin.record.id} --rejudge\``] : []),
    ]);
  });
}

// ─── sync ──────────────────────────────────────────────────────────────────

export interface SyncSetOptions extends IdOptions {
  provider?: string;
  state?: string;
  externalRef?: string;
  note?: string;
  blockerReason?: string;
  requestedAction?: string;
  force?: boolean;
  reason?: string;
}

function syncRequest(v: { provider?: unknown; state?: unknown; external_ref?: unknown; note?: unknown; blocker_reason?: unknown; requested_action?: unknown; force?: unknown; reason?: unknown }, enabled: readonly Provider[]): SyncRequest | string {
  if (!(PROVIDERS as readonly unknown[]).includes(v.provider)) return `provider must be ${PROVIDERS.join(" or ")}`;
  if (!enabled.includes(v.provider as Provider)) return `provider ${v.provider} is not enabled in accountant.yaml (providers.${v.provider}.enabled)`;
  if (!(SYNC_STATES as readonly unknown[]).includes(v.state)) return `state must be one of ${SYNC_STATES.join(", ")}`;
  for (const k of ["external_ref", "note", "blocker_reason", "requested_action", "reason"] as const) if (v[k] !== undefined && typeof v[k] !== "string") return `${k} must be a string`;
  if (v.force !== undefined && typeof v.force !== "boolean") return "force must be a boolean";
  return {
    provider: v.provider as Provider,
    state: v.state as SyncStateName,
    externalRef: v.external_ref as string | undefined,
    note: v.note as string | undefined,
    blockerReason: v.blocker_reason as string | undefined,
    requestedAction: v.requested_action as string | undefined,
    force: v.force === true,
    reason: (v.reason as string | undefined)?.trim() || undefined,
  };
}

/** Provider projection of a stored record, or an error line when the bundled mapping is invalid. */
function projectFor(s: Session, t: StoredRecord, provider: Provider): ReturnType<typeof projection> | string {
  try {
    const mapping = loadProviderMapping(provider, s.env.pack);
    const labels = s.env.config.providers?.[provider]?.labels as Record<string, string> | undefined;
    return projection(t.data, provider, { pack: s.env.pack, mapping, companyCurrency: s.env.fiscal.currency, path: relative(s.ws, join(t.dir, t.data.file.name)), labels });
  } catch (e) {
    if (e instanceof PackError) return `error: bundled provider mapping is invalid (reinstall the CLI): ${e.message}`;
    throw e;
  }
}

/** Apply one sync request to a stored record; returns the next record or an error. */
function applySync(s: Session, t: StoredRecord, req: SyncRequest): { record: ReceiptV2 } | { error: string; exit: number } {
  // Only synced stores a fingerprint; other states must not depend on the mapping loading.
  let fingerprint: string | null = null;
  if (req.state === "synced") {
    const p = projectFor(s, t, req.provider);
    if (typeof p === "string") return { error: p, exit: EXIT.notFound };
    fingerprint = projectionFingerprint(p);
  }
  const prev = t.data.sync[req.provider];
  const next = nextSyncState(prev, req, s.now, fingerprint);
  if (typeof next === "string") return { error: next, exit: EXIT.invalid };
  // A forced move keeps the previous state and the reason in the record history (notes).
  const notes = req.force && needsForce(prev, req) ? [...t.data.notes, forcedNote(prev, req, s.now)] : t.data.notes;
  const fin = finalize(s, { ...structuredClone(t.data), notes, sync: { ...t.data.sync, [req.provider]: next }, updated_at: s.now });
  if (fin.issues.length > 0) return { error: `record ${fin.issues.join("; ")}`, exit: EXIT.invalid };
  return { record: fin.record };
}

export function cmdReceiptSyncSet(o: SyncSetOptions): CmdResult {
  return writeOp(o, "sync set", (s, scan) => {
    const t = target(s, scan, o.id);
    if (isResult(t)) return t;
    const req = syncRequest({ provider: o.provider, state: o.state, external_ref: o.externalRef, note: o.note, blocker_reason: o.blockerReason, requested_action: o.requestedAction, force: o.force, reason: o.reason }, s.enabled);
    if (typeof req === "string") return done(EXIT.invalid, [], [`error: ${req}`]);
    const res = applySync(s, t, req);
    if ("error" in res) return done(res.exit, [], [`error: ${t.data.id}: ${res.error}`]);
    if (!o.dryRun) atomicWrite(t.path, updateRecordText(t.text, res.record));
    const st = res.record.sync[req.provider]!;
    return emitJsonOrText(o, EXIT.ok, { id: res.record.id, path: t.rel, provider: req.provider, sync: st, status: res.record.status, ...(o.dryRun ? { dry_run: true } : {}) }, [`${res.record.id}: ${req.provider} ${st.state}${st.external_ref ? ` (${st.external_ref})` : ""}; status ${res.record.status}`]);
  });
}

export interface SyncBatchOptions extends StoreOptions {
  input?: string;
}

/** NDJSON on stdin, one `{id, provider, state, external_ref?, note?, blocker_reason?, requested_action?, force?, reason?}` per line. Each record is written atomically on its own. */
export function cmdReceiptSyncBatch(o: SyncBatchOptions): CmdResult {
  const input = readText(o, o.input ?? "-", "--input (NDJSON)");
  if (isResult(input)) return input;
  const text = input.text;
  return writeOp(o, "sync batch", (s, scan) => {
    const results: { line: number; id: string | null; ok: boolean; status?: string; error?: string }[] = [];
    text.split("\n").forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      let v: any;
      try {
        v = JSON.parse(line);
      } catch {
        results.push({ line: i + 1, id: null, ok: false, error: "not valid JSON" });
        return;
      }
      const id = typeof v?.id === "string" ? v.id : null;
      const t = id ? findRecord(scan, id) : null;
      if (!t) {
        results.push({ line: i + 1, id, ok: false, error: id ? "no such record" : "id is required" });
        return;
      }
      const req = syncRequest(v, s.enabled);
      if (typeof req === "string") {
        results.push({ line: i + 1, id, ok: false, error: req });
        return;
      }
      const res = applySync(s, t, req);
      if ("error" in res) {
        results.push({ line: i + 1, id, ok: false, error: res.error });
        return;
      }
      if (!o.dryRun) {
        const textNow = updateRecordText(t.text, res.record);
        atomicWrite(t.path, textNow);
        t.text = textNow;
        t.data = res.record;
      }
      results.push({ line: i + 1, id, ok: true, status: res.record.status });
    });
    const failed = results.filter((x) => !x.ok).length;
    const exitCode = failed === 0 ? EXIT.ok : results.some((x) => x.error === "no such record") ? EXIT.idNotFound : EXIT.invalid;
    const r = emitJsonOrText(o, exitCode, { results, applied: results.length - failed, failed }, [...results.map((x) => `line ${x.line} ${x.id ?? "-"}: ${x.ok ? `ok (${x.status})` : `error: ${x.error}`}`), `${results.length - failed} applied, ${failed} failed`]);
    // Applied lines stay applied: refresh the index even when some lines failed.
    if (exitCode !== EXIT.ok && !o.dryRun && !o.noIndex && results.length > failed) writeIndex(s);
    return r;
  });
}

// ─── index ─────────────────────────────────────────────────────────────────

export interface IndexOptions extends StoreOptions {
  check?: boolean;
}

/**
 * Regenerate receipts/_index.yaml (v2) as a writer (under the lock, refused while records cannot be
 * loaded), or with --check report whether it is current (exit 1 if not) as a read-only command that
 * warns about unloadable records, orphan sources and pending add markers.
 */
export function cmdReceiptIndex(o: IndexOptions): CmdResult {
  const summary = (s: Session, idx: ReturnType<typeof buildIndex>) => ({ path: relTo(s, join(receiptsDir(s.ws), INDEX_FILE)), entries: idx.meta.entries_count, global_totals: idx.global_totals, unconverted: idx.unconverted.length, duplicates_excluded: idx.duplicates_excluded.length });
  if (o.check) {
    const s = openSession(o);
    if (!isSession(s)) return s;
    const scan = scanStore(s.ws);
    if (scan.legacy.length > 0) return done(EXIT.needsMigrate, [], [`error: ${legacyHint(scan.legacy.length)}; the index covers v2 records only.`]);
    const health = storeHealth(s.ws, scan);
    const err = [
      ...scan.invalid.map((i) => `warning: ${i.rel}: ${i.message} (left out of the index)`),
      ...health.orphanSources.map((x) => `warning: ${x}: source file without a record (orphan)`),
      ...health.markers.map((x) => `warning: ${x}: interrupted add marker`),
    ];
    const idx = rebuildIndex(s, scan);
    const path = join(receiptsDir(s.ws), INDEX_FILE);
    const current = indexIsCurrent(existsSync(path) ? readFileSync(path, "utf8") : null, idx);
    const sum = summary(s, idx);
    return emitJsonOrText(o, current ? EXIT.ok : EXIT.invalid, { ...sum, current, orphan_sources: health.orphanSources, pending_markers: health.markers, invalid_records: scan.invalid }, [current ? `${sum.path} is current` : `${sum.path} is ${existsSync(path) ? "out of date" : "missing"}: run \`accountant receipt index\``], err);
  }
  let idx: ReturnType<typeof buildIndex> | null = null;
  const r = writeOp({ ...o, noIndex: true }, "index", (s, scan) => {
    idx = o.dryRun ? rebuildIndex(s, scan) : writeIndex(s);
    const g = idx.global_totals;
    return emitJsonOrText(o, EXIT.ok, { ...summary(s, idx), ...(o.dryRun ? { dry_run: true } : {}) }, [
      `${o.dryRun ? "would write" : "wrote"} ${summary(s, idx).path}: ${idx.meta.entries_count} record(s), ${g.count} counted`,
      `totals (${idx.meta.currency ?? "no currency"}): incl. tax ${g.gross_incl_tax}, excl. tax ${g.net_excl_tax}, VAT ${g.vat}`,
      ...(g.note ? [`note: ${g.note}`] : []),
    ]);
  });
  return r;
}
