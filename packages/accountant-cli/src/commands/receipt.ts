import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { resolveWorkspace } from "../workspace.js";
import { EXIT } from "../config/check.js";
import { hasLegacyProjectDoc } from "../config/legacy.js";
import { loadConfigFile, withDefaults } from "../config/model.js";
import { loadYaml } from "../yaml.js";
import { availablePacks, loadPack, PackError, type LoadedPack } from "../receipt/pack.js";
import { checkExtraction, checkJudgment, checkRecord, RULE_GROUPS, type Finding, type Fiscal, type RuleGroup } from "../receipt/rules.js";
import { receiptSchema, receiptSchemasById, RECEIPT_SCHEMA_FILES, SCHEMA_KINDS, validateReceipt, type SchemaKind } from "../receipt/schema.js";
import { packToMarkdown, schemaToMarkdown } from "../receipt/schema-md.js";
import type { Extraction, Judgment, ReceiptV2 } from "../receipt/types.generated.js";
import type { CmdResult } from "./config.js";
import { statusFindings, storeFindings } from "../receipt/integrity.js";
import { evaluate, type Evaluation } from "../receipt/status.js";
// Cycle by design: receipt-store builds on loadEnv/done from this module; only functions cross it.
import { isSession, openSession, statusCtx, type Session } from "./receipt-store.js";

export const done = (exitCode: number, out: string[] = [], err: string[] = []): CmdResult => ({ exitCode, out, err });

export interface Common {
  workspace?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

type DocKind = "record" | "extraction" | "judgment";

export interface FileResult {
  path: string;
  kind: DocKind | null;
  status: "ok" | "invalid" | "needs_migrate" | "unreadable";
  errors: number;
  warnings: number;
  findings: Finding[];
}

/** Context every receipt command needs: workspace, fiscal facts and the selected pack. */
export interface ReceiptEnv {
  workspace: string;
  fiscal: Fiscal;
  pack: LoadedPack;
  /** accountant.yaml with defaults applied. */
  config: Record<string, any>;
}

export function loadEnv(c: Common): ReceiptEnv | CmdResult {
  const r = resolveWorkspace({ flag: c.workspace, cwd: c.cwd, env: c.env });
  if (!r) return done(EXIT.notFound, [], ["error: no workspace found (no accountant.yaml in the current directory or its parents). Run `accountant config init` or pass --workspace."]);
  let loaded;
  try {
    loaded = loadConfigFile(r.workspace);
  } catch (e) {
    return done(EXIT.notFound, [], [`error: accountant.yaml is not valid YAML: ${(e as Error).message}`]);
  }
  if (!loaded) {
    if (hasLegacyProjectDoc(r.workspace)) return done(EXIT.needsMigrate, [], [`error: accountant.yaml not found but a legacy PROJECT.md exists in ${r.workspace}: run \`accountant migrate\`.`]);
    return done(EXIT.notFound, [], [`error: accountant.yaml not found in ${r.workspace}. Run \`accountant config init\`.`]);
  }
  const cfg = withDefaults(loaded.data);
  const country = typeof cfg.country === "string" ? cfg.country.toUpperCase() : null;
  if (!country) return done(EXIT.notFound, [], ["error: accountant.yaml has no country; run `accountant config check`."]);
  const ye = cfg.fiscal?.year_end;
  const fiscal: Fiscal = {
    country,
    currency: typeof cfg.fiscal?.currency === "string" ? cfg.fiscal.currency : null,
    yearEnd: ye && Number.isInteger(ye.month) && Number.isInteger(ye.day) ? { month: ye.month, day: ye.day } : null,
  };
  try {
    return { workspace: r.workspace, fiscal, pack: loadPack(country), config: cfg };
  } catch (e) {
    if (e instanceof PackError) return done(EXIT.notFound, [], [`error: bundled pack data is invalid (reinstall the CLI): ${e.message}`]);
    throw e;
  }
}

export const isEnv = (x: ReceiptEnv | CmdResult): x is ReceiptEnv => "pack" in x;

const MONTH_DIR = /^\d{4}-(0[1-9]|1[0-2])$/;
const RECORD_FILE = /^[^_.].*\.ya?ml$/;

/** Every record file under receipts/YYYY-MM/ (names starting with "_" or "." skipped). */
function allRecordFiles(ws: string): string[] {
  const root = join(ws, "receipts");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && MONTH_DIR.test(d.name))
    .flatMap((d) => readdirSync(join(root, d.name)).filter((f) => RECORD_FILE.test(f)).map((f) => join(root, d.name, f)))
    .sort();
}

export function detectKind(data: unknown): DocKind | "v1" | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if ("schema_version" in d) return "record";
  if ("extraction_version" in d) return "extraction";
  if ("judgment_version" in d) return "judgment";
  if ("file" in d || "merchant" in d || "amounts" in d || "total_ttc" in d) return "v1";
  return null;
}

export const todayUtc = (): string => new Date().toISOString().slice(0, 10);

/** Validate one parsed document: schema first, then the rules (only on schema-valid data). */
export function checkDocument(data: unknown, env: Pick<ReceiptEnv, "fiscal" | "pack">, opts: { today: string; only?: ReadonlySet<RuleGroup> }): Omit<FileResult, "path"> {
  const kind = detectKind(data);
  const result = (k: DocKind | null, status: FileResult["status"], findings: Finding[]) => ({
    kind: k,
    status,
    errors: findings.filter((f) => f.level === "error").length,
    warnings: findings.filter((f) => f.level === "warning").length,
    findings,
  });
  if (kind === "v1") return result(null, "needs_migrate", [{ rule: "schema", level: "error", code: null, path: "", message: "receipt v1 record (no schema_version): run `accountant migrate`" }]);
  if (kind === null) return result(null, "invalid", [{ rule: "schema", level: "error", code: null, path: "", message: "not a receipt record, extraction or judgment (no schema_version / extraction_version / judgment_version)" }]);
  const issues = validateReceipt(kind, data);
  if (issues.length > 0) return result(kind, "invalid", issues.map((i) => ({ rule: "schema" as const, level: "error" as const, code: null, path: i.path, message: i.message })));
  const ctx = { pack: env.pack, fiscal: env.fiscal, today: opts.today, only: opts.only };
  const findings = kind === "record" ? checkRecord(data as ReceiptV2, ctx) : kind === "extraction" ? checkExtraction(data as Extraction, ctx) : checkJudgment(data as Judgment, ctx);
  return result(kind, findings.some((f) => f.level === "error") ? "invalid" : "ok", findings);
}

export interface ReceiptCheckOptions extends Common {
  /** Record paths or ids (rcp_...). */
  targets?: string[];
  all?: boolean;
  /** A standalone extraction / judgment / record file, anywhere on disk. */
  file?: string;
  only?: string;
  json?: boolean;
  strict?: boolean;
  /** Override for tests (YYYY-MM-DD). */
  today?: string;
}

function parseOnly(only: string | undefined): ReadonlySet<RuleGroup> | CmdResult | undefined {
  if (only === undefined) return undefined;
  const groups = only.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = groups.filter((g) => !(RULE_GROUPS as readonly string[]).includes(g));
  if (bad.length > 0 || groups.length === 0) return done(EXIT.notFound, [], [`error: --only takes a comma list of ${RULE_GROUPS.join(", ")}${bad.length ? ` (unknown: ${bad.join(", ")})` : ""}`]);
  return new Set(groups as RuleGroup[]);
}

export function cmdReceiptCheck(o: ReceiptCheckOptions): CmdResult {
  const only = parseOnly(o.only);
  if (only && "exitCode" in only) return only;
  const targets = o.targets ?? [];
  const modes = [targets.length > 0, !!o.all, !!o.file].filter(Boolean).length;
  if (modes !== 1) return done(EXIT.notFound, [], ["error: give record paths or ids, --all, or --file <path> (exactly one)."]);
  const env = loadEnv(o);
  if (!isEnv(env)) return env;
  const cwd = o.cwd ?? process.cwd();

  const usage: string[] = [];
  let files: string[];
  if (o.all) files = allRecordFiles(env.workspace);
  else if (o.file) files = [resolve(cwd, o.file)];
  else {
    let index: Map<string, string> | null = null;
    files = targets.flatMap((t) => {
      if (/^rcp_[0-9a-f]+(-d\d+)?$/.test(t) && !existsSync(resolve(cwd, t))) {
        index ??= new Map(allRecordFiles(env.workspace).map((f) => [basename(f).replace(/\.ya?ml$/, ""), f]));
        const hit = index.get(t) ?? [...index.values()].find((f) => (loadYamlSafe(f) as any)?.id === t);
        if (!hit) usage.push(`error: no record with id ${t} under ${join(env.workspace, "receipts")}`);
        return hit ? [hit] : [];
      }
      return [resolve(cwd, t)];
    });
  }

  // receipt_integrity: every record gets the status findings (against today's workspace, when the session
  // opens); records of the store (receipts/YYYY-MM/) are also checked against the store. Both contexts
  // are built once, on the first record that needs them.
  const storeRoot = join(env.workspace, "receipts");
  let session: Session | null | undefined;
  const live = (): ((r: ReceiptV2) => Evaluation) | null => {
    if (session === undefined) {
      const s = openSession({ ...o, workspace: env.workspace, ...(o.today ? { today: o.today } : {}) });
      session = isSession(s) ? s : null;
    }
    const s = session;
    return s ? (r) => evaluate(r, statusCtx(s, r)) : null;
  };
  let ids: Map<string, string[]> | undefined;
  const storeIds = (): Map<string, string[]> => {
    if (ids) return ids;
    ids = new Map();
    for (const f of allRecordFiles(env.workspace)) {
      const id = (loadYamlSafe(f) as { id?: unknown } | null)?.id;
      if (typeof id === "string") ids.set(id, [...(ids.get(id) ?? []), resolve(f)]);
    }
    return ids;
  };
  const inStore = (f: string) => {
    const d = dirname(resolve(f));
    return dirname(d) === storeRoot && MONTH_DIR.test(basename(d)) && RECORD_FILE.test(basename(f)) && !relative(storeRoot, d).includes(`..${sep}`);
  };

  const results: FileResult[] = [];
  for (const f of files) {
    const path = relative(env.workspace, f).startsWith("..") ? f : relative(env.workspace, f);
    if (!existsSync(f) || !statSync(f).isFile()) {
      usage.push(`error: ${f}: no such file`);
      continue;
    }
    let data: unknown;
    try {
      data = loadYaml(f);
    } catch (e) {
      results.push({ path, kind: null, status: "unreadable", errors: 1, warnings: 0, findings: [{ rule: "schema", level: "error", code: null, path: "", message: `cannot parse: ${(e as Error).message.split("\n")[0]}` }] });
      continue;
    }
    const r = checkDocument(data, env, { today: o.today ?? todayUtc(), only: only as ReadonlySet<RuleGroup> | undefined });
    if (r.kind === "record" && r.status !== "needs_migrate" && !r.findings.some((x) => x.rule === "schema")) {
      const rec = data as ReceiptV2;
      const fn = live();
      const extra = [...statusFindings(rec, r.findings, fn), ...(inStore(f) ? storeFindings(rec, resolve(f), { ids: storeIds() }) : [])];
      r.findings.push(...extra);
      r.errors += extra.filter((x) => x.level === "error").length;
      r.warnings += extra.filter((x) => x.level === "warning").length;
      if (r.errors > 0) r.status = "invalid";
    }
    // --strict: a file with warnings fails like one with errors.
    results.push({ path, ...r, status: o.strict && r.status === "ok" && r.warnings > 0 ? "invalid" : r.status });
  }

  const errors = results.reduce((a, r) => a + r.errors, 0);
  const warnings = results.reduce((a, r) => a + r.warnings, 0);
  // Every file found is checked and reported; the exit code is the most severe outcome, by precedence
  // 2 (a target not found, or a file that cannot be read) > 3 (v1 record, run migrate) > 1 (invalid) > 0.
  const exitCode =
    usage.length > 0 || results.some((r) => r.status === "unreadable") ? EXIT.notFound
    : results.some((r) => r.status === "needs_migrate") ? EXIT.needsMigrate
    : results.some((r) => r.status === "invalid") ? EXIT.invalid
    : EXIT.ok;
  const status = exitCode === 0 ? "ok" : exitCode === EXIT.needsMigrate ? "needs_migrate" : exitCode === EXIT.invalid ? "invalid" : "error";
  const p = env.pack;
  if (o.json) {
    const payload = {
      status,
      exitCode,
      workspace: env.workspace,
      pack: { code: p.code, version: p.pack.pack_version, country: p.requestedCountry, fallback: p.fallback },
      fiscal: { country: env.fiscal.country, currency: env.fiscal.currency },
      results,
      summary: { files: results.length, not_found: usage.length, errors, warnings },
      ...(usage.length ? { usage_errors: usage } : {}),
    };
    return done(exitCode, [JSON.stringify(payload)], []);
  }
  const out = [`pack: ${p.code} ${p.pack.pack_version}${p.fallback ? ` (no pack for ${p.requestedCountry})` : ""}`];
  for (const r of results) {
    out.push(`${r.status === "ok" ? "OK  " : r.status === "needs_migrate" ? "V1  " : "FAIL"} ${r.path}${r.kind ? ` (${r.kind})` : ""}${r.errors || r.warnings ? `: ${r.errors} error(s), ${r.warnings} warning(s)` : ""}`);
    for (const f of r.findings) out.push(`  ${f.level}: ${f.rule}${f.code ? ` ${f.code}` : ""} ${f.path || "/"}: ${f.message}`);
  }
  out.push(`${results.length} file(s) checked${usage.length ? `, ${usage.length} target(s) not found` : ""}, ${errors} error(s), ${warnings} warning(s)${o.strict && warnings > 0 ? " (--strict: warnings fail)" : ""}`);
  if (o.all && results.length === 0) out.push(`no records under ${join(env.workspace, "receipts")}/YYYY-MM/`);
  return done(exitCode, out, usage);
}

function loadYamlSafe(f: string): unknown {
  try {
    return loadYaml(f);
  } catch {
    return null;
  }
}

export interface ReceiptSchemaOptions extends Common {
  format?: string;
  kind?: string;
}

/** Print a receipt schema (JSON) or the Markdown reference of all schemas plus the pack catalog. */
export function cmdReceiptSchema(o: ReceiptSchemaOptions): CmdResult {
  const format = o.format ?? "json";
  if (format !== "json" && format !== "md") return done(EXIT.notFound, [], [`error: --format must be json or md, not ${format}`]);
  if (o.kind !== undefined && !(SCHEMA_KINDS as string[]).includes(o.kind)) return done(EXIT.notFound, [], [`error: --kind must be one of ${SCHEMA_KINDS.join(", ")}`]);
  const kinds: SchemaKind[] = o.kind ? [o.kind as SchemaKind] : format === "json" ? ["record"] : ["record", "extraction", "judgment"];
  if (format === "json") return done(0, [JSON.stringify(receiptSchema(kinds[0]), null, 2)]);

  const byId = receiptSchemasById();
  const out = ["# Receipt schema reference", "", "Generated by `accountant receipt schema --format md` from the bundled JSON Schemas and packs.", ""];
  for (const k of kinds) out.push(...schemaToMarkdown(`${receiptSchema(k).title ?? k} (\`${RECEIPT_SCHEMA_FILES[k]}\`)`, receiptSchema(k), byId));

  // Pack section: the workspace's pack when there is one, else every bundled pack.
  const r = resolveWorkspace({ flag: o.workspace, cwd: o.cwd, env: o.env });
  const env = r && existsSync(join(r.workspace, "accountant.yaml")) ? loadEnv(o) : null;
  const packs = env && isEnv(env) ? [env.pack] : availablePacks().map((c) => loadPack(c));
  for (const p of packs) out.push(...packToMarkdown(p));
  return done(0, out);
}
