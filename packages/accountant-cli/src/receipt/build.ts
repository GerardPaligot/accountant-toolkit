/**
 * Pass-1 extraction to record facts (design §2.4): normalize, fill region, known_merchant and the fx
 * shell. Amounts are copied as printed; the only derivations are arithmetic identities, each one
 * recorded in `notes` (a missing amount is never guessed).
 */
import { regionOf, type Fiscal } from "./rules.js";
import { matchMerchant, type KnownMerchant, type MerchantIndex } from "./merchants.js";
import { minorDigits } from "./money.js";
import type { LoadedPack } from "./pack.js";
import type { Extraction, ReceiptV2 } from "./types.generated.js";

export type RecordFacts = Pick<ReceiptV2, "document_type" | "merchant" | "document" | "amounts" | "lines" | "fx">;

export interface BuiltFacts {
  facts: RecordFacts;
  confidence: ReceiptV2["provenance"]["confidence"];
  merchant: KnownMerchant | null;
  notes: string[];
  /** Input errors that make the extraction unusable (exit 1, nothing written). */
  errors: string[];
}

const str = (v: string | null | undefined): string | null => {
  if (v === undefined || v === null) return null;
  const t = v.trim().replace(/\s+/g, " ");
  return t === "" ? null : t;
};
const compact = (v: string | null | undefined): string | null => {
  const t = str(v);
  return t === null ? null : t.replace(/[\s.\-]/g, "").toUpperCase();
};
const round = (v: number, currency: string) => Number(v.toFixed(minorDigits(currency)));

/** VAT prefix to ISO country (Greece uses EL, Northern Ireland XI). */
function countryFromVat(vat: string | null): string | null {
  const m = vat ? /^([A-Z]{2})/.exec(vat) : null;
  if (!m) return null;
  return m[1] === "EL" ? "GR" : m[1] === "XI" ? "GB" : m[1]!;
}

export interface PrintedAmounts {
  currency: string;
  total_incl_tax: number;
  total_excl_tax: number | null;
  rounding?: number | null;
  vat_lines: readonly { rate_pct: number; base_excl_tax: number | null; amount: number }[];
}

/**
 * The only amount derivations (arithmetic identities, each recorded in `notes`): a null VAT base from
 * its amount and rate, a null total excluding tax from the total minus VAT and rounding. A base on a 0%
 * line cannot be derived: an error, never a guessed 0 (the 0 returned with it is never written).
 * Shared by `receipt add` and the v1 migration.
 */
export function deriveAmounts(a: PrintedAmounts): { vatLines: ReceiptV2["amounts"]["vat_lines"]; totalExcl: number; notes: string[]; errors: string[] } {
  const notes: string[] = [];
  const errors: string[] = [];
  const vatLines = a.vat_lines.map((v, i) => {
    if (v.base_excl_tax !== null) return { rate_pct: v.rate_pct, base_excl_tax: v.base_excl_tax, amount: v.amount };
    if (v.rate_pct <= 0) {
      errors.push(`amounts.vat_lines[${i}]: base_excl_tax is null on a ${v.rate_pct}% line; it cannot be derived (give the printed base)`);
      return { rate_pct: v.rate_pct, base_excl_tax: 0, amount: v.amount };
    }
    const base = round((v.amount * 100) / v.rate_pct, a.currency);
    notes.push(`derived: amounts.vat_lines[${i}].base_excl_tax ${base} from amount ${v.amount} at ${v.rate_pct}%`);
    return { rate_pct: v.rate_pct, base_excl_tax: base, amount: v.amount };
  });
  let totalExcl = a.total_excl_tax;
  if (totalExcl === null) {
    const vatSum = vatLines.reduce((x, v) => x + v.amount, 0);
    totalExcl = round(a.total_incl_tax - vatSum - (a.rounding ?? 0), a.currency);
    notes.push(vatLines.length > 0
      ? `derived: amounts.total_excl_tax ${totalExcl} = total_incl_tax - VAT${a.rounding ? " - rounding" : ""}`
      : `derived: amounts.total_excl_tax ${totalExcl} = total_incl_tax (no VAT printed)`);
  }
  return { vatLines, totalExcl, notes, errors };
}

export function factsFromExtraction(e: Extraction, ctx: { pack: LoadedPack; fiscal: Fiscal; merchants: MerchantIndex }): BuiltFacts {
  const notes: string[] = [];
  const errors: string[] = [];
  const m = e.merchant;
  const vatNumber = compact(m.vat_number);
  const siret = compact(m.siret);
  let siren = compact(m.siren);
  if (siren === null && siret !== null && /^\d{14}$/.test(siret)) {
    siren = siret.slice(0, 9);
    notes.push(`derived: merchant.siren ${siren} from merchant.siret`);
  }
  const printedName = str(m.name)!;
  const printedTrade = str(m.trade_name);
  const match = matchMerchant(ctx.merchants, { name: printedName, trade_name: printedTrade, vat_number: vatNumber, siren });
  const known = match?.merchant ?? null;
  const name = known ? known.name : printedName;
  const tradeName = printedTrade ?? (known && known.name !== printedName ? printedName : null);
  const country = (m.country ? m.country.toUpperCase() : null) ?? (known?.country ? known.country.toUpperCase() : null) ?? countryFromVat(vatNumber);

  const currency = e.amounts.currency.trim().toUpperCase();
  const derived = deriveAmounts({ ...e.amounts, currency });
  notes.push(...derived.notes);
  errors.push(...derived.errors);
  const { vatLines, totalExcl } = derived;

  const fiscalCur = ctx.fiscal.currency;
  const foreign = fiscalCur !== null && currency !== fiscalCur;
  let fx: ReceiptV2["fx"] = null;
  if (foreign) {
    const rate = e.fx?.rate ?? null;
    const settlement = e.fx?.settlement_amount ?? null;
    fx = { original_amount: e.amounts.total_incl_tax, original_currency: currency, rate, settlement_amount: settlement, source: rate !== null || settlement !== null ? "document" : "unknown", rate_date: e.fx?.rate_date ?? null };
  } else if (e.fx && (e.fx.rate != null || e.fx.settlement_amount != null)) {
    notes.push(`ignored: fx block on a ${currency} document (company currency)`);
  }

  const fields: Record<string, number> = { ...(e.confidence.fields ?? {}) };
  for (const p of e.unreadable ?? []) fields[p] = 0;

  const facts: RecordFacts = {
    document_type: e.document_type,
    merchant: {
      name,
      trade_name: tradeName,
      country,
      region: regionOf(country, ctx.fiscal.country, ctx.pack.euVat.memberStates),
      siren,
      siret,
      vat_number: vatNumber,
      registration: str(m.registration),
      address: str(m.address),
      marketplace: str(m.marketplace),
      known_merchant: known?.id ?? null,
    },
    document: {
      date: e.document.date,
      time: str(e.document.time),
      number: str(e.document.number),
      payment_reference: str(e.document.payment_reference),
      order_reference: str(e.document.order_reference),
    },
    amounts: {
      currency,
      total_incl_tax: e.amounts.total_incl_tax,
      total_excl_tax: totalExcl,
      discounts: e.amounts.discounts ?? null,
      rounding: e.amounts.rounding ?? null,
      vat_lines: vatLines,
      payment_method: e.amounts.payment_method ?? null,
    },
    lines: (e.lines ?? []).map((l) => ({
      description: str(l.description) ?? l.description,
      quantity: l.quantity ?? null,
      unit_price: l.unit_price ?? null,
      total_excl_tax: l.total_excl_tax ?? null,
      total_incl_tax: l.total_incl_tax ?? null,
      vat_rate_pct: l.vat_rate_pct ?? null,
    })),
    fx,
  };
  if (str(e.client_identity_on_document)) notes.push(`client on document: ${str(e.client_identity_on_document)}`);
  return { facts, confidence: { overall: e.confidence.overall, fields }, merchant: known, notes, errors };
}
