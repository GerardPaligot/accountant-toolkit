import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadYaml } from "../yaml.js";
import { validateReceipt } from "./schema.js";
import type { AlertDef, ChecksFile, CountryPack, EuVatFormatsFile, TaxonomyFile, Tolerances } from "./types.generated.js";

/** A country pack merged with the shared `_common` data: everything the rules need, already validated. */
export interface LoadedPack {
  /** Pack directory name: "fr", "generic", ... */
  code: string;
  /** Workspace country that selected it. */
  requestedCountry: string;
  /** True when no pack exists for requestedCountry and `generic` was used. */
  fallback: boolean;
  pack: CountryPack;
  tolerances: Tolerances;
  /** Shared structural alerts plus the pack's own, by code. */
  alerts: Map<string, AlertDef>;
  taxonomy: TaxonomyFile["categories"];
  taxonomyVersion: string;
  euVat: { memberStates: Set<string>; formats: Map<string, { country: string; pattern: RegExp }> };
}

export class PackError extends Error {}

export const GENERIC_PACK = "generic";

/** Bundled packs dir: works from src/ (dev, tests) and from dist/ (bundled CLI). */
export function bundledPacksDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of ["..", "../..", "../../.."]) {
    const d = resolve(here, up, "packs");
    if (existsSync(join(d, "_common"))) return d;
  }
  return resolve(here, "..", "packs");
}

/** Country packs shipped with the CLI (directory names, `_common` excluded). */
export function availablePacks(dir = bundledPacksDir()): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_") && existsSync(join(dir, d.name, "pack.yaml")))
    .map((d) => d.name)
    .sort();
}

function read<T>(file: string, ref: string): T {
  const data = loadYaml(file);
  const issues = validateReceipt(ref, data);
  if (issues.length > 0) throw new PackError(`${file}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  return data as T;
}

/** Load the pack for a workspace country (ISO2); unknown countries get `generic`. Throws PackError on invalid bundled data. */
export function loadPack(country: string, dir = bundledPacksDir()): LoadedPack {
  const wanted = country.toLowerCase();
  const code = wanted !== GENERIC_PACK && availablePacks(dir).includes(wanted) ? wanted : GENERIC_PACK;
  const defs = "country-pack.schema.yaml#/$defs";
  return mergePack({
    code,
    requestedCountry: country,
    pack: read<CountryPack>(join(dir, code, "pack.yaml"), "pack"),
    checks: read<ChecksFile>(join(dir, "_common", "checks.yaml"), `${defs}/checks_file`),
    taxonomy: read<TaxonomyFile>(join(dir, "_common", "taxonomy.yaml"), `${defs}/taxonomy_file`),
    euVat: read<EuVatFormatsFile>(join(dir, "_common", "eu-vat-formats.yaml"), `${defs}/eu_vat_formats_file`),
  });
}

/** Merge validated pack files and enforce the cross-file invariants a schema cannot express. */
export function mergePack(p: { code: string; requestedCountry: string; pack: CountryPack; checks: ChecksFile; taxonomy: TaxonomyFile; euVat: EuVatFormatsFile }): LoadedPack {
  const problems: string[] = [];
  const alerts = new Map<string, AlertDef>();
  for (const a of [...p.checks.alerts, ...p.pack.alerts]) {
    if (alerts.has(a.code)) problems.push(`alert ${a.code} defined twice`);
    alerts.set(a.code, a);
  }
  const categories = new Set(p.taxonomy.categories.map((c) => c.id));
  if (categories.size !== p.taxonomy.categories.length) problems.push("taxonomy has duplicate ids");
  const chart = p.pack.chart_of_accounts;
  if (chart) {
    const numbers = new Set(chart.accounts.map((a) => a.number));
    if (numbers.size !== chart.accounts.length) problems.push("chart_of_accounts has duplicate numbers");
    for (const a of chart.accounts) for (const c of a.categories) if (!categories.has(c)) problems.push(`account ${a.number}: unknown category ${c}`);
    for (const a of chart.accounts) if (a.parent !== undefined && (!a.number.startsWith(a.parent) || a.number === a.parent)) problems.push(`account ${a.number}: not a sub-account of its parent ${a.parent}`);
    for (const id of categories) if (!chart.defaults[id]) problems.push(`chart_of_accounts.defaults: no account for category ${id}`);
    for (const [id, n] of Object.entries(chart.defaults)) {
      if (!categories.has(id)) problems.push(`chart_of_accounts.defaults: unknown category ${id}`);
      if (!numbers.has(n)) problems.push(`chart_of_accounts.defaults.${id}: account ${n} is not in the chart`);
    }
  }
  if (!p.pack.tax_advice && (chart || p.pack.asset || p.pack.references.length > 0 || [...p.pack.alerts].some((a) => a.tax_only))) {
    problems.push("a pack without tax_advice cannot carry a chart, an asset threshold, references or tax-only alerts");
  }
  if (p.pack.country !== (p.code === GENERIC_PACK ? "*" : p.code.toUpperCase())) problems.push(`country ${p.pack.country} does not match the pack directory`);
  const [lo, hi] = p.pack.vat.plausible_range_foreign;
  if (lo > hi) problems.push("vat.plausible_range_foreign: low bound above high bound");
  if (problems.length > 0) throw new PackError(`pack ${p.code}: ${problems.join("; ")}`);
  return {
    code: p.code,
    requestedCountry: p.requestedCountry,
    fallback: p.code === GENERIC_PACK && p.requestedCountry.toLowerCase() !== GENERIC_PACK,
    pack: p.pack,
    tolerances: { ...p.checks.tolerances, ...p.pack.tolerances },
    alerts,
    taxonomy: p.taxonomy.categories,
    taxonomyVersion: p.taxonomy.taxonomy_version,
    euVat: {
      memberStates: new Set(p.euVat.member_states),
      formats: new Map(Object.entries(p.euVat.formats).map(([prefix, f]) => [prefix, { country: f.country, pattern: new RegExp(f.pattern) }])),
    },
  };
}
