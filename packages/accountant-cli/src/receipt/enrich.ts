/**
 * `receipt enrich`: user context added after the fact.
 * Append-only history: notes and resolutions only grow; extraction facts are never edited here.
 */
import { fitsMinorUnits } from "./money.js";
import type { LoadedPack } from "./pack.js";
import type { ReceiptV2 } from "./types.generated.js";

export const ENRICH_KEYS = ["business_context", "notes", "resolve", "extra_info", "fx_settlement", "rejudge"] as const;
const BC_KEYS = ["link", "guest", "reason", "location"] as const;
export const FX_SETTLEMENT_SOURCES = ["bank", "user"] as const;

export interface EnrichInput {
  business_context?: Partial<Record<(typeof BC_KEYS)[number], string | null>>;
  notes?: string | string[];
  resolve?: { alert_code: string; resolution: string }[];
  extra_info?: Record<string, string | number | boolean>;
  /** Amount charged in the company currency (bank statement or user), for a foreign-currency record. */
  fx_settlement?: { amount: number; source: (typeof FX_SETTLEMENT_SOURCES)[number] };
  rejudge?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Shape check of the enrich input; extraction or judgment fields are refused. */
export function enrichInputErrors(v: unknown): string[] {
  if (!isObj(v)) return ["input must be a JSON object"];
  const errs: string[] = [];
  const extra = Object.keys(v).filter((k) => !(ENRICH_KEYS as readonly string[]).includes(k));
  if (extra.length > 0) errs.push(`unknown key(s) ${extra.join(", ")}: enrich takes only ${ENRICH_KEYS.join(", ")} (facts are corrected with \`receipt add --reextract\`, verdicts with \`receipt judge --rejudge\`)`);
  if (v.business_context !== undefined) {
    if (!isObj(v.business_context)) errs.push("business_context must be an object");
    else for (const [k, x] of Object.entries(v.business_context)) {
      if (!(BC_KEYS as readonly string[]).includes(k)) errs.push(`business_context.${k} is not one of ${BC_KEYS.join(", ")}`);
      else if (x !== null && typeof x !== "string") errs.push(`business_context.${k} must be a string or null`);
    }
  }
  if (v.notes !== undefined && typeof v.notes !== "string" && !(Array.isArray(v.notes) && v.notes.every((n) => typeof n === "string"))) errs.push("notes must be a string or a list of strings");
  if (v.resolve !== undefined && !(Array.isArray(v.resolve) && v.resolve.every((r) => isObj(r) && typeof r.alert_code === "string" && typeof r.resolution === "string" && r.resolution.trim() !== "" && Object.keys(r).every((k) => k === "alert_code" || k === "resolution")))) {
    errs.push("resolve must be a list of {alert_code, resolution} with a non-empty resolution");
  }
  if (v.extra_info !== undefined && !(isObj(v.extra_info) && Object.values(v.extra_info).every((x) => ["string", "number", "boolean"].includes(typeof x)))) errs.push("extra_info must map keys to strings, numbers or booleans");
  if (v.fx_settlement !== undefined) {
    const f = v.fx_settlement;
    if (!isObj(f) || typeof f.amount !== "number" || !Number.isFinite(f.amount) || !(FX_SETTLEMENT_SOURCES as readonly unknown[]).includes(f.source) || Object.keys(f).some((k) => k !== "amount" && k !== "source")) {
      errs.push(`fx_settlement must be {amount: number, source: ${FX_SETTLEMENT_SOURCES.join(" | ")}}`);
    }
  }
  if (v.rejudge !== undefined && typeof v.rejudge !== "boolean") errs.push("rejudge must be a boolean");
  return errs;
}

export interface EnrichOutcome {
  record: ReceiptV2;
  changes: string[];
  errors: string[];
}

/**
 * Apply a shape-valid input. The caller recomputes status and writes. `resolvable` decides which open
 * codes a person may resolve (status.ts isResolvable on the current findings); the others are refused.
 */
export function applyEnrich(
  r: ReceiptV2,
  input: EnrichInput,
  o: { now: string; pack: LoadedPack; by?: string; resolvable: (code: string) => boolean; companyCurrency?: string | null },
): EnrichOutcome {
  const rec: ReceiptV2 = structuredClone(r);
  const changes: string[] = [];
  const errors: string[] = [];
  const note = (n: string) => {
    if (!rec.notes.includes(n)) {
      rec.notes.push(n);
      changes.push(`note: ${n}`);
    }
  };

  if (input.business_context) {
    if (!rec.judgment) errors.push("business_context needs a judged receipt (run `receipt judge` first, or put the context in notes)");
    else for (const k of BC_KEYS) {
      const v = input.business_context[k];
      if (v === undefined) continue;
      const next = v === null ? null : v.trim() || null;
      if (rec.judgment.business_context[k] !== next) {
        rec.judgment.business_context[k] = next;
        changes.push(`business_context.${k}`);
      }
    }
  }
  for (const n of typeof input.notes === "string" ? [input.notes] : input.notes ?? []) if (n.trim()) note(n.trim());
  for (const [k, v] of Object.entries(input.extra_info ?? {})) note(`${k}: ${v}`);

  // Settlement is a bank fact, not a judgment input (context.ts inputsFingerprint): no note, so the judgment stays fresh.
  if (input.fx_settlement) {
    const { amount, source } = input.fx_settlement;
    if (!rec.fx) errors.push(`fx_settlement: ${rec.id} is not a foreign-currency record (no fx block)`);
    else if (o.companyCurrency && !fitsMinorUnits(amount, o.companyCurrency)) errors.push(`fx_settlement: ${amount} has more decimals than ${o.companyCurrency} allows`);
    else if (rec.fx.settlement_amount !== amount || rec.fx.source !== source) {
      changes.push(`fx.settlement_amount: ${rec.fx.settlement_amount ?? "null"} -> ${amount} (${source})`);
      rec.fx.settlement_amount = amount;
      rec.fx.source = source;
    }
  }

  for (const res of input.resolve ?? []) {
    const code = res.alert_code.trim();
    const resolution = res.resolution.trim();
    const open = rec.alerts.some((a) => a.code === code) || rec.review_reasons.includes(code);
    const infoIdx = rec.judgment?.info_to_complete.findIndex((i) => i.code === code) ?? -1;
    if (infoIdx >= 0) {
      rec.judgment!.info_to_complete.splice(infoIdx, 1);
      note(`completed ${code}: ${resolution}`);
      continue;
    }
    if (!open) {
      errors.push(`resolve: ${code} is not an open alert, review reason or info_to_complete item of ${rec.id}`);
      continue;
    }
    if (!o.pack.alerts.has(code)) {
      errors.push(`resolve: ${code} is not an alert code of the ${o.pack.code} pack; fix the facts (\`receipt add --reextract\`) instead`);
      continue;
    }
    if (!o.resolvable(code)) {
      errors.push(`resolve: ${code} cannot be resolved with a note: it is a critical or error-level finding of the document facts; fix the facts via \`receipt add --reextract\` (or re-judge for a judgment alert)`);
      continue;
    }
    if (rec.resolutions.some((x) => x.alert_code === code)) continue;
    rec.resolutions.push({ alert_code: code, resolution, at: o.now, by: o.by ?? "user" });
    rec.alerts = rec.alerts.filter((a) => a.code !== code);
    changes.push(`resolved ${code}`);
  }

  if (input.rejudge) {
    if (!rec.judgment || !rec.provenance.judgment) errors.push("rejudge: the receipt has no judgment yet");
    else if (rec.provenance.judgment.rejudge_requested !== true) {
      rec.provenance.judgment.rejudge_requested = true;
      changes.push("judgment marked stale");
    }
  }
  return { record: rec, changes, errors };
}
