/**
 * Structured `known_merchants` (accountant.yaml): normalization, matching, validation against the
 * country pack, and conversion of the deprecated plain-string form. Pure functions: no I/O.
 */
import type { LoadedPack } from "./pack.js";
import { merchantIdFindings, regionOf, vatRateFinding, type Finding } from "./rules.js";

/** One `known_merchants` entry (schema `$defs/known_merchant` in accountant-config.schema.yaml). */
export interface KnownMerchant {
  id: string;
  name: string;
  aliases?: string[];
  country?: string;
  siren?: string;
  vat_number?: string;
  category?: string;
  gl_account?: string;
  allow_custom_gl?: boolean;
  vat_rate_pct?: number;
  reverse_charge?: boolean;
  business_link?: string;
  notes?: string;
}

/** Legal-form tokens dropped at the end of a name ("Acme SAS", "Muster GmbH", "Foo Ltd"). */
const TRAILING_LEGAL_FORMS = new Set([
  // FR
  "sas", "sasu", "sarl", "eurl", "sa", "sci", "snc", "scs", "sca", "scp", "scop", "ei", "eirl", "selarl", "selas", "sem",
  // DE / AT / CH
  "gmbh", "ag", "kg", "ug", "ohg", "gbr", "ev", "mbh", "co",
  // UK / IE / US
  "ltd", "limited", "llc", "llp", "lp", "inc", "incorporated", "corp", "corporation", "plc", "company",
  // Benelux, IT, ES, PT, Nordics
  "bv", "nv", "bvba", "sprl", "srl", "spa", "sl", "slu", "lda", "ab", "as", "asa", "oy", "oyj", "aps",
]);
/** Legal forms also written first ("SARL Dupont"). Short ambiguous tokens (sa, as, ag, co) are not stripped at the start. */
const LEADING_LEGAL_FORMS = new Set(["sas", "sasu", "sarl", "eurl", "sci", "snc", "scp", "scop", "eirl", "selarl", "selas"]);

/**
 * Matching key of a merchant name or alias: accents, case, punctuation and legal-form affixes do not
 * matter. "Café Dupont S.A.R.L." and "CAFE DUPONT" share the key "cafe dupont". A name made only of
 * legal-form tokens keeps them (stripping would leave nothing to match). Empty when the input has no
 * letter or digit.
 */
export function merchantKey(s: string): string {
  const base = s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "") // McDonald's = McDonalds
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (base === "") return "";
  // Runs of single letters are initials: "s a r l" -> "sarl", "a b c shop" -> "abc shop".
  const tokens: string[] = [];
  let run = "";
  for (const t of base.split(" ")) {
    if (t.length === 1 && /\p{L}/u.test(t)) {
      run += t;
      continue;
    }
    if (run) tokens.push(run), (run = "");
    tokens.push(t);
  }
  if (run) tokens.push(run);
  let lo = 0;
  let hi = tokens.length;
  while (hi - lo > 1 && TRAILING_LEGAL_FORMS.has(tokens[hi - 1]!)) hi--;
  while (hi - lo > 1 && LEADING_LEGAL_FORMS.has(tokens[lo]!)) lo++;
  return tokens.slice(lo, hi).join(" ");
}

/** A stable id from a name: lowercase ASCII, digits and dashes, at most 64 characters. */
export function slugify(s: string): string {
  const slug = s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug === "" ? "merchant" : slug;
}

/** Identifiers compared without spaces, dots or dashes, upper case. */
const compactId = (s: string) => s.replace(/[\s.-]/g, "").toUpperCase();

export const isKnownMerchant = (v: unknown): v is KnownMerchant =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as KnownMerchant).id === "string" && typeof (v as KnownMerchant).name === "string";

/** Two entries claiming the same matching key, VAT number, SIREN or id. */
export interface MerchantConflict {
  kind: "id" | "key" | "vat_number" | "siren";
  /** The shared normalized key or identifier. */
  value: string;
  /** Index (in the indexed list) of the entry that claimed it first, then of the conflicting entry. */
  first: number;
  second: number;
  /** JSON pointer of the conflicting field in accountant.yaml. */
  path: string;
}

export interface MerchantIndex {
  byName: Map<string, KnownMerchant>;
  byAlias: Map<string, KnownMerchant>;
  byVat: Map<string, KnownMerchant>;
  bySiren: Map<string, KnownMerchant>;
  /** Ambiguities; the first entry wins the lookup. `config check` refuses any. */
  conflicts: MerchantConflict[];
  /** Names or aliases with no letter or digit (they can never match). */
  emptyKeys: string[];
}

/**
 * Index merchants for matching. `list` holds only structured entries; `positions[i]` is the index of
 * `list[i]` in accountant.yaml (defaults to i) and is used in conflict paths.
 */
export function indexMerchants(list: readonly KnownMerchant[], positions: readonly number[] = list.map((_, i) => i)): MerchantIndex {
  const idx: MerchantIndex = { byName: new Map(), byAlias: new Map(), byVat: new Map(), bySiren: new Map(), conflicts: [], emptyKeys: [] };
  const keyOwner = new Map<string, number>();
  const idOwner = new Map<string, number>();
  const vatOwner = new Map<string, number>();
  const sirenOwner = new Map<string, number>();
  /** First claim wins; a later claim by another entry is a conflict. True when `i` owns `value`. */
  const claim = (owners: Map<string, number>, value: string, i: number, kind: MerchantConflict["kind"], path: string): boolean => {
    const prev = owners.get(value);
    if (prev === undefined) owners.set(value, i);
    else if (prev !== i) idx.conflicts.push({ kind, value, first: positions[prev]!, second: positions[i]!, path });
    return owners.get(value) === i;
  };
  list.forEach((m, i) => {
    const base = `/known_merchants/${positions[i]}`;
    claim(idOwner, m.id, i, "id", `${base}/id`);
    const keyed: Array<[string, string, Map<string, KnownMerchant>]> = [[m.name, `${base}/name`, idx.byName]];
    (m.aliases ?? []).forEach((a, j) => keyed.push([a, `${base}/aliases/${j}`, idx.byAlias]));
    for (const [raw, path, map] of keyed) {
      const key = merchantKey(raw);
      if (key === "") idx.emptyKeys.push(path);
      // An alias repeating its own entry's name is harmless: the name lookup already finds it.
      else if (claim(keyOwner, key, i, "key", path) && !idx.byName.has(key) && !idx.byAlias.has(key)) map.set(key, m);
    }
    if (m.vat_number) {
      const v = compactId(m.vat_number);
      if (claim(vatOwner, v, i, "vat_number", `${base}/vat_number`)) idx.byVat.set(v, m);
    }
    if (m.siren) {
      const v = compactId(m.siren);
      if (claim(sirenOwner, v, i, "siren", `${base}/siren`)) idx.bySiren.set(v, m);
    }
  });
  return idx;
}

/** What a document says about its seller (receipt `merchant` block). A bare string is a name. */
export interface MerchantQuery {
  name?: string | null;
  trade_name?: string | null;
  vat_number?: string | null;
  siren?: string | null;
}

export interface MerchantMatch {
  merchant: KnownMerchant;
  by: "name" | "trade_name" | "vat_number" | "siren" | "alias";
}

/** Find the known merchant of a document: name, trade name, VAT number, SIREN, then aliases (design §3). */
export function matchMerchant(index: MerchantIndex, query: MerchantQuery | string): MerchantMatch | null {
  const q: MerchantQuery = typeof query === "string" ? { name: query } : query;
  const nameKey = q.name ? merchantKey(q.name) : "";
  const tradeKey = q.trade_name ? merchantKey(q.trade_name) : "";
  const hit = (m: KnownMerchant | undefined, by: MerchantMatch["by"]): MerchantMatch | null => (m ? { merchant: m, by } : null);
  return (
    (nameKey ? hit(index.byName.get(nameKey), "name") : null) ??
    (tradeKey ? hit(index.byName.get(tradeKey), "trade_name") : null) ??
    (q.vat_number ? hit(index.byVat.get(compactId(q.vat_number)), "vat_number") : null) ??
    (q.siren ? hit(index.bySiren.get(compactId(q.siren)), "siren") : null) ??
    (nameKey ? hit(index.byAlias.get(nameKey), "alias") : null) ??
    (tradeKey ? hit(index.byAlias.get(tradeKey), "alias") : null)
  );
}

/** Result of converting deprecated plain-string entries (migration 2026-merchants-1). */
export interface LegacyConversion {
  /** The full list, structured, in the original order (existing objects unchanged). */
  entries: KnownMerchant[];
  /** Strings turned into `{id, name}`. */
  converted: Array<{ index: number; from: string; id: string }>;
  /** Strings dropped because their matching key equals an earlier entry's name or alias. */
  dropped: Array<{ index: number; from: string; duplicateOf: string }>;
}

/**
 * Convert plain strings to `{id: slug(name), name}` (design §3). Nothing else is invented: no
 * category, GL or rate. Slug collisions get `-2`, `-3`... A string matching an earlier entry once
 * normalized ("ACME" after "Acme SAS") is dropped and reported. Deterministic, so re-running on the
 * result is a no-op.
 */
export function legacyMerchantsToObjects(list: readonly unknown[]): LegacyConversion {
  const out: LegacyConversion = { entries: [], converted: [], dropped: [] };
  const usedIds = new Set(list.filter(isKnownMerchant).map((m) => m.id));
  const keyOwner = new Map<string, string>();
  for (const m of list.filter(isKnownMerchant)) {
    for (const k of [m.name, ...(m.aliases ?? [])].map(merchantKey)) if (k && !keyOwner.has(k)) keyOwner.set(k, m.id);
  }
  list.forEach((item, index) => {
    if (isKnownMerchant(item)) {
      out.entries.push(item);
      return;
    }
    if (typeof item !== "string") return;
    const name = item.trim();
    const key = merchantKey(name);
    const owner = key ? keyOwner.get(key) : undefined;
    if (owner !== undefined) {
      out.dropped.push({ index, from: item, duplicateOf: owner });
      return;
    }
    const base = slugify(name);
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base.slice(0, 64 - String(n).length - 1)}-${n}`;
    usedIds.add(id);
    if (key) keyOwner.set(key, id);
    out.entries.push({ id, name });
    out.converted.push({ index, from: item, id });
  });
  return out;
}

/** Shape of `semanticChecks` output: JSON-pointer-prefixed messages. */
export interface MerchantCheckResult {
  errors: string[];
  warnings: string[];
}

export const LEGACY_MERCHANTS_WARNING =
  "plain-string merchants are deprecated; run `accountant migrate` (2026-merchants-1) to convert them to {id, name}";

/**
 * Checks of `known_merchants` the JSON Schema cannot express, against the active pack: unique ids,
 * names/aliases/VAT numbers/SIRENs unambiguous across entries, category in the taxonomy, GL account in
 * the pack chart (or explicitly allowed with allow_custom_gl, reported as GL_CUSTOM), VAT rate
 * plausibility and identifier checksums. Malformed entries are left to the schema.
 */
export function merchantChecks(list: readonly unknown[], pack: LoadedPack, fiscalCountry: string): MerchantCheckResult {
  const res: MerchantCheckResult = { errors: [], warnings: [] };
  const strings = list.filter((x) => typeof x === "string").length;
  if (strings > 0) res.warnings.push(`/known_merchants: ${strings} ${LEGACY_MERCHANTS_WARNING}`);
  const positions: number[] = [];
  const merchants: KnownMerchant[] = [];
  list.forEach((m, i) => {
    if (isKnownMerchant(m)) merchants.push(m), positions.push(i);
  });
  const idx = indexMerchants(merchants, positions);
  const nameOf = (pos: number) => (list[pos] as KnownMerchant).id;
  for (const c of idx.conflicts) {
    const owner = `merchant "${nameOf(c.first)}" (/known_merchants/${c.first})`;
    if (c.kind === "key") res.errors.push(`${c.path}: "${c.value}" (normalized) is already a name or alias of ${owner}; names and aliases must be unique across merchants`);
    else if (c.kind === "id") res.errors.push(`${c.path}: id "${c.value}" is already used by /known_merchants/${c.first}; ids must be unique`);
    else res.errors.push(`${c.path}: ${c.kind} ${c.value} is already set on ${owner}`);
  }
  for (const p of idx.emptyKeys) res.errors.push(`${p}: has no letter or digit, it can never match a receipt`);

  const chart = pack.pack.chart_of_accounts;
  const categories = new Set(pack.taxonomy.map((c) => c.id));
  const fiscal = { country: fiscalCountry, currency: null, yearEnd: null };
  const push = (f: Finding) => (f.level === "error" ? res.errors : res.warnings).push(`${f.path}: ${f.message}`);
  merchants.forEach((m, k) => {
    const base = `/known_merchants/${positions[k]}`;
    if (m.category !== undefined && !categories.has(m.category)) {
      res.errors.push(`${base}/category: unknown category "${m.category}"; use one of: ${[...categories].join(", ")}`);
    }
    if (m.gl_account !== undefined) {
      if (!chart) res.errors.push(`${base}/gl_account: the ${pack.code} pack has no chart of accounts; remove gl_account`);
      else if (!chart.accounts.some((a) => a.number === m.gl_account)) {
        if (m.allow_custom_gl === true) res.warnings.push(`${base}/gl_account: GL_CUSTOM: account ${m.gl_account} is outside the ${pack.code} chart (explicitly allowed); the accountant should confirm it`);
        else res.errors.push(`${base}/gl_account: account ${m.gl_account} is not in the ${pack.code} chart; use a chart account or set allow_custom_gl: true`);
      }
    }
    if (m.vat_rate_pct !== undefined && typeof m.vat_rate_pct === "number") {
      // The merchant's country, else its VAT prefix, else the workspace country (most known merchants are domestic).
      const country = m.country ?? (m.vat_number ? compactId(m.vat_number).slice(0, 2) : fiscalCountry);
      const domestic = regionOf(country, fiscalCountry, pack.euVat.memberStates) === "domestic";
      const f = vatRateFinding(`${base}/vat_rate_pct`, m.vat_rate_pct, domestic, { pack, fiscal });
      if (f) push(f);
    }
    const ids = { country: m.country ?? null, region: null, siren: m.siren ?? null, siret: null, vat_number: m.vat_number ?? null };
    for (const f of merchantIdFindings(ids, { pack, fiscal }, base)) push(f);
  });
  return res;
}
