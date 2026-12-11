/**
 * `receipt gaps`: what the user still has to answer, grouped
 * by theme. Themes come from the record state, not from keyword heuristics: open alerts (by code),
 * info_to_complete items (by code), stale judgments and receipts never judged.
 */
import type { LoadedPack } from "./pack.js";
import type { ReceiptV2 } from "./types.generated.js";
import type { JudgmentFreshness } from "./context.js";

export interface GapReceipt {
  id: string;
  path: string;
  date: string;
  merchant: string;
  amount: string;
  status: ReceiptV2["status"];
  detail: string | null;
}

export interface GapTheme {
  theme: string;
  kind: "alert" | "info_to_complete" | "stale_judgment" | "not_judged";
  severity: "critical" | "warning" | "info" | null;
  title: string;
  question: string;
  receipts: GapReceipt[];
}

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const;

export function collectGaps(records: readonly { rel: string; data: ReceiptV2; freshness: JudgmentFreshness }[], pack: LoadedPack): GapTheme[] {
  const themes = new Map<string, GapTheme>();
  const add = (key: string, make: () => Omit<GapTheme, "receipts">, rec: { rel: string; data: ReceiptV2 }, detail: string | null) => {
    const t = themes.get(key) ?? { ...make(), receipts: [] };
    const r = rec.data;
    t.receipts.push({ id: r.id, path: rec.rel, date: r.document.date, merchant: r.merchant.name, amount: `${r.amounts.total_incl_tax} ${r.amounts.currency}`, status: r.status, detail });
    themes.set(key, t);
  };
  for (const rec of records) {
    const r = rec.data;
    for (const a of r.alerts) {
      const def = pack.alerts.get(a.code);
      add(a.code, () => ({ theme: a.code, kind: "alert", severity: a.severity, title: def?.description ?? a.code, question: def?.resolved_by ?? "Review this alert." }), rec, a.message);
    }
    for (const i of r.judgment?.info_to_complete ?? []) {
      add(`info:${i.code}`, () => ({ theme: i.code, kind: "info_to_complete", severity: null, title: `Information to complete: ${i.code}`, question: i.question }), rec, i.question);
    }
    if (rec.freshness === "stale") add("stale_judgment", () => ({ theme: "stale_judgment", kind: "stale_judgment", severity: null, title: "Judgment older than its inputs", question: "Inputs changed since the judgment (facts, notes, decisions, merchant or pack): run `receipt context <id>` then `receipt judge <id> --rejudge`." }), rec, null);
    if (rec.freshness === "not_judged" && r.duplicate_of === null) add("not_judged", () => ({ theme: "not_judged", kind: "not_judged", severity: null, title: "Receipt not judged yet", question: "Run `receipt context <id>` then `receipt judge <id> --input -`." }), rec, null);
  }
  const rank = (t: GapTheme) => (t.severity ? SEVERITY_ORDER[t.severity] : t.kind === "info_to_complete" ? 3 : t.kind === "stale_judgment" ? 4 : 5);
  return [...themes.values()].sort((a, b) => rank(a) - rank(b) || a.theme.localeCompare(b.theme));
}
