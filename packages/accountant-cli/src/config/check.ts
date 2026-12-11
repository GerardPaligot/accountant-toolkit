import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CONFIG_FILE, resolveWorkspace, type ResolvedWorkspace, type ResolveOptions } from "../workspace.js";
import { loadConfigFile, configPathOf } from "./model.js";
import { findSecrets } from "./secrets.js";
import { CONFIG_SCHEMA_VERSION, validateConfig, type ConfigData } from "./schema.js";
import { hasLegacyProjectDoc } from "./legacy.js";
import { RECORD_KINDS, checkRecords, locateRecords, type RecordKind } from "./records.js";
import { luhn } from "../luhn.js";
import { availablePacks, GENERIC_PACK, loadPack } from "../receipt/pack.js";
import { merchantChecks } from "../receipt/merchants.js";

export const EXIT = { ok: 0, invalid: 1, notFound: 2, needsMigrate: 3, duplicate: 4, idNotFound: 5, storeBlocked: 6 } as const;

export interface CheckResult {
  status: "ok" | "invalid" | "not_found" | "needs_migrate";
  exitCode: 0 | 1 | 2 | 3;
  workspace: string | null;
  configPath: string | null;
  source: ResolvedWorkspace["source"] | null;
  errors: string[];
  warnings: string[];
  /** Every file examined: accountant.yaml and the linked records files (path relative to the workspace). */
  files: Array<{ role: "config" | RecordKind; path: string; exists: boolean; errors: number }>;
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Checks the JSON Schema cannot express. Returns errors and warnings. */
export function semanticChecks(workspace: string, c: ConfigData): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const co = c.company ?? {};
  if (c.country === "FR" && typeof co.siren === "string" && /^\d{9}$/.test(co.siren) && !luhn(co.siren)) {
    errors.push(`/company/siren: "${co.siren}" fails the Luhn checksum`);
  }
  if (typeof co.siret === "string" && typeof co.siren === "string" && !co.siret.startsWith(co.siren)) {
    errors.push(`/company/siret: must start with the SIREN (${co.siren})`);
  }
  if (c.country === "FR" && typeof co.vat_number === "string" && typeof co.siren === "string") {
    if (!/^FR[0-9A-Z]{2}\d{9}$/.test(co.vat_number)) warnings.push(`/company/vat_number: "${co.vat_number}" is not a French VAT number (FRxx + SIREN)`);
    else if (!co.vat_number.endsWith(co.siren)) warnings.push("/company/vat_number: does not end with the SIREN");
  }
  if (typeof c.country === "string" && /^[A-Z]{2}$/.test(c.country) && !availablePacks().includes(c.country.toLowerCase())) {
    warnings.push(`/country: no country pack for ${c.country}; receipt checks use the generic pack (structural checks only, no tax advice). Packs: ${availablePacks().filter((p) => p !== GENERIC_PACK).join(", ")}`);
  }
  const ye = c.fiscal?.year_end;
  if (ye && Number.isInteger(ye.month) && Number.isInteger(ye.day) && ye.month >= 1 && ye.month <= 12 && ye.day > DAYS_IN_MONTH[ye.month - 1]!) {
    errors.push(`/fiscal/year_end: day ${ye.day} does not exist in month ${ye.month}`);
  }
  const fy = c.fiscal?.first_year;
  if (fy && typeof fy.start === "string" && typeof fy.end === "string" && fy.start >= fy.end) {
    errors.push("/fiscal/first_year: start must be before end");
  }
  const seen = new Map<string, RecordKind>();
  for (const kind of RECORD_KINDS) {
    const loc = locateRecords(workspace, c, kind);
    if (loc.error) errors.push(`/records/${kind}: ${loc.error.replace(/^records\.[a-z_]+: /, "")}`);
    else {
      const prev = seen.get(loc.abs);
      if (prev) errors.push(`/records/${kind}: same file as records.${prev}; each records file needs its own path`);
      seen.set(loc.abs, kind);
    }
  }
  const country = typeof c.country === "string" && /^[A-Z]{2}$/.test(c.country) ? c.country : GENERIC_PACK;
  if (Array.isArray(c.known_merchants) && c.known_merchants.length > 0) {
    const m = merchantChecks(c.known_merchants, loadPack(country), country);
    errors.push(...m.errors);
    warnings.push(...m.warnings);
  }
  for (const [provider, p] of Object.entries(c.providers ?? {})) {
    const labels = (p as { labels?: Record<string, string> } | undefined)?.labels;
    if (!labels) continue;
    const ids = new Set(loadPack(country).taxonomy.map((t) => t.id));
    for (const id of Object.keys(labels)) if (!ids.has(id)) errors.push(`/providers/${provider}/labels/${id}: not a taxonomy id`);
  }
  if (c.premises?.document && !existsRel(workspace, c.premises.document)) warnings.push(`/premises/document: file not found: ${c.premises.document}`);
  for (const s of findSecrets(c)) errors.push(`/${s.path.replace(/\./g, "/")}: ${s.reason}; secrets and bank identifiers never belong in accountant.yaml`);
  return { errors, warnings };
}

function existsRel(workspace: string, rel: string): boolean {
  const p = isAbsolute(rel) ? rel : join(workspace, rel);
  return existsSync(p) && statSync(p).size >= 0;
}

export interface CheckOptions extends ResolveOptions {
  strict?: boolean;
  schemasDir?: string;
}

/** Validate a workspace's accountant.yaml. `resolved` may be passed when the caller already resolved. */
export function checkConfig(opts: CheckOptions & { resolved?: ResolvedWorkspace | null } = {}): CheckResult {
  const resolved = opts.resolved === undefined ? resolveWorkspace(opts) : opts.resolved;
  const base = { workspace: resolved?.workspace ?? null, configPath: resolved?.configPath ?? null, source: resolved?.source ?? null, warnings: [] as string[], files: [] as CheckResult["files"] };
  if (!resolved) {
    return { ...base, status: "not_found", exitCode: EXIT.notFound, errors: [`no workspace found: no ${CONFIG_FILE} in the current directory or its parents. Run \`accountant config init\`, or pass --workspace / set ACCOUNTANT_WORKSPACE.`] };
  }
  const ws = resolved.workspace;
  let loaded;
  try {
    loaded = loadConfigFile(ws);
  } catch (e) {
    return { ...base, status: "invalid", exitCode: EXIT.invalid, errors: [`invalid YAML in ${CONFIG_FILE}: ${(e as Error).message}`] };
  }
  if (!loaded) {
    if (hasLegacyProjectDoc(ws)) {
      return { ...base, status: "needs_migrate", exitCode: EXIT.needsMigrate, errors: [`${CONFIG_FILE} not found but a legacy PROJECT.md exists in ${ws}: run \`accountant migrate\` (dry-run first) to create it, or \`accountant config init\`.`] };
    }
    return { ...base, status: "not_found", exitCode: EXIT.notFound, errors: [`${CONFIG_FILE} not found in ${ws}. Run \`accountant config init\`.`] };
  }
  const data = loaded.data;
  if (typeof data !== "object" || Array.isArray(data)) {
    return { ...base, status: "invalid", exitCode: EXIT.invalid, errors: [`${CONFIG_FILE} must be a YAML mapping`] };
  }
  const v = (data as ConfigData).schema_version;
  // No schema_version handlers exist yet (only version 1), so there is nothing to migrate from or to.
  if (typeof v === "number" && v !== CONFIG_SCHEMA_VERSION) {
    return { ...base, status: "invalid", exitCode: EXIT.invalid, errors: [`unsupported schema_version ${v}; this CLI supports ${CONFIG_SCHEMA_VERSION}${v > CONFIG_SCHEMA_VERSION ? " (upgrade @gpaligot/accountant-cli)" : ""}`] };
  }
  const errors = validateConfig(data, opts.schemasDir).map((i) => `${i.path}: ${i.message}`);
  const sem = semanticChecks(ws, data as ConfigData);
  errors.push(...sem.errors);
  const files: CheckResult["files"] = [{ role: "config", path: CONFIG_FILE, exists: true, errors: errors.length }];
  const warnings = [...base.warnings, ...resolved.warnings, ...sem.warnings];
  // Linked records files: a path rejected above is reported there already, so only well-formed paths are read.
  for (const kind of RECORD_KINDS) {
    const rel = locateRecords(ws, data, kind);
    if (rel.error) {
      files.push({ role: kind, path: rel.rel, exists: false, errors: 0 });
      continue;
    }
    const rep = checkRecords(ws, data, kind, opts.schemasDir);
    errors.push(...rep.errors);
    warnings.push(...rep.warnings);
    files.push({ role: kind, path: rep.path, exists: rep.exists, errors: rep.errors.length });
  }
  const failed = errors.length > 0 || (opts.strict && warnings.length > 0);
  if (opts.strict && warnings.length > 0 && errors.length === 0) errors.push(...warnings.map((w) => `--strict: ${w}`));
  return { ...base, files, warnings, status: failed ? "invalid" : "ok", exitCode: failed ? EXIT.invalid : EXIT.ok, errors };
}

export { configPathOf };
