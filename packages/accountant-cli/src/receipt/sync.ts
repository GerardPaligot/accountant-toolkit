/** Provider sync state machine and provider projections (design §2.6, `show --for`). */
import { canonicalJson } from "./context.js";
import { sha256Of } from "./fsx.js";
import type { LoadedPack } from "./pack.js";
import { renderComment } from "./providers.js";
import type { Provider } from "./status.js";
import type { ProviderMappingFile, ReceiptV2, SyncState } from "./types.generated.js";

export const SYNC_STATES = ["pending", "synced", "blocked", "skipped"] as const;
export type SyncStateName = (typeof SYNC_STATES)[number];

export interface SyncRequest {
  provider: Provider;
  state: SyncStateName;
  externalRef?: string;
  note?: string;
  blockerReason?: string;
  requestedAction?: string;
  /** Allow leaving synced or changing a synced external_ref; needs `reason`. */
  force?: boolean;
  reason?: string;
}

/**
 * Allowed moves. A synced record stays synced with the same external ref: un-syncing or changing the
 * ref would hide or re-point a booking that exists at the provider, so both need --force with a
 * --reason, and the caller logs the previous state (see forcedNote).
 */
const ALLOWED: Record<SyncStateName, readonly SyncStateName[]> = {
  pending: ["pending", "synced", "blocked", "skipped"],
  blocked: ["pending", "synced", "blocked", "skipped"],
  skipped: ["pending", "synced", "blocked", "skipped"],
  synced: ["synced"],
};

/**
 * Provider projection: what a sync skill pushes, plus the review facts it needs to decide whether to
 * push. Its hash is pushed_fingerprint (see projectionFingerprint for what it leaves out).
 *
 * review.blockers: never push (the record is not ready). review.questions: confirm with the user
 * before pushing. review.warnings: open warning alerts to mention in the recap.
 */
export function projection(
  r: ReceiptV2,
  provider: Provider,
  o: { pack: LoadedPack; mapping: ProviderMappingFile; companyCurrency: string | null; path: string; labels?: Record<string, string> },
) {
  const j = r.judgment;
  const categoryLabel = j ? o.pack.taxonomy.find((c) => c.id === j.category)?.label_en ?? j.category : null;
  const mapped = j ? o.mapping.categories[j.category] : undefined;
  const a = r.amounts;
  const foreign = o.companyCurrency !== null && a.currency !== o.companyCurrency;
  const companyAmount = foreign ? (r.fx?.settlement_amount ?? null) : a.total_incl_tax;
  const blockers: string[] = [];
  if (r.status !== "filed" && r.status !== "synced") blockers.push(`status_${r.status}`);
  if (r.file.missing) blockers.push("file_missing");
  if (r.duplicate_of) blockers.push("duplicate");
  const questions: string[] = [];
  if (provider === "tiime") {
    if (j?.corporate_tax.status === "no") questions.push("corporate_tax_no");
    if (j?.corporate_tax.status === "conditional" && !j.prior_decision) questions.push("corporate_tax_conditional_undecided");
    if (foreign && companyAmount === null) questions.push("fx_settlement_missing");
  }
  return {
    provider,
    id: r.id,
    date: r.document.date,
    document_number: r.document.number,
    document_type: r.document_type,
    merchant: { name: r.merchant.name, trade_name: r.merchant.trade_name, country: r.merchant.country, siren: r.merchant.siren, siret: r.merchant.siret, vat_number: r.merchant.vat_number },
    category: j?.category ?? null,
    category_label: categoryLabel,
    short_description: j?.short_description ?? null,
    label: (j ? o.labels?.[j.category] : undefined) ?? mapped?.label ?? null,
    comment: j ? (mapped ? renderComment(mapped.comment_template, { short_description: j.short_description, merchant: r.merchant.trade_name ?? r.merchant.name, category_label: categoryLabel! }) : j.short_description) : null,
    amount: { currency: a.currency, total_incl_tax: a.total_incl_tax, total_excl_tax: a.total_excl_tax, vat: Number((a.total_incl_tax - a.total_excl_tax).toFixed(2)) },
    vat_lines: a.vat_lines,
    fx: r.fx,
    /** Relative FX tolerance of the pack, for bank matching on foreign records; not part of the fingerprint. */
    fx_tolerance_rel: o.pack.tolerances.fx_rel,
    company_amount: companyAmount,
    company_currency: o.companyCurrency,
    gl_account: j?.gl_account.number ?? null,
    vat_recoverable: j?.vat.recoverable_amount ?? null,
    file: o.path,
    review: { blockers, questions, warnings: r.alerts.filter((x) => x.severity === "warning").map((x) => x.code) },
    status: r.status,
    sync: r.sync[provider] ?? { state: "pending" },
  };
}

/**
 * Hash of the record facts a push carries. It leaves out sync, status and review, and everything the
 * mapping or accountant.yaml derives (label, comment, category_label) or the pack sets (fx_tolerance_rel):
 * a mapping_version bump or a label override is not a record change and does not ask for a re-push.
 * The judgment wording still counts through short_description.
 */
export const projectionFingerprint = (p: ReturnType<typeof projection>): string => {
  const { sync: _sync, status: _status, review: _review, label: _label, comment: _comment, category_label: _cl, fx_tolerance_rel: _tol, ...rest } = p;
  return `sha256:${sha256Of(canonicalJson(rest))}`;
};

/** Next sync state for one provider, or an error message (illegal transition or missing fields). */
/** Whether the request needs --force: leaving synced, or a different external ref on a synced entry. */
export function needsForce(current: SyncState | undefined, req: SyncRequest): boolean {
  const from: SyncStateName = current?.state ?? "pending";
  if (!ALLOWED[from].includes(req.state)) return true;
  return from === "synced" && req.externalRef !== undefined && req.externalRef !== current?.external_ref;
}

/** History note of a forced move (kept in the record notes). */
export const forcedNote = (current: SyncState | undefined, req: SyncRequest, now: string): string =>
  `${now.slice(0, 10)} sync ${req.provider} forced: ${current?.state ?? "pending"}${current?.external_ref ? ` (${current.external_ref})` : ""} -> ${req.state}${req.externalRef ? ` (${req.externalRef})` : ""}: ${req.reason}`;

export function nextSyncState(current: SyncState | undefined, req: SyncRequest, now: string, pushedFingerprint: string | null): SyncState | string {
  const from: SyncStateName = current?.state ?? "pending";
  if (req.force && !req.reason?.trim()) return "--force needs --reason (it is logged in the record notes)";
  if (needsForce(current, req) && !req.force) {
    return from === "synced" && req.state === "synced"
      ? `${req.provider} is synced as ${current?.external_ref}; changing the external ref needs --force --reason`
      : `illegal sync transition for ${req.provider}: ${from} -> ${req.state} (a synced receipt stays synced; pass --force --reason to override)`;
  }
  const note = req.note !== undefined ? req.note : current?.note ?? null;
  switch (req.state) {
    case "synced": {
      const ref = req.externalRef ?? (from === "synced" ? current?.external_ref ?? undefined : undefined);
      if (!ref) return "--external-ref is required to mark a receipt synced";
      return { state: "synced", at: now, external_ref: ref, note, blocker: null, pushed_fingerprint: pushedFingerprint };
    }
    case "blocked":
      if (!req.blockerReason || !req.requestedAction) return "--blocker-reason and --requested-action are required to mark a receipt blocked";
      // A ref given with blocked records what the provider already holds (an upload that failed later).
      return { state: "blocked", at: now, external_ref: req.externalRef ?? current?.external_ref ?? null, note, blocker: { reason: req.blockerReason, requested_action: req.requestedAction, at: now }, pushed_fingerprint: current?.pushed_fingerprint ?? null };
    case "skipped":
    case "pending": {
      if (req.externalRef || req.blockerReason || req.requestedAction) return `--external-ref / --blocker-reason / --requested-action do not apply to state ${req.state}`;
      // A forced un-sync drops the ref (it is kept in the forced note): pending means "not at the provider".
      const unsync = from === "synced";
      return { state: req.state, at: now, external_ref: unsync ? null : current?.external_ref ?? null, note, blocker: null, pushed_fingerprint: unsync ? null : current?.pushed_fingerprint ?? null };
    }
  }
}
