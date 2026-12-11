/**
 * The receipt store on disk: scanning receipts/YYYY-MM/*.yaml, rendering new records in schema key
 * order, and comment-preserving updates of existing records (design §2.1, §5).
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, stringify, type Document } from "yaml";
import { parseYaml } from "../yaml.js";
import { validateReceipt } from "./schema.js";
import { atomicWrite } from "./fsx.js";
import type { ReceiptV2 } from "./types.generated.js";

export const RECEIPTS_DIR = "receipts";
export const INDEX_FILE = "_index.yaml";
export const MONTH_DIR = /^\d{4}-(0[1-9]|1[0-2])$/;
const RECORD_FILE = /^[^_.].*\.ya?ml$/;

export interface StoredRecord {
  /** Absolute path of the record YAML. */
  path: string;
  /** Path relative to the workspace. */
  rel: string;
  /** Absolute month folder. */
  dir: string;
  text: string;
  data: ReceiptV2;
}

export interface StoreScan {
  records: StoredRecord[];
  /** v1 records (no schema_version): need `accountant migrate`. */
  legacy: string[];
  /** Records that cannot be parsed or fail the v2 schema. */
  invalid: { rel: string; message: string }[];
}

export const receiptsDir = (ws: string) => join(ws, RECEIPTS_DIR);

export function scanStore(ws: string): StoreScan {
  const root = receiptsDir(ws);
  const scan: StoreScan = { records: [], legacy: [], invalid: [] };
  if (!existsSync(root)) return scan;
  const months = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && MONTH_DIR.test(d.name)).map((d) => d.name).sort();
  for (const m of months) {
    const dir = join(root, m);
    for (const f of readdirSync(dir).filter((x) => RECORD_FILE.test(x)).sort()) {
      const path = join(dir, f);
      const rel = relative(ws, path);
      let text: string;
      let data: unknown;
      try {
        text = readFileSync(path, "utf8");
        data = parseYaml(text);
      } catch (e) {
        scan.invalid.push({ rel, message: `cannot parse: ${(e as Error).message.split("\n")[0]}` });
        continue;
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        scan.invalid.push({ rel, message: "not a mapping" });
        continue;
      }
      if (!("schema_version" in data)) {
        scan.legacy.push(rel);
        continue;
      }
      const issues = validateReceipt("record", data);
      if (issues.length > 0) {
        scan.invalid.push({ rel, message: `schema: ${issues[0]!.path || "/"} ${issues[0]!.message}${issues.length > 1 ? ` (+${issues.length - 1} more)` : ""}` });
        continue;
      }
      scan.records.push({ path, rel, dir, text, data: data as ReceiptV2 });
    }
  }
  // Two files with one id (a hand copy, or a crash mid re-extraction): both are invalid until fixed,
  // so no writer can pick one at random.
  const byId = new Map<string, StoredRecord[]>();
  for (const r of scan.records) byId.set(r.data.id, [...(byId.get(r.data.id) ?? []), r]);
  for (const [id, rs] of byId) {
    if (rs.length < 2) continue;
    for (const r of rs) scan.invalid.push({ rel: r.rel, message: `duplicate id ${id} (also in ${rs.filter((x) => x !== r).map((x) => x.rel).join(", ")}); keep one record` });
  }
  scan.records = scan.records.filter((r) => byId.get(r.data.id)!.length === 1);
  return scan;
}

export const findRecord = (scan: StoreScan, id: string) => scan.records.find((r) => r.data.id === id) ?? null;

/** Canonical path (symlinks resolved, e.g. /tmp vs /private/tmp on macOS) when it exists. */
export const realPath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Find a record by id or by a path (absolute or workspace/cwd-relative). */
export function resolveTarget(scan: StoreScan, ws: string, cwd: string, target: string): StoredRecord | null {
  const byId = findRecord(scan, target);
  if (byId) return byId;
  for (const base of [cwd, ws]) {
    const abs = target.startsWith("/") ? target : join(base, target);
    const want = realPath(abs);
    const hit = scan.records.find((r) => r.path === abs || realPath(r.path) === want);
    if (hit) return hit;
  }
  return null;
}

/** The record in schema key order (the order of receipt.schema.yaml `properties`). */
const KEY_ORDER = ["schema_version", "id", "status", "review_reasons", "created_at", "updated_at", "file", "document_type", "merchant", "document", "amounts", "lines", "fx", "provenance", "judgment", "alerts", "duplicate_of", "duplicate_candidates", "resolutions", "notes", "sync"];

function ordered(r: ReceiptV2): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const k of KEY_ORDER) if (k in r) o[k] = (r as any)[k];
  for (const k of Object.keys(r)) if (!(k in o)) o[k] = (r as any)[k];
  return o;
}

const json = (v: unknown) => JSON.stringify(v);

function assertRoundTrip(text: string, r: ReceiptV2): void {
  const back = parseYaml(text);
  if (json(back) !== json(ordered(r))) throw new Error(`internal error: record ${r.id} does not round-trip through YAML`);
}

/** Render a new record. */
export function renderRecord(r: ReceiptV2): string {
  const text = stringify(ordered(r), { lineWidth: 0 });
  assertRoundTrip(text, r);
  return text;
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Apply `next` onto the document, touching only what changed (scalars mutated in place keep comments). */
function merge(doc: Document, path: (string | number)[], prev: unknown, next: unknown): void {
  if (json(prev) === json(next)) return;
  const node = path.length ? doc.getIn(path, true) : doc.contents;
  // An empty `[]` / `{}` that gains items becomes a block collection (as a fresh render would be).
  if ((isMap(node) || isSeq(node)) && node.flow && node.items.length === 0) node.flow = false;
  if (isPlain(prev) && isPlain(next) && isMap(node)) {
    for (const k of Object.keys(prev)) if (!(k in next)) doc.deleteIn([...path, k]);
    for (const k of Object.keys(next)) {
      if (k in prev) merge(doc, [...path, k], prev[k], next[k]);
      else doc.setIn([...path, k], doc.createNode(next[k]));
    }
    return;
  }
  if (isScalar(node) && (next === null || typeof next !== "object")) {
    node.value = next;
    return;
  }
  // Arrays whose existing items are untouched only grow: append (keeps comments on old items).
  if (Array.isArray(prev) && Array.isArray(next) && isSeq(node) && next.length >= prev.length && prev.every((v, i) => json(v) === json(next[i]))) {
    for (const v of next.slice(prev.length)) node.add(doc.createNode(v));
    return;
  }
  doc.setIn(path, doc.createNode(next));
}

/** Update an existing record text to `next`, preserving comments and untouched formatting. */
export function updateRecordText(text: string, next: ReceiptV2): string {
  const doc = parseDocument(text);
  const prev = parseYaml(text);
  merge(doc, [], prev, ordered(next));
  // New top-level keys land at the end; schema order is restored only for freshly rendered records.
  const out = doc.toString({ lineWidth: 0 });
  const back = parseYaml(out) as Record<string, unknown>;
  const want = ordered(next);
  const sameContent = Object.keys(want).length === Object.keys(back).length && Object.keys(want).every((k) => json(back[k]) === json(want[k]));
  if (!sameContent) throw new Error(`internal error: record ${next.id} update does not round-trip through YAML`);
  return out;
}

export function writeRecord(path: string, next: ReceiptV2, previousText: string | null): string {
  const text = previousText === null ? renderRecord(next) : updateRecordText(previousText, next);
  atomicWrite(path, text);
  return text;
}

/**
 * Inbox candidates: regular files at the receipts/ root, minus hidden files, .yaml, .xlsx, .md and the
 * index. Entries that are not regular files (a dangling symlink, a socket...) are skipped and named in
 * `skipped` so the caller can warn; a symlink to a regular file counts as that file.
 */
export function inboxEntries(ws: string): { files: string[]; skipped: string[] } {
  const root = receiptsDir(ws);
  if (!existsSync(root)) return { files: [], skipped: [] };
  const files: string[] = [];
  const skipped: string[] = [];
  for (const f of readdirSync(root).sort()) {
    if (f.startsWith(".") || f.startsWith("_") || /\.(ya?ml|xlsx|md|json)$/i.test(f)) continue;
    let st;
    try {
      st = statSync(join(root, f));
    } catch {
      skipped.push(f);
      continue;
    }
    if (st.isFile()) files.push(f);
    else if (!st.isDirectory()) skipped.push(f);
  }
  return { files, skipped };
}

export const inboxFiles = (ws: string): string[] => inboxEntries(ws).files;

export const PENDING_MARKER = /^\.add-pending-[0-9a-f]{16}\.json$/;

export interface StoreHealth {
  /** Files in a month folder that no record references (same-bytes adoption candidates for `add`). */
  orphanSources: string[];
  /** Leftover crash-resume markers of `add` (receipts/.add-pending-*.json). */
  markers: string[];
}

/** Leftovers a crash can leave: orphan source files in month folders and pending-add markers. */
export function storeHealth(ws: string, scan: StoreScan): StoreHealth {
  const root = receiptsDir(ws);
  const health: StoreHealth = { orphanSources: [], markers: [] };
  if (!existsSync(root)) return health;
  health.markers = readdirSync(root).filter((f) => PENDING_MARKER.test(f)).sort().map((f) => relative(ws, join(root, f)));
  const referenced = new Set([...scan.records.map((r) => join(r.dir, r.data.file.name)), ...scan.invalid.map((i) => join(ws, i.rel))]);
  // A record that failed to load still names its source in the YAML: do not call that source an orphan.
  for (const i of scan.invalid) {
    try {
      const name = (parseYaml(readFileSync(join(ws, i.rel), "utf8")) as any)?.file?.name;
      if (typeof name === "string") referenced.add(join(ws, i.rel, "..", name));
    } catch {
      // Unreadable: nothing to protect.
    }
  }
  for (const d of readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory() && MONTH_DIR.test(x.name)).map((x) => x.name).sort()) {
    const dir = join(root, d);
    for (const f of readdirSync(dir).sort()) {
      if (f.startsWith(".") || f.startsWith("_") || /\.ya?ml$/i.test(f) || /\.extraction(\.\d+)?\.json$/.test(f)) continue;
      if (!referenced.has(join(dir, f))) health.orphanSources.push(relative(ws, join(dir, f)));
    }
  }
  return health;
}
