import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { parseDocument, stringify } from "yaml";
import { parseYaml } from "../yaml.js";
import { findSecrets } from "./secrets.js";
import { loadSchemaFile, validateData, type ConfigData, type ValidationIssue } from "./schema.js";

/**
 * Settled decisions and open questions live in their own YAML files, linked from `records` in accountant.yaml,
 * so that accountant.yaml stays a stable, rarely edited profile. A missing file is an empty list.
 */
export type RecordKind = "decisions" | "open_questions";

export interface RecordSpec {
  /** Key in accountant.yaml `records` AND top-level list key inside the records file. */
  kind: RecordKind;
  defaultFile: string;
  schemaFile: string;
  /** One-line description written at the top of a newly created file. */
  header: string;
}

export const RECORD_SPECS: Record<RecordKind, RecordSpec> = {
  decisions: {
    kind: "decisions",
    defaultFile: "decisions.yaml",
    schemaFile: "accountant-decisions.schema.yaml",
    header: "Settled accounting/tax positions (authoritative). Managed with `accountant config add|set|unset decisions` (comments are preserved).",
  },
  open_questions: {
    kind: "open_questions",
    defaultFile: "open-questions.yaml",
    schemaFile: "accountant-open-questions.schema.yaml",
    header: "Questions still to settle. Managed with `accountant config add|set|unset open_questions` (comments are preserved).",
  },
};

export const RECORD_KINDS = Object.keys(RECORD_SPECS) as RecordKind[];

/** `decisions[0].status` -> "decisions"; anything else (accountant.yaml keys) -> null. */
export function recordKindOf(path: string): RecordKind | null {
  const first = path.replace(/\[(\d+)\]/g, ".$1").split(".").find((s) => s !== "");
  return first !== undefined && (RECORD_KINDS as string[]).includes(first) ? (first as RecordKind) : null;
}

/** Configured path (workspace-relative) of a records file, or its default. */
export function configuredRecordsPath(config: ConfigData | null | undefined, kind: RecordKind): string {
  const v = config?.records?.[kind];
  return typeof v === "string" && v !== "" ? v : RECORD_SPECS[kind].defaultFile;
}

/** Why a records path is not acceptable (null = fine). Pure: does not touch the file system except for symlink containment. */
export function recordsPathError(workspace: string, rel: string): string | null {
  if (rel.trim() === "") return "path is empty";
  if (isAbsolute(rel) || win32.isAbsolute(rel) || rel.startsWith("~")) return `"${rel}" is absolute; it must be relative to the workspace root`;
  const segs = rel.split(/[\\/]+/);
  if (segs.includes("..")) return `"${rel}" escapes the workspace ("..")`;
  if (!/\.ya?ml$/i.test(rel)) return `"${rel}" must be a .yaml or .yml file`;
  if (posix.normalize(rel.replace(/\\/g, "/")) === "accountant.yaml") return "it cannot be accountant.yaml itself";
  const abs = resolve(workspace, rel);
  const relToWs = relative(resolve(workspace), abs);
  if (relToWs.startsWith("..") || isAbsolute(relToWs)) return `"${rel}" escapes the workspace`;
  // Symlink containment: the nearest existing ancestor must resolve inside the workspace.
  try {
    let probe = abs;
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    const real = realpathSync(probe);
    const root = realpathSync(workspace);
    if (real !== root && !real.startsWith(root + sep)) return `"${rel}" resolves outside the workspace (symbolic link)`;
  } catch {
    /* workspace not on disk (pure unit use): the lexical checks above stand */
  }
  return null;
}

export interface RecordsLocation {
  kind: RecordKind;
  /** Workspace-relative path as configured (POSIX slashes as written). */
  rel: string;
  abs: string;
  error?: string;
}

export function locateRecords(workspace: string, config: ConfigData | null | undefined, kind: RecordKind): RecordsLocation {
  const rel = configuredRecordsPath(config, kind);
  const error = recordsPathError(workspace, rel) ?? undefined;
  return { kind, rel, abs: resolve(workspace, rel), error: error ? `records.${kind}: ${error}` : undefined };
}

export interface LoadedRecords extends RecordsLocation {
  exists: boolean;
  text: string;
  data: ConfigData;
}

/** Read a records file. Throws on a YAML syntax error; a missing file yields empty text and data. */
export function loadRecords(workspace: string, config: ConfigData | null | undefined, kind: RecordKind): LoadedRecords {
  const loc = locateRecords(workspace, config, kind);
  if (loc.error || !existsSync(loc.abs)) return { ...loc, exists: false, text: "", data: {} };
  const text = readFileSync(loc.abs, "utf8");
  const parsed = parseYaml(text);
  return { ...loc, exists: true, text, data: (parsed ?? {}) as ConfigData };
}

/** The list stored in a records file (empty when the file or key is absent). */
export function recordList(data: ConfigData | null | undefined, kind: RecordKind): any[] {
  const v = data?.[kind];
  return Array.isArray(v) ? v : [];
}

/** Starting text of a records file created by the first `add`. */
export function newRecordsText(kind: RecordKind): string {
  return `# ${RECORD_SPECS[kind].header}\nschema_version: 1\n`;
}

/** Text of a records file holding `items` (used by the PROJECT.md import and the migration). */
export function renderRecordsFile(kind: RecordKind, items: unknown[]): string {
  const doc = parseDocument(stringify({ schema_version: 1, [kind]: items }, { lineWidth: 0 }));
  doc.commentBefore = ` ${RECORD_SPECS[kind].header}`;
  return String(doc);
}

export function validateRecords(kind: RecordKind, data: unknown, schemasDir?: string): ValidationIssue[] {
  return validateData(data, loadSchemaFile(RECORD_SPECS[kind].schemaFile, schemasDir));
}

const existsRel = (workspace: string, rel: string): boolean => existsSync(isAbsolute(rel) ? rel : join(workspace, rel));

/** Checks the JSON Schema cannot express: unique ids, supersedes references, rationale files, secrets. */
export function recordsSemantic(workspace: string, kind: RecordKind, data: ConfigData, file: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const list = recordList(data, kind);
  const ids = new Set<string>();
  for (const [i, it] of list.entries()) {
    if (typeof it?.id !== "string") continue;
    if (ids.has(it.id)) errors.push(`/${kind}/${i}/id: duplicate id "${it.id}"`);
    ids.add(it.id);
  }
  if (kind === "decisions") {
    const status = new Map<string, string>(list.filter((d) => typeof d?.id === "string").map((d) => [d.id, d.status ?? "settled"]));
    for (const [i, d] of list.entries()) {
      if (d?.ref && !existsRel(workspace, d.ref)) warnings.push(`/decisions/${i}/ref: file not found: ${d.ref}`);
      if (typeof d?.supersedes === "string") {
        if (d.supersedes === d.id) errors.push(`/decisions/${i}/supersedes: a decision cannot supersede itself`);
        else if (!ids.has(d.supersedes)) errors.push(`/decisions/${i}/supersedes: unknown decision id "${d.supersedes}"`);
        else if (status.get(d.supersedes) !== "superseded") warnings.push(`/decisions/${i}/supersedes: ${d.supersedes} is replaced by ${d.id} but its status is not "superseded"`);
      }
    }
  }
  for (const s of findSecrets(data)) errors.push(`/${s.path.replace(/\./g, "/")}: ${s.reason}; secrets and bank identifiers never belong in ${file}`);
  return { errors, warnings };
}

export interface RecordsReport {
  kind: RecordKind;
  path: string;
  exists: boolean;
  errors: string[];
  warnings: string[];
}

/** Full validation of one records file (path, YAML, schema, semantics). Messages are prefixed with the file path. */
export function checkRecords(workspace: string, config: ConfigData | null | undefined, kind: RecordKind, schemasDir?: string, includeSchema = true): RecordsReport {
  const loc = locateRecords(workspace, config, kind);
  const rep: RecordsReport = { kind, path: loc.rel, exists: false, errors: [], warnings: [] };
  const tag = (m: string) => `${loc.rel}: ${m}`;
  if (loc.error) {
    rep.errors.push(loc.error);
    return rep;
  }
  let loaded: LoadedRecords;
  try {
    loaded = loadRecords(workspace, config, kind);
  } catch (e) {
    rep.exists = true;
    rep.errors.push(tag(`invalid YAML: ${(e as Error).message}`));
    return rep;
  }
  rep.exists = loaded.exists;
  if (!loaded.exists) return rep;
  if (typeof loaded.data !== "object" || Array.isArray(loaded.data)) {
    rep.errors.push(tag("must be a YAML mapping"));
    return rep;
  }
  if (includeSchema) rep.errors.push(...validateRecords(kind, loaded.data, schemasDir).map((i) => tag(`${i.path}: ${i.message}`)));
  const sem = recordsSemantic(workspace, kind, loaded.data, loc.rel);
  rep.errors.push(...sem.errors.map(tag));
  rep.warnings.push(...sem.warnings.map(tag));
  return rep;
}
