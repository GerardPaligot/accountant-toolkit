import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  copyFileSync,
  type Dirent,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { parseDocument, isMap, isSeq, isScalar, stringify, Scalar, type YAMLSeq } from "yaml";
import {
  MIGRATION_ID,
  LAYOUT_ID,
  CONFIG_MIGRATION_ID,
  MERCHANTS_MIGRATION_ID,
  RECEIPTS_MIGRATION_ID,
  ARCHIVE_UNPARSED_FILE,
  ARCHIVE_RECEIPTS_V1_DIR,
  ARCHIVE_PRE_CONFIG_FILE,
  ARCHIVE_DIR,
  ARCHIVE_TOP_LEVEL_DIRS,
  ARCHIVE_PROJECT_FILE,
  ARCHIVE_ALERTS_FILE,
  PERSONAL_PROJECT_HEADINGS,
  PERSONAL_HINT,
  REMOVED_ALERT_CODES,
  OBSOLETE_SCHEMAS,
  SKIP_DIRS,
  SKIP_TOP_LEVEL,
  WORKSPACE_MARKERS,
  RENAME_RULES,
  PATH_TOKEN_RULES,
  VALUE_RULES,
  CATEGORY,
  CATEGORY_NEW,
  CATEGORY_KEY_PATHS,
  REASON_PATH,
  REASON_SENTINEL,
  ALERT_MESSAGE_PATH,
  DOUBLON_RULES,
  REVOLUT_HEADINGS,
  PROJECT_HEADINGS,
  LEGACY_BUNDLED_SHA256,
  LEGACY_CONFIG_TOKENS,
  MEMORY_ADVICE,
} from "./migrate-tables.js";
import { parseProjectMd } from "./config/from-project-md.js";
import { draftConfig } from "./config/init.js";
import { CONFIG_BANNER, CONFIG_BANNER_MARKER } from "./config/legacy.js";
import { bundledSchemasDir } from "./config/schema.js";
import { setValue } from "./config/model.js";
import { RECORD_KINDS, configuredRecordsPath, locateRecords, renderRecordsFile, type RecordKind } from "./config/records.js";
import { findSecrets } from "./config/secrets.js";
import { parseYaml } from "./yaml.js";
import { legacyMerchantsToObjects } from "./receipt/merchants.js";
import { UNPARSED_HEADER, planReceipts, type ReceiptsSummary } from "./migrate-receipts.js";
import { RECEIPT_SCHEMA_FILES, isReceiptV2Schema } from "./receipt/schema.js";

const safeYaml = (text: string): unknown => {
  try {
    return parseYaml(text);
  } catch {
    return null;
  }
};

// ─── Types ─────────────────────────────────────────────────────────────────

export interface MigrateOptions {
  workspace: string;
  /** Execute the plan (default: dry-run, nothing is written). */
  apply?: boolean;
  /** Allow --apply on a dirty git tree, or outside a git repository. */
  force?: boolean;
  /** Exit 1 in dry-run when changes are pending. */
  check?: boolean;
  /** Rewrite PROJECT.md French headings (otherwise they are only listed). */
  rewriteProjectHeadings?: boolean;
  /** ISO 639-1 code: insert `## Preferences` / `Output language: <code>` in PROJECT.md if absent. */
  outputLanguage?: string;
  /** Undo the last applied migration using the journal. */
  rollback?: boolean;
  /** Bundled assets (used to refresh unmodified workspace copies). */
  bundledSchemasDir?: string;
  bundledManifest?: string;
  /** CLI version written to the layout marker. */
  toolVersion?: string;
  json?: boolean;
}

export interface MigrateResult {
  exitCode: number;
  lines: string[];
}

interface Change {
  rule: string;
  from: string;
  to: string;
}
interface Rename {
  from: string;
  to: string;
  kind: "file" | "dir";
  rule: string;
}
interface Edit {
  path: string;
  newText: string;
  changes: Change[];
}
interface Plan {
  renames: Rename[];
  /** Moves of removed-feature data under `_archived/` (executed with the renames). */
  archives: Rename[];
  edits: Edit[];
  /** Text appended to files under `_archived/` (created when absent). */
  appends: { path: string; chunk: string }[];
  conflicts: { path: string; message: string }[];
  unmapped: { file: string; path: string; value: string }[];
  notes: string[];
  skipped: { path: string; reason: string }[];
  projectHeadingsPending: number;
  /** accountant.yaml step (2026-config-1): present when a draft is created from PROJECT.md. */
  config?: { created: boolean; found: string[]; missing: string[]; notes: string[]; /** Records files created from imported decisions / open questions. */ records: string[] };
  /** Inline `decisions` / `open_questions` of an existing accountant.yaml moved to their own files. */
  recordsMoved?: { kind: RecordKind; count: number; to: string }[];
  /** Step 2026-merchants-1: plain-string known_merchants converted to `{id, name}` (duplicates once normalized dropped). */
  merchants?: { converted: { from: string; id: string }[]; dropped: { from: string; duplicateOf: string }[] };
  /** Step 2026-receipts-2: receipt records v1 -> v2 and the markdown sync logs -> `sync` (migrate-receipts.ts). */
  receipts?: ReceiptsSummary;
}

interface Journal {
  migration: string;
  status: "in-progress" | "complete" | "rolled-back" | "partially-rolled-back";
  startedAt: string;
  finishedAt?: string;
  backupDir: string;
  /**
   * `sha256`: hash of the file right after the migration wrote it; `planned`: hash of the text it is about
   * to write, journaled before the write, so a crash between the write and `sha256` stays verifiable.
   * Rollback restores a file only when it holds one of these, or its backup (never written).
   */
  edits: { path: string; backup: string; done: boolean; sha256?: string; planned?: string; restored?: boolean }[];
  /** Archive files written/appended; `backup: null` = the file did not exist (rollback deletes it). */
  appends?: { path: string; backup: string | null; done: boolean; sha256?: string; planned?: string; restored?: boolean }[];
  renames: { from: string; to: string; done: boolean }[];
}

const MAX_BYTES = 10 * 1024 * 1024;
const STATE_DIR = ".accountant";
const JOURNAL = `${STATE_DIR}/migrate-journal.json`;
const LOCK = `${STATE_DIR}/migrate.lock`;
const MARKER = `${STATE_DIR}/workspace-layout.yaml`;

const nfc = (s: string) => s.normalize("NFC");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** Workspace-relative POSIX path -> absolute OS path (journal paths always use "/"). */
const abs = (ws: string, rel: string) => join(ws, ...rel.split("/"));
const depth = (rel: string) => rel.split("/").length;

// ─── Git helpers ───────────────────────────────────────────────────────────

function git(ws: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", ws, ...args], { stdio: ["ignore", "pipe", "ignore"] }).toString();
  } catch {
    return null;
  }
}

function gitState(ws: string): { isRepo: boolean; dirty: boolean } {
  if (git(ws, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return { isRepo: false, dirty: false };
  const status = git(ws, ["status", "--porcelain", "--", ".", `:(exclude)${STATE_DIR}`]);
  return { isRepo: true, dirty: (status ?? "").trim().length > 0 };
}

// ─── Planning ──────────────────────────────────────────────────────────────

function emptyPlan(): Plan {
  return { renames: [], archives: [], edits: [], appends: [], conflicts: [], unmapped: [], notes: [], skipped: [], projectHeadingsPending: 0 };
}

function isWorkspace(ws: string): boolean {
  return WORKSPACE_MARKERS.some((m) => existsSync(join(ws, m)));
}

function findRenameRule(parentRel: string, name: string, isDir: boolean) {
  const n = nfc(name);
  for (const rule of RENAME_RULES) {
    if ((rule.kind === "dir") !== isDir) continue;
    if (rule.parent.test(parentRel) && rule.name.test(n)) return rule;
  }
  return null;
}

interface WalkCtx {
  ws: string;
  plan: Plan;
  opts: MigrateOptions;
  contentScan: boolean;
  hasLegacyProject: boolean;
  /** accountant.yaml already present before this run. */
  configExists: boolean;
}

function walk(ctx: WalkCtx, dirRel: string): void {
  const dirAbs = dirRel ? abs(ctx.ws, dirRel) : ctx.ws;
  let entries: Dirent[];
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch (e) {
    ctx.plan.skipped.push({ path: dirRel || ".", reason: `unreadable directory: ${(e as Error).message}` });
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  const siblings = new Set(entries.map((e) => nfc(e.name).toLowerCase()));

  for (const e of entries) {
    const name = e.name;
    const rel = dirRel ? `${dirRel}/${name}` : name;
    const isLink = e.isSymbolicLink();
    let isDir = e.isDirectory();
    if (isLink) {
      try {
        isDir = statSync(join(dirAbs, name)).isDirectory();
      } catch {
        isDir = false; // dangling link: treat as file, rename only
      }
    }
    if (name.startsWith(".") && (isDir || SKIP_DIRS.has(name))) continue;
    if (SKIP_DIRS.has(name)) continue;
    if (name === ".DS_Store") continue;
    if (!dirRel && SKIP_TOP_LEVEL.has(name)) continue;
    if (!dirRel && isDir && !isLink && ARCHIVE_TOP_LEVEL_DIRS.includes(name)) continue; // archived as a whole, see planArchive()

    // Path rename (a symlink is renamed itself; the target is never followed).
    const rule = findRenameRule(dirRel, name, isDir);
    if (rule) {
      const target = nfc(name).replace(rule.name, rule.to);
      if (siblings.has(target.toLowerCase())) {
        ctx.plan.conflicts.push({ path: rel, message: `cannot rename to "${target}": it already exists` });
      } else {
        ctx.plan.renames.push({ from: rel, to: dirRel ? `${dirRel}/${target}` : target, kind: isDir ? "dir" : "file", rule: rule.id });
        siblings.add(target.toLowerCase());
      }
    }

    if (isLink) continue;
    if (isDir) {
      if (!dirRel && name === "schemas") continue; // handled by planBundled()
      walk(ctx, rel);
      continue;
    }
    if (!ctx.contentScan) continue;
    if (!dirRel && name === "_meta_docs.yaml") continue; // handled by planBundled()
    if (!dirRel && name === "accountant.yaml") continue; // the config is never rewritten by the content rules

    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    if (ext !== ".yaml" && ext !== ".yml" && ext !== ".md") continue;
    let size = 0;
    try {
      size = lstatSync(join(dirAbs, name)).size;
    } catch {
      continue;
    }
    if (size > MAX_BYTES) {
      ctx.plan.skipped.push({ path: rel, reason: "file larger than 10 MB" });
      continue;
    }
    let text: string;
    try {
      text = readFileSync(join(dirAbs, name), "utf8");
    } catch {
      ctx.plan.skipped.push({ path: rel, reason: "unreadable file" });
      continue;
    }
    if (ext === ".md") transformMd(ctx, rel, text);
    else transformYamlFile(ctx, rel, text);
  }
}

// ── YAML content ──

interface Removal {
  seq: YAMLSeq;
  /** Indexes of the items to remove. */
  idx: number[];
}

const RECEIPT_RECORD = /^receipts\/\d{4}-\d{2}\/[^_/][^/]*\.yaml$/;

interface PendingEdit {
  node: Scalar;
  newValue: string;
  /** Block scalars (`|`, `>`): line-local token rewrite applied to the raw source slice. */
  raw?: (slice: string) => string;
}

function applyTokenRules(v: string): string {
  let out = v;
  for (const [re, rep] of PATH_TOKEN_RULES) out = out.replace(re, rep);
  return out;
}

function transformYamlFile(ctx: WalkCtx, rel: string, text: string): void {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    ctx.plan.skipped.push({ path: rel, reason: `unparsable YAML (${doc.errors[0]?.message.split("\n")[0]})` });
    return;
  }
  const pending: PendingEdit[] = [];
  const removals: Removal[] = [];
  const changes: Change[] = [];
  const isReceipt = RECEIPT_RECORD.test(rel);

  const queue = (node: Scalar, newValue: string, rule: string, raw?: (s: string) => string) => {
    pending.push({ node, newValue, raw });
    changes.push({ rule, from: String(node.value), to: newValue });
  };

  const visitScalar = (node: Scalar, path: string): void => {
    if (typeof node.value !== "string") return;
    const v = node.value;
    let nv = v;
    let rule = "path-token";
    let valueMapped = false;

    for (const r of VALUE_RULES) {
      if (!r.path.test(path)) continue;
      const mapped = r.map[nfc(v)] ?? r.map[v];
      if (mapped !== undefined) {
        nv = mapped;
        rule = r.id;
        valueMapped = true;
      } else if (v !== "" && !r.known.has(v)) {
        ctx.plan.unmapped.push({ file: rel, path: `${path} (${r.id})`, value: v });
      }
    }
    if (REASON_PATH.test(path) && nfc(v) === nfc(REASON_SENTINEL.from)) {
      nv = REASON_SENTINEL.to;
      rule = "reason-sentinel";
      valueMapped = true;
    }
    if (ALERT_MESSAGE_PATH.test(path)) {
      const before = nv;
      for (const [re, rep] of DOUBLON_RULES) nv = nv.replace(re, rep);
      if (nv !== before) rule = "doublon-token";
    }
    const afterTokens = applyTokenRules(nv);
    nv = afterTokens;
    if (nv === v) return;
    const isBlock = node.type === "BLOCK_FOLDED" || node.type === "BLOCK_LITERAL";
    const isAlert = ALERT_MESSAGE_PATH.test(path);
    const raw =
      isBlock && !valueMapped
        ? (slice: string) => {
            let t = slice;
            if (isAlert) for (const [re, rep] of DOUBLON_RULES) t = t.replace(re, rep);
            return applyTokenRules(t);
          }
        : undefined;
    queue(node, nv, rule, raw);
  };

  const visit = (node: unknown, path: string): void => {
    if (isMap(node)) {
      const renameKeys = CATEGORY_KEY_PATHS.some((r) => r.test(path));
      const existing = new Set(node.items.map((p) => (isScalar(p.key) ? String(p.key.value) : "")));
      for (const pair of node.items) {
        if (!isScalar(pair.key)) continue;
        const k = String(pair.key.value);
        const p2 = path ? `${path}.${k}` : k;
        if (isReceipt && p2 === "alerts" && isSeq(pair.value)) {
          // Alerts of removed personal-tax features are archived, the others are visited as usual.
          const seq = pair.value;
          const idx: number[] = [];
          seq.items.forEach((it, i) => {
            const code = isMap(it) ? it.get("code") : undefined;
            if (typeof code === "string" && REMOVED_ALERT_CODES.has(code)) idx.push(i);
          });
          for (const i of idx) {
            const it = seq.items[i] as { toJSON(): unknown; get(k: string): unknown };
            ctx.plan.appends.push({ path: `${ARCHIVE_DIR}/${ARCHIVE_ALERTS_FILE}`, chunk: stringify([{ record: rel, alert: it.toJSON() }], { lineWidth: 0 }) });
            changes.push({ rule: "alert-archived", from: String(it.get("code")), to: `${ARCHIVE_DIR}/${ARCHIVE_ALERTS_FILE}` });
          }
          if (idx.length > 0) removals.push({ seq, idx });
          seq.items.forEach((it, i) => {
            if (!idx.includes(i)) visit(it, "alerts[]");
          });
          continue;
        }
        if (renameKeys && typeof pair.key.value === "string") {
          const mapped = CATEGORY[nfc(k)];
          if (mapped) {
            if (existing.has(mapped)) {
              ctx.plan.conflicts.push({ path: rel, message: `map key "${k}" -> "${mapped}" collides with an existing key at ${p2}` });
            } else {
              queue(pair.key, mapped, "category-key");
            }
          } else if (!CATEGORY_NEW.has(k)) {
            ctx.plan.unmapped.push({ file: rel, path: `${path} key`, value: k });
          }
        }
        visit(pair.value, p2);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) visit(item, `${path}[]`);
    } else if (isScalar(node)) {
      visitScalar(node, path);
    }
  };

  visit(doc.contents, "");
  if (pending.length === 0 && removals.length === 0) return;

  const newText = renderYaml(text, doc, pending, removals);
  ctx.plan.edits.push({ path: rel, newText, changes });
}

function serializeScalar(node: Scalar, value: string): string {
  if (node.type === "QUOTE_DOUBLE" || value.includes("\n")) return JSON.stringify(value);
  if (node.type === "QUOTE_SINGLE") return `'${value.replace(/'/g, "''")}'`;
  const s = stringify(value, { lineWidth: 0 }).trimEnd();
  return s.includes("\n") ? JSON.stringify(value) : s;
}

interface Splice {
  start: number;
  end: number;
  repl: string;
}

/** Text splices removing block-sequence items (and fixing an emptied `key:` into `key: []`), or null if unsafe. */
function removalSplices(text: string, r: Removal): Splice[] | null {
  if (r.seq.flow) return null;
  const out: Splice[] = [];
  let firstLineStart = Infinity;
  for (const i of r.idx) {
    const it = r.seq.items[i] as { range?: [number, number, number] | null };
    if (!it.range) return null;
    const lineStart = text.lastIndexOf("\n", it.range[0] - 1) + 1;
    if (!/^[ \t]*-[ \t]+$/.test(text.slice(lineStart, it.range[0]))) return null;
    let end = it.range[1];
    if (text[end - 1] !== "\n") {
      const nl = text.indexOf("\n", end);
      end = nl === -1 ? text.length : nl + 1;
    }
    out.push({ start: lineStart, end, repl: "" });
    firstLineStart = Math.min(firstLineStart, lineStart);
  }
  if (r.idx.length === r.seq.items.length) {
    // Every item removed: `alerts:` alone would become null, keep it an empty list.
    const prevEnd = firstLineStart - 1;
    const prevStart = text.lastIndexOf("\n", prevEnd - 1) + 1;
    const m = /^(\s*[\w-]+:)([ \t]*(?:#.*)?)$/.exec(text.slice(prevStart, prevEnd));
    if (prevEnd < 0 || !m) return null;
    out.push({ start: prevStart, end: prevEnd, repl: `${m[1]} []${m[2]}` });
  }
  return out;
}

/**
 * Apply scalar edits and item removals. Surgical text splicing (by source range)
 * keeps every comment, quote style and blank line byte-for-byte; block scalars
 * (`|`, `>`) and unusual layouts cannot be spliced safely and fall back to a
 * document re-render.
 */
function renderYaml(text: string, doc: ReturnType<typeof parseDocument>, pending: PendingEdit[], removals: Removal[]): string {
  let surgical = pending.every(
    (p) => p.node.range && (p.raw || (p.node.type !== "BLOCK_FOLDED" && p.node.type !== "BLOCK_LITERAL")),
  );
  const splices: Splice[] = [];
  if (surgical) {
    for (const r of removals) {
      const sp = removalSplices(text, r);
      if (!sp) {
        surgical = false;
        break;
      }
      splices.push(...sp);
    }
  }
  if (!surgical) {
    for (const p of pending) p.node.value = p.newValue;
    for (const r of removals) r.seq.items = r.seq.items.filter((_, i) => !r.idx.includes(i));
    return doc.toString({ lineWidth: 0 });
  }
  for (const p of pending) {
    const [start, end] = p.node.range as [number, number, number];
    splices.push({ start, end, repl: p.raw ? p.raw(text.slice(start, end)) : serializeScalar(p.node, p.newValue) });
  }
  let out = text;
  for (const sp of splices.sort((a, b) => b.start - a.start)) out = out.slice(0, sp.start) + sp.repl + out.slice(sp.end);
  return out;
}

// ── Markdown content ──

function replaceHeadings(line: string, table: Array<[string, string]>): string {
  for (const [from, to] of table) {
    if (!line.startsWith(from)) continue;
    const rest = line.slice(from.length);
    // Boundary check only when the pattern ends on a letter/digit ("## Total session" must not match "## Total sessions").
    if (!/[\p{L}\p{N}]$/u.test(from) || !/^[\p{L}\p{N}]/u.test(rest)) return to + rest;
  }
  return line;
}

interface PersonalSections {
  kept: string;
  /** Extracted sections, original text (with line endings). */
  sections: string[];
  headings: string[];
}

/** Split PROJECT.md into kept text and the personal/household sections recognized by their heading. */
function extractPersonalSections(text: string): PersonalSections {
  const pieces = text.split(/(?<=\n)/);
  const kept: string[] = [];
  const sections: string[] = [];
  const headings: string[] = [];
  let cur: string[] | null = null;
  let fence = false;
  const flush = () => {
    if (!cur) return;
    // Trailing blank lines / horizontal rules belong to the document, not to the section.
    const tail: string[] = [];
    while (cur.length > 1 && /^\s*(?:---+\s*)?$/.test(cur[cur.length - 1]!)) tail.unshift(cur.pop()!);
    sections.push(cur.join(""));
    kept.push(...tail);
    cur = null;
  };
  for (const piece of pieces) {
    const line = nfc(piece.replace(/\r?\n$/, ""));
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^#{1,2}\s/.test(line)) {
      flush();
      if (PERSONAL_PROJECT_HEADINGS.some((re) => re.test(line))) {
        cur = [piece];
        headings.push(line);
        continue;
      }
    }
    if (cur) cur.push(piece);
    else kept.push(piece);
  }
  flush();
  return { kept: kept.join(""), sections, headings };
}

function transformMd(ctx: WalkCtx, rel: string, text: string): void {
  const name = basename(rel);
  const isRevolut = /^_revolut_.*\.md$/.test(name);
  const isProjectDoc = rel === "PROJET.md" || (rel === "PROJECT.md" && !ctx.hasLegacyProject);
  const changes: Change[] = [];
  const original = text;
  let bannerWanted = false;

  if (isProjectDoc) {
    const ex = extractPersonalSections(text);
    if (ex.sections.length > 0) {
      const target = `${ARCHIVE_DIR}/${ARCHIVE_PROJECT_FILE}`;
      ctx.plan.appends.push({ path: target, chunk: `<!-- archived from ${rel} by accountant migrate -->\n\n${ex.sections.map((x) => (x.endsWith("\n") ? x : x + "\n")).join("\n")}` });
      for (const h of ex.headings) changes.push({ rule: "project-personal-archived", from: h, to: target });
      text = ex.kept;
    }
    // Personal-looking lines outside a recognized heading are only reported.
    const hits: string[] = [];
    let inFence = false;
    text.split(/\r?\n/).forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
      if (!inFence && PERSONAL_HINT.test(l) && hits.length < 5) hits.push(`${rel}:${i + 1}: ${l.trim().slice(0, 90)}`);
    });
    if (hits.length > 0) {
      ctx.plan.notes.push(`${rel}: possible personal/household data not auto-archived (no known section heading); review by hand:`);
      for (const h of hits) ctx.plan.notes.push(`  ${h}`);
    }
  }

  if (isProjectDoc && ctx.contentScan) bannerWanted = planConfigStep(ctx, rel, original, text);

  const pieces = text.split(/(?<=\n)/);
  const out = pieces.map((piece) => {
    const eol = piece.match(/\r?\n$/)?.[0] ?? "";
    let line = piece.slice(0, piece.length - eol.length);
    const orig = line;
    if (isRevolut) {
      const r = replaceHeadings(line, REVOLUT_HEADINGS);
      if (r !== line) {
        changes.push({ rule: "tracking-heading", from: line, to: r });
        line = r;
      }
    }
    if (isProjectDoc) {
      const r = replaceHeadings(line, PROJECT_HEADINGS);
      if (r !== line) {
        if (ctx.opts.rewriteProjectHeadings) {
          changes.push({ rule: "project-heading", from: line, to: r });
          line = r;
        } else {
          ctx.plan.projectHeadingsPending++;
        }
      }
    }
    const t = applyTokenRules(line);
    if (t !== line) {
      changes.push({ rule: "path-token", from: line, to: t });
      line = t;
    }
    return orig === line ? piece : line + eol;
  });
  let newText = out.join("");

  // With accountant.yaml in charge, the language preference goes there, not into PROJECT.md.
  if (isProjectDoc && ctx.opts.outputLanguage && !ctx.configExists && !ctx.plan.config?.created) {
    const withPref = addOutputLanguage(newText, ctx.opts.outputLanguage);
    if (withPref !== newText) {
      changes.push({ rule: "preferences", from: "(no Output language)", to: `Output language: ${ctx.opts.outputLanguage}` });
      newText = withPref;
    }
  }
  if (bannerWanted) {
    newText = addConfigBanner(newText);
    changes.push({ rule: "config-banner", from: "(no banner)", to: "note: structured facts moved to accountant.yaml" });
  }
  if (changes.length > 0) ctx.plan.edits.push({ path: rel, newText, changes });
}

/** Insert the banner after the first H1 (or at the top); prose is otherwise untouched. */
function addConfigBanner(text: string): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const banner = CONFIG_BANNER.replace(/\n/g, nl);
  const h1 = /^# .*$/m.exec(text);
  if (!h1) return `${banner}${nl}${nl}${text}`;
  const at = h1.index + h1[0].length;
  return `${text.slice(0, at)}${nl}${nl}${banner}${text.slice(at)}`;
}

/**
 * Step 2026-config-1: draft accountant.yaml from PROJECT.md (never invents values), archive a verbatim copy of
 * the original, and ask for a banner. Returns true when the banner must be added to PROJECT.md.
 */
function planConfigStep(ctx: WalkCtx, rel: string, original: string, withoutPersonal: string): boolean {
  const { plan, opts } = ctx;
  if (original.includes(CONFIG_BANNER_MARKER)) return false;
  if (ctx.configExists) {
    plan.notes.push(`accountant.yaml already exists: the PROJECT.md config step was skipped (${rel} left as is).`);
    return false;
  }
  const today = new Date().toISOString().slice(0, 10);
  const imp = parseProjectMd(withoutPersonal, today);
  if (opts.outputLanguage) {
    imp.config.preferences = { ...(imp.config.preferences ?? {}), output_language: opts.outputLanguage };
    if (!imp.found.includes("preferences.output_language")) imp.found.push("preferences.output_language");
  }
  const draft = draftConfig(imp.config, opts.bundledSchemasDir ?? bundledSchemasDir());
  plan.appends.push({ path: "accountant.yaml", chunk: draft.text });
  plan.appends.push({ path: `${ARCHIVE_DIR}/${ARCHIVE_PRE_CONFIG_FILE}`, chunk: original });
  // Imported decisions / open questions go to their own files (default paths: the new config has no `records` block).
  const notes = [...imp.notes, ...draft.errors.map((e) => `schema: ${e}`)];
  const records: string[] = [];
  for (const kind of RECORD_KINDS) {
    const items = imp.records[kind];
    if (!items?.length) continue;
    const to = configuredRecordsPath(imp.config, kind);
    if (existsSync(join(ctx.ws, to))) {
      notes.push(`${to} already exists: the ${items.length} imported ${kind.replace("_", " ")} were not written (the original text stays in PROJECT.md and in ${ARCHIVE_DIR}/${ARCHIVE_PRE_CONFIG_FILE}).`);
      continue;
    }
    plan.appends.push({ path: to, chunk: renderRecordsFile(kind, items) });
    records.push(to);
  }
  plan.config = { created: true, found: imp.found, missing: draft.missing, notes, records };
  return true;
}

/**
 * Step 2026-config-1 (records): an accountant.yaml that still holds inline `decisions` / `open_questions` gets them
 * moved to the linked files (`records.*`, default decisions.yaml / open-questions.yaml). Journaled like every other
 * edit, so `--rollback` restores accountant.yaml and removes the files this step created.
 */
function planRecordsMove(ctx: WalkCtx): void {
  const { ws, plan } = ctx;
  if (!ctx.configExists) return;
  const text = readFileSync(join(ws, "accountant.yaml"), "utf8");
  let doc;
  try {
    doc = parseDocument(text);
    if (doc.errors.length > 0 || !isMap(doc.contents)) return; // invalid YAML: `config check` reports it
  } catch {
    return;
  }
  const config = doc.toJS() as Record<string, any>;
  let changed = false;
  for (const kind of RECORD_KINDS) {
    if (!doc.has(kind)) continue;
    const items = config[kind];
    if (!Array.isArray(items)) {
      plan.conflicts.push({ path: "accountant.yaml", message: `${kind} is not a list: fix it by hand, then re-run` });
      continue;
    }
    const loc = locateRecords(ws, config, kind);
    if (loc.error) {
      plan.conflicts.push({ path: "accountant.yaml", message: `cannot move ${kind}: ${loc.error}` });
    } else if (existsSync(loc.abs)) {
      plan.conflicts.push({ path: loc.rel, message: `already exists: merge the inline ${kind} of accountant.yaml into it by hand, then remove them from accountant.yaml` });
    } else if (findSecrets(items, kind).length > 0) {
      plan.conflicts.push({ path: "accountant.yaml", message: `inline ${kind} contain secret-looking values: remove them by hand, then re-run` });
    } else {
      doc.delete(kind);
      changed = true;
      plan.appends.push({ path: loc.rel, chunk: renderRecordsFile(kind, items) });
      (plan.recordsMoved ??= []).push({ kind, count: items.length, to: loc.rel });
    }
  }
  if (changed) {
    const moved = plan.recordsMoved!.map((m) => `${m.kind} (${m.count}) -> ${m.to}`);
    plan.edits.push({ path: "accountant.yaml", newText: String(doc), changes: moved.map((m) => ({ rule: "records", from: "inline in accountant.yaml", to: m })) });
  }
}

/** `--output-language` with an existing accountant.yaml: set preferences.output_language there (if absent). */
function planConfigLanguage(ctx: WalkCtx): void {
  const { ws, plan, opts } = ctx;
  if (!ctx.configExists || !opts.outputLanguage) return;
  // Builds on the records-move edit when there is one (one edit per file).
  const pending = plan.edits.find((e) => e.path === "accountant.yaml");
  const text = pending?.newText ?? readFileSync(join(ws, "accountant.yaml"), "utf8");
  let data: any;
  try {
    data = parseYaml(text);
  } catch {
    plan.notes.push("accountant.yaml is not valid YAML: --output-language not applied.");
    return;
  }
  if (data?.preferences?.output_language) return;
  const r = setValue(text, "preferences.output_language", opts.outputLanguage, opts.bundledSchemasDir);
  if (r.ok && r.text) {
    const change = { rule: "preferences", from: "(no output_language)", to: `output_language: ${opts.outputLanguage}` };
    if (pending) {
      pending.newText = r.text;
      pending.changes.push(change);
    } else plan.edits.push({ path: "accountant.yaml", newText: r.text, changes: [change] });
  } else {
    plan.notes.push(`accountant.yaml: --output-language not applied (${r.issues.map((i) => i.message).join("; ") || "refused"}).`);
  }
}

/**
 * Step 2026-merchants-1: every plain-string `known_merchants` entry of an existing accountant.yaml becomes
 * `{id: slug(name), name}` (design §3; nothing else is invented). Edited through the YAML document so
 * comments survive; builds on the pending accountant.yaml edit of the earlier steps (one edit per file),
 * journaled and rolled back like every edit. A no-op once no string is left, so re-running is safe.
 */
function planMerchants(ctx: WalkCtx): void {
  const { ws, plan } = ctx;
  if (!ctx.configExists) return;
  const pending = plan.edits.find((e) => e.path === "accountant.yaml");
  const text = pending?.newText ?? readFileSync(join(ws, "accountant.yaml"), "utf8");
  let doc;
  try {
    doc = parseDocument(text);
    if (doc.errors.length > 0 || !isMap(doc.contents)) return; // invalid YAML: `config check` reports it
  } catch {
    return;
  }
  const node = doc.get("known_merchants", true);
  if (node === undefined || node === null || (isScalar(node) && node.value === null)) return;
  if (!isSeq(node)) {
    plan.conflicts.push({ path: "accountant.yaml", message: "known_merchants is not a list: fix it by hand, then re-run" });
    return;
  }
  const list = (node.toJSON() ?? []) as unknown[];
  if (!list.some((x) => typeof x === "string")) return;
  const conv = legacyMerchantsToObjects(list);
  const converted = new Map(conv.converted.map((c) => [c.index, c]));
  const dropped = new Set(conv.dropped.map((d) => d.index));
  const changes: Change[] = [];
  for (let i = node.items.length - 1; i >= 0; i--) {
    const old = node.items[i] as Scalar;
    if (dropped.has(i)) {
      node.items.splice(i, 1);
      continue;
    }
    const c = converted.get(i);
    if (!c) continue;
    const entry = doc.createNode({ id: c.id, name: c.from.trim() });
    // Keep the item's comments: the line(s) above it, and its trailing comment moved above the entry.
    const above = [old.commentBefore, old.comment].filter((x): x is string => typeof x === "string" && x !== "");
    if (above.length) entry.commentBefore = above.join("\n");
    node.items[i] = entry;
  }
  node.flow = false;
  for (const c of conv.converted) changes.push({ rule: "merchants", from: JSON.stringify(c.from), to: `{id: ${c.id}, name: ${JSON.stringify(c.from.trim())}}` });
  for (const d of conv.dropped) changes.push({ rule: "merchants", from: JSON.stringify(d.from), to: `(removed: same normalized name as ${d.duplicateOf})` });
  plan.merchants = {
    converted: conv.converted.map(({ from, id }) => ({ from, id })),
    dropped: conv.dropped.map(({ from, duplicateOf }) => ({ from, duplicateOf })),
  };
  if (pending) {
    pending.newText = String(doc);
    pending.changes.push(...changes);
  } else plan.edits.push({ path: "accountant.yaml", newText: String(doc), changes });
}

function addOutputLanguage(text: string, lang: string): string {
  if (/^\s*Output language\s*:/im.test(text)) return text;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const heading = /^## Preferences[ \t]*\r?$/m.exec(text);
  if (heading) {
    const at = heading.index + heading[0].length;
    return `${text.slice(0, at)}${nl}${nl}Output language: ${lang}${text.slice(at)}`;
  }
  const base = text.endsWith("\n") ? text : text + nl;
  return `${base}${nl}## Preferences${nl}${nl}Output language: ${lang}${nl}`;
}

// ── Bundled copies (schemas/ and _meta_docs.yaml in the workspace) ──

function planBundled(ctx: WalkCtx): void {
  const { ws, plan, opts } = ctx;
  const consider = (rel: string, bundledPath: string | undefined, legacyKey: string) => {
    const wsPath = abs(ws, rel);
    if (!existsSync(wsPath) || !bundledPath || !existsSync(bundledPath)) return;
    const mine = readFileSync(wsPath);
    const bundled = readFileSync(bundledPath);
    const h = sha256(mine);
    if (h === sha256(bundled)) return; // up to date
    if ((LEGACY_BUNDLED_SHA256[legacyKey] ?? []).includes(h)) {
      plan.edits.push({
        path: rel,
        newText: bundled.toString("utf8"),
        changes: [{ rule: "refresh-bundled", from: "previous bundled version (unmodified)", to: "current bundled copy" }],
      });
      return;
    }
    const text = mine.toString("utf8");
    if (legacyKey === RECEIPT_SCHEMA_FILES.record && !isReceiptV2Schema(safeYaml(text))) {
      plan.notes.push(`${rel}: customized receipt v1 schema (no \`schema_version: const 2\`), not overwritten; \`accountant verify\` ignores it and validates the v2 records with the bundled schema. Port your changes onto the bundled receipt.schema.yaml, or delete the copy.`);
      return;
    }
    const hits = LEGACY_CONFIG_TOKENS.filter((t) => text.includes(t));
    if (hits.length > 0) {
      plan.notes.push(`${rel}: customized copy not overwritten; still contains legacy tokens: ${hits.join(", ")}. Merge the bundled version by hand (diff against the bundled file).`);
    }
  };
  consider("_meta_docs.yaml", opts.bundledManifest, "meta-docs.yaml");
  const sdir = join(ws, "schemas");
  if (existsSync(sdir) && statSync(sdir).isDirectory()) {
    for (const f of readdirSync(sdir)) {
      if (!f.endsWith(".schema.yaml")) continue;
      const obsolete = OBSOLETE_SCHEMAS[f];
      if (obsolete) {
        plan.notes.push(`schemas/${f}: ${obsolete}; delete it by hand.`);
      } else if (opts.bundledSchemasDir) {
        consider(`schemas/${f}`, join(opts.bundledSchemasDir, f), f);
      }
    }
  }
}

/** Top-level folders of removed features are moved as a whole under `_archived/`. */
function planArchive(ctx: WalkCtx): void {
  const { ws, plan } = ctx;
  for (const name of ARCHIVE_TOP_LEVEL_DIRS) {
    let isDir = false;
    try {
      const st = lstatSync(join(ws, name));
      if (st.isSymbolicLink()) {
        plan.notes.push(`${name} is a symlink; not archived — move it manually`);
        continue;
      }
      isDir = st.isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const to = `${ARCHIVE_DIR}/${name}`;
    if (pathExists(join(ws, ARCHIVE_DIR, name))) {
      plan.conflicts.push({ path: name, message: `cannot archive to "${to}": it already exists` });
    } else {
      plan.archives.push({ from: name, to, kind: "dir", rule: "archive-removed-feature" });
    }
  }
}

function planMigration(opts: MigrateOptions, contentScan = true): Plan {
  const ws = resolve(opts.workspace);
  const plan = emptyPlan();
  const ctx: WalkCtx = {
    ws,
    plan,
    opts,
    contentScan,
    hasLegacyProject: existsSync(join(ws, "PROJET.md")),
    configExists: existsSync(join(ws, "accountant.yaml")),
  };
  walk(ctx, "");
  if (contentScan) {
    planRecordsMove(ctx);
    planConfigLanguage(ctx);
    planMerchants(ctx);
    planReceipts(ws, plan, { configPending: Boolean(plan.config?.created), resume: readJournal(ws)?.status === "in-progress" });
  }
  planArchive(ctx);
  if (contentScan) planBundled(ctx);
  plan.renames.sort((a, b) => depth(b.from) - depth(a.from) || (a.kind === b.kind ? 0 : a.kind === "file" ? -1 : 1));
  return plan;
}

/** Cheap name-only scan used by `accountant verify` to warn about a legacy layout. */
export function detectLegacyLayout(workspace: string): string[] {
  const ws = resolve(workspace);
  if (!existsSync(ws)) return [];
  const plan = planMigration({ workspace: ws }, false);
  return plan.renames.map((r) => r.from);
}

/** Cheap scan used by `accountant verify`: data of removed personal features still in the workspace. */
export function detectLegacyPersonalData(workspace: string): string[] {
  const ws = resolve(workspace);
  const found: string[] = [];
  for (const name of ARCHIVE_TOP_LEVEL_DIRS) {
    try {
      if (lstatSync(join(ws, name)).isDirectory()) found.push(`${name}/`);
    } catch {
      /* absent */
    }
  }
  for (const f of ["PROJECT.md", "PROJET.md"]) {
    try {
      if (statSync(join(ws, f)).size > MAX_BYTES) continue;
      if (extractPersonalSections(readFileSync(join(ws, f), "utf8")).sections.length > 0) found.push(`${f} (household/personal section)`);
    } catch {
      /* absent */
    }
  }
  return found;
}

// ─── Execution ─────────────────────────────────────────────────────────────

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.migrate-tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function pathExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function moveEntry(ws: string, useGit: boolean, from: string, to: string): void {
  const a = abs(ws, from);
  const b = abs(ws, to);
  mkdirSync(dirname(b), { recursive: true });
  if (useGit && git(ws, ["mv", "--", from, to]) !== null) return;
  renameSync(a, b);
}

function writeJournal(ws: string, j: Journal): void {
  atomicWrite(join(ws, JOURNAL), JSON.stringify(j, null, 2) + "\n");
}

const ARCHIVE_HEADERS: Record<string, string> = {
  [`${ARCHIVE_DIR}/${ARCHIVE_ALERTS_FILE}`]: "# Alerts removed from receipt records by `accountant migrate` (personal-tax alerts, no longer produced by the toolkit).\n# Safe to delete once reviewed.\n",
  [ARCHIVE_UNPARSED_FILE]: UNPARSED_HEADER,
  [`${ARCHIVE_DIR}/${ARCHIVE_PROJECT_FILE}`]: "# Personal sections archived from PROJECT.md by `accountant migrate`\n\nThe toolkit only handles professional accounting. Safe to delete once reviewed.\n",
};

/** Group planned appends per archive file, in plan order. */
function groupAppends(plan: Plan): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const a of plan.appends) m.set(a.path, [...(m.get(a.path) ?? []), a.chunk]);
  return m;
}

/** Test-only fault injection: throw right after a phase of `applyPlan` (crash/resume tests). */
export const migrateTestHooks: { crashAfter?: "appends" | "edits"; crashBeforeWrite?: string; crashAfterWrite?: string } = {};

function readJournal(ws: string): Journal | null {
  try {
    return JSON.parse(readFileSync(join(ws, JOURNAL), "utf8")) as Journal;
  } catch {
    return null;
  }
}

/** Returns lines to show (the archived journal of a partial rollback). */
function applyPlan(ws: string, plan: Plan, opts: MigrateOptions, useGit: boolean): string[] {
  mkdirSync(join(ws, STATE_DIR), { recursive: true });
  const out: string[] = [];
  // Resuming an interrupted run: keep its journal (its backups hold the pre-migration bytes, and files it
  // created must stay "created" so a rollback deletes them), and only add what this plan adds.
  const prev = readJournal(ws);
  const resume = prev?.status === "in-progress" ? prev : null;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  if (prev?.status === "partially-rolled-back") {
    // The files it could not restore are only undoable through it: kept aside, never overwritten.
    const aside = `${STATE_DIR}/migrate-journal.partially-rolled-back-${ts}.json`;
    renameSync(join(ws, JOURNAL), abs(ws, aside));
    out.push(`Note: the partially rolled back journal archived to ${aside} (its backups stay in ${prev.backupDir}).`);
  }
  const backupDir = resume?.backupDir ?? `${STATE_DIR}/backup-${ts}`;
  const journal: Journal = {
    migration: MIGRATION_ID,
    status: "in-progress",
    startedAt: resume?.startedAt ?? new Date().toISOString(),
    backupDir,
    edits: resume ? [...resume.edits] : [],
    appends: resume ? [...(resume.appends ?? [])] : [],
    renames: resume ? [...resume.renames] : [],
  };
  const known = (path: string) => journal.edits.find((e) => e.path === path) ?? journal.appends!.find((a) => a.path === path);
  // Final text of every archive file, computed before anything is written (its hash is journaled).
  const appendText = new Map<string, string>();
  for (const [path, chunks] of groupAppends(plan)) {
    const exists = pathExists(abs(ws, path));
    let text = exists ? readFileSync(abs(ws, path), "utf8") : (ARCHIVE_HEADERS[path] ?? "");
    for (const c of chunks) {
      if (exists && text.includes(c)) continue; // already archived (interrupted earlier run)
      text += (text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n") + c;
    }
    appendText.set(path, text);
  }
  for (const e of plan.edits) {
    const prior = known(e.path);
    if (prior) {
      prior.planned = sha256(e.newText);
      continue;
    }
    const entry = { path: e.path, backup: `${backupDir}/${e.path}`, done: false, planned: sha256(e.newText) };
    mkdirSync(dirname(abs(ws, entry.backup)), { recursive: true });
    copyFileSync(abs(ws, e.path), abs(ws, entry.backup));
    journal.edits.push(entry);
  }
  for (const [path, text] of appendText) {
    const prior = known(path);
    if (prior) {
      prior.planned = sha256(text);
      continue;
    }
    const entry = { path, backup: pathExists(abs(ws, path)) ? `${backupDir}/${path}` : null, done: false, planned: sha256(text) };
    if (entry.backup) {
      mkdirSync(dirname(abs(ws, entry.backup)), { recursive: true });
      copyFileSync(abs(ws, path), abs(ws, entry.backup));
    }
    journal.appends!.push(entry);
  }
  for (const r of [...plan.renames, ...plan.archives]) {
    if (!journal.renames.some((x) => x.from === r.from && x.to === r.to)) journal.renames.push({ from: r.from, to: r.to, done: false });
  }
  writeJournal(ws, journal);
  const record = (path: string) => {
    const entry = known(path)!;
    entry.sha256 = sha256(readFileSync(abs(ws, path)));
    entry.done = true;
    writeJournal(ws, journal);
  };

  const write = (path: string, text: string) => {
    if (migrateTestHooks.crashBeforeWrite === path) throw new Error(`migrate test hook: crash before writing ${path}`);
    mkdirSync(dirname(abs(ws, path)), { recursive: true });
    atomicWrite(abs(ws, path), text);
    if (migrateTestHooks.crashAfterWrite === path) throw new Error(`migrate test hook: crash after writing ${path}`);
    record(path);
  };

  // Archive files first: data is copied out before it is removed from its source.
  for (const [path, text] of appendText) write(path, text);
  if (migrateTestHooks.crashAfter === "appends") throw new Error("migrate test hook: crash after appends");

  for (const e of plan.edits) write(e.path, e.newText);
  if (migrateTestHooks.crashAfter === "edits") throw new Error("migrate test hook: crash after edits");
  for (const r of [...plan.renames, ...plan.archives]) {
    if (pathExists(abs(ws, r.from)) && !pathExists(abs(ws, r.to))) moveEntry(ws, useGit, r.from, r.to);
    journal.renames.find((x) => x.from === r.from && x.to === r.to)!.done = true;
    writeJournal(ws, journal);
  }

  if (plan.conflicts.length === 0) writeFileSync(join(ws, MARKER), markerText(plan, opts));
  journal.status = "complete";
  journal.finishedAt = new Date().toISOString();
  writeJournal(ws, journal);
  return out;
}

function markerText(plan: Plan, opts: MigrateOptions): string {
  return [
    `layout: ${LAYOUT_ID}`,
    `migration: ${MIGRATION_ID}`,
    ...(plan.config?.created ? [`config_migration: ${CONFIG_MIGRATION_ID}`] : []),
    ...(plan.merchants ? [`merchants_migration: ${MERCHANTS_MIGRATION_ID}`] : []),
    ...(plan.receipts ? [`receipts_migration: ${RECEIPTS_MIGRATION_ID}`] : []),
    `applied_at: '${new Date().toISOString()}'`,
    `tool_version: '${opts.toolVersion ?? "unknown"}'`,
    "",
  ].join("\n");
}

/** Remove `relDir` and its parents while they are empty (never the workspace itself). */
function pruneEmptyDirs(ws: string, relDir: string): void {
  let d = relDir;
  while (d && d !== "." && d !== STATE_DIR) {
    try {
      rmdirSync(abs(ws, d));
    } catch {
      return; // not empty or absent
    }
    d = d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "";
  }
}

type Guard = "ok" | "modified" | "missing" | "unverifiable";

function rollback(ws: string, apply: boolean, force: boolean, useGit: boolean): MigrateResult {
  const lines: string[] = [];
  const jp = join(ws, JOURNAL);
  if (!existsSync(jp)) return { exitCode: 2, lines: [`error: no migration journal at ${JOURNAL}; nothing to roll back.`] };
  const j = JSON.parse(readFileSync(jp, "utf8")) as Journal;
  if (j.status === "rolled-back") return { exitCode: 0, lines: ["Journal already rolled back. Nothing to do."] };
  lines.push(`accountant migrate --rollback — journal of ${j.startedAt} (${j.status})${apply ? "" : " [DRY RUN]"}`);

  // Where does a pre-migration path live now? (edits were written before the renames.)
  const locate = (rel: string): string => {
    let p = rel;
    for (const r of j.renames) {
      if (!r.done) continue;
      if (p === r.from) p = r.to;
      else if (p.startsWith(`${r.from}/`)) p = r.to + p.slice(r.from.length);
    }
    if (!pathExists(abs(ws, p)) && pathExists(abs(ws, rel))) return rel;
    return p;
  };
  const guard = (e: { path: string; backup: string | null; done: boolean; sha256?: string; planned?: string }): Guard => {
    const cur = abs(ws, locate(e.path));
    if (!pathExists(cur)) return "missing";
    // What the migration may have left: the text it wrote (recorded, or planned before a crash), or, for
    // an entry never recorded as written, its backup.
    const expected = [e.sha256, e.planned, !e.done && e.backup && existsSync(abs(ws, e.backup)) ? sha256(readFileSync(abs(ws, e.backup))) : undefined].filter((x): x is string => !!x);
    if (expected.length === 0) return "unverifiable";
    return expected.includes(sha256(readFileSync(cur))) ? "ok" : "modified";
  };
  // The verbatim v1 copy of a receipt record (`_archived/receipts-v1/<month>/<name>`) belongs to the
  // record's edit: while that edit is not restored, deleting the copy would leave the v1 data nowhere.
  const v1CopyOf = (path: string): string | null =>
    path.startsWith(`${ARCHIVE_RECEIPTS_V1_DIR}/`) ? `receipts${path.slice(ARCHIVE_RECEIPTS_V1_DIR.length)}` : null;

  const renames = [...j.renames].reverse();
  for (const r of renames) lines.push(`  rename back: ${r.to} -> ${r.from}`);

  const blocked: string[] = [];
  const plan: Array<{ kind: "edit" | "append"; entry: Journal["edits"][number] | NonNullable<Journal["appends"]>[number]; go: boolean }> = [];
  const consider = (kind: "edit" | "append", entry: (typeof plan)[number]["entry"], verb: string) => {
    if (entry.restored) return;
    const record = kind === "append" && !force ? v1CopyOf(entry.path) : null;
    if (record && blocked.includes(record)) {
      lines.push(`  kept: ${entry.path} (the v1 copy of ${record}, which is not restored)`);
      plan.push({ kind, entry, go: false });
      return;
    }
    const g = guard(entry);
    // An archive file the migration created and that is gone already: nothing to delete, nothing to protect.
    const go = g === "ok" || (g === "missing" && kind === "append" && !("backup" in entry && entry.backup)) || force;
    if (g === "ok" || (g === "missing" && kind === "append")) lines.push(`  ${verb}: ${entry.path}`);
    else if (force) lines.push(`  ${verb} (FORCED, ${g === "unverifiable" ? "cannot verify" : g === "missing" ? "missing since migration" : "modified since migration"}): ${entry.path}`);
    else {
      blocked.push(entry.path);
      const shown = locate(entry.path);
      lines.push(
        g === "unverifiable"
          ? `  cannot verify (journal has no hash): ${shown} — not restored without --force`
          : g === "missing"
            ? `  missing since migration: ${shown} — not restored without --force`
            : `  modified since migration: ${shown} — not restored without --force`,
      );
    }
    plan.push({ kind, entry, go });
  };
  for (const e of j.edits) consider("edit", e, "restore");
  for (const a of j.appends ?? []) consider("append", a, a.backup ? "restore file" : "delete created file");

  if (!apply) {
    if (blocked.length > 0) lines.push("", `${blocked.length} file(s) changed since the migration and would be kept; add --force to overwrite them with the pre-migration version.`);
    lines.push("", "Re-run with --rollback --apply to execute.");
    return { exitCode: 0, lines };
  }

  for (const r of renames) {
    if (pathExists(abs(ws, r.to)) && !pathExists(abs(ws, r.from))) moveEntry(ws, useGit, r.to, r.from);
    if (r.to.includes("/")) pruneEmptyDirs(ws, r.to.slice(0, r.to.lastIndexOf("/"))); // e.g. _archived/receipt-logs/
  }
  for (const { kind, entry, go } of plan) {
    if (!go) continue;
    if (kind === "edit") {
      if (existsSync(abs(ws, (entry as Journal["edits"][number]).backup))) {
        atomicWrite(abs(ws, entry.path), readFileSync(abs(ws, (entry as Journal["edits"][number]).backup), "utf8"));
      }
    } else {
      const a = entry as NonNullable<Journal["appends"]>[number];
      if (a.backup) {
        if (existsSync(abs(ws, a.backup))) atomicWrite(abs(ws, a.path), readFileSync(abs(ws, a.backup), "utf8"));
      } else if (pathExists(abs(ws, a.path))) {
        rmSync(abs(ws, a.path));
        if (a.path.includes("/")) pruneEmptyDirs(ws, a.path.slice(0, a.path.lastIndexOf("/"))); // directories the migration created (only when empty)
      }
    }
    entry.restored = true;
  }
  try {
    rmdirSync(join(ws, ARCHIVE_DIR)); // only succeeds when empty (i.e. created by the migration)
  } catch {
    /* not empty or absent: keep */
  }
  j.finishedAt = new Date().toISOString();
  if (blocked.length > 0 && !force) {
    j.status = "partially-rolled-back";
    writeJournal(ws, j);
    lines.push("", `Partially rolled back: ${blocked.length} file(s) kept because they changed since the migration (re-run with --force to overwrite them).`);
    return { exitCode: 1, lines };
  }
  if (existsSync(join(ws, MARKER))) rmSync(join(ws, MARKER));
  j.status = "rolled-back";
  writeJournal(ws, j);
  lines.push("", "Rolled back.");
  return { exitCode: 0, lines };
}

// ─── Entry point ───────────────────────────────────────────────────────────

function summarizeChanges(changes: Change[]): string[] {
  const counts = new Map<string, number>();
  for (const c of changes) {
    const key = `${c.rule}: ${c.from.length > 100 ? c.from.slice(0, 97) + "..." : c.from} -> ${c.to.length > 100 ? c.to.slice(0, 97) + "..." : c.to}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `      ${k}${n > 1 ? ` (x${n})` : ""}`);
}

export function runMigrate(opts: MigrateOptions): MigrateResult {
  const ws = resolve(opts.workspace);
  const lines: string[] = [];

  if (!existsSync(ws) || !statSync(ws).isDirectory()) {
    return { exitCode: 2, lines: [`error: workspace not found or not a directory: ${ws}`] };
  }
  if (!isWorkspace(ws)) {
    return {
      exitCode: 2,
      lines: [
        `error: ${ws} does not look like an accountant workspace (none of: ${WORKSPACE_MARKERS.join(", ")}).`,
        "hint: pass --workspace <dir> pointing at the workspace root.",
      ],
    };
  }
  if (opts.outputLanguage && !/^[a-z]{2}$/.test(opts.outputLanguage)) {
    return { exitCode: 2, lines: [`error: --output-language must be an ISO 639-1 code (e.g. en, fr), got "${opts.outputLanguage}".`] };
  }
  const g = gitState(ws);

  if (opts.rollback) {
    const r = rollback(ws, Boolean(opts.apply), Boolean(opts.force), g.isRepo);
    return r;
  }

  const plan = planMigration(opts);
  const changesCount = plan.edits.reduce((n, e) => n + e.changes.length, 0);
  const pending = plan.renames.length + plan.archives.length + plan.edits.length;
  const hasMarker = existsSync(join(ws, MARKER));

  if (opts.json) {
    return {
      exitCode: plan.conflicts.length > 0 ? 1 : opts.check && pending > 0 ? 1 : 0,
      lines: [JSON.stringify({ migration: MIGRATION_ID, applied: false, ...plan, edits: plan.edits.map((e) => ({ path: e.path, changes: e.changes })), appends: plan.appends.map((a) => a.path) }, null, 2)],
    };
  }

  lines.push(`accountant migrate — migration ${MIGRATION_ID}${opts.apply ? "" : " (DRY RUN: nothing is changed)"}`);
  lines.push(`Workspace: ${ws}`);

  if (plan.renames.length > 0) {
    lines.push("", `Renames (${plan.renames.length}):`);
    for (const r of plan.renames) lines.push(`  ${r.from} -> ${r.to}${r.kind === "dir" ? "/" : ""}`);
  }
  const removed = plan.archives.filter((a) => a.rule !== "archive-receipt-log");
  if (removed.length > 0) {
    lines.push("", `Archive: data of removed personal features moved to ${ARCHIVE_DIR}/ (${removed.length}) — delete it when you no longer need it:`);
    for (const a of removed) lines.push(`  ${a.from}${a.kind === "dir" ? "/" : ""} -> ${a.to}${a.kind === "dir" ? "/" : ""}`);
  }
  if (plan.receipts) {
    const r = plan.receipts;
    lines.push("", `Receipts (${RECEIPTS_MIGRATION_ID}): ${r.converted.length} v1 record(s) rewritten as v2 in place (verbatim v1 copies under ${ARCHIVE_DIR}/receipts-v1/; nothing moves, no extraction sidecar is written):`);
    for (const c of r.converted) lines.push(`  ${c.path} -> ${c.id} (${c.status}${c.review.length ? `: ${c.review.join(", ")}` : ""})`);
    for (const x of r.synced) lines.push(`  ${x.path}: sync.${x.provider} = ${x.state} (from the logs)`);
    if (r.logs.length) {
      lines.push(`  Sync logs read into the records' \`sync\` blocks, then moved to ${ARCHIVE_DIR}/receipt-logs/:`);
      for (const l of r.logs) lines.push(`    ${l.path} -> ${l.to} (${l.applied} line(s) applied, ${l.unparsed} not attached)`);
    }
    if (r.unparsed.length) {
      lines.push(`  Lines not attached to a record (${r.unparsed.length}), kept in the archived logs and copied to ${ARCHIVE_UNPARSED_FILE}:`);
      for (const u of r.unparsed) lines.push(`    ${u.log}: ${u.line.trim()}  [${u.reason}]`);
    }
    if (r.index) lines.push(`  ${r.index} rebuilt (receipts index v2).`);
    lines.push("  Migrated judgments are kept but marked for re-judgment: no record is filed or synced by the migration; run `accountant receipt status` after applying.");
  }
  if (plan.appends.length > 0) {
    const counts = new Map<string, number>();
    for (const a of plan.appends) counts.set(a.path, (counts.get(a.path) ?? 0) + 1);
    lines.push("", "Files written or appended (archive copies, records files):");
    for (const [p, n] of counts) lines.push(`  ${p} (${n} entr${n > 1 ? "ies" : "y"})`);
  }
  if (plan.edits.length > 0) {
    lines.push("", `Content edits (${plan.edits.length} file(s), ${changesCount} change(s)):`);
    for (const e of plan.edits) {
      lines.push(`  ${e.path}`);
      lines.push(...summarizeChanges(e.changes));
    }
  }
  if (plan.config?.created) {
    lines.push("", `Config (${CONFIG_MIGRATION_ID}): accountant.yaml drafted from PROJECT.md (original copied to ${ARCHIVE_DIR}/${ARCHIVE_PRE_CONFIG_FILE}; a banner is added to PROJECT.md, prose untouched).`);
    lines.push(`  imported: ${plan.config.found.length ? plan.config.found.join(", ") : "(nothing recognized)"}`);
    if (plan.config.missing.length) lines.push(`  still missing (required): ${plan.config.missing.join(", ")}`);
    for (const n of plan.config.notes) lines.push(`  note: ${n}`);
  }
  if (plan.config?.records.length) lines.push(`  records files created: ${plan.config.records.join(", ")} (imported decisions and open questions; accountant.yaml itself holds neither)`);
  if (plan.recordsMoved?.length) {
    lines.push("", `Records (${CONFIG_MIGRATION_ID}): inline decisions / open questions of accountant.yaml move to their own files:`);
    for (const m of plan.recordsMoved) lines.push(`  ${m.kind} (${m.count} item(s)) -> ${m.to}`);
  }
  if (plan.merchants) {
    const { converted, dropped } = plan.merchants;
    lines.push("", `Merchants (${MERCHANTS_MIGRATION_ID}): ${converted.length} plain-string known_merchants entr${converted.length === 1 ? "y" : "ies"} of accountant.yaml become {id, name} (no category, GL or rate is invented):`);
    for (const c of converted) lines.push(`  ${JSON.stringify(c.from)} -> id ${c.id}`);
    for (const d of dropped) lines.push(`  ${JSON.stringify(d.from)} -> removed (same normalized name as ${d.duplicateOf}; add it as an alias if the spelling matters)`);
  }
  if (plan.projectHeadingsPending > 0) {
    lines.push("", `PROJECT.md: ${plan.projectHeadingsPending} legacy heading line(s) found (French or old numbering); re-run with --rewrite-project-headings to translate/renumber them (prose headings only: PROJECT.md is never parsed).`);
  }
  if (plan.conflicts.length > 0) {
    lines.push("", `Conflicts (${plan.conflicts.length}) — skipped, resolve by hand:`);
    for (const c of plan.conflicts) lines.push(`  ${c.path}: ${c.message}`);
  }
  if (plan.unmapped.length > 0) {
    lines.push("", `Unmapped values kept as-is (${plan.unmapped.length}) — user-defined or unexpected:`);
    for (const u of plan.unmapped) lines.push(`  ${u.file}: ${u.path} = ${JSON.stringify(u.value)}`);
  }
  if (plan.skipped.length > 0) {
    lines.push("", `Skipped (${plan.skipped.length}):`);
    for (const s of plan.skipped) lines.push(`  ${s.path}: ${s.reason}`);
  }
  if (plan.notes.length > 0) {
    lines.push("", "Notes:");
    for (const n of plan.notes) lines.push(`  ${n}`);
  }

  const conflictExit = plan.conflicts.length > 0 ? 1 : 0;

  if (pending === 0) {
    lines.push("", plan.conflicts.length > 0 ? "No applicable change (see conflicts above)." : "Nothing to do: the workspace already uses the English, professional-only layout.");
    if (opts.apply && plan.conflicts.length === 0 && !hasMarker) {
      mkdirSync(join(ws, STATE_DIR), { recursive: true });
      writeFileSync(join(ws, MARKER), markerText(plan, opts));
      lines.push(`Wrote ${MARKER}.`);
    }
    return { exitCode: conflictExit, lines };
  }

  if (!opts.apply) {
    lines.push("", "Dry run only. Re-run with --apply to execute (a git-clean workspace, or --force, is required).");
    return { exitCode: opts.check ? 1 : conflictExit, lines };
  }

  // Safety gates
  if (!g.isRepo && !opts.force) {
    return {
      exitCode: 2,
      lines: [
        ...lines,
        "",
        "error: the workspace is not a git repository, so there is no easy way back.",
        "Take a backup of the workspace first, then re-run with --apply --force.",
        `(A per-file backup of edited files and a journal are also written to ${STATE_DIR}/, and --rollback can undo the run.)`,
      ],
    };
  }
  if (g.isRepo && g.dirty && !opts.force) {
    return {
      exitCode: 2,
      lines: [...lines, "", "error: the git working tree has uncommitted changes. Commit or stash them first (or pass --force)."],
    };
  }
  const lock = join(ws, LOCK);
  mkdirSync(join(ws, STATE_DIR), { recursive: true });
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  } catch {
    return {
      exitCode: 2,
      lines: [...lines, "", `error: ${LOCK} exists: another migration is running, or a previous run crashed. Check ${JOURNAL}, then delete the lock and re-run (the run is resumable).`],
    };
  }
  try {
    lines.push(...applyPlan(ws, plan, opts, g.isRepo));
  } finally {
    rmSync(lock, { force: true });
  }

  lines.push("", `Applied: ${plan.renames.length} rename(s), ${plan.archives.length} archive move(s), ${plan.edits.length} file edit(s).`);
  lines.push(`Journal: ${JOURNAL} (undo with: accountant migrate --rollback --apply). Backups of edited files: ${STATE_DIR}/backup-*/`);
  lines.push("", "Manual follow-ups:", ...MEMORY_ADVICE.map((m) => `  ${m}`));
  if (!opts.outputLanguage) {
    lines.push("  Text written to Tiime/Revolut follows `preferences.output_language` in accountant.yaml (default: en). Keep French comments with: accountant config set preferences.output_language fr");
  }
  if (plan.config?.created) {
    lines.push("  accountant.yaml was drafted from PROJECT.md: run `accountant config check`, then complete what it reports (the workspace-configure skill can do it, or `accountant config set <key> <value>`). `operator` is never imported and must be set.");
  }
  lines.push("  Then run: accountant verify");
  return { exitCode: conflictExit, lines };
}
