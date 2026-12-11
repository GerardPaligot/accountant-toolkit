import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument, stringify, isMap, isScalar, isSeq, type Document } from "yaml";
import { parseYaml } from "../yaml.js";
import { CONFIG_FILE } from "../workspace.js";
import { findSecrets, type SecretHit } from "./secrets.js";
import { validateConfig, type ConfigData, type ValidationIssue } from "./schema.js";
import { semanticChecks } from "./check.js";
import { slugify } from "../receipt/merchants.js";
import { RECORD_KINDS, RECORD_SPECS, recordsSemantic, validateRecords, type RecordKind } from "./records.js";

// ─── Defaults and resolved view ────────────────────────────────────────────

/** Currency implied by the country when obvious; unknown countries get none (better unset than wrong). */
const CURRENCY_BY_COUNTRY: Record<string, string> = {
  US: "USD", GB: "GBP", CH: "CHF", CA: "CAD", AU: "AUD", JP: "JPY", SE: "SEK", DK: "DKK", NO: "NOK", PL: "PLN", CZ: "CZK",
  ...Object.fromEntries(["FR", "DE", "ES", "IT", "NL", "BE", "LU", "PT", "IE", "AT", "FI", "GR", "SK", "SI", "EE", "LV", "LT", "MT", "CY", "HR"].map((c) => [c, "EUR"])),
};

export function defaultCurrency(country: unknown): string | undefined {
  return typeof country === "string" ? CURRENCY_BY_COUNTRY[country] : undefined;
}

const DEPTH_BY_EXPERTISE: Record<string, string> = { novice: "teach", informed: "standard", expert: "terse" };

/** The config with defaults applied (what `config get` and skills see). Input is not mutated. */
export function withDefaults(data: ConfigData): ConfigData {
  const c: ConfigData = structuredClone(data);
  c.fiscal = { ...(c.fiscal ?? {}) };
  const cur = defaultCurrency(c.country);
  if (c.fiscal.currency === undefined && cur) c.fiscal.currency = cur;
  const p = (c.preferences ??= {});
  p.output_language ??= "en";
  p.conversation_language ??= "match_user";
  p.confirmation ??= "external_writes";
  p.explanation_depth ??= DEPTH_BY_EXPERTISE[c.operator?.expertise ?? "informed"] ?? "standard";
  c.providers ??= {};
  // Where the records files live (defaults shown so skills never guess a path).
  const rec: ConfigData = { ...(c.records ?? {}) };
  for (const k of RECORD_KINDS) rec[k] ??= RECORD_SPECS[k].defaultFile;
  c.records = rec;
  return c;
}

// ─── Brief (skill preamble) ────────────────────────────────────────────────

export interface Brief {
  workspace: string;
  company: { legal_name?: string; legal_form?: string; siren?: string; registration_id?: string; country?: string };
  operator: { role?: string; expertise?: string; display_name?: string };
  preferences: { output_language: string; conversation_language: string; confirmation: string; explanation_depth: string };
  providers: { tiime: { enabled: boolean }; revolut: { enabled: boolean } };
}

export function makeBrief(workspace: string, data: ConfigData): Brief {
  const c = withDefaults(data);
  const brief: Brief = {
    workspace,
    company: { legal_name: c.company?.legal_name, legal_form: c.company?.legal_form, siren: c.company?.siren, registration_id: c.company?.registration_id, country: c.country },
    operator: { role: c.operator?.role, expertise: c.operator?.expertise },
    preferences: {
      output_language: c.preferences.output_language,
      conversation_language: c.preferences.conversation_language,
      confirmation: c.preferences.confirmation,
      explanation_depth: c.preferences.explanation_depth,
    },
    providers: {
      tiime: { enabled: c.providers.tiime?.enabled === true },
      revolut: { enabled: c.providers.revolut?.enabled === true },
    },
  };
  if (c.operator?.display_name) brief.operator.display_name = c.operator.display_name;
  return brief;
}

/** Compact, stable, line-oriented rendering embedded in skill preambles. */
export function renderBrief(b: Brief): string {
  // SIREN is a French identifier: shown for FR only; other countries show registration_id when present.
  const id = b.company.country === "FR" ? `SIREN ${b.company.siren ?? "?"}` : b.company.registration_id ? `registration ${b.company.registration_id}` : "";
  const inner = [b.company.legal_form, id].filter(Boolean).join(", ");
  const company = [b.company.legal_name ?? "?", inner ? `(${inner})` : ""].filter(Boolean).join(" ");
  const op = `role=${b.operator.role ?? "?"} expertise=${b.operator.expertise ?? "?"}` + (b.operator.display_name ? ` name="${b.operator.display_name}"` : "");
  const pr = b.preferences;
  return [
    `workspace: ${b.workspace}`,
    `company: ${company}`,
    `operator: ${op}`,
    `preferences: output_language=${pr.output_language} conversation_language=${pr.conversation_language} confirmation=${pr.confirmation} explanation_depth=${pr.explanation_depth}`,
    `providers: tiime=${b.providers.tiime.enabled ? "enabled" : "disabled"} revolut=${b.providers.revolut.enabled ? "enabled" : "disabled"}`,
  ].join("\n");
}

// ─── Dotted paths ──────────────────────────────────────────────────────────

/** `decisions[0].topic` / `decisions.0.topic` -> ["decisions", 0, "topic"]. */
export function parsePath(path: string): Array<string | number> {
  return path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter((s) => s !== "")
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

export function getPath(data: unknown, path: string): unknown {
  let cur: any = data;
  for (const seg of parsePath(path)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[seg as any];
  }
  return cur;
}

// ─── Load / write ──────────────────────────────────────────────────────────

export interface LoadedConfig {
  path: string;
  text: string;
  data: ConfigData;
}

export function configPathOf(workspace: string): string {
  return join(workspace, CONFIG_FILE);
}

/** Read and parse accountant.yaml. Throws on a YAML syntax error; returns null when the file is absent. */
export function loadConfigFile(workspace: string): LoadedConfig | null {
  const path = configPathOf(workspace);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const parsed = parseYaml(text);
  return { path, text, data: (parsed ?? {}) as ConfigData };
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

// ─── Value parsing and edits ───────────────────────────────────────────────

/** Candidate typed values for a CLI string: YAML/JSON-parsed first, raw string second (so `123456782` can stay a string). */
export function valueCandidates(raw: string): unknown[] {
  const out: unknown[] = [];
  try {
    out.push(parseYaml(raw));
  } catch {
    /* not YAML: raw string only */
  }
  if (!out.some((v) => v === raw)) out.push(raw);
  return out;
}

export interface EditResult {
  ok: boolean;
  text?: string;
  value?: unknown;
  issues: ValidationIssue[];
  secrets: SecretHit[];
  error?: string;
}

type Apply = (doc: Document, segs: Array<string | number>, value: unknown) => void;

const issueKey = (x: ValidationIssue) => `${x.path}|${x.message}`;

/** The file an edit applies to: accountant.yaml or one of the linked records files. */
export interface EditTarget {
  /** Display name used in messages (workspace-relative path). */
  file: string;
  /** Schema issues plus semantic errors as one list. */
  validate(data: unknown): ValidationIssue[];
  /** Post-process the new text once the edit is accepted. */
  finalize(text: string, parse: (t: string) => unknown): string;
}

/** accountant.yaml: schema + semantic checks (SIREN Luhn, ...); the stale DRAFT header is dropped once complete. */
export function configTarget(workspace: string, schemasDir?: string): EditTarget {
  const validate = (data: unknown): ValidationIssue[] => {
    const issues = validateConfig(data, schemasDir);
    if (data !== null && typeof data === "object" && !Array.isArray(data)) {
      for (const message of semanticChecks(workspace, data as ConfigData).errors) issues.push({ path: "", keyword: "semantic", message });
      // Plain-string merchants still load (pre-2026 workspaces) but are never written: an edit adding one is refused.
      const km = (data as ConfigData).known_merchants;
      if (Array.isArray(km)) {
        // Keyed by name, not index, so removing or editing existing legacy entries stays possible.
        km.forEach((m) => {
          if (typeof m === "string") issues.push({ path: "/known_merchants", keyword: "deprecated", message: `plain-string merchant "${m}": write an object instead, e.g. {id: ${slugify(m)}, name: ${JSON.stringify(m)}} (run \`accountant migrate\` to convert existing ones)` });
        });
      }
    }
    return issues;
  };
  return { file: CONFIG_FILE, validate, finalize: (text, parse) => (validate(parse(text)).length === 0 ? stripDraftHeader(text) : text) };
}

/** A linked records file (decisions / open questions): its own schema and semantic checks (unique ids, supersedes). */
export function recordsTarget(workspace: string, kind: RecordKind, file: string, schemasDir?: string): EditTarget {
  return {
    file,
    validate: (data) => {
      const issues = validateRecords(kind, data, schemasDir);
      if (data !== null && typeof data === "object" && !Array.isArray(data)) {
        for (const message of recordsSemantic(workspace, kind, data as ConfigData, file).errors) issues.push({ path: "", keyword: "semantic", message });
      }
      return issues;
    },
    finalize: (text) => text,
  };
}

/** Issues an edit introduced. A draft may stay incomplete elsewhere (missing required fields outside the edited subtree). */
function introduced(issues: ValidationIssue[], before: Set<string>, segs: Array<string | number>, strictRequired: boolean): ValidationIssue[] {
  const prefix = "/" + segs.join("/");
  return issues.filter((x) => !before.has(issueKey(x)) && (strictRequired || x.keyword !== "required" || x.path.startsWith(prefix)));
}

const DRAFT_LINES = [/^#\s*DRAFT: required fields still missing/, /^#\s*fill missing fields with `accountant config set/];

/** Remove the "DRAFT: required fields still missing" header lines (only in the leading comment block). */
export function stripDraftHeader(text: string): string {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && /^\s*#/.test(lines[i]!)) i++;
  const head = lines.slice(0, i).filter((l) => !DRAFT_LINES.some((re) => re.test(l)));
  return [...head, ...lines.slice(i)].join("\n");
}

/** Pick the candidate's issue list most likely to help: digit-only input -> the string candidate; else the shortest list. */
function mostRelevant(raw: string, attempts: Array<{ value: unknown; issues: ValidationIssue[] }>): ValidationIssue[] {
  if (/^\s*-?\d+(\.\d+)?\s*$/.test(raw)) {
    const asString = attempts.find((a) => typeof a.value === "string");
    if (asString) return asString.issues;
  }
  return attempts.reduce((best, a) => (a.issues.length < best.issues.length ? a : best)).issues;
}

function tryEdit(text: string, path: string, apply: Apply, raw: string, target: EditTarget, mode: "set" | "add" = "add"): EditResult {
  const segs = parsePath(path);
  if (segs.length === 0) return { ok: false, issues: [], secrets: [], error: "empty key" };
  const before = new Set(target.validate(parseYaml(text)).map(issueKey));
  const rawSecrets = findSecrets(raw, path);
  if (rawSecrets.length > 0) return { ok: false, issues: [], secrets: rawSecrets };
  const candidates = valueCandidates(raw);
  if (mode === "set" && candidates[0] === null) return { ok: false, issues: [], secrets: [], error: `refusing to set ${path} to null; use \`accountant config unset ${path}\` to remove it` };
  const attempts: Array<{ value: unknown; issues: ValidationIssue[] }> = [];
  for (const value of candidates) {
    const secrets = findSecrets(value, path);
    if (secrets.length > 0) return { ok: false, issues: [], secrets };
    const doc = parseDocument(text);
    if (!isMap(doc.contents)) return { ok: false, issues: [], secrets: [], error: `${target.file} is not a YAML mapping` };
    try {
      apply(doc, segs, value);
    } catch (e) {
      return { ok: false, issues: [], secrets: [], error: (e as Error).message };
    }
    let newText: string;
    try {
      newText = String(doc);
    } catch (e) {
      return { ok: false, issues: [], secrets: [], error: `cannot write that value at ${path}: ${(e as Error).message}` };
    }
    const relevant = introduced(target.validate(parseYaml(newText)), before, segs, false);
    if (relevant.length === 0) return { ok: true, text: target.finalize(newText, parseYaml), value, issues: [], secrets: [] };
    attempts.push({ value, issues: relevant });
  }
  return { ok: false, issues: mostRelevant(raw, attempts), secrets: [] };
}

/** Set a dotted path (creates intermediate maps), preserving comments. Refuses secret-looking and schema-invalid values. */
export function setValue(text: string, path: string, raw: string, schemasDir?: string, workspace = "", target: EditTarget = configTarget(workspace, schemasDir)): EditResult {
  return tryEdit(text, path, (doc, segs, value) => {
      const node = doc.getIn(segs, true);
      // Mutate an existing scalar in place so its inline comment survives.
      if (isScalar(node) && (value === null || typeof value !== "object")) node.value = value;
      else doc.setIn(segs, doc.createNode(value));
    },
    raw,
    target,
    "set",
  );
}

/** Append to an array at a dotted path (creates it if absent). */
export function addValue(text: string, path: string, raw: string, schemasDir?: string, workspace = "", target: EditTarget = configTarget(workspace, schemasDir)): EditResult {
  return tryEdit(
    text,
    path,
    (doc, segs, value) => {
      const cur = doc.getIn(segs);
      if (cur === undefined || cur === null) doc.setIn(segs, doc.createNode([value]));
      else if (isSeq(cur)) cur.items.push(doc.createNode(value));
      else throw new Error(`${path} is not an array`);
    },
    raw,
    target,
  );
}

/** Remove a key or an array item, preserving comments. Refuses when the result would be invalid (e.g. a required field removed). */
export function unsetValue(text: string, path: string, schemasDir?: string, workspace = "", target: EditTarget = configTarget(workspace, schemasDir)): EditResult {
  const segs = parsePath(path);
  if (segs.length === 0) return { ok: false, issues: [], secrets: [], error: "empty key" };
  const doc = parseDocument(text);
  if (!isMap(doc.contents)) return { ok: false, issues: [], secrets: [], error: `${target.file} is not a YAML mapping` };
  if (!doc.hasIn(segs)) return { ok: false, issues: [], secrets: [], error: `key not found: ${path}` };
  const before = new Set(target.validate(parseYaml(text)).map(issueKey));
  doc.deleteIn(segs);
  const newText = String(doc);
  const issues = introduced(target.validate(parseYaml(newText)), before, segs, true);
  if (issues.length > 0) return { ok: false, issues, secrets: [] };
  return { ok: true, text: target.finalize(newText, parseYaml), issues: [], secrets: [] };
}

export function writeConfigText(workspace: string, text: string): void {
  atomicWrite(configPathOf(workspace), text);
}

/** Atomic write of any file under the workspace, creating its directory (used for the linked records files). */
export function writeWorkspaceFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWrite(path, text);
}

/** Serialize a fresh config object with a header comment. */
const KEY_ORDER = ["schema_version", "country", "company", "fiscal", "operator", "preferences", "accounting_firm", "providers", "premises", "known_merchants", "records"];

export function renderNewConfig(data: ConfigData, header: string[]): string {
  const ordered: ConfigData = {};
  for (const k of [...KEY_ORDER, ...Object.keys(data).filter((k) => !KEY_ORDER.includes(k))]) if (k in data) ordered[k] = data[k];
  const doc = parseDocument(stringify(ordered, { lineWidth: 0 }));
  doc.commentBefore = header.join("\n");
  return String(doc);
}
