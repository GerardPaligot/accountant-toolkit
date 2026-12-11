/**
 * Apply a validated pass-2 judgment to a record (design §2.5): prefill from the known merchant and
 * the pack chart, expand the prior decision, replace judgment alerts. Status is recomputed by the caller.
 */
import { checkJudgment, type Finding, type Fiscal } from "./rules.js";
import type { LoadedPack } from "./pack.js";
import type { KnownMerchant } from "./merchants.js";
import type { Alert, AppliedJudgment, Judgment, ReceiptV2 } from "./types.generated.js";

export interface JudgeContext {
  pack: LoadedPack;
  fiscal: Fiscal;
  today: string;
  merchant: KnownMerchant | null;
  decisions: { id: string; decision: string; date?: string }[];
  allowCustomGl: boolean;
}

export interface Applied {
  judgment: AppliedJudgment;
  alerts: Alert[];
  notes: string[];
  errors: string[];
}

const CUSTOM_GL = "GL_CUSTOM";

const chartAccount = (pack: LoadedPack, n: string) => pack.pack.chart_of_accounts?.accounts.find((a) => a.number === n) ?? null;

/** Catalog errors of the judgment input; a non-chart account is allowed with --allow-custom-gl. */
export function judgmentInputErrors(j: Judgment, ctx: JudgeContext): Finding[] {
  return checkJudgment(j, { pack: ctx.pack, fiscal: ctx.fiscal, today: ctx.today }).filter(
    (f) => f.level === "error" && !(ctx.allowCustomGl && f.path === "/gl_account/number"),
  );
}

export function applyJudgment(r: ReceiptV2, j: Judgment, ctx: JudgeContext): Applied {
  const notes: string[] = [];
  const errors: string[] = [];
  const pack = ctx.pack;
  const chart = pack.pack.chart_of_accounts;
  const km = ctx.merchant;
  const alerts: Alert[] = [];
  const addAlert = (code: string, message: string, evidence?: string) => {
    const def = pack.alerts.get(code);
    if (!def) return;
    if (alerts.some((a) => a.code === code)) return;
    alerts.push({ code, severity: def.severity, message, origin: "judgment", ...(evidence ? { evidence } : {}) });
  };

  // GL account: given by the model, else the known merchant (same category), else the pack default.
  let gl: AppliedJudgment["gl_account"];
  if (!chart) gl = { number: null, label: null, source: "pack_default" };
  else if (j.gl_account) {
    const n = j.gl_account.number.trim();
    const acct = chartAccount(pack, n);
    const source = km?.gl_account === n ? "known_merchant" : chart.defaults[j.category] === n ? "pack_default" : "llm";
    gl = { number: n, label: j.gl_account.label ?? acct?.label ?? null, source };
    if (!acct) addAlert(CUSTOM_GL, `account ${n} is outside the ${pack.code} chart (--allow-custom-gl)`);
  } else if (km?.gl_account && (!km.category || km.category === j.category) && (chartAccount(pack, km.gl_account) || km.allow_custom_gl)) {
    const acct = chartAccount(pack, km.gl_account);
    gl = { number: km.gl_account, label: acct?.label ?? null, source: "known_merchant" };
    if (!acct) addAlert(CUSTOM_GL, `account ${km.gl_account} of known merchant ${km.id} is outside the ${pack.code} chart (allow_custom_gl)`);
  } else {
    const n = chart.defaults[j.category] ?? null;
    if (km?.gl_account && (!km.category || km.category === j.category)) notes.push(`judge: known merchant ${km.id} account ${km.gl_account} is outside the chart without allow_custom_gl; pack default used`);
    gl = { number: n, label: n ? chartAccount(pack, n)?.label ?? null : null, source: "pack_default" };
  }

  let prior: AppliedJudgment["prior_decision"] = null;
  if (j.prior_decision_id) {
    const d = ctx.decisions.find((x) => x.id === j.prior_decision_id);
    if (!d) errors.push(`prior_decision_id ${j.prior_decision_id} is not in the decisions file`);
    else prior = { id: d.id, position: d.decision, date: d.date ?? null };
  }

  const prevBc = r.judgment?.business_context ?? { link: null, guest: null, reason: null, location: null };
  const bc = { ...prevBc };
  if (bc.link === null && km?.business_link) bc.link = km.business_link;
  for (const k of ["link", "guest", "reason", "location"] as const) if (j.business_context?.[k] !== undefined) bc[k] = j.business_context[k]!.trim() || null;

  for (const a of j.alerts) addAlert(a.code, a.message, a.evidence);

  const judgment: AppliedJudgment = {
    category: j.category,
    short_description: j.short_description.trim(),
    details: j.details ?? [],
    gl_account: gl,
    corporate_tax: { status: j.corporate_tax.status, reason: j.corporate_tax.reason, references: j.corporate_tax.references ?? [] },
    vat: {
      status: j.vat.status,
      recoverable_amount: j.vat.recoverable_amount ?? null,
      reason: j.vat.reason ?? null,
      reverse_charge: j.vat.reverse_charge ?? (pack.pack.tax_advice ? km?.reverse_charge ?? null : null),
    },
    fixed_asset: j.fixed_asset ? { required: j.fixed_asset.required, depreciation_years: j.fixed_asset.depreciation_years ?? null } : { required: false, depreciation_years: null },
    business_context: bc,
    prior_decision: prior,
    info_to_complete: j.info_to_complete ?? [],
    summary: j.summary.trim(),
  };
  return { judgment, alerts, notes, errors };
}
