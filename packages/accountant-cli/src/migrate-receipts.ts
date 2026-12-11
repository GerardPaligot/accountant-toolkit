/**
 * Step 2026-receipts-2 of `accountant migrate` (design §7): receipt records v1 -> v2 and the four markdown
 * sync logs -> the records' `sync` blocks.
 *
 * Planning only: every write goes through the migrate plan (edits, appends, archive renames), so the step
 * is dry-run by default, journaled, sha-guarded on rollback and never deletes anything:
 * - each v1 record is rewritten in place as v2 (an edit; the pre-migration text is backed up by the journal)
 *   and copied verbatim to `_archived/receipts-v1/<YYYY-MM>/<name>` (an append that creates the file);
 * - the logs move to `_archived/receipt-logs/` (renames) and the lines no record could take are copied
 *   verbatim to `_archived/receipt-logs/unparsed.md`;
 * - receipts/_index.yaml is rebuilt from every v2 record (an edit, or an append when absent).
 * Status comes from the one `evaluate()` of the receipt store; records are rendered by the store's
 * `renderRecord` / `updateRecordText`. Nothing moves and no extraction sidecar is written (none existed).
 * Re-running is a no-op once no v1 record and no log is left.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ALERT_CODE_V2,
  ARCHIVE_RECEIPTS_V1_DIR,
  ARCHIVE_RECEIPT_LOGS_DIR,
  ARCHIVE_UNPARSED_FILE,
  DOCUMENT_TYPE_V2,
  LEGACY_DUPLICATE_ALERT,
  MIGRATION_REVIEW_CODE,
  PAYMENT_METHOD_V2,
  RECEIPT_LOGS,
  REGION_V2,
  TAX_STATUS_V2,
  VAT_PREFIX_COUNTRY,
} from "./migrate-tables.js";
import { companyCurrency, current, isSession, openSession, statusCtx, type Session } from "./commands/receipt-store.js";
import { evaluate, type Provider } from "./receipt/status.js";
import { duplicateId, mimeOf, pageCount, recordId } from "./receipt/ids.js";
import { sha256Of } from "./receipt/fsx.js";
import { INDEX_FILE, RECEIPTS_DIR, renderRecord, scanStore, updateRecordText } from "./receipt/store.js";
import { buildIndex, indexIsCurrent, renderIndex } from "./receipt/index-builder.js";
import { deriveAmounts } from "./receipt/build.js";
import { validateReceipt } from "./receipt/schema.js";
import { parseYaml } from "./yaml.js";
import type { Alert, ReceiptV2, SyncState } from "./receipt/types.generated.js";

// ─── Plan surface (the subset of migrate.ts's Plan this step writes) ───────

interface Change {
  rule: string;
  from: string;
  to: string;
}
export interface ReceiptsPlanTarget {
  archives: { from: string; to: string; kind: "file" | "dir"; rule: string }[];
  edits: { path: string; newText: string; changes: Change[] }[];
  appends: { path: string; chunk: string }[];
  conflicts: { path: string; message: string }[];
  notes: string[];
  skipped: { path: string; reason: string }[];
  receipts?: ReceiptsSummary;
}

export interface ReceiptsSummary {
  converted: { path: string; id: string; status: string; review: string[] }[];
  /** v2 records that only gained a sync state from the logs. */
  synced: { path: string; provider: string; state: string }[];
  logs: { path: string; to: string; applied: number; unparsed: number }[];
  unparsed: { log: string; line: string; reason: string }[];
  index: string | null;
}

export const UNPARSED_HEADER =
  "# Lines of the v1 receipt sync logs that `accountant migrate` could not attach to a receipt record (copied verbatim).\n# The full logs are archived next to this file. Safe to delete once reviewed.\n";

const abs = (ws: string, rel: string) => join(ws, ...rel.split("/"));
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ─── v1 record -> v2 ───────────────────────────────────────────────────────

interface Source {
  sha256: string;
  bytes: number;
  mime: string;
  pages: number | null;
}

interface V1Item {
  rel: string;
  /** Month folder name (YYYY-MM). */
  month: string;
  /** Text the conversion reads (after the english-2 value rewrites of this run, if any). */
  text: string;
  /** Text on disk (the verbatim backup). */
  diskText: string;
  data: Record<string, any>;
  source: Source | null;
  mtime: string;
  id?: string;
  duplicateOf?: string | null;
}

/** ISO2 country of a v1 merchant: the VAT number prefix, else FR for a v1 `FR` merchant, else null. */
function countryOf(m: Record<string, any>): string | null {
  const vat = str(m.vat_number)?.replace(/\s/g, "").toUpperCase();
  const prefix = vat && /^[A-Z]{2}/.test(vat) ? vat.slice(0, 2) : null;
  if (prefix) return VAT_PREFIX_COUNTRY[prefix] ?? prefix;
  return m.country === "FR" ? "FR" : null;
}

function normalizeTime(v: unknown): string | null {
  const t = str(v);
  if (!t) return null;
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(t)) return t;
  const m = /^(\d{1,2})\s*[h:.]\s*(\d{2})(?:\s*[:.]\s*(\d{2}))?/.exec(t.trim());
  if (!m) return null;
  return `${m[1]!.padStart(2, "0")}:${m[2]}${m[3] ? `:${m[3]}` : ""}`;
}

const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

interface Converted {
  record: ReceiptV2;
  /** Messages of the MIGRATION_REVIEW alert (empty: no forced review). */
  review: string[];
  notes: string[];
  /** Values the conversion cannot produce without inventing them: the record is a plan conflict. */
  conflicts: string[];
}

/**
 * v1 keys the conversion maps, per sub-object (`[]` marks array items). Any other key below a mapped
 * object becomes a `Legacy field a.b: value` note, so nothing v1 held is dropped silently.
 */
const V1_KEYS: Record<string, readonly string[]> = {
  "": ["file", "merchant", "document", "amounts", "nature", "business_context", "tax_analysis", "alerts", "prior_decision", "info_to_complete", "summary", "additional_information"],
  file: ["name", "type", "pages"],
  merchant: ["name", "trade_name", "siren", "siret", "vat_number", "rcs", "address", "country", "marketplace"],
  document: ["date", "time", "number", "payment_reference", "order_reference"],
  amounts: ["currency", "total_incl_tax", "total_excl_tax", "discounts", "rounding", "vat", "payment_method"],
  "amounts.vat[]": ["rate_pct", "base_excl_tax", "amount"],
  nature: ["category", "short_description", "details", "client_identity_on_document"],
  business_context: ["business_link", "guest", "reason", "location"],
  tax_analysis: ["corporate_tax_deductibility", "vat_deductibility", "suggested_gl_account", "fixed_asset"],
  "tax_analysis.corporate_tax_deductibility": ["status", "reason", "references"],
  "tax_analysis.vat_deductibility": ["status", "recoverable_amount", "reason", "eu_reverse_charge"],
  "tax_analysis.suggested_gl_account": ["number", "label"],
  "tax_analysis.fixed_asset": ["required", "depreciation_years"],
  "alerts[]": ["code", "severity", "message"],
  prior_decision: ["source", "position", "date"],
  additional_information: ["completion_date", "provided_by", "notes", "resolutions"],
  "additional_information.resolutions[]": ["alert_code", "resolution", "previous_corporate_tax_status", "new_corporate_tax_status"],
};

/** `Legacy field a.b: value` notes for every v1 key outside V1_KEYS (walks the known sub-objects). */
function legacyFields(v1: Record<string, any>): string[] {
  const out: string[] = [];
  const walk = (v: unknown, schemaPath: string, shown: string) => {
    const keys = V1_KEYS[schemaPath];
    if (!keys || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return;
    for (const [k, val] of Object.entries(v)) {
      const sub = schemaPath ? `${schemaPath}.${k}` : k;
      const subShown = shown ? `${shown}.${k}` : k;
      if (!keys.includes(k)) {
        if (val !== null && val !== undefined) out.push(`Legacy field ${subShown}: ${asText(val)}`);
      } else if (Array.isArray(val) && V1_KEYS[`${sub}[]`]) {
        val.forEach((item, i) => walk(item, `${sub}[]`, `${subShown}[${i}]`));
      } else walk(val, sub, subShown);
    }
  };
  walk(v1, "", "");
  return out;
}

/** File names quoted in a v1 duplicate message (the original it duplicates). */
const FILE_TOKEN = /[A-Za-z0-9][A-Za-z0-9._-]*\.(?:pdf|jpe?g|png|heic|webp|gif|tiff?|ya?ml)\b/gi;

function convert(item: V1Item, s: Session, ctx: { resolveFile: (name: string, self: string) => string | null }): Converted {
  const v1 = item.data;
  const review: string[] = [];
  const planNotes: string[] = [];
  const notes: string[] = [];
  const file = obj(v1.file);
  const m = obj(v1.merchant);
  const d = obj(v1.document);
  const a = obj(v1.amounts);
  const nature = obj(v1.nature);
  const tax = obj(v1.tax_analysis);
  const ct = obj(tax.corporate_tax_deductibility);
  const vat = obj(tax.vat_deductibility);
  const gl = obj(tax.suggested_gl_account);
  const fa = obj(tax.fixed_asset);
  const bc = obj(v1.business_context);
  const add = obj(v1.additional_information);
  const name = str(file.name) ?? basename(item.rel).replace(/\.ya?ml$/i, "");

  // Document type.
  const ftype = String(file.type ?? "other");
  const documentType = (DOCUMENT_TYPE_V2[ftype] ?? "other") as ReceiptV2["document_type"];
  if (ftype === "note") planNotes.push(`file.type "note" has no v2 equivalent: document_type set to other`);
  else if (!(ftype in DOCUMENT_TYPE_V2)) planNotes.push(`file.type ${JSON.stringify(ftype)} unknown: document_type set to other`);

  // Merchant.
  const siret = str(m.siret)?.replace(/\s/g, "") ?? null;
  const digits = siret?.replace(/\D/g, "") ?? "";
  const vatNumber = str(m.vat_number)?.replace(/\s/g, "").toUpperCase() ?? null;
  const merchantName = str(m.name) ?? str(m.trade_name) ?? "(unknown merchant)";
  if (!str(m.name)) review.push("merchant name missing in v1");

  // Amounts.
  const currency = (str(a.currency) ?? "").toUpperCase();
  const pm = a.payment_method;
  let paymentMethod: ReceiptV2["amounts"]["payment_method"] = null;
  if (typeof pm === "string" && pm !== "") {
    paymentMethod = (PAYMENT_METHOD_V2[pm] ?? "other") as ReceiptV2["amounts"]["payment_method"];
    if (!(pm in PAYMENT_METHOD_V2)) notes.push(`Legacy payment method: ${pm}`);
  }
  // Printed amounts only: a missing value is derived the way `receipt add` derives it (with a "derived:"
  // note) or makes the record a conflict, never 0.
  const conflicts: string[] = [];
  const totalIncl = num(a.total_incl_tax);
  if (totalIncl === null) conflicts.push("amounts.total_incl_tax is missing");
  const printedLines = (Array.isArray(a.vat) ? a.vat : []).map((raw: unknown, i: number) => {
    const l = obj(raw);
    const rate = num(l.rate_pct);
    const amount = num(l.amount);
    if (rate === null) conflicts.push(`amounts.vat[${i}].rate_pct is missing`);
    if (amount === null) conflicts.push(`amounts.vat[${i}].amount is missing`);
    return { rate_pct: rate ?? 0, base_excl_tax: num(l.base_excl_tax), amount: amount ?? 0 };
  });
  const rounding = num(a.rounding);
  const derived = deriveAmounts({ currency, total_incl_tax: totalIncl ?? 0, total_excl_tax: num(a.total_excl_tax), rounding, vat_lines: printedLines });
  // A derivation from an invented value is no derivation: report the missing inputs only.
  const amountsComplete = conflicts.length === 0;
  conflicts.push(...derived.errors.map((e) => e.replace(/^amounts\.vat_lines/, "amounts.vat")));
  if (amountsComplete) notes.push(...derived.notes);
  const vatLines = derived.vatLines;
  const fiscalCurrency = companyCurrency(s);
  const fx: ReceiptV2["fx"] =
    fiscalCurrency && currency && currency !== fiscalCurrency
      ? { original_amount: totalIncl ?? 0, original_currency: currency, rate: null, settlement_amount: null, source: "unknown", rate_date: null }
      : null;

  // Category.
  const rawCategory = str(nature.category) ?? "";
  const known = new Set(s.env.pack.taxonomy.map((c) => c.id));
  let category = rawCategory;
  if (!known.has(rawCategory)) {
    category = "miscellaneous";
    review.push(`unknown category ${JSON.stringify(rawCategory)} (set to miscellaneous)`);
  }
  const details = (Array.isArray(nature.details) ? nature.details : []).map(asText).filter((x: string) => x !== "");
  if (str(nature.client_identity_on_document)) notes.push(`Client identity on the document: ${nature.client_identity_on_document}`);

  // Prior decision: kept as a reference only when it names a decision of the workspace.
  const pd = obj(v1.prior_decision);
  let priorDecision: NonNullable<ReceiptV2["judgment"]>["prior_decision"] = null;
  const pdSource = str(pd.source);
  const decision = pdSource ? s.decisions.find((x) => x.id === pdSource.trim()) : undefined;
  if (decision) {
    priorDecision = { id: decision.id, position: str(pd.position) ?? decision.decision ?? "", date: typeof pd.date === "string" && DATE.test(pd.date) ? pd.date : null };
  } else if (pdSource || str(pd.position)) {
    notes.push(`Legacy prior decision (no matching decision id): ${[pdSource && `source ${pdSource}`, str(pd.position), str(pd.date)].filter(Boolean).join("; ")}`);
  }

  // Alerts.
  const alerts: Alert[] = [];
  let duplicateOf: string | null = item.duplicateOf ?? null;
  for (const raw of Array.isArray(v1.alerts) ? v1.alerts : []) {
    const al = obj(raw);
    const code0 = String(al.code ?? "");
    const message = str(al.message) ?? code0;
    if (code0 === LEGACY_DUPLICATE_ALERT && /DUPLICATE/i.test(message)) {
      if (!duplicateOf) {
        const names = message.match(FILE_TOKEN) ?? [];
        for (const n of names) {
          const hit = ctx.resolveFile(n, item.rel);
          if (hit) {
            duplicateOf = hit;
            break;
          }
        }
        if (!duplicateOf) review.push(`v1 duplicate alert whose original could not be found: ${message}`);
      }
      continue; // DUPLICATE is a check alert, recomputed from duplicate_of.
    }
    const code = ALERT_CODE_V2[code0] ?? code0;
    const def = s.env.pack.alerts.get(code);
    if (!def) {
      notes.push(`Legacy alert ${code0} (${al.severity ?? "?"}): ${message}`);
      if (al.severity === "critical") review.push(`legacy critical alert ${code0} is not in the ${s.env.pack.code} pack catalog (kept in notes)`);
      continue;
    }
    if (!def.origin.includes("judgment")) continue; // check alerts are recomputed by evaluate()
    alerts.push({ code, severity: def.severity, message, origin: "judgment" });
  }

  // Resolutions and notes.
  const resolvedAt = typeof add.completion_date === "string" && DATE.test(add.completion_date) ? `${add.completion_date}T00:00:00Z` : item.mtime;
  const by = str(add.provided_by) ?? "migrated-v1";
  const resolutions = (Array.isArray(add.resolutions) ? add.resolutions : [])
    .map((r: any) => {
      const code0 = str(r?.alert_code);
      const text = str(r?.resolution);
      if (!code0 || !text) return null;
      const statuses = r.previous_corporate_tax_status || r.new_corporate_tax_status ? ` (corporate tax: ${r.previous_corporate_tax_status ?? "?"} -> ${r.new_corporate_tax_status ?? "?"})` : "";
      return { alert_code: ALERT_CODE_V2[code0] ?? code0, resolution: `${text}${statuses}`, at: resolvedAt, by };
    })
    .filter((x: unknown): x is ReceiptV2["resolutions"][number] => x !== null);
  for (const n of Array.isArray(add.notes) ? add.notes : []) if (str(n)) notes.push(String(n));
  if (!resolutions.length && (str(add.completion_date) || str(add.provided_by))) notes.push(`Additional information provided${str(add.provided_by) ? ` by ${add.provided_by}` : ""}${str(add.completion_date) ? ` on ${add.completion_date}` : ""}.`);

  // Fields v1 allowed but v2 does not know: kept as notes (the verbatim v1 copy has everything).
  notes.push(...legacyFields(v1));

  const shortDescription = str(nature.short_description) ?? merchantName;
  const infoToComplete = (Array.isArray(v1.info_to_complete) ? v1.info_to_complete : [])
    .map((q: unknown) => (typeof q === "string" ? q : str(obj(q).question) ?? str(obj(q).text) ?? JSON.stringify(q)))
    .filter((q: string) => q.trim() !== "")
    .map((question: string) => ({ code: "legacy", question }));

  if (!item.source) review.push(`source file ${name} not found next to the record (file.missing)`);
  if (review.length > 0) alerts.push({ code: MIGRATION_REVIEW_CODE, severity: "critical", message: `Converted from v1; check: ${review.join("; ")}.`, origin: "enrich" });

  const record: ReceiptV2 = {
    schema_version: 2,
    id: item.id!,
    status: "validated",
    review_reasons: [],
    created_at: item.mtime,
    updated_at: item.mtime,
    file: item.source
      ? { name, original_name: name, sha256: item.source.sha256, bytes: item.source.bytes, pages: num(file.pages) ?? item.source.pages, mime: item.source.mime }
      : { name, original_name: name, sha256: null, bytes: 0, pages: num(file.pages), mime: mimeOf(name), missing: true },
    document_type: documentType,
    merchant: {
      name: merchantName,
      trade_name: str(m.trade_name),
      country: countryOf(m),
      region: (REGION_V2[String(m.country)] ?? "unknown") as ReceiptV2["merchant"]["region"],
      siren: str(m.siren)?.replace(/\s/g, "") ?? (digits.length >= 9 ? digits.slice(0, 9) : null),
      siret,
      vat_number: vatNumber,
      registration: str(m.rcs),
      address: str(m.address),
      marketplace: str(m.marketplace),
      known_merchant: null,
    },
    document: {
      date: String(d.date ?? ""),
      time: normalizeTime(d.time),
      number: str(d.number),
      payment_reference: str(d.payment_reference),
      order_reference: str(d.order_reference),
    },
    amounts: {
      currency,
      total_incl_tax: totalIncl ?? 0,
      total_excl_tax: derived.totalExcl,
      discounts: num(a.discounts),
      rounding,
      vat_lines: vatLines,
      payment_method: paymentMethod,
    },
    lines: [],
    fx,
    provenance: {
      source: "migrated-v1",
      extraction_file: null,
      extractor: { model: null, run_at: null },
      confidence: { overall: null, fields: {} },
      // A v1 judgment was never fingerprinted: it is kept but always stale, so the record stays at most
      // `validated` until `receipt judge --rejudge` (design §7: never filed or synced automatically).
      judgment: { model: null, run_at: item.mtime, inputs_fingerprint: "migrated-v1", pack_version: s.env.pack.pack.pack_version, rejudge_requested: true },
    },
    judgment: {
      category,
      short_description: shortDescription,
      details,
      gl_account: { number: str(gl.number), label: str(gl.label), source: "llm" },
      corporate_tax: {
        status: (TAX_STATUS_V2[String(ct.status)] ?? "not_assessed") as any,
        reason: str(ct.reason) ?? "",
        references: (Array.isArray(ct.references) ? ct.references : []).map(asText),
      },
      vat: {
        status: (TAX_STATUS_V2[String(vat.status)] ?? "not_assessed") as any,
        recoverable_amount: num(vat.recoverable_amount),
        reason: str(vat.reason),
        reverse_charge: typeof vat.eu_reverse_charge === "boolean" ? vat.eu_reverse_charge : null,
      },
      fixed_asset: { required: fa.required === true, depreciation_years: num(fa.depreciation_years) },
      business_context: { link: str(bc.business_link), guest: str(bc.guest), reason: str(bc.reason), location: str(bc.location) },
      prior_decision: priorDecision,
      info_to_complete: infoToComplete,
      summary: str(v1.summary) ?? shortDescription,
    },
    alerts,
    duplicate_of: duplicateOf,
    duplicate_candidates: [],
    resolutions,
    notes,
    sync: {},
  };
  // The known merchant is matched the way the store matches it (stored id, else name / VAT / SIREN).
  const km = statusCtx(s, record).merchant;
  if (km) record.merchant.known_merchant = km.id;
  return { record, review, notes: planNotes, conflicts };
}

// ─── Logs ──────────────────────────────────────────────────────────────────

interface LogEvent {
  /** Workspace-relative path of the record. */
  target: string;
  provider: Provider;
  state: SyncState;
  /** The line carries a [YYYY-MM-DD] date (an undated event takes the log mtime as `at`). */
  dated: boolean;
}

/** Rank of a log event for one record and provider: any dated event beats an undated one, then the later
 * date, then synced over blocked on the same date. */
const outranks = (a: LogEvent, b: LogEvent): boolean => {
  if (a.dated !== b.dated) return a.dated;
  if (a.dated && a.state.at !== b.state.at) return a.state.at! > b.state.at!;
  return a.state.state === "synced" && b.state.state !== "synced";
};

interface RecordRef {
  rel: string;
  /** Final id (v2 records: stored; v1: computed). */
  id: string;
}

/** A list item: bullet (-, *, +) or numbered (1. or 1)). */
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/;
const LINE_DATE = /\[(\d{4}-\d{2}-\d{2})\]/;
const YAML_TOKEN = /((?:\d{4}-\d{2}\/)?[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml)(?![A-Za-z0-9])/;
const YAML_TOKENS = new RegExp(YAML_TOKEN.source, "g");
const SEP = /\s+[—–]\s+|\s+-{1,2}\s+/;
const UUID_TAIL = /[\s(]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)?\s*$/i;
const TX_TAIL = /[\s(](?:tx|txn|transaction(?:\s+id)?)\s*[:#=]?\s*([A-Za-z0-9][A-Za-z0-9_-]{5,})\)?\s*$/i;
/**
 * Sections of a blockers log whose entries are done: an explicit marker only (✅, a heading that starts
 * with "resolved", "already enriched"), never a negation ("to be resolved", "not resolved", "to resolve").
 * In doubt the entry stays blocked: a wrong `blocked` is re-checked, a wrong `synced` is never pushed.
 */
const DONE_MARKER = /✅|^resolved\b|\balready enriched\b/i;
const NOT_DONE = /\b(?:not|to be|to resolve|unresolved|yet|pending|open)\b/i;
const isDoneHeading = (heading: string): boolean => {
  const h = heading.replace(/^\s*#+\s*/, "").trim();
  return DONE_MARKER.test(h) && !NOT_DONE.test(h);
};
/** Sections whose entries are not a sync state (audit notes, a queue for a future session). */
const INFO_HEADING = /\b(?:documented duplicates|queue|out of scope)\b/i;

const cleanHeading = (h: string) => h.replace(/^#+\s*/, "").replace(/[^\p{L}\p{N}\s().,:'/-]/gu, "").replace(/\s+/g, " ").trim();

function parseLog(
  log: (typeof RECEIPT_LOGS)[number],
  text: string,
  mtime: string,
  find: (token: string) => { ref: RecordRef | null; reason: string | null },
): { events: LogEvent[]; unparsed: { line: string; reason: string }[] } {
  const events: LogEvent[] = [];
  const unparsed: { line: string; reason: string }[] = [];
  const logName = basename(log.file);
  let heading = "";
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#{1,6}(?:\s|$)/.test(line)) {
      heading = line; // every heading level replaces the context: an H1 never leaks into its H2s
      continue;
    }
    const lm = LIST_LINE.exec(line);
    if (!lm) {
      // Prose, totals, blank lines stay in the archived log only; a line naming a record (a table row,
      // a paragraph) is copied to unparsed so it is reviewed, never silently ignored.
      if (YAML_TOKEN.test(line)) unparsed.push({ line, reason: "not a list item" });
      continue;
    }
    const body = lm[1]!;
    if (log.kind === "blockers" && INFO_HEADING.test(heading)) {
      unparsed.push({ line, reason: `informational section "${cleanHeading(heading)}"` });
      continue;
    }
    const tok = YAML_TOKEN.exec(body);
    if (!tok) {
      unparsed.push({ line, reason: "no record file name on the line" });
      continue;
    }
    // One line, one record: a state written for several files at once is not attributed (which one it
    // describes is a guess), so the line goes to unparsed for a human.
    const names = new Set([...body.matchAll(YAML_TOKENS)].map((m) => basename(m[1]!).toLowerCase()));
    if (names.size > 1) {
      unparsed.push({ line, reason: "several record file names on the line" });
      continue;
    }
    const hit = find(tok[1]!);
    if (!hit.ref) {
      unparsed.push({ line, reason: hit.reason ?? `no record named ${tok[1]}` });
      continue;
    }
    const date = LINE_DATE.exec(body)?.[1] ?? null;
    const at = date ? `${date}T00:00:00Z` : mtime;
    // Drop what closes the token (backquote, bracket) and the separator that follows it.
    const rest = body.slice(tok.index + tok[0].length).replace(/^[\s`)\]]*(?:(?:[—–]|-{1,2})\s+)?/, "");
    const parts = rest.split(SEP).map((p) => p.trim()).filter((p) => p !== "");
    const done = log.kind === "uploaded" || isDoneHeading(heading);
    let state: SyncState;
    if (done) {
      let note = parts.join(" — ");
      let ref: string | null = null;
      if (log.provider === "revolut") {
        const tx = UUID_TAIL.exec(` ${body}`) ?? TX_TAIL.exec(` ${body}`);
        if (tx) {
          ref = tx[1]!;
          note = note.replace(tx[0].trim(), "").replace(/[\s(—–-]+$/, "").trim();
        }
      }
      state = { state: "synced", at, external_ref: ref ?? `legacy:${logName}`, note: note || null, blocker: null, pushed_fingerprint: null };
    } else {
      const reason = parts[0] ?? (cleanHeading(heading) || "legacy blocker");
      const action = parts.slice(1).join(" — ") || `see the archived log ${ARCHIVE_RECEIPT_LOGS_DIR}/${logName}`;
      state = { state: "blocked", at, external_ref: null, note: null, blocker: { reason, requested_action: action, at }, pushed_fingerprint: null };
    }
    events.push({ target: hit.ref.rel, provider: log.provider, state, dated: date !== null });
  }
  return { events, unparsed };
}

// ─── Planner ───────────────────────────────────────────────────────────────

function mtimeOf(path: string): string {
  try {
    return isoSeconds(statSync(path).mtimeMs);
  } catch {
    return isoSeconds(Date.now());
  }
}

function sourceOf(path: string): Source | null {
  try {
    if (!statSync(path).isFile()) return null;
  } catch {
    return null;
  }
  const bytes = readFileSync(path);
  const mime = mimeOf(path);
  return { sha256: sha256Of(bytes), bytes: bytes.length, mime, pages: pageCount(bytes, mime) };
}

/** `dir/name.ext`, else the first free `dir/name.N.ext` (N >= 2). */
function uniqueArchivePath(ws: string, rel: string): string {
  if (!existsSync(abs(ws, rel))) return rel;
  const dot = rel.lastIndexOf(".");
  for (let n = 2; ; n++) {
    const candidate = `${rel.slice(0, dot)}.${n}${rel.slice(dot)}`;
    if (!existsSync(abs(ws, candidate))) return candidate;
  }
}

/** Set (or chain onto) the one edit of a file. */
function setEdit(plan: ReceiptsPlanTarget, path: string, newText: string, change: Change): void {
  const pending = plan.edits.find((e) => e.path === path);
  if (pending) {
    pending.newText = newText;
    pending.changes.push(change);
  } else plan.edits.push({ path, newText, changes: [change] });
}

/**
 * `resume`: an interrupted run is being resumed. Its records may be converted already while the index it
 * would have rebuilt is not, so the index is re-checked even with no v1 record or log left.
 */
export function planReceipts(ws: string, plan: ReceiptsPlanTarget, o: { configPending: boolean; resume?: boolean }): void {
  const scan = scanStore(ws);
  const logs = RECEIPT_LOGS.filter((l) => existsSync(abs(ws, l.file)));
  if (scan.legacy.length === 0 && logs.length === 0 && !o.resume) return;

  if (o.configPending) {
    plan.notes.push(`Receipts: ${scan.legacy.length} v1 record(s) and ${logs.length} sync log(s) are converted once accountant.yaml exists: run \`accountant config check\`, complete it, then re-run \`accountant migrate\`.`);
    return;
  }
  const session = openSession({ workspace: ws, cwd: ws, env: {} });
  if (!isSession(session)) {
    // Not a conflict: the other steps still apply, and verify keeps exiting 3 until the records convert.
    plan.notes.push(`Receipts: ${scan.legacy.length} v1 record(s) and ${logs.length} sync log(s) wait for a usable accountant.yaml (${session.err.join(" ").replace(/^error:\s*/, "").trim()}); fix it with \`accountant config check\`, then re-run \`accountant migrate\`.`);
    return;
  }
  const s = session;
  for (const inv of scan.invalid) plan.notes.push(`Receipts: ${inv.rel} cannot be loaded (${inv.message}); left as is, fix it by hand (\`accountant receipt check --all\`).`);
  const skippedBefore = plan.skipped.length;

  const pendingText = (rel: string) => plan.edits.find((e) => e.path === rel)?.newText;
  const summary: ReceiptsSummary = { converted: [], synced: [], logs: [], unparsed: [], index: null };

  // 1. Read the v1 records and their sources.
  const items: V1Item[] = [];
  for (const rel of [...scan.legacy].sort()) {
    const path = abs(ws, rel);
    const diskText = readFileSync(path, "utf8");
    const text = pendingText(rel) ?? diskText;
    let data: Record<string, any>;
    try {
      data = obj(parseYaml(text));
    } catch (e) {
      plan.skipped.push({ path: rel, reason: `receipt v1 record not converted: unparsable YAML (${(e as Error).message.split("\n")[0]})` });
      continue;
    }
    const name = str(obj(data.file).name);
    items.push({ rel, month: basename(dirname(rel)), text, diskText, data, source: name ? sourceOf(join(dirname(path), name)) : null, mtime: mtimeOf(path) });
  }

  // 2. Ids: rcp_<sha[:12]> (16 on a prefix collision); same bytes as an earlier record -> -dN + duplicate_of.
  const owner = new Map<string, string | null>(); // id -> sha256 (null: orphan)
  for (const r of scan.records) owner.set(r.data.id, r.data.file.sha256);
  const firstBySha = new Map<string, string>();
  for (const r of scan.records) if (r.data.file.sha256 && !r.data.duplicate_of && !firstBySha.has(r.data.file.sha256)) firstBySha.set(r.data.file.sha256, r.data.id);
  for (const it of items) {
    if (it.source) {
      const sha = it.source.sha256;
      const original = firstBySha.get(sha);
      if (original) {
        it.id = duplicateId(original, (id) => owner.has(id));
        it.duplicateOf = original;
      } else {
        it.id = recordId(sha, (id) => (owner.has(id) ? (owner.get(id) ?? "") : null));
        firstBySha.set(sha, it.id);
      }
      owner.set(it.id, sha);
    } else {
      // No source bytes: a stable id from the record path (sha256 null, file.missing). It has the
      // content-id shape but hashes no bytes; receipt_integrity skips the id check while sha256 is null.
      // Reconciliation when the source turns up: `receipt add` of the file creates its own content-id
      // record, POSSIBLE_DUPLICATE (same merchant, date and total) flags the pair, and the orphan record
      // is retired by hand (design.md, "Phase 4 review fixes", F12).
      const h = sha256Of(`missing:${it.rel}`);
      it.id = owner.has(`rcp_${h.slice(0, 12)}`) ? `rcp_${h.slice(0, 16)}` : `rcp_${h.slice(0, 12)}`;
      owner.set(it.id, null);
    }
  }

  // Lookup of records by YAML name (logs) and by source name (v1 duplicate messages).
  const refs: RecordRef[] = [...scan.records.map((r) => ({ rel: r.rel, id: r.data.id })), ...items.map((it) => ({ rel: it.rel, id: it.id! }))];
  const sourceNames = new Map<string, RecordRef[]>();
  for (const r of scan.records) sourceNames.set(r.data.file.name.toLowerCase(), [...(sourceNames.get(r.data.file.name.toLowerCase()) ?? []), { rel: r.rel, id: r.data.id }]);
  for (const it of items) {
    const n = str(obj(it.data.file).name)?.toLowerCase();
    if (n) sourceNames.set(n, [...(sourceNames.get(n) ?? []), { rel: it.rel, id: it.id! }]);
  }
  const byYaml = (token: string): { ref: RecordRef | null; reason: string | null } => {
    const t = token.replace(/\.yml$/i, ".yaml");
    const name = basename(t).toLowerCase();
    const month = t.includes("/") ? t.split("/")[0] : null;
    const hits = refs.filter((r) => basename(r.rel).replace(/\.yml$/i, ".yaml").toLowerCase() === name && (!month || r.rel.split("/")[1] === month));
    if (hits.length === 1) return { ref: hits[0]!, reason: null };
    if (hits.length > 1) return { ref: null, reason: `several records named ${basename(t)} (${hits.map((h) => h.rel).join(", ")})` };
    return { ref: null, reason: `no record named ${token}` };
  };
  const resolveFile = (name: string, self: string): string | null => {
    const n = name.toLowerCase();
    const hits = /\.ya?ml$/i.test(n) ? [byYaml(name).ref].filter((x): x is RecordRef => !!x) : (sourceNames.get(n) ?? []);
    const others = hits.filter((h) => h.rel !== self);
    return others.length === 1 ? others[0]!.id : null;
  };

  // 3. Convert.
  const converted = new Map<string, { item: V1Item; c: Converted }>();
  for (const it of items) {
    const c = convert(it, s, { resolveFile });
    converted.set(it.rel, { item: it, c });
    for (const n of c.notes) plan.notes.push(`${it.rel}: ${n}`);
  }

  // 4. Logs -> sync states, ranked by `outranks` (dated first, later date, then synced).
  const best = new Map<string, LogEvent>();
  const logStats: ReceiptsSummary["logs"] = [];
  for (const log of logs) {
    const text = pendingText(log.file) ?? readFileSync(abs(ws, log.file), "utf8");
    const parsed = parseLog(log, text, mtimeOf(abs(ws, log.file)), byYaml);
    for (const u of parsed.unparsed) summary.unparsed.push({ log: log.file, line: u.line, reason: u.reason });
    logStats.push({ path: log.file, to: `${ARCHIVE_RECEIPT_LOGS_DIR}/${basename(log.file)}`, applied: parsed.events.length, unparsed: parsed.unparsed.length });
    for (const ev of parsed.events) {
      const key = `${ev.target}\u0000${ev.provider}`;
      const prev = best.get(key);
      if (!prev || outranks(ev, prev)) best.set(key, ev);
    }
  }
  const touched = new Map<string, ReceiptV2>(); // existing v2 records that gain a sync state
  for (const ev of best.values()) {
    const conv = converted.get(ev.target);
    if (conv) {
      conv.c.record.sync[ev.provider] = ev.state;
      continue;
    }
    const existing = scan.records.find((r) => r.rel === ev.target);
    if (!existing || existing.data.sync[ev.provider]) continue; // already tracked by the store: the record wins
    const next = touched.get(ev.target) ?? structuredClone(existing.data);
    next.sync[ev.provider] = ev.state;
    touched.set(ev.target, next);
  }

  // 5. Status, schema, edits and verbatim backups.
  let blocked = 0;
  const finalRecords = new Map<string, ReceiptV2>();
  for (const { item, c } of converted.values()) {
    if (c.conflicts.length > 0) {
      blocked++;
      plan.conflicts.push({ path: item.rel, message: `receipt v1 record cannot be converted without inventing values: ${c.conflicts.join("; ")}. Fix the v1 record by hand (the printed values), then re-run.` });
      continue;
    }
    const ev = evaluate(c.record, statusCtx(s, c.record));
    const rec = ev.record;
    const issues = validateReceipt("record", rec);
    if (issues.length > 0) {
      blocked++;
      plan.conflicts.push({ path: item.rel, message: `receipt v1 record cannot be converted: ${issues.slice(0, 3).map((i) => `${i.path || "/"} ${i.message}`).join("; ")}${issues.length > 3 ? ` (+${issues.length - 3} more)` : ""}. Fix the v1 record by hand, then re-run.` });
      continue;
    }
    const backup = `${ARCHIVE_RECEIPTS_V1_DIR}/${item.month}/${basename(item.rel)}`;
    if (existsSync(abs(ws, backup))) {
      if (readFileSync(abs(ws, backup), "utf8") !== item.diskText) {
        blocked++;
        plan.conflicts.push({ path: item.rel, message: `cannot back up to ${backup}: a different file already exists there` });
        continue;
      }
    } else plan.appends.push({ path: backup, chunk: item.diskText });
    setEdit(plan, item.rel, renderRecord(rec), { rule: "receipt-v2", from: "receipt v1", to: `v2 ${rec.id} (${rec.status}${rec.review_reasons.length ? `: ${rec.review_reasons.join(", ")}` : ""})` });
    finalRecords.set(item.rel, rec);
    summary.converted.push({ path: item.rel, id: rec.id, status: rec.status, review: rec.review_reasons });
  }
  for (const [rel, next] of touched) {
    const existing = scan.records.find((r) => r.rel === rel)!;
    const rec = evaluate({ ...next, updated_at: s.now }, statusCtx(s, next)).record;
    setEdit(plan, rel, updateRecordText(existing.text, rec), { rule: "receipt-sync", from: "(no sync state)", to: Object.keys(rec.sync).join(", ") });
    finalRecords.set(rel, rec);
    for (const p of Object.keys(next.sync) as Provider[]) if (!existing.data.sync[p]) summary.synced.push({ path: rel, provider: p, state: next.sync[p]!.state });
  }

  // 6. Logs: archived once every record under receipts/ is loaded and converted (else kept for the next
  // run). A record that cannot be read or converted may be the one a log line describes: archiving the
  // log would lose that state, so it blocks, as a conflict naming the files.
  const unreadable = [...scan.invalid.map((i) => i.rel), ...plan.skipped.slice(skippedBefore).map((x) => x.path)].filter((rel) => rel.startsWith(`${RECEIPTS_DIR}/`));
  if (logs.length > 0 && unreadable.length > 0) {
    blocked++;
    plan.conflicts.push({ path: logs.map((l) => l.file).join(", "), message: `sync logs not archived: ${unreadable.length} record(s) under ${RECEIPTS_DIR}/ cannot be loaded or converted (${unreadable.join(", ")}); fix them, then re-run \`accountant migrate\`.` });
  }
  if (blocked === 0) {
    for (const log of logs) {
      // A log re-created after a migration archives next to the first one, never over it.
      const to = uniqueArchivePath(ws, `${ARCHIVE_RECEIPT_LOGS_DIR}/${basename(log.file)}`);
      plan.archives.push({ from: log.file, to, kind: "file", rule: "archive-receipt-log" });
      summary.logs.push({ ...logStats.find((l) => l.path === log.file)!, to });
    }
    const byLog = new Map<string, string[]>();
    for (const u of summary.unparsed) byLog.set(u.log, [...(byLog.get(u.log) ?? []), u.line]);
    for (const [log, lines] of byLog) plan.appends.push({ path: ARCHIVE_UNPARSED_FILE, chunk: `## ${log}\n\n${lines.join("\n")}\n` });
  } else if (logs.length > 0) {
    plan.notes.push(`Receipts: the sync logs stay in place until every v1 record converts (${blocked} conflict(s) above); re-run after fixing them.`);
  }

  // 7. Index: every v2 record (existing ones as the store sees them now, plus the converted ones), when a
  // record changed or the index on disk is not the store's (a resumed run that crashed before it).
  const records = [
    ...scan.records.map((r) => ({ rel: r.rel, data: finalRecords.get(r.rel) ?? current(s, r.data).record })),
    ...[...finalRecords].filter(([rel]) => !scan.records.some((r) => r.rel === rel)).map(([rel, data]) => ({ rel, data })),
  ].sort((x, y) => x.rel.localeCompare(y.rel));
  const idx = buildIndex(records, { currency: companyCurrency(s), pack: s.env.pack, generatedAt: s.now });
  const rel = `${RECEIPTS_DIR}/${INDEX_FILE}`;
  const onDisk = existsSync(abs(ws, rel)) ? readFileSync(abs(ws, rel), "utf8") : null;
  if (finalRecords.size > 0 || (records.length > 0 && !indexIsCurrent(onDisk, idx))) {
    const text = renderIndex(idx);
    if (onDisk !== null) setEdit(plan, rel, text, { rule: "receipt-index", from: "previous index", to: `receipts index v2 (${records.length} record(s))` });
    else plan.appends.push({ path: rel, chunk: text });
    summary.index = rel;
  }
  plan.receipts = summary;
}
