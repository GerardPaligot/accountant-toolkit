/**
 * Pass-2 inputs (design §2.5): the context bundle printed by `receipt context` and the inputs
 * fingerprint that detects stale judgments. The fingerprint hashes everything a judgment depends
 * on except the judgment's own verdict: document facts, notes, resolutions, the current business
 * context, the company profile (judgmentProfile), decisions, open questions, the known merchant
 * (re-matched against the current known_merchants) and the pack slices.
 */
import { sha256Of } from "./fsx.js";
import type { LoadedPack } from "./pack.js";
import type { KnownMerchant } from "./merchants.js";
import type { ReceiptV2 } from "./types.generated.js";

export interface WorkspaceInputs {
  /** judgmentProfile() of accountant.yaml: the config fields a judgment depends on. */
  profile: JudgmentProfile;
  decisions: unknown[];
  openQuestions: unknown[];
}

const pick = (o: unknown, keys: readonly string[]): Record<string, unknown> | null => {
  if (!o || typeof o !== "object") return null;
  const out = Object.fromEntries(keys.filter((k) => (o as any)[k] !== undefined).map((k) => [k, (o as any)[k]]));
  return Object.keys(out).length ? out : null;
};

export interface JudgmentProfile {
  country: string | null;
  company: Record<string, unknown> | null;
  fiscal: Record<string, unknown> | null;
  premises: Record<string, unknown> | null;
}

/**
 * The part of accountant.yaml a judgment depends on (I3): country; company legal form, identifiers,
 * activity, employees and manager status (deductibility and business-link questions); fiscal year end,
 * tax and VAT regimes and currency; premises (home-office share). Operator, preferences, providers,
 * the accounting firm, known merchants (matched per record instead) and record paths are left out, so
 * changing them never makes a judgment stale. Feeds both the context bundle and the fingerprint.
 */
export function judgmentProfile(cfg: Record<string, any>): JudgmentProfile {
  return {
    country: typeof cfg.country === "string" ? cfg.country.toUpperCase() : null,
    company: pick(cfg.company, ["legal_form", "siren", "registration_id", "vat_number", "activity", "employees", "manager_status"]),
    fiscal: pick(cfg.fiscal, ["year_end", "tax_regime", "vat_regime", "currency"]),
    premises: pick(cfg.premises, ["enabled", "professional_ratio", "regime", "signed", "validated_by"]),
  };
}

/** JSON with object keys sorted, so equal data always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function packSlices(pack: LoadedPack) {
  const p = pack.pack;
  return {
    code: pack.code,
    pack_version: p.pack_version,
    tax_advice: p.tax_advice,
    gl_table: p.chart_of_accounts ? { system: p.chart_of_accounts.system, accounts: p.chart_of_accounts.accounts, defaults: p.chart_of_accounts.defaults } : null,
    asset: p.asset ?? null,
    alert_catalog: [...pack.alerts.values()].filter((a) => a.origin.includes("judgment")),
    references: p.references ?? [],
    judgment_guidance: (p as any).judgment_guidance ?? [],
    taxonomy: pack.taxonomy,
  };
}

/**
 * The user-supplied part of business_context: null fields dropped, and a link equal to the known
 * merchant's business_link dropped (judge fills it from the merchant, already an input). Judging
 * therefore leaves the fingerprint unchanged, so `context` and `judge` agree on it.
 */
function contextInput(r: ReceiptV2, merchant: KnownMerchant | null): Record<string, unknown> | null {
  const bc = r.judgment?.business_context;
  if (!bc) return null;
  const kept = Object.entries(bc).filter(([k, v]) => v !== null && v !== undefined && !(k === "link" && merchant?.business_link !== undefined && v === merchant.business_link));
  return kept.length ? Object.fromEntries(kept) : null;
}

/** The record part of the bundle: facts and what the user added, never the previous verdict. */
export function recordInputs(r: ReceiptV2, merchant: KnownMerchant | null = null) {
  return {
    id: r.id,
    file: { name: r.file.name, sha256: r.file.sha256, pages: r.file.pages, mime: r.file.mime },
    document_type: r.document_type,
    merchant: r.merchant,
    document: r.document,
    amounts: r.amounts,
    lines: r.lines,
    fx: r.fx,
    confidence: r.provenance.confidence,
    check_alerts: r.alerts.filter((a) => a.origin === "check"),
    notes: r.notes,
    resolutions: r.resolutions.map((x) => ({ alert_code: x.alert_code, resolution: x.resolution })),
    business_context: contextInput(r, merchant),
    duplicate_of: r.duplicate_of,
    duplicate_candidates: r.duplicate_candidates,
  };
}

/** Alerts the fx rule derives from the settlement amount. */
const SETTLEMENT_ALERTS = new Set(["FX_SETTLEMENT_MISSING", "FX_RATE_MISMATCH"]);

/**
 * Record inputs minus the FX settlement (amount, its source, the alerts derived from it). The settlement
 * is a bank fact learnt after the judgment and does not change a verdict, so setting it
 * (`enrich fx_settlement`) keeps a filed record filed. Rules that use it in the company currency
 * (asset threshold) still raise their own alerts, which do count.
 */
function fingerprintRecord(r: ReceiptV2, merchant: KnownMerchant | null) {
  const rec = recordInputs(r, merchant);
  return {
    ...rec,
    fx: rec.fx ? { ...rec.fx, settlement_amount: null, source: null } : null,
    check_alerts: rec.check_alerts.filter((a) => !SETTLEMENT_ALERTS.has(a.code)),
  };
}

export function inputsFingerprint(r: ReceiptV2, w: WorkspaceInputs, merchant: KnownMerchant | null, pack: LoadedPack): string {
  const inputs = { record: fingerprintRecord(r, merchant), profile: w.profile, decisions: w.decisions, open_questions: w.openQuestions, known_merchant: merchant, pack: packSlices(pack) };
  return `sha256:${sha256Of(canonicalJson(inputs))}`;
}

export function contextBundle(r: ReceiptV2, w: WorkspaceInputs, merchant: KnownMerchant | null, pack: LoadedPack) {
  return {
    record: recordInputs(r, merchant),
    company_profile: w.profile,
    decisions: w.decisions,
    open_questions: w.openQuestions,
    known_merchant: merchant,
    pack: packSlices(pack),
    contract: "Emit one JSON object matching `accountant receipt schema --kind judgment`, then run `accountant receipt judge <id> --input -`.",
    inputs_fingerprint: inputsFingerprint(r, w, merchant, pack),
  };
}

/**
 * Legacy marker of a requested re-judgment (records written before `rejudge_requested` existed): it never
 * equals a hash, so such a judgment stays stale. New writes set `provenance.judgment.rejudge_requested`.
 */
const LEGACY_STALE_MARKER = "stale:requested";

/** Whether the judgment is marked for rejudging: stale in every workspace until `receipt judge --rejudge`. */
export const rejudgeRequested = (r: ReceiptV2): boolean => r.provenance.judgment?.rejudge_requested === true || r.provenance.judgment?.inputs_fingerprint === LEGACY_STALE_MARKER;

export type JudgmentFreshness = "not_judged" | "fresh" | "stale";

/** Freshness against a known current fingerprint (pure; status.ts and the views share it). */
export function freshnessFor(r: ReceiptV2, currentFingerprint: string): JudgmentFreshness {
  const pj = r.provenance.judgment;
  if (!r.judgment || !pj?.inputs_fingerprint) return "not_judged";
  if (rejudgeRequested(r)) return "stale";
  return pj.inputs_fingerprint === currentFingerprint ? "fresh" : "stale";
}

export function freshness(r: ReceiptV2, w: WorkspaceInputs, merchant: KnownMerchant | null, pack: LoadedPack): JudgmentFreshness {
  return freshnessFor(r, inputsFingerprint(r, w, merchant, pack));
}
