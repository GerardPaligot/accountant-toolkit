/**
 * The single, pure status recompute used by every writer (design §2.6, Q11).
 *
 * Inputs: the record facts, judgment, non-check alerts, resolutions and sync states. Outputs: the
 * check alerts (replaced as a whole), review_reasons and status. Writers never set status by hand.
 */
import { checkRecord, type Finding, type Fiscal } from "./rules.js";
import type { LoadedPack } from "./pack.js";
import type { KnownMerchant } from "./merchants.js";
import { freshnessFor, rejudgeRequested, type JudgmentFreshness } from "./context.js";
import type { Alert, ReceiptV2 } from "./types.generated.js";

export const PROVIDERS = ["tiime", "revolut"] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface StatusContext {
  pack: LoadedPack;
  fiscal: Fiscal;
  today: string;
  /** Providers enabled in accountant.yaml now (status is recomputed against the current set). */
  enabledProviders: readonly Provider[];
  /** The known merchant of the record, when matched (expected VAT rate). */
  merchant?: KnownMerchant | null;
  /**
   * Current inputs fingerprint of a record (context.ts inputsFingerprint bound to the workspace). When
   * given, a stale judgment caps the status at `validated` (I2); when absent the judgment counts as fresh
   * (used by `judge`, which stores the fingerprint of the record it writes).
   */
  fingerprint?: (r: ReceiptV2) => string;
}

export interface Evaluation {
  record: ReceiptV2;
  /** Findings of the rules on the provisional record (what drove the alerts and reasons). */
  findings: Finding[];
  freshness: JudgmentFreshness;
}

const unique = <T>(xs: T[]) => [...new Set(xs)];

/** Check alerts derived from findings and record state; resolved codes are left out. */
function checkAlerts(r: ReceiptV2, findings: Finding[], ctx: StatusContext, resolved: ReadonlySet<string>): Alert[] {
  const out: Alert[] = [];
  const seen = new Set<string>();
  const push = (code: string, message: string, evidence?: string) => {
    const def = ctx.pack.alerts.get(code);
    if (!def || !def.origin.includes("check") || resolved.has(code) || seen.has(code)) return;
    seen.add(code);
    out.push({ code, severity: def.severity, message, origin: "check", ...(evidence ? { evidence } : {}) });
  };
  for (const f of findings) if (f.code) push(f.code, f.message, f.path || undefined);
  if (r.duplicate_of) push("DUPLICATE", `same bytes as ${r.duplicate_of}; excluded from totals`);
  if (r.duplicate_candidates.length > 0) push("POSSIBLE_DUPLICATE", `same merchant, date and total as ${r.duplicate_candidates.join(", ")}`);
  const low = Object.entries(r.provenance.confidence.fields).filter(([, v]) => v < ctx.pack.tolerances.low_confidence).map(([k]) => k);
  if (low.length > 0) push("LOW_EXTRACTION_CONFIDENCE", `low confidence or unreadable: ${low.join(", ")}`, "/provenance/confidence/fields");
  const expected = ctx.merchant?.vat_rate_pct;
  if (typeof expected === "number" && r.amounts.vat_lines.length > 0 && !r.amounts.vat_lines.some((v) => v.rate_pct === expected)) {
    push("VAT_RATE_IMPLAUSIBLE", `known merchant ${ctx.merchant!.id} usually charges ${expected}% VAT; the document shows ${r.amounts.vat_lines.map((v) => `${v.rate_pct}%`).join(", ")}`, "/amounts/vat_lines");
  }
  return out;
}

/**
 * The impossible states of a stored record: the one predicate behind the `receipt_integrity` status
 * errors. The per-status shapes (needs_review needs reasons and every other status has none; extracted
 * has no judgment and the other statuses have one; filed / synced carry no critical alert and nothing left
 * to complete; a synced provider has a ref and a time) are in the record schema. What the schema
 * cannot see is here: an error finding of the rules outside needs_review (`evaluate()` always turns one
 * into a review reason), filed or synced on a judgment marked for rejudging (`rejudge_requested`, or the
 * legacy marker of a converted v1 record: stale in every workspace, so capped at validated), and synced
 * without a provider in state synced. A status that merely differs
 * from today's `evaluate()` (a provider enabled since, a known merchant added, a decision changed) is
 * not impossible: it is stale, and the next receipt write refreshes it.
 *
 * `findings` are the rules run on the stored record (`checkRecord`), at full strictness outside
 * needs_review, like the provisional record of `evaluate()`.
 */
export function statusContradictions(r: ReceiptV2, findings: readonly Finding[]): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const errors = findings.filter((f) => f.level === "error" && f.rule !== "integrity");
  if (r.status !== "needs_review" && errors.length > 0) {
    out.push({ path: "/status", message: `status ${r.status} with error finding(s) ${unique(errors.map((f) => f.code ?? f.rule)).join(", ")}: a record with an error finding is needs_review. The record was edited by hand; restore it, or redo the change with the receipt command that owns it` });
  }
  if ((r.status === "filed" || r.status === "synced") && rejudgeRequested(r)) {
    out.push({ path: "/status", message: `status ${r.status} on a judgment marked for rejudging: such a judgment caps the status at validated until \`receipt judge --rejudge\`. The record was edited by hand; restore it, or redo the change with the receipt command that owns it` });
  }
  if (r.status === "synced" && !Object.values(r.sync).some((s) => s?.state === "synced")) {
    out.push({ path: "/status", message: "status synced needs at least one provider with sync state synced" });
  }
  return out;
}

function syncedEverywhere(r: ReceiptV2, enabled: readonly Provider[]): boolean {
  if (enabled.length === 0) return false;
  const states = enabled.map((p) => r.sync[p]?.state ?? "pending");
  return states.every((s) => s === "synced" || s === "skipped") && states.includes("synced");
}

/**
 * Whether a person may resolve `code` through `receipt enrich` (B2): a pack code marked `resolvable: true`,
 * or an info/warning code that no error-level finding currently carries. Critical codes and codes backed
 * by an error finding (TOTALS_MISMATCH, VAT_MISMATCH, an invalid VAT number...) are fixed through the facts.
 */
export function isResolvable(code: string, pack: LoadedPack, findings: readonly Finding[]): boolean {
  const def = pack.alerts.get(code);
  if (!def) return false;
  if (def.resolvable === true) return true;
  if (def.resolvable === false || def.severity === "critical") return false;
  return !findings.some((f) => f.level === "error" && f.code === code);
}

/** Recompute alerts (origin check), review_reasons and status. Pure: returns a new record. */
export function evaluate(input: ReceiptV2, ctx: StatusContext): Evaluation {
  const nonCheck = input.alerts.filter((a) => a.origin !== "check");
  // Provisional record: not in review, so arithmetic is judged at full strictness.
  const base: ReceiptV2 = { ...input, status: input.judgment ? "validated" : "extracted", review_reasons: [], alerts: nonCheck };
  const before = checkRecord(base, { pack: ctx.pack, fiscal: ctx.fiscal, today: ctx.today });
  // A resolution only counts for a resolvable code: a hand-edited or legacy resolution of a finding-backed
  // code never hides it.
  const resolved = new Set(input.resolutions.map((x) => x.alert_code).filter((c) => isResolvable(c, ctx.pack, before)));
  const kept = nonCheck.filter((a) => !resolved.has(a.code));
  const provisional: ReceiptV2 = { ...base, alerts: kept };
  const findings = kept.length === nonCheck.length ? before : checkRecord(provisional, { pack: ctx.pack, fiscal: ctx.fiscal, today: ctx.today });
  const alerts = [...checkAlerts(provisional, findings, ctx, resolved), ...kept];

  const reasons = unique([
    ...findings.filter((f) => f.level === "error").map((f) => f.code ?? `CHECK_${f.rule.toUpperCase()}`),
    ...alerts.filter((a) => a.code === "LOW_EXTRACTION_CONFIDENCE").map((a) => a.code),
    ...alerts.filter((a) => a.severity === "critical").map((a) => a.code),
  ]).filter((c) => !resolved.has(c));

  // The fingerprint covers the check alerts, never status or review_reasons, so it is computed on the
  // record with its new alerts before the status is chosen.
  const withAlerts: ReceiptV2 = { ...input, alerts };
  const fresh: JudgmentFreshness = !input.judgment ? "not_judged" : ctx.fingerprint ? freshnessFor(withAlerts, ctx.fingerprint(withAlerts)) : "fresh";

  // A stale judgment is still a judgment, but not one the books may rely on: it caps the status at
  // validated (judged, work pending) until `receipt judge --rejudge`; no new state, no review reason.
  let status: ReceiptV2["status"];
  if (reasons.length > 0) status = "needs_review";
  else if (!input.judgment) status = "extracted";
  else if (fresh === "stale" || input.judgment.info_to_complete.length > 0) status = "validated";
  else if (syncedEverywhere(input, ctx.enabledProviders)) status = "synced";
  else status = "filed";
  return { record: { ...withAlerts, status, review_reasons: reasons }, findings, freshness: fresh };
}

export const enabledProviders = (config: Record<string, any>): Provider[] => PROVIDERS.filter((p) => config?.providers?.[p]?.enabled === true);
