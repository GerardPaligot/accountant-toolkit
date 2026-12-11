import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { CONFIG_FILE, resolveWorkspace, type ResolvedWorkspace } from "../workspace.js";
import { checkConfig, EXIT } from "../config/check.js";
import { addValue, configPathOf, configTarget, getPath, loadConfigFile, makeBrief, recordsTarget, renderBrief, setValue, unsetValue, withDefaults, writeConfigText, writeWorkspaceFile, type LoadedConfig } from "../config/model.js";
import { RECORD_KINDS, RECORD_SPECS, loadRecords, locateRecords, newRecordsText, recordKindOf, recordList, renderRecordsFile, type RecordKind } from "../config/records.js";
import { buildInit, type InitInput } from "../config/init.js";
import { renderMarkdown } from "../config/show.js";

export interface CmdResult {
  exitCode: number;
  out: string[];
  err: string[];
}

const done = (exitCode: number, out: string[] = [], err: string[] = []): CmdResult => ({ exitCode, out, err });

export interface Common {
  workspace?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  schemasDir?: string;
}

const resolveFor = (c: Common) => resolveWorkspace({ flag: c.workspace, cwd: c.cwd, env: c.env, pluginRoot: c.pluginRoot });
const warn = (r: ResolvedWorkspace | null) => (r?.warnings ?? []).map((w) => `warning: ${w}`);

/** Records files (decisions / open questions) as resolved from accountant.yaml (defaults when it is absent or unreadable). */
function recordsInfo(r: ResolvedWorkspace) {
  let config: Record<string, any> | null = null;
  try {
    config = loadConfigFile(r.workspace)?.data ?? null;
  } catch {
    /* unreadable config: defaults */
  }
  return RECORD_KINDS.map((kind) => {
    const loc = locateRecords(r.workspace, config, kind);
    return { kind, path: loc.rel, absolute: loc.abs, exists: !loc.error && existsSync(loc.abs), error: loc.error };
  });
}

export function cmdPath(c: Common & { json?: boolean; all?: boolean }): CmdResult {
  const r = resolveFor(c);
  if (!r) return done(EXIT.notFound, [], ["error: no workspace found (no accountant.yaml in the current directory or its parents; ACCOUNTANT_WORKSPACE unset)."]);
  if (c.json) {
    const records = Object.fromEntries(recordsInfo(r).map((i) => [i.kind, { path: i.path, absolute: i.absolute, exists: i.exists, ...(i.error ? { error: i.error } : {}) }]));
    return done(0, [JSON.stringify({ workspace: r.workspace, config: r.configPath, source: r.source, config_exists: existsSync(r.configPath), records })], warn(r));
  }
  if (c.all) return done(0, [`workspace: ${r.workspace}`, `config: ${r.configPath}`, ...recordsInfo(r).map((i) => `${i.kind}: ${i.error ? `INVALID (${i.error})` : i.absolute}${i.exists ? "" : " (not created yet)"}`)], warn(r));
  return done(0, [r.workspace], warn(r));
}

export function cmdCheck(c: Common & { quiet?: boolean; json?: boolean; strict?: boolean }): CmdResult {
  const r = resolveFor(c);
  const res = checkConfig({ resolved: r, strict: c.strict, schemasDir: c.schemasDir });
  // Resolver warnings are already in res.warnings: JSON carries them inside the payload only, text mode prints them once on stderr.
  if (c.json) return done(res.exitCode, [JSON.stringify(res)], []);
  const err = warn(r);
  if (c.quiet) {
    if (res.exitCode !== 0) err.push(`accountant config check: ${res.errors[0] ?? res.status}${res.errors.length > 1 ? ` (+${res.errors.length - 1} more; run \`accountant config check\`)` : ""}`);
    return done(res.exitCode, [], err);
  }
  const out: string[] = [];
  if (res.exitCode === 0) {
    out.push(`accountant.yaml OK (${res.configPath})`);
    const linked = res.files.filter((f) => f.role !== "config" && f.exists).map((f) => f.path);
    if (linked.length > 0) out.push(`  also checked: ${linked.join(", ")}`);
  }
  else out.push(`accountant.yaml ${res.status === "needs_migrate" ? "needs migration" : res.status === "not_found" ? "not found" : "INVALID"}${res.configPath ? ` (${res.configPath})` : ""}`);
  for (const e of res.errors) out.push(`  error: ${e}`);
  for (const w of res.warnings) out.push(`  warning: ${w}`);
  return done(res.exitCode, out, err);
}

function loadForRead(c: Common): { r: ResolvedWorkspace; loaded: LoadedConfig } | CmdResult {
  const r = resolveFor(c);
  if (!r) return done(EXIT.notFound, [], ["error: no workspace found. Run `accountant config init` or pass --workspace."]);
  let loaded: LoadedConfig | null;
  try {
    loaded = loadConfigFile(r.workspace);
  } catch (e) {
    return done(EXIT.invalid, [], [`error: invalid YAML in accountant.yaml: ${(e as Error).message}`]);
  }
  if (!loaded) return done(EXIT.notFound, [], [`error: ${r.configPath} not found (run \`accountant config init\`${existsSync(resolve(r.workspace, "PROJECT.md")) ? " or `accountant migrate`" : ""}).`]);
  return { r, loaded };
}

export function cmdGet(c: Common & { key?: string; json?: boolean; brief?: boolean }): CmdResult {
  const l = loadForRead(c);
  if ("exitCode" in l) return l;
  const data = withDefaults(l.loaded.data);
  const err = warn(l.r);
  if (c.brief) {
    const b = makeBrief(l.r.workspace, l.loaded.data);
    return done(0, [c.json ? JSON.stringify(b) : renderBrief(b)], err);
  }
  const kind = c.key ? recordKindOf(c.key) : null;
  let source: unknown = data;
  if (kind) {
    // decisions / open_questions are read from their linked file (a missing file is an empty list).
    try {
      const rec = loadRecords(l.r.workspace, l.loaded.data, kind);
      if (rec.error) return done(EXIT.invalid, [], [...err, `error: ${rec.error}`]);
      source = { [kind]: recordList(rec.data, kind) };
    } catch (e) {
      return done(EXIT.invalid, [], [...err, `error: invalid YAML in ${locateRecords(l.r.workspace, l.loaded.data, kind).rel}: ${(e as Error).message}`]);
    }
  }
  const v = c.key ? getPath(source, c.key) : source;
  if (v === undefined) return done(EXIT.invalid, [], [...err, `error: key not found: ${c.key}`]);
  if (c.json) return done(0, [JSON.stringify(v)], err);
  if (v !== null && typeof v === "object") return done(0, [stringify(v, { lineWidth: 0 }).trimEnd()], err);
  return done(0, [String(v)], err);
}

function edit(c: Common, key: string, value: string | null, mode: "set" | "add" | "unset"): CmdResult {
  const l = loadForRead(c);
  if ("exitCode" in l) return l;
  const ws = l.r.workspace;
  const kind = recordKindOf(key);
  let text = l.loaded.text;
  let file = CONFIG_FILE;
  let target = configTarget(ws, c.schemasDir);
  let abs: string | null = null;
  if (kind) {
    // decisions / open_questions: edit the linked records file (created by the first add), never accountant.yaml.
    const loc = locateRecords(ws, l.loaded.data, kind);
    if (loc.error) return done(EXIT.invalid, [], [`error: ${loc.error}`]);
    try {
      const rec = loadRecords(ws, l.loaded.data, kind);
      text = rec.text.trim() === "" ? newRecordsText(kind) : rec.text;
    } catch (e) {
      return done(EXIT.invalid, [], [`error: invalid YAML in ${loc.rel}: ${(e as Error).message}`]);
    }
    file = loc.rel;
    abs = loc.abs;
    target = recordsTarget(ws, kind, loc.rel, c.schemasDir);
  }
  const res = mode === "unset" ? unsetValue(text, key, c.schemasDir, ws, target) : (mode === "set" ? setValue : addValue)(text, key, value ?? "", c.schemasDir, ws, target);
  if (!res.ok) {
    const err = [
      ...res.secrets.map((s) => `error: refused, ${s.path || key}: ${s.reason}. Secrets and bank identifiers never belong in ${file}.`),
      ...res.issues.map((i) => (i.keyword === "semantic" ? `error: ${i.message}` : `error: ${i.path}: ${i.message}`)),
      ...(res.error ? [`error: ${res.error}`] : []),
    ];
    return done(EXIT.invalid, [], err.length ? err : [`error: refused ${mode} ${key}`]);
  }
  if (abs) writeWorkspaceFile(abs, res.text!);
  else writeConfigText(ws, res.text!);
  return done(0, [`${mode === "set" ? "set" : mode === "add" ? "added to" : "removed"} ${key}${kind ? ` (${file})` : ""}`], warn(l.r));
}

export const cmdSet = (c: Common & { key: string; value: string }) => edit(c, c.key, c.value, "set");
export const cmdAdd = (c: Common & { key: string; value: string }) => edit(c, c.key, c.value, "add");
export const cmdUnset = (c: Common & { key: string }) => edit(c, c.key, null, "unset");

/** First ancestor directory (starting at `dir`) holding accountant.yaml. */
function ancestorWithConfig(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG_FILE))) return d;
    if (dirname(d) === d) return null;
  }
}

/** `accountant.yaml.bak`, or a timestamped name when that one is taken. */
function backupPath(path: string): string {
  let bak = `${path}.bak`;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  for (let n = 0; existsSync(bak); n++) bak = `${path}.bak-${stamp}${n ? `-${n}` : ""}`;
  return bak;
}

export interface InitOpts extends Common, InitInput {
  fromProjectMd?: boolean;
  answers?: string;
  force?: boolean;
  today?: string;
}

export function cmdInit(c: InitOpts): CmdResult {
  const env = c.env ?? process.env;
  const implicit = !c.workspace && !env.ACCOUNTANT_WORKSPACE;
  const target = resolve(c.workspace ?? env.ACCOUNTANT_WORKSPACE ?? c.cwd ?? process.cwd());
  const path = configPathOf(target);
  if (existsSync(path) && !c.force) return done(EXIT.invalid, [], [`error: ${path} already exists (use --force to overwrite; the old file is kept as ${CONFIG_FILE}.bak).`]);
  if (implicit && !c.force) {
    const parent = ancestorWithConfig(dirname(target));
    if (parent) return done(EXIT.invalid, [], [`error: ${parent} already holds an ${CONFIG_FILE}; the current directory is inside that workspace.`, `hint: run from ${parent} to use it, or pass --workspace ${target} to create a separate workspace here on purpose.`]);
  }
  const res = buildInit(target, c, { fromProjectMd: c.fromProjectMd, answersFile: c.answers ? resolve(c.answers) : undefined, today: c.today ?? new Date().toISOString().slice(0, 10), schemasDir: c.schemasDir });
  if (!res.ok) return done(EXIT.invalid, [], res.errors.map((e) => `error: ${e}`));
  mkdirSync(dirname(path), { recursive: true });
  const out: string[] = [];
  if (existsSync(path)) {
    const bak = backupPath(path);
    copyFileSync(path, bak);
    out.push(`backed up the previous config to ${bak}`);
  }
  writeConfigText(target, res.text!);
  out.push(`created ${path}`);
  // Only content imported from PROJECT.md creates a records file now; otherwise they appear with the first `add`.
  for (const kind of RECORD_KINDS) {
    const items = res.records?.[kind];
    if (!items?.length) continue;
    const loc = locateRecords(target, res.config, kind);
    if (loc.error || existsSync(loc.abs)) out.push(`note: imported ${kind} not written (${loc.error ?? `${loc.rel} already exists`}); the original text stays in PROJECT.md`);
    else {
      writeWorkspaceFile(loc.abs, renderRecordsFile(kind, items));
      out.push(`created ${loc.abs} (${items.length} imported)`);
    }
  }
  if (res.imported.length) out.push(`imported from PROJECT.md: ${res.imported.join(", ")}`);
  for (const n of res.notes) out.push(`note: ${n}`);
  if (res.missing.length) out.push(`draft: still missing required fields: ${res.missing.join(", ")}`);
  else out.push("config is complete");
  out.push(`note: decisions and open questions live in their own files, created by the first \`accountant config add decisions|open_questions\`: ${RECORD_KINDS.map((k) => `${RECORD_SPECS[k].defaultFile} (${k === "decisions" ? "settled accounting/tax positions" : "questions still to settle"})`).join(", ")}; relocate them with \`records.decisions\` / \`records.open_questions\``);
  return done(0, out);
}

export function cmdShow(c: Common): CmdResult {
  const l = loadForRead(c);
  if ("exitCode" in l) return l;
  const lists: Partial<Record<RecordKind, any[]>> = {};
  const err = warn(l.r);
  for (const kind of RECORD_KINDS) {
    try {
      lists[kind] = recordList(loadRecords(l.r.workspace, l.loaded.data, kind).data, kind);
    } catch (e) {
      err.push(`warning: ${kind} not shown: invalid YAML in ${locateRecords(l.r.workspace, l.loaded.data, kind).rel}: ${(e as Error).message}`);
    }
  }
  return done(0, [renderMarkdown(l.loaded.data, lists).trimEnd()], err);
}
