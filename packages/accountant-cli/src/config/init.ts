import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadYaml } from "../yaml.js";
import { parseProjectMd } from "./from-project-md.js";
import { renderNewConfig } from "./model.js";
import { validateConfig, type ConfigData } from "./schema.js";
import { findSecrets } from "./secrets.js";
import type { RecordKind } from "./records.js";

export interface InitInput {
  country?: string;
  legalName?: string;
  legalForm?: string;
  siren?: string;
  registrationId?: string;
  /** `MM-DD` */
  yearEnd?: string;
  taxRegime?: string;
  vatRegime?: string;
  role?: string;
  expertise?: string;
  displayName?: string;
  outputLanguage?: string;
  conversationLanguage?: string;
}

export interface InitResult {
  ok: boolean;
  text?: string;
  config?: ConfigData;
  /** Imported decisions / open questions (only with --from-project-md), destined to their own files. */
  records?: Partial<Record<RecordKind, any[]>>;
  /** Required fields still absent (the file is a draft). */
  missing: string[];
  errors: string[];
  notes: string[];
  imported: string[];
}

function deepMerge(base: ConfigData, over: ConfigData): ConfigData {
  const out: ConfigData = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

export function flagsToConfig(i: InitInput): ConfigData {
  const c: ConfigData = { schema_version: 1 };
  if (i.country) c.country = i.country.toUpperCase();
  const company: ConfigData = {};
  if (i.legalName) company.legal_name = i.legalName;
  if (i.legalForm) company.legal_form = i.legalForm;
  if (i.siren) company.siren = i.siren;
  if (i.registrationId) company.registration_id = i.registrationId;
  if (Object.keys(company).length) c.company = company;
  const fiscal: ConfigData = {};
  if (i.yearEnd) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(i.yearEnd);
    if (m) fiscal.year_end = { month: Number(m[1]), day: Number(m[2]) };
    else fiscal.year_end = i.yearEnd; // surfaces as a schema error
  }
  if (i.taxRegime) fiscal.tax_regime = i.taxRegime;
  if (i.vatRegime) fiscal.vat_regime = i.vatRegime;
  if (Object.keys(fiscal).length) c.fiscal = fiscal;
  const operator: ConfigData = {};
  if (i.role) operator.role = i.role;
  if (i.expertise) operator.expertise = i.expertise;
  if (i.displayName) operator.display_name = i.displayName;
  if (Object.keys(operator).length) c.operator = operator;
  const prefs: ConfigData = {};
  if (i.outputLanguage) prefs.output_language = i.outputLanguage;
  if (i.conversationLanguage) prefs.conversation_language = i.conversationLanguage;
  if (Object.keys(prefs).length) c.preferences = prefs;
  return c;
}

const REQUIRED_HINT = "fill missing fields with `accountant config set <key> <value>` or the workspace-configure skill";

/**
 * Build accountant.yaml text from (in increasing priority) PROJECT.md import, an answers file, flags.
 * Missing required fields do not block creation (the file is a draft that `config check` reports on);
 * any other schema error or a secret-looking value does.
 */
export function buildInit(workspace: string, input: InitInput, opts: { fromProjectMd?: boolean; answersFile?: string; today: string; schemasDir?: string }): InitResult {
  let cfg: ConfigData = { schema_version: 1 };
  const notes: string[] = [];
  let imported: string[] = [];
  let records: Partial<Record<RecordKind, any[]>> = {};
  if (opts.fromProjectMd) {
    const src = ["PROJECT.md", "PROJET.md"].map((f) => join(workspace, f)).find((p) => existsSync(p));
    if (!src) return { ok: false, missing: [], errors: ["--from-project-md: no PROJECT.md found in the workspace"], notes, imported };
    const r = parseProjectMd(readFileSync(src, "utf8"), opts.today);
    cfg = deepMerge(cfg, r.config);
    records = r.records;
    notes.push(...r.notes);
    imported = r.found;
  }
  if (opts.answersFile) {
    try {
      cfg = deepMerge(cfg, (loadYaml(opts.answersFile) ?? {}) as ConfigData);
    } catch (e) {
      return { ok: false, missing: [], errors: [`--answers: ${(e as Error).message}`], notes, imported };
    }
  }
  cfg = deepMerge(cfg, flagsToConfig(input));
  cfg.schema_version = 1;
  if (!cfg.country) cfg.country = "FR"; // France-first default; override with --country

  const secrets = findSecrets(cfg);
  if (secrets.length > 0) return { ok: false, missing: [], errors: secrets.map((s) => `${s.path}: ${s.reason}`), notes, imported };

  const d = draftConfig(cfg, opts.schemasDir);
  if (d.errors.length > 0) return { ok: false, missing: d.missing, errors: d.errors, notes, imported };
  return { ok: true, text: d.text, config: cfg, records, missing: d.missing, errors: [], notes, imported };
}

/** Render a (possibly incomplete) config as a commented draft; `errors` are non-"required" schema errors. */
export function draftConfig(cfg: ConfigData, schemasDir?: string): { text: string; missing: string[]; errors: string[] } {
  const issues = validateConfig(cfg, schemasDir);
  const missing = issues.filter((i) => i.keyword === "required").map((i) => `${i.path === "/" ? "" : i.path.slice(1).replace(/\//g, ".") + "."}${/"(.+)"/.exec(i.message)![1]}`);
  const errors = issues.filter((i) => i.keyword !== "required").map((i) => `${i.path}: ${i.message}`);
  const header = [
    " accountant.yaml - managed with `accountant config get|set|check` (comments are preserved).",
    " Professional data only. Never put secrets or bank identifiers here.",
    ...(missing.length > 0 ? [` DRAFT: required fields still missing: ${missing.join(", ")}.`, ` ${REQUIRED_HINT}.`] : []),
  ];
  return { text: renderNewConfig(cfg, header), missing, errors };
}
