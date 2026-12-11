/**
 * Receipt validation rules: pure functions over schema-valid data, a loaded pack and
 * the company's fiscal facts. No I/O. Amount comparisons use integer minor units.
 */
import { fitsMinorUnits, formatMinor, toMinor, tolMinor } from "./money.js";
import { frVatKey, isSiren, isSiret } from "../luhn.js";
import type { LoadedPack } from "./pack.js";
import type { AppliedJudgment, Extraction, Judgment, ReceiptV2 } from "./types.generated.js";

/** Rule groups; `schema` always runs, the others can be selected with `--only`. */
export const RULE_GROUPS = ["arithmetic", "vat", "ids", "dates", "assets", "fx", "confidence", "catalog"] as const;
/** `schema` and `integrity` (integrity.ts, records of the store) always run. */
export type RuleGroup = (typeof RULE_GROUPS)[number] | "schema" | "integrity";

export interface Finding {
  rule: RuleGroup;
  level: "error" | "warning";
  /** Alert code from the pack catalog this finding maps to; null for contract violations that are not alerts. */
  code: string | null;
  /** JSON pointer into the checked document. */
  path: string;
  message: string;
}

export interface Fiscal {
  country: string;
  /** Company currency; null when accountant.yaml sets none and the country implies none (FX rules then skip). */
  currency: string | null;
  yearEnd: { month: number; day: number } | null;
}

export interface RuleContext {
  pack: LoadedPack;
  fiscal: Fiscal;
  /** YYYY-MM-DD (UTC) used by the date rules. */
  today: string;
  only?: ReadonlySet<RuleGroup>;
}

type Region = ReceiptV2["merchant"]["region"];

/** The document facts the rules read: a record and a pass-1 extraction both map to it. */
interface Facts {
  documentType: ReceiptV2["document_type"];
  currency: string;
  totalIncl: number;
  totalExcl: number | null;
  discounts: number | null;
  rounding: number | null;
  vatLines: { rate_pct: number; base_excl_tax: number | null; amount: number }[];
  lines: { quantity?: number | null; total_excl_tax?: number | null; total_incl_tax?: number | null; vat_rate_pct?: number | null }[];
  date: string;
  fileName: string | null;
  merchant: { country: string | null; region: Region | null; siren: string | null; siret: string | null; vat_number: string | null };
  /** Record: the stored fx block (null allowed). Extraction: what the document printed. */
  fx: { original_amount: number; original_currency: string; rate: number | null; settlement_amount: number | null } | null;
  /** Records carry a CLI-built fx block whose presence must match the currency. */
  fxShell: boolean;
  confidence: number | null;
  /** May a small totals gap on a low-confidence document be a warning? Extractions: yes. Records: only in needs_review. */
  softArithmetic: boolean;
  unreadable: number;
  fixedAssetRequired: boolean | null;
  /** False when the judgment says input VAT is not recoverable (the asset cost then includes VAT). */
  vatRecoverable: boolean | null;
}

const n0 = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);

function factsFromRecord(r: ReceiptV2): Facts {
  return {
    documentType: r.document_type,
    currency: r.amounts.currency,
    totalIncl: r.amounts.total_incl_tax,
    totalExcl: r.amounts.total_excl_tax,
    discounts: r.amounts.discounts,
    rounding: r.amounts.rounding,
    vatLines: r.amounts.vat_lines,
    lines: r.lines,
    date: r.document.date,
    fileName: r.file.name,
    merchant: r.merchant,
    fx: r.fx,
    fxShell: true,
    confidence: r.provenance.confidence.overall,
    softArithmetic: r.status === "needs_review",
    unreadable: 0,
    fixedAssetRequired: r.judgment?.fixed_asset.required ?? null,
    vatRecoverable: r.judgment ? r.judgment.vat.status !== "no" : null,
  };
}

function factsFromExtraction(e: Extraction): Facts {
  const m = e.merchant;
  return {
    documentType: e.document_type,
    currency: e.amounts.currency,
    totalIncl: e.amounts.total_incl_tax,
    totalExcl: e.amounts.total_excl_tax,
    discounts: n0(e.amounts.discounts),
    rounding: n0(e.amounts.rounding),
    vatLines: e.amounts.vat_lines,
    lines: e.lines ?? [],
    date: e.document.date,
    fileName: null,
    merchant: { country: n0(m.country), region: null, siren: n0(m.siren), siret: n0(m.siret), vat_number: n0(m.vat_number) },
    fx: e.fx ? { original_amount: e.amounts.total_incl_tax, original_currency: e.amounts.currency, rate: n0(e.fx.rate), settlement_amount: n0(e.fx.settlement_amount) } : null,
    fxShell: false,
    confidence: e.confidence.overall,
    softArithmetic: true,
    unreadable: e.unreadable?.length ?? 0,
    fixedAssetRequired: null,
    vatRecoverable: null,
  };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// ─── Rules over facts ──────────────────────────────────────────────────────

function arithmetic(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const cur = f.currency;
  const t = ctx.pack.tolerances;
  const money: [string, number | null | undefined][] = [
    ["/amounts/total_incl_tax", f.totalIncl],
    ["/amounts/total_excl_tax", f.totalExcl],
    ["/amounts/discounts", f.discounts],
    ["/amounts/rounding", f.rounding],
    ...f.vatLines.flatMap((v, i): [string, number | null][] => [[`/amounts/vat_lines/${i}/base_excl_tax`, v.base_excl_tax], [`/amounts/vat_lines/${i}/amount`, v.amount]]),
    ...f.lines.flatMap((l, i): [string, number | null | undefined][] => [[`/lines/${i}/total_excl_tax`, l.total_excl_tax], [`/lines/${i}/total_incl_tax`, l.total_incl_tax]]),
  ];
  for (const [path, v] of money) {
    if (typeof v === "number" && !fitsMinorUnits(v, cur)) out.push({ rule: "arithmetic", level: "error", code: null, path, message: `${v} has more decimals than ${cur} allows` });
  }
  // Sign: a credit note carries amounts <= 0, every other document amounts >= 0.
  const credit = f.documentType === "credit_note";
  for (const [path, v] of [["/amounts/total_incl_tax", f.totalIncl], ["/amounts/total_excl_tax", f.totalExcl]] as const) {
    if (v === null || (credit ? v <= 0 : v >= 0)) continue;
    out.push({ rule: "arithmetic", level: "error", code: null, path, message: credit ? `a credit note carries amounts <= 0, got ${v}` : `a ${f.documentType} carries amounts >= 0, got ${v} (use document_type credit_note for a refund)` });
  }
  const m = (x: number | null) => toMinor(x ?? 0, cur);
  const tol = tolMinor(Math.max(t.total_abs, t.total_per_vat_line * f.vatLines.length), cur);
  const over = (d: number | null): d is number => d !== null && Math.abs(d) > tol;
  /** Totals already reported as mismatched, with their gap (actual - expected, minor units). */
  const reported: Partial<Record<"total_incl_tax" | "total_excl_tax", number>> = {};
  /** expected/actual in minor units; the message names both so the fix is obvious. */
  const totalsFinding = (expected: number, actual: number, field: "total_incl_tax" | "total_excl_tax", formula: string, note = "") => {
    const diff = actual - expected;
    reported[field] = diff;
    const soft = f.softArithmetic && Math.abs(diff) <= t.warning_band * tol && f.confidence !== null && f.confidence < t.warning_band_confidence;
    out.push({ rule: "arithmetic", level: soft ? "warning" : "error", code: "TOTALS_MISMATCH", path: `/amounts/${field}`, message: `${field} is ${formatMinor(actual, cur)} but ${formula} = ${formatMinor(expected, cur)} (off by ${formatMinor(diff, cur)}, tolerance ${formatMinor(tol, cur)})${note}` });
  };
  const vatSum = sum(f.vatLines.map((v) => m(v.amount)));
  const inclExpected = f.vatLines.length > 0 && f.vatLines.every((v) => v.base_excl_tax !== null) ? sum(f.vatLines.map((v) => m(v.base_excl_tax))) + vatSum - m(f.discounts) + m(f.rounding) : null;
  const exclExpected = f.totalExcl !== null ? m(f.totalIncl) - m(f.rounding) - vatSum : null;
  const inclGap = inclExpected === null ? null : m(f.totalIncl) - inclExpected;
  const exclGap = exclExpected === null ? null : m(f.totalExcl) - exclExpected;
  const inclFormula = "sum of VAT bases + VAT amounts - discounts + rounding";
  if (over(inclGap) && over(exclGap) && Math.abs(inclGap + exclGap) <= tol) {
    // One inconsistency seen from both sides: total_excl_tax agrees with the VAT bases.
    totalsFinding(inclExpected!, m(f.totalIncl), "total_incl_tax", inclFormula, "; total_excl_tax is off by the opposite amount, so the error is in total_incl_tax or a VAT amount");
  } else {
    if (over(inclGap)) totalsFinding(inclExpected!, m(f.totalIncl), "total_incl_tax", inclFormula);
    if (over(exclGap)) totalsFinding(exclExpected!, m(f.totalExcl), "total_excl_tax", "total_incl_tax - rounding - VAT amounts");
  }
  if (f.lines.length > 0) {
    const lineTol = tolMinor(Math.max(t.lines_abs, t.lines_per_line * f.lines.length), cur);
    const check = (key: "total_incl_tax" | "total_excl_tax", total: number | null) => {
      if (total === null || !f.lines.every((l) => typeof l[key] === "number")) return false;
      const diff = sum(f.lines.map((l) => m(l[key] ?? 0))) - m(f.discounts) - m(total);
      // Lines that agree with the expected total only restate a TOTALS_MISMATCH already reported.
      const restates = reported[key] !== undefined && Math.abs(diff + reported[key]!) <= lineTol;
      if (Math.abs(diff) > lineTol && !restates) out.push({ rule: "arithmetic", level: "warning", code: "LINES_MISMATCH", path: "/lines", message: `sum of lines ${key} is off by ${formatMinor(diff, cur)} from the document total (tolerance ${formatMinor(lineTol, cur)})` });
      return true;
    };
    if (!check("total_incl_tax", f.totalIncl)) check("total_excl_tax", f.totalExcl);
  }
}

/** Seller position: same country as the fiscal country, else EU membership. Greece is GR as a country, EL as a VAT prefix. */
export function regionOf(country: string | null, fiscalCountry: string, memberStates: ReadonlySet<string>): Region {
  if (country === null) return "unknown";
  const norm = (c: string) => (c === "EL" ? "GR" : c);
  // An unknown (non-ISO2) fiscal country never makes a seller domestic; membership alone decides.
  if (/^[A-Z]{2}$/.test(fiscalCountry) && norm(country) === norm(fiscalCountry)) return "domestic";
  return memberStates.has(norm(country)) ? "eu" : "non_eu";
}

function isDomestic(f: Facts, ctx: RuleContext): boolean {
  return f.merchant.country !== null ? regionOf(f.merchant.country, ctx.fiscal.country, ctx.pack.euVat.memberStates) === "domestic" : f.merchant.region === "domestic";
}

function vat(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const cur = f.currency;
  const t = ctx.pack.tolerances;
  f.vatLines.forEach((v, i) => {
    if (v.base_excl_tax === null) return;
    const gap = toMinor(v.base_excl_tax, cur) * (v.rate_pct / 100) - toMinor(v.amount, cur);
    const tol = tolMinor(t.vat_line_abs + t.vat_line_rel * Math.abs(v.base_excl_tax), cur);
    if (Math.abs(gap) > tol) {
      out.push({ rule: "vat", level: "error", code: "VAT_MISMATCH", path: `/amounts/vat_lines/${i}/amount`, message: `${v.rate_pct}% of ${v.base_excl_tax} is ${(v.base_excl_tax * v.rate_pct / 100).toFixed(4)}, not ${v.amount}` });
    }
  });
  const domestic = isDomestic(f, ctx);
  const rates: [string, number][] = [
    ...f.vatLines.map((v, i): [string, number] => [`/amounts/vat_lines/${i}/rate_pct`, v.rate_pct]),
    ...f.lines.flatMap((l, i): [string, number][] => (typeof l.vat_rate_pct === "number" ? [[`/lines/${i}/vat_rate_pct`, l.vat_rate_pct]] : [])),
  ];
  for (const [path, rate] of rates) {
    const finding = vatRateFinding(path, rate, domestic, ctx);
    if (finding) out.push(finding);
  }
}

/** Plausibility of one VAT rate: a listed domestic rate, or within the pack's foreign range. Shared with `config check` (known_merchants). */
export function vatRateFinding(path: string, rate: number, domestic: boolean, ctx: Pick<RuleContext, "pack" | "fiscal">): Finding | null {
  const { domestic_rates, plausible_range_foreign: [lo, hi] } = ctx.pack.pack.vat;
  if (rate < 0 || rate > 100) return { rule: "vat", level: "error", code: "VAT_RATE_IMPLAUSIBLE", path, message: `VAT rate ${rate}% is not a percentage` };
  if (domestic && domestic_rates.length > 0) {
    if (domestic_rates.some((d) => Math.abs(d.rate_pct - rate) < 1e-9)) return null;
    // A warning: regional rates (overseas territories, islands) are legitimate but not listed.
    return { rule: "vat", level: "warning", code: "VAT_RATE_IMPLAUSIBLE", path, message: `${rate}% is not a listed ${ctx.fiscal.country} VAT rate (${domestic_rates.map((d) => d.rate_pct).join(", ")}); confirm it (regional rates are not listed)` };
  }
  if (rate < lo || rate > hi) return { rule: "vat", level: "warning", code: "VAT_RATE_IMPLAUSIBLE", path, message: `${rate}% is outside the plausible range ${lo}-${hi}%` };
  return null;
}

const compact = (s: string) => s.replace(/[\s.-]/g, "").toUpperCase();

function ids(f: Facts, ctx: RuleContext, out: Finding[]): void {
  out.push(...merchantIdFindings(f.merchant, ctx));
}

/** Merchant identifiers the id rules read (a record, an extraction, or a known_merchants entry). */
export type MerchantIdFacts = Facts["merchant"];

/**
 * SIREN / SIRET checksums, VAT number format and FR key, and region consistency of a merchant, at
 * `${base}/siren` etc. Strictness follows the pack. Shared with `config check` (known_merchants).
 */
export function merchantIdFindings(m: MerchantIdFacts, ctx: Pick<RuleContext, "pack" | "fiscal">, base = "/merchant"): Finding[] {
  const out: Finding[] = [];
  const f = { merchant: m };
  const enabled = new Set(ctx.pack.pack.ids.merchant_id);
  const idFinding = (strict: boolean, path: string, message: string) =>
    out.push({ rule: "ids", level: strict ? "error" : "warning", code: "MERCHANT_ID_INVALID", path, message });
  const siren = f.merchant.siren === null ? null : compact(f.merchant.siren);
  const siret = f.merchant.siret === null ? null : compact(f.merchant.siret);
  if (siren !== null) {
    if (!/^\d{9}$/.test(siren)) idFinding(enabled.has("siren_luhn"), `${base}/siren`, `SIREN "${f.merchant.siren}" is not 9 digits`);
    else if (enabled.has("siren_luhn") && !isSiren(siren)) idFinding(true, `${base}/siren`, `SIREN ${siren} fails the Luhn checksum`);
  }
  if (siret !== null) {
    if (!/^\d{14}$/.test(siret)) idFinding(enabled.has("siret_luhn"), `${base}/siret`, `SIRET "${f.merchant.siret}" is not 14 digits`);
    else if (enabled.has("siret_luhn") && !isSiret(siret)) idFinding(true, `${base}/siret`, `SIRET ${siret} fails its checksum`);
  }
  if (siren !== null && siret !== null && /^\d{14}$/.test(siret) && !siret.startsWith(siren)) {
    idFinding(enabled.size > 0, `${base}/siret`, `SIRET ${siret} does not start with the SIREN ${siren}`);
  }
  if (f.merchant.vat_number !== null) {
    const vatNo = compact(f.merchant.vat_number);
    const prefix = vatNo.slice(0, 2);
    const fmt = ctx.pack.euVat.formats.get(prefix);
    const bad = (strict: boolean, message: string) => out.push({ rule: "ids", level: strict ? "error" : "warning", code: "VAT_NUMBER_INVALID", path: `${base}/vat_number`, message });
    // A member state whose VAT prefix differs from its country code (Greece: GR -> EL).
    const prefixFor = !fmt && ctx.pack.euVat.memberStates.has(prefix) ? [...ctx.pack.euVat.formats].find(([, v]) => v.country === prefix)?.[0] : undefined;
    if (prefixFor) bad(false, `${prefix} is not a VAT prefix: ${prefix} VAT numbers start with ${prefixFor} (${prefixFor}${vatNo.slice(2)})`);
    else if (fmt && !fmt.pattern.test(vatNo)) bad(false, `${vatNo} does not match the ${fmt.country} VAT number format`);
    else if (fmt && /^FR\d{11}$/.test(vatNo) && enabled.has("siren_luhn")) {
      const part = vatNo.slice(4);
      if (vatNo.slice(2, 4) !== frVatKey(part)) bad(true, `${vatNo}: check key should be ${frVatKey(part)}`);
      else if (siren !== null && /^\d{9}$/.test(siren) && part !== siren) bad(true, `${vatNo} does not contain the SIREN ${siren}`);
    }
  }
  if (f.merchant.region !== null) {
    const c = f.merchant.country;
    const expected = regionOf(c, ctx.fiscal.country, ctx.pack.euVat.memberStates);
    if (f.merchant.region !== expected) out.push({ rule: "ids", level: "error", code: "REGION_INCONSISTENT", path: `${base}/region`, message: `region is "${f.merchant.region}" but country ${c ?? "null"} with fiscal country ${ctx.fiscal.country} means "${expected}"` });
  }
  return out;
}

const parseDay = (s: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? t : null;
};
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Start of the fiscal year before the current one (a year_end of Feb 29 is read as Feb 28). */
function previousFiscalYearStart(today: number, ye: { month: number; day: number }): number {
  const y = new Date(today).getUTCFullYear();
  const endIn = (year: number) => Date.UTC(year, ye.month - 1, Math.min(ye.day, new Date(Date.UTC(year, ye.month, 0)).getUTCDate()));
  const currentEnd = endIn(y) >= today ? endIn(y) : endIn(y + 1);
  return endIn(new Date(currentEnd).getUTCFullYear() - 2) + DAY;
}

function dates(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const path = "/document/date";
  const d = parseDay(f.date);
  const today = parseDay(ctx.today)!;
  const finding = (level: Finding["level"], message: string): void => { out.push({ rule: "dates", level, code: "DATE_IMPLAUSIBLE", path, message }); };
  if (d === null) return finding("error", `${f.date} is not a calendar date`);
  if (d < Date.UTC(1990, 0, 1) || d > today + DAY) return finding("error", `${f.date} is before 1990 or after tomorrow (${iso(today + DAY)})`);
  if (ctx.fiscal.yearEnd) {
    const floor = previousFiscalYearStart(today, ctx.fiscal.yearEnd);
    if (d < floor) finding("warning", `${f.date} is before the previous fiscal year (starts ${iso(floor)})`);
  }
  const m = f.fileName ? /(?<!\d)((?:19|20)\d{2})-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])(?!\d)/.exec(f.fileName) : null;
  if (m && `${m[1]}-${m[2]}-${m[3]}` !== f.date) finding("warning", `file name says ${m[1]}-${m[2]}-${m[3]}, document date is ${f.date}`);
}

/**
 * Per-item cost against the pack's expensing threshold. A line's item cost is its total (net of
 * per-line discounts) divided by the quantity when the quantity is above 1. The basis is the pack's,
 * or incl. tax when the judgment says VAT is not recoverable. Limits: document-level discounts are
 * not spread over lines, and a line without the basis amount is compared on what it has.
 */
function assets(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const a = ctx.pack.pack.asset;
  if (!a || f.fixedAssetRequired === true) return;
  let factor: number | null = null;
  if (f.currency === a.currency) factor = 1;
  else if (ctx.fiscal.currency === a.currency && f.fx?.settlement_amount != null && f.totalIncl !== 0) factor = f.fx.settlement_amount / f.totalIncl;
  if (factor === null) return; // amount in the threshold currency unknown
  const basis = f.vatRecoverable === false ? "incl_tax" : a.basis;
  const key = basis === "incl_tax" ? "total_incl_tax" : "total_excl_tax";
  const label = basis === "incl_tax" ? "incl. tax" : "excl. tax";
  const lineCost = (l: Facts["lines"][number]): { v: number; field: string } | null => {
    if (typeof l[key] === "number") return { v: l[key]!, field: key };
    if (basis === "incl_tax" && typeof l.total_excl_tax === "number") {
      return { v: typeof l.vat_rate_pct === "number" ? l.total_excl_tax * (1 + l.vat_rate_pct / 100) : l.total_excl_tax, field: "total_excl_tax" };
    }
    return null;
  };
  const lineAmounts = a.scope === "line"
    ? f.lines.flatMap((l, i) => {
        const c = lineCost(l);
        if (!c) return [];
        const qty = typeof l.quantity === "number" && Math.abs(l.quantity) > 1 ? Math.abs(l.quantity) : 1;
        return [{ path: `/lines/${i}/${c.field}`, v: c.v / qty, what: qty > 1 ? `per item (line total / ${qty})` : "" }];
      })
    : [];
  const docTotal = basis === "incl_tax" ? f.totalIncl : f.totalExcl;
  const candidates = lineAmounts.length > 0 ? lineAmounts : docTotal !== null ? [{ path: `/amounts/${key}`, v: docTotal, what: "" }] : [];
  for (const c of candidates) {
    const inThreshold = c.v * factor;
    if (inThreshold > a.threshold) {
      out.push({ rule: "assets", level: "warning", code: "ASSET_THRESHOLD_EXCEEDED", path: c.path, message: `${inThreshold.toFixed(2)} ${a.currency} ${label}${c.what ? ` ${c.what}` : ""} exceeds the ${a.threshold} ${a.currency} asset threshold and is not marked as a fixed asset` });
    }
  }
}

function fx(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const fiscal = ctx.fiscal.currency;
  if (fiscal === null) return;
  const foreign = f.currency !== fiscal;
  const err = (path: string, message: string): void => { out.push({ rule: "fx", level: "error", code: null, path, message }); };
  if (f.fxShell) {
    if (foreign && f.fx === null) return err("/fx", `amounts in ${f.currency} need an fx block (company currency ${fiscal})`);
    if (!foreign && f.fx !== null) return err("/fx", `fx must be null for a ${fiscal} document`);
    if (f.fx && f.fx.original_currency !== f.currency) err("/fx/original_currency", `must mirror amounts.currency (${f.currency})`);
    if (f.fx && toMinor(f.fx.original_amount, f.currency) !== toMinor(f.totalIncl, f.currency)) err("/fx/original_amount", `must mirror amounts.total_incl_tax (${f.totalIncl})`);
  }
  if (!foreign) return;
  const settlement = f.fx?.settlement_amount ?? null;
  if (settlement === null) {
    out.push({ rule: "fx", level: "warning", code: "FX_SETTLEMENT_MISSING", path: "/fx/settlement_amount", message: `${f.currency} document without the amount charged in ${fiscal}; it stays out of ${fiscal} totals` });
    return;
  }
  if (!fitsMinorUnits(settlement, fiscal)) err("/fx/settlement_amount", `${settlement} has more decimals than ${fiscal} allows`);
  const mismatch = (message: string): void => { out.push({ rule: "fx", level: "warning", code: "FX_RATE_MISMATCH", path: "/fx/settlement_amount", message }); };
  if (settlement === 0 && f.totalIncl !== 0) return mismatch(`settlement is 0 ${fiscal} for a total of ${f.totalIncl} ${f.currency}; give the amount actually charged, or null when unknown`);
  if (settlement !== 0 && Math.sign(settlement) !== Math.sign(f.totalIncl)) return mismatch(`settlement ${settlement} ${fiscal} and total ${f.totalIncl} ${f.currency} have opposite signs`);
  const rate = f.fx?.rate ?? null;
  if (rate !== null && settlement !== 0) {
    const expected = f.totalIncl * rate;
    const rel = Math.abs(expected - settlement) / Math.abs(settlement);
    if (rel > ctx.pack.tolerances.fx_rel) mismatch(`${f.totalIncl} ${f.currency} x ${rate} = ${expected.toFixed(2)} ${fiscal}, settlement is ${settlement} (${(rel * 100).toFixed(1)}% apart, tolerance ${(ctx.pack.tolerances.fx_rel * 100).toFixed(1)}%)`);
  }
}

function confidence(f: Facts, ctx: RuleContext, out: Finding[]): void {
  const min = ctx.pack.tolerances.low_confidence;
  if (f.confidence !== null && f.confidence < min) out.push({ rule: "confidence", level: "warning", code: "LOW_EXTRACTION_CONFIDENCE", path: "/confidence/overall", message: `overall confidence ${f.confidence} is below ${min}` });
  if (f.unreadable > 0) out.push({ rule: "confidence", level: "warning", code: "LOW_EXTRACTION_CONFIDENCE", path: "/unreadable", message: `${f.unreadable} field(s) reported unreadable` });
}

const FACT_RULES: [RuleGroup, (f: Facts, ctx: RuleContext, out: Finding[]) => void][] = [
  ["arithmetic", arithmetic],
  ["vat", vat],
  ["ids", ids],
  ["dates", dates],
  ["assets", assets],
  ["fx", fx],
  ["confidence", confidence],
];

// ─── Catalog rules (alert codes, taxonomy, pack-dependent judgment limits) ──

const catalogError = (path: string, message: string): Finding => ({ rule: "catalog", level: "error", code: null, path, message });

/** Judgment fields shared by the stored judgment and the pass-2 contract. */
interface JudgmentView {
  base: string;
  category: string;
  glNumber: string | null;
  glSource: AppliedJudgment["gl_account"]["source"] | null;
  corporateStatus: string;
  vatStatus: string;
  references: string[];
  fixedAssetGiven: boolean;
  /** A GL_CUSTOM alert (or its resolution) on the record permits an account outside the chart. */
  customGl?: boolean;
}

function judgmentRules(j: JudgmentView, ctx: RuleContext, out: Finding[]): void {
  const p = ctx.pack;
  if (!p.taxonomy.some((c) => c.id === j.category)) out.push(catalogError(`${j.base}/category`, `unknown category "${j.category}" (see packs/_common/taxonomy.yaml)`));
  if (!p.pack.tax_advice) {
    if (j.corporateStatus !== "not_assessed") out.push(catalogError(`${j.base}/corporate_tax/status`, `must be not_assessed with the ${p.code} pack (no tax advice)`));
    if (j.vatStatus !== "not_assessed") out.push(catalogError(`${j.base}/vat/status`, `must be not_assessed with the ${p.code} pack (no tax advice)`));
    if (j.references.length > 0) out.push(catalogError(`${j.base}/corporate_tax/references`, `the ${p.code} pack has no references`));
    if (j.glNumber !== null) out.push(catalogError(`${j.base}/gl_account`, `the ${p.code} pack has no chart of accounts`));
    if (j.fixedAssetGiven) out.push(catalogError(`${j.base}/fixed_asset`, `the ${p.code} pack does not assess fixed assets`));
    return;
  }
  const refs = new Set(p.pack.references.map((r) => r.id));
  j.references.forEach((r, i) => {
    if (!refs.has(r)) out.push(catalogError(`${j.base}/corporate_tax/references/${i}`, `unknown reference id "${r}" for the ${p.code} pack`));
  });
  const chart = p.pack.chart_of_accounts;
  if (chart && j.glNumber !== null && j.glSource !== "llm" && !j.customGl && !chart.accounts.some((a) => a.number === j.glNumber)) {
    out.push(catalogError(`${j.base}/gl_account/number`, `account ${j.glNumber} is not in the ${p.code} chart`));
  }
}

function alertCodes(alerts: { code: string; severity?: string }[], base: string, origin: "judgment" | null, ctx: RuleContext, out: Finding[]): void {
  alerts.forEach((a, i) => {
    const def = ctx.pack.alerts.get(a.code);
    if (!def) out.push(catalogError(`${base}/${i}/code`, `unknown alert code ${a.code} for the ${ctx.pack.code} pack`));
    else if (origin && !def.origin.includes(origin)) out.push(catalogError(`${base}/${i}/code`, `${a.code} is not raised by ${origin} (origin: ${def.origin.join(", ")})`));
    else if (a.severity !== undefined && a.severity !== def.severity) out.push(catalogError(`${base}/${i}/severity`, `${a.code} has severity ${def.severity} in the ${ctx.pack.code} pack, not ${a.severity}`));
  });
}

// ─── Entry points ──────────────────────────────────────────────────────────

const runs = (ctx: RuleContext, g: RuleGroup) => !ctx.only || ctx.only.has(g);

function factRules(f: Facts, ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  for (const [g, rule] of FACT_RULES) if (runs(ctx, g)) rule(f, ctx, out);
  return out;
}

/**
 * Cross-field record invariants the schema cannot express. Contract violations: they always run
 * (rule "integrity", so `verify` reports them too), whatever `--only` selects. The status invariants are
 * `statusContradictions` (status.ts); those that need the store around the record (id and sha256,
 * source bytes, unique ids, month folder) are in integrity.ts.
 */
function recordInvariants(r: ReceiptV2): Finding[] {
  const out: Finding[] = [];
  const bad = (path: string, message: string) => out.push({ rule: "integrity", level: "error", code: null, path, message });
  if (r.duplicate_of !== null && r.duplicate_of === r.id) bad("/duplicate_of", "a record cannot duplicate itself");
  if (Date.parse(r.updated_at) < Date.parse(r.created_at)) bad("/updated_at", `updated_at ${r.updated_at} is before created_at ${r.created_at}`);
  return out;
}

/** Rules for a schema-valid stored record. */
export function checkRecord(r: ReceiptV2, ctx: RuleContext): Finding[] {
  const out = [...recordInvariants(r), ...factRules(factsFromRecord(r), ctx)];
  if (!runs(ctx, "catalog")) return out;
  alertCodes(r.alerts, "/alerts", null, ctx, out);
  r.resolutions.forEach((res, i) => {
    if (!ctx.pack.alerts.has(res.alert_code)) out.push(catalogError(`/resolutions/${i}/alert_code`, `unknown alert code ${res.alert_code} for the ${ctx.pack.code} pack`));
  });
  if (r.judgment) {
    const j = r.judgment;
    judgmentRules({ base: "/judgment", category: j.category, glNumber: j.gl_account.number, glSource: j.gl_account.source, corporateStatus: j.corporate_tax.status, vatStatus: j.vat.status, references: j.corporate_tax.references, fixedAssetGiven: j.fixed_asset.required, customGl: r.alerts.some((a) => a.code === "GL_CUSTOM") || r.resolutions.some((x) => x.alert_code === "GL_CUSTOM") }, ctx, out);
  }
  return out;
}

/** Rules for a schema-valid pass-1 extraction. */
export function checkExtraction(e: Extraction, ctx: RuleContext): Finding[] {
  return factRules(factsFromExtraction(e), ctx);
}

/** Rules for a schema-valid pass-2 judgment (the record it applies to is not needed). */
export function checkJudgment(j: Judgment, ctx: RuleContext): Finding[] {
  const out: Finding[] = [];
  if (!runs(ctx, "catalog")) return out;
  judgmentRules({ base: "", category: j.category, glNumber: j.gl_account?.number ?? null, glSource: null, corporateStatus: j.corporate_tax.status, vatStatus: j.vat.status, references: j.corporate_tax.references ?? [], fixedAssetGiven: j.fixed_asset !== undefined }, ctx, out);
  alertCodes(j.alerts, "/alerts", "judgment", ctx, out);
  return out;
}
