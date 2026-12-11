import { legacyMerchantsToObjects } from "../receipt/merchants.js";
import type { ConfigData } from "./schema.js";
import { findSecrets } from "./secrets.js";
import { RECORD_KINDS, type RecordKind } from "./records.js";

/**
 * Best-effort import of a legacy PROJECT.md (current English template of the old
 * project-maintain skill + the French-era labels) into an accountant.yaml draft.
 * Unknown or unparseable fields are left ABSENT (never invented). Personal data
 * (manager name, IBAN, remuneration, household) is deliberately never read.
 */

export interface ProjectMdImport {
  /** The accountant.yaml profile (never holds decisions or open questions). */
  config: ConfigData;
  /** Imported decisions / open questions, destined to their own records files (absent when none survived). */
  records: Partial<Record<RecordKind, any[]>>;
  /** Dotted keys that were filled from the document. */
  found: string[];
  /** Human-readable remarks (unparsed values, assumptions). */
  notes: string[];
}

const norm = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\*\*|`|_/g, "")
    .replace(/[^a-z0-9 /]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const clean = (s: string): string => s.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();

const EMPTY_VALUE = /^(?:-|—|–|n\/?a|none|tbd|todo|\?|unknown|inconnu|non applicable|#\s*todo.*|<.*>|\.\.\.)?$/i;

type Field =
  | "legal_name" | "legal_form" | "siren" | "siret" | "vat_number" | "ape" | "employees" | "closing" | "first_year"
  | "tax_regime" | "vat_regime" | "manager_status" | "firm" | "software" | "bank"
  | "ratio" | "premises_regime" | "signed" | "validated";

/** normalized label (prefix match) -> field. */
const LABELS: Array<[string, Field]> = [
  ["company name", "legal_name"], ["denomination", "legal_name"], ["raison sociale", "legal_name"], ["legal name", "legal_name"],
  ["legal form", "legal_form"], ["forme juridique", "legal_form"],
  ["siren", "siren"], ["siret", "siret"],
  ["intra eu vat", "vat_number"], ["intra community vat", "vat_number"], ["tva intracommunautaire", "vat_number"], ["tva intra", "vat_number"], ["vat number", "vat_number"], ["n tva", "vat_number"],
  ["ape", "ape"], ["naf", "ape"],
  ["employees", "employees"], ["salaries", "employees"], ["salarie", "employees"],
  ["annual closing", "closing"], ["financial year end", "closing"], ["fiscal year end", "closing"], ["cloture", "closing"], ["date de cloture", "closing"],
  ["first fiscal year", "first_year"], ["first financial year", "first_year"], ["premier exercice", "first_year"], ["exercice", "first_year"],
  ["tax regime", "tax_regime"], ["regime fiscal", "tax_regime"], ["regime d imposition", "tax_regime"], ["regime is", "tax_regime"],
  ["vat regime", "vat_regime"], ["regime tva", "vat_regime"], ["regime de tva", "vat_regime"],
  ["manager status", "manager_status"], ["statut du gerant", "manager_status"], ["statut gerant", "manager_status"],
  ["accounting firm", "firm"], ["cabinet", "firm"], ["expert comptable", "firm"],
  ["accounting software", "software"], ["logiciel", "software"],
  ["bank", "bank"], ["banque", "bank"],
  ["professional surface ratio", "ratio"], ["professional ratio", "ratio"], ["ratio", "ratio"], ["surface professionnelle", "ratio"],
  ["agreement regime", "premises_regime"], ["regime de la convention", "premises_regime"], ["regime convention", "premises_regime"],
  ["agreement signature date", "signed"], ["signature date", "signed"], ["date de signature", "signed"],
  ["validated by accountant", "validated"], ["valide par", "validated"],
];

function fieldOf(label: string): Field | null {
  const n = norm(label);
  if (!n) return null;
  let best: [string, Field] | null = null;
  for (const [prefix, f] of LABELS) {
    if (n === prefix || n.startsWith(prefix + " ") || n.startsWith(prefix + "/")) {
      if (!best || prefix.length > best[0].length) best = [prefix, f];
    }
  }
  return best ? best[1] : null;
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12,
};

function parseClosing(v: string): { month: number; day: number } | null {
  const n = norm(v);
  let m = /\b(\d{1,2})\s*[/.-]\s*(\d{1,2})\b/.exec(v);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { month, day };
  }
  m = /\b(\d{1,2})\s+([a-z]+)\b/.exec(n);
  if (m && MONTHS[m[2]!]) return { month: MONTHS[m[2]!]!, day: Number(m[1]) };
  m = /\b([a-z]+)\s+(\d{1,2})\b/.exec(n);
  if (m && MONTHS[m[1]!]) return { month: MONTHS[m[1]!]!, day: Number(m[2]) };
  return null;
}

function toIso(s: string): string | null {
  let m = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/.exec(s);
  if (m) return `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  return null;
}

function allDates(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{4}\b/g)) {
    const d = toIso(m[0]);
    if (d) out.push(d);
  }
  return out;
}

function taxRegime(v: string): string | null {
  const n = norm(v);
  if (/\bmicro\b/.test(n)) return "micro";
  if (/\bir\b|income tax|impot sur le revenu/.test(n)) return "ir_real";
  if (/simplif/.test(n)) return "is_simplified";
  if (/\bnormal\b/.test(n)) return "is_normal";
  return null;
}

function vatRegime(v: string): string | null {
  const n = norm(v);
  if (/franchise|exempt|exoner/.test(n)) return "franchise";
  // Quarterly before annual: "CA3 trimestriel, declaration annuelle" is a quarterly CA3 filer (the annual return is a summary).
  if (/quarter|trimestr/.test(n)) return "ca3_quarterly";
  if (/ca12|annual|annuel|\brsi\b/.test(n)) return "ca12_annual";
  if (/monthly|mensuel|mini reel|mini-reel/.test(n)) return "ca3_monthly";
  return null;
}

/** Rows of every markdown table: [label, value]. Also `- **Label**: value` bullets. */
function labelledRows(lines: string[]): Array<{ label: string; value: string; section: string }> {
  const rows: Array<{ label: string; value: string; section: string }> = [];
  let section = "";
  let fence = false;
  for (const raw of lines) {
    if (/^\s*(```|~~~)/.test(raw)) fence = !fence;
    if (fence) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(raw);
    if (h) {
      section = norm(h[1]!);
      continue;
    }
    if (/^\s*\|/.test(raw)) {
      const cells = raw.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.length < 2 || cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      rows.push({ label: cells[0]!, value: cells.slice(1).join(" | "), section });
      continue;
    }
    const b = /^\s*[-*]\s+\*{0,2}([^:*]{2,60}?)\*{0,2}\s*:\s*\*{0,2}\s*(.+)$/.exec(raw);
    if (b) rows.push({ label: b[1]!, value: b[2]!, section });
  }
  return rows;
}

/** Bullets of the first section whose normalized heading matches `re`. */
function sectionBullets(lines: string[], re: RegExp): string[] {
  const out: string[] = [];
  let inside = false;
  let fence = false;
  for (const raw of lines) {
    if (/^\s*(```|~~~)/.test(raw)) fence = !fence;
    if (fence) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (h) {
      if (inside && h[1]!.length <= 2) inside = false;
      if (h[1]!.length <= 2 && re.test(norm(h[2]!))) inside = true;
      continue;
    }
    if (!inside) continue;
    const b = /^\s*(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(raw);
    if (!b) continue;
    const text = clean(b[1]!);
    if (EMPTY_VALUE.test(text) || /^\(?(none|no |aucun|nothing)/i.test(text) || /^#?\s*todo/i.test(text)) continue;
    out.push(text);
  }
  return out;
}

export function parseProjectMd(text: string, today: string): ProjectMdImport {
  const lines = text.split(/\r?\n/);
  const cfg: ConfigData = { schema_version: 1, country: "FR" };
  const found: string[] = [];
  const notes: string[] = ['country assumed to be "FR" (legacy template is French-first); change with `accountant config set country <ISO>` if needed'];
  const put = (path: string, value: unknown) => {
    const segs = path.split(".");
    let cur: any = cfg;
    for (const s of segs.slice(0, -1)) cur = cur[s] ??= {};
    cur[segs[segs.length - 1]!] = value;
    found.push(path);
  };
  const unparsed = (label: string, value: string) => notes.push(`could not interpret ${label}: "${value.slice(0, 60)}"; set it with \`accountant config set\``);

  const h1 = /^#\s+(?:PROJECT|PROJET)\s*[—–-]\s*(.+)$/m.exec(text);
  const seen = new Set<Field>();
  for (const { label, value: rawValue, section } of labelledRows(lines)) {
    const f = fieldOf(label);
    if (!f || seen.has(f)) continue;
    const value = clean(rawValue);
    if (EMPTY_VALUE.test(value) || value.includes(" / ")) continue; // empty or unfilled choice placeholder ("Yes / No")
    const premisesRow = f === "ratio" || f === "premises_regime" || f === "signed" || f === "validated";
    if (premisesRow && !/premises|convention|local|mise a disposition|agreement/.test(section)) continue;
    seen.add(f);
    switch (f) {
      case "legal_name": put("company.legal_name", value); break;
      case "legal_form": {
        const m = /\b(EURL|SASU|SARL|SAS|SA|SCI|EI)\b/i.exec(value);
        if (m) put("company.legal_form", m[1]!.toUpperCase());
        else unparsed("legal form", value);
        break;
      }
      case "siren": {
        const d = value.replace(/[\s.]/g, "");
        if (/^\d{9}$/.test(d)) put("company.siren", d); else unparsed("SIREN", value);
        break;
      }
      case "siret": {
        const d = value.replace(/[\s.]/g, "");
        if (/^\d{14}$/.test(d)) put("company.siret", d); else unparsed("SIRET", value);
        break;
      }
      case "vat_number": {
        const d = value.replace(/[\s.]/g, "").toUpperCase();
        if (/^[A-Z]{2}[0-9A-Z]{2,12}$/.test(d)) put("company.vat_number", d); else unparsed("VAT number", value);
        break;
      }
      case "ape": {
        const m = /\b\d{2}\.?\d{2}[A-Z]\b/i.exec(value);
        if (m) put("company.activity.ape_code", m[0]!.toUpperCase()); else unparsed("APE code", value);
        break;
      }
      case "employees": {
        const n = norm(value);
        if (/^(no|non|none|aucun|0)\b/.test(n)) put("company.employees", false);
        else if (/^(yes|oui)\b|^[1-9]\d*\b/.test(n)) put("company.employees", true);
        else unparsed("employees", value);
        break;
      }
      case "closing": {
        const c = parseClosing(value);
        if (c) put("fiscal.year_end", c); else unparsed("annual closing", value);
        break;
      }
      case "first_year": {
        const d = allDates(value);
        if (d.length >= 2) put("fiscal.first_year", { start: d[0], end: d[1] }); else unparsed("first fiscal year", value);
        break;
      }
      case "tax_regime": {
        const r = taxRegime(value);
        if (r) put("fiscal.tax_regime", r); else unparsed("tax regime", value);
        break;
      }
      case "vat_regime": {
        const r = vatRegime(value);
        if (r) put("fiscal.vat_regime", r); else unparsed("VAT regime", value);
        break;
      }
      case "manager_status": {
        const n = norm(value);
        const r = /tns|majorit/.test(n) && !/minorit/.test(n) ? "tns_majority" : /minorit/.test(n) ? "minority" : /salari/.test(n) ? "salaried" : null;
        if (r) put("company.manager_status", r); else unparsed("manager status", value);
        break;
      }
      case "firm": {
        const name = value.split(/[,(;]|\s[-—–]\s/)[0]!.trim();
        if (name && !/^(yes|no|oui|non)$/i.test(name)) put("accounting_firm.name", name);
        break;
      }
      case "software":
        if (/tiime/i.test(value)) put("providers.tiime.enabled", true);
        break;
      case "bank":
        if (/revolut/i.test(value)) put("providers.revolut.enabled", true); // the IBAN, if any, is never read
        break;
      case "ratio": {
        const m = /(\d+(?:[.,]\d+)?)\s*%/.exec(value);
        if (m) put("premises.professional_ratio", Number((Number(m[1]!.replace(",", ".")) / 100).toFixed(4))); else unparsed("professional ratio", value);
        break;
      }
      case "premises_regime": {
        const n = norm(value);
        const r = /free|gratuit|\ba\b/.test(n) ? "free" : /rent|loyer|\bb\b/.test(n) ? "rent" : null;
        if (r) put("premises.regime", r); else unparsed("premises regime", value);
        break;
      }
      case "signed": {
        const d = toIso(value);
        if (d) put("premises.signed", d); else unparsed("signature date", value);
        break;
      }
      case "validated": {
        const n = norm(value);
        if (/^(yes|oui)/.test(n)) put("premises.validated_by", "accountant");
        else if (/pending|attente/.test(n)) put("premises.validated_by", "pending");
        break;
      }
    }
  }
  if (!seen.has("legal_name") && h1) {
    const name = clean(h1[1]!);
    if (name && !/^<.*>$/.test(name)) put("company.legal_name", name);
  }
  if (!seen.has("legal_form") && cfg.company?.legal_name) {
    const m = /\b(EURL|SASU|SARL|SAS|SA|SCI|EI)\b/.exec(cfg.company.legal_name);
    if (m) put("company.legal_form", m[1]!);
  }
  if (cfg.premises) cfg.premises.enabled = true;

  const lang = /^\s*Output language\s*:\s*`?([A-Za-z]{2})\b/im.exec(text);
  if (lang) put("preferences.output_language", lang[1]!.toLowerCase());

  const decisions = sectionBullets(lines, /^(?:\d+ )?(settled decisions|decisions arretees|decisions)\b/);
  if (decisions.length > 0) {
    put("decisions", decisions.map((d, i) => ({
      id: `D-${String(i + 1).padStart(3, "0")}`,
      date: today,
      decision: d.length > 500 ? d.slice(0, 497) + "..." : d,
      status: "settled",
      validated_by: "pending",
      ref: "PROJECT.md",
    })));
    notes.push(`decisions[].date is the date they were imported (${today}), not the decision date; validated_by is "pending" until confirmed`);
  }
  const questions = sectionBullets(lines, /^(?:\d+ )?(open questions|questions ouvertes)\b/);
  if (questions.length > 0) put("open_questions", questions.map((q, i) => ({ id: `Q-${String(i + 1).padStart(3, "0")}`, question: q })));
  const merchants = sectionBullets(lines, /^(?:\d+ )?(known (merchants|suppliers|vendors)|fournisseurs connus|marchands connus)\b/);
  // Structured from the start ({id, name} only, design §3), so a fresh draft needs no 2026-merchants-1 pass.
  if (merchants.length > 0) put("known_merchants", legacyMerchantsToObjects(merchants).entries);

  dropSecrets(cfg, found, notes);
  const records: Partial<Record<RecordKind, any[]>> = {};
  for (const kind of RECORD_KINDS) {
    if (Array.isArray(cfg[kind]) && cfg[kind].length > 0) records[kind] = cfg[kind];
    delete cfg[kind];
  }
  return { config: cfg, records, found, notes };
}

const PLURAL: Record<string, string> = { decisions: "decision", open_questions: "open question", known_merchants: "known merchant" };

/**
 * Remove every imported value that looks like a secret or bank identifier (never written to accountant.yaml)
 * and record what was skipped, by count and reason only (the value itself is never echoed).
 */
function dropSecrets(cfg: ConfigData, found: string[], notes: string[]): void {
  const skipped = (what: string, n: number, reasons: Set<string>) =>
    notes.push(`${n} ${what}${n > 1 ? "s" : ""} skipped: ${[...reasons].join("; ")}; not written to the workspace config files (the original text stays in PROJECT.md)`);
  const why = (r: string) => r.replace(/^value /, "");
  const prune = (node: Record<string, any>, prefix: string): void => {
    for (const [k, v] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (Array.isArray(v)) {
        const reasons = new Set<string>();
        const kept = v.filter((item) => {
          const hits = findSecrets(item, path);
          hits.forEach((h) => reasons.add(why(h.reason)));
          return hits.length === 0;
        });
        if (kept.length !== v.length) {
          skipped(PLURAL[path] ?? `${path} item`, v.length - kept.length, reasons);
          if (kept.length > 0) node[k] = kept;
          else {
            delete node[k];
            const i = found.indexOf(path);
            if (i >= 0) found.splice(i, 1);
          }
        }
      } else if (v !== null && typeof v === "object") {
        prune(v, path);
      } else {
        const hits = findSecrets(v, path);
        if (hits.length > 0) {
          delete node[k];
          const i = found.indexOf(path);
          if (i >= 0) found.splice(i, 1);
          skipped(`value (${path})`, 1, new Set(hits.map((h) => why(h.reason))));
        }
      }
    }
  };
  prune(cfg, "");
}
