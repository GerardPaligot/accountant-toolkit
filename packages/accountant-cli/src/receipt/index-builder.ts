/**
 * receipts/_index.yaml, schema version 2 (derived, never edited by hand). Totals are in the company
 * currency: a foreign receipt counts through fx.settlement_amount (excl. tax and VAT prorated on it);
 * one without a known settlement is listed under `unconverted` and left out. Duplicates are excluded.
 * Totals are facts-based: records not filed yet (extracted, validated, needs_review, including a stale
 * judgment, which evaluates to validated) count on their document facts, and the note says how many.
 * With no company currency (null), nothing converts and every receipt is listed as unconverted.
 */
import { stringify } from "yaml";
import { minorDigits, toMinor } from "./money.js";
import { parseYaml } from "../yaml.js";
import type { LoadedPack } from "./pack.js";
import type { ReceiptsIndexV2, ReceiptV2 } from "./types.generated.js";

export interface IndexInput {
  rel: string;
  data: ReceiptV2;
}

interface Bucket {
  count: number;
  incl_tax: number;
}

const TOP_MERCHANTS = 15;

/** Amounts of one receipt in the company currency, or null when it cannot be converted. */
export function inCompanyCurrency(r: ReceiptV2, currency: string): { incl: number; excl: number; vat: number } | null {
  const a = r.amounts;
  if (a.currency === currency) return { incl: toMinor(a.total_incl_tax, currency), excl: toMinor(a.total_excl_tax, currency), vat: toMinor(a.total_incl_tax - a.total_excl_tax, currency) };
  const s = r.fx?.settlement_amount;
  if (s === null || s === undefined) return null;
  const incl = toMinor(s, currency);
  const excl = a.total_incl_tax === 0 ? incl : Math.round((incl * a.total_excl_tax) / a.total_incl_tax);
  return { incl, excl, vat: incl - excl };
}

export function buildIndex(records: readonly IndexInput[], o: { currency: string | null; pack: LoadedPack; generatedAt: string }): ReceiptsIndexV2 {
  const cur = o.currency;
  const digits = cur ? minorDigits(cur) : 2;
  const major = (minor: number) => Number((minor / 10 ** digits).toFixed(digits));
  const sorted = [...records].sort((x, y) => x.data.document.date.localeCompare(y.data.document.date) || x.data.id.localeCompare(y.data.id));
  const totals = { incl: 0, excl: 0, vat: 0 };
  const byMonth = new Map<string, { count: number; incl: number }>();
  const byCategory = new Map<string, { count: number; incl: number }>();
  const byMerchant = new Map<string, { count: number; incl: number }>();
  const byStatus: Record<string, number> = {};
  const alertsByCode: Record<string, number> = {};
  const alertsBySeverity: Record<string, number> = { critical: 0, warning: 0, info: 0 };
  const unconverted: { id: string; currency: string; amount: number }[] = [];
  const duplicates: { id: string; duplicate_of: string }[] = [];
  const critical: { id: string; codes: string[] }[] = [];
  const entries: ReceiptsIndexV2["entries"] = [];
  let counted = 0;
  let unfiled = 0;
  const add = (m: Map<string, { count: number; incl: number }>, k: string, incl: number) => {
    const b = m.get(k) ?? { count: 0, incl: 0 };
    b.count += 1;
    b.incl += incl;
    m.set(k, b);
  };

  for (const { rel, data: r } of sorted) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    for (const a of r.alerts) {
      alertsByCode[a.code] = (alertsByCode[a.code] ?? 0) + 1;
      alertsBySeverity[a.severity] = (alertsBySeverity[a.severity] ?? 0) + 1;
    }
    const crit = r.alerts.filter((a) => a.severity === "critical").map((a) => a.code);
    if (crit.length > 0) critical.push({ id: r.id, codes: crit });
    const conv = cur ? inCompanyCurrency(r, cur) : null;
    entries.push({
      id: r.id,
      path: rel,
      date: r.document.date,
      merchant: r.merchant.name,
      category: r.judgment?.category ?? null,
      status: r.status,
      currency: r.amounts.currency,
      total_incl_tax: r.amounts.total_incl_tax,
      incl_tax: conv ? major(conv.incl) : null,
    });
    if (r.duplicate_of !== null) {
      duplicates.push({ id: r.id, duplicate_of: r.duplicate_of });
      continue;
    }
    if (!conv) {
      unconverted.push({ id: r.id, currency: r.amounts.currency, amount: r.amounts.total_incl_tax });
      continue;
    }
    counted += 1;
    if (r.status !== "filed" && r.status !== "synced") unfiled += 1;
    totals.incl += conv.incl;
    totals.excl += conv.excl;
    totals.vat += conv.vat;
    add(byMonth, r.document.date.slice(0, 7), conv.incl);
    add(byCategory, r.judgment?.category ?? "uncategorized", conv.incl);
    add(byMerchant, r.merchant.known_merchant ?? r.merchant.name, conv.incl);
  }
  const bucket = (m: Map<string, { count: number; incl: number }>): Record<string, Bucket> =>
    Object.fromEntries([...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { count: v.count, incl_tax: major(v.incl) }]));
  const top = [...byMerchant.entries()].sort(([ak, a], [bk, b]) => b.incl - a.incl || ak.localeCompare(bk)).slice(0, TOP_MERCHANTS).map(([merchant, v]) => ({ merchant, count: v.count, incl_tax: major(v.incl) }));
  const notes: string[] = [];
  if (unconverted.length > 0) notes.push(`${unconverted.length} foreign receipt(s) without a settlement amount are excluded (see unconverted)`);
  if (duplicates.length > 0) notes.push(`${duplicates.length} duplicate(s) excluded`);
  if (unfiled > 0) notes.push(`${unfiled} counted receipt(s) not filed yet (not judged, stale judgment, info to complete or in review) count on their document facts`);
  if (cur === null) notes.push("no company currency (set fiscal.currency): nothing is converted");

  return {
    meta: {
      schema_version: "2",
      generated_at: o.generatedAt,
      scope: "receipts/YYYY-MM/*.yaml",
      currency: cur,
      pack: { code: o.pack.code, version: o.pack.pack.pack_version },
      entries_count: sorted.length,
    },
    global_totals: {
      count: counted,
      gross_incl_tax: major(totals.incl),
      net_excl_tax: major(totals.excl),
      vat: major(totals.vat),
      note: notes.length > 0 ? notes.join("; ") : null,
    },
    unconverted,
    duplicates_excluded: duplicates,
    by_month: bucket(byMonth),
    by_category: bucket(byCategory),
    by_status: Object.fromEntries(Object.entries(byStatus).sort(([a], [b]) => a.localeCompare(b))),
    top_merchants: top,
    alerts_by_code: Object.fromEntries(Object.entries(alertsByCode).sort(([a], [b]) => a.localeCompare(b))),
    alerts_by_severity: alertsBySeverity,
    critical,
    entries,
  };
}


/** Whether an on-disk index text holds `idx` (its generation time aside): false when absent or unreadable. */
export function indexIsCurrent(onDisk: string | null, idx: ReceiptsIndexV2): boolean {
  if (onDisk === null) return false;
  try {
    const strip = (x: any) => JSON.stringify({ ...x, meta: { ...x?.meta, generated_at: null } });
    return strip(parseYaml(onDisk)) === strip(JSON.parse(JSON.stringify(idx)));
  } catch {
    return false;
  }
}

export const renderIndex = (idx: ReceiptsIndexV2): string =>
  `# Derived by \`accountant receipt index\`; do not edit (regenerated after every receipt write).\n${stringify(idx, { lineWidth: 0 })}`;
