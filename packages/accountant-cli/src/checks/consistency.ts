import { existsSync } from "node:fs";
import { isAbsolute, resolve, relative, dirname } from "node:path";
import { loadYaml } from "../yaml.js";
import type { MetaEntry } from "../manifest.js";
import { semanticChecks } from "../config/check.js";
import { RECORD_KINDS, checkRecords, type RecordKind } from "../config/records.js";
import type { ConfigData } from "../config/schema.js";
import { cmdReceiptCheck } from "../commands/receipt.js";
import { cmdReceiptIndex } from "../commands/receipt-store.js";
import { scanStore, INDEX_FILE, RECEIPTS_DIR } from "../receipt/store.js";

export interface CheckError {
  file: string;
  message: string;
}

export type CheckArgs = Record<string, unknown>;
/** A check that does not apply (nothing to check yet): reported as `[SKIP]`, never an error. */
export interface CheckSkip {
  skip: string;
}
export type CheckOutcome = CheckError[] | CheckSkip;
export type CheckFn = (
  workspace: string,
  entry: MetaEntry,
  args: CheckArgs,
  filesById: Record<string, string[]>,
) => CheckOutcome;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Walk a dot-path with `*` wildcard (dicts/lists) and collect `field` values from the final lists. */
function walk(node: unknown, parts: string[], field: string, out: string[]): void {
  if (parts.length === 0) {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (isRecord(item) && typeof item[field] === "string") out.push(item[field] as string);
      }
    }
    return;
  }
  const [head, ...tail] = parts;
  if (head === "*") {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, tail, field, out);
    } else if (isRecord(node)) {
      for (const value of Object.values(node)) walk(value, tail, field, out);
    }
  } else if (isRecord(node) && head in node) {
    walk(node[head], tail, field, out);
  }
}

function collectReferencedPaths(data: unknown, dotPath: string, field: string): string[] {
  const out: string[] = [];
  walk(data, dotPath.split("."), field, out);
  return out;
}

/**
 * Resolve a path referenced in an index. May be absolute, relative to the
 * workspace root, or relative to the index's own folder.
 */
function resolveAgainst(workspace: string, indexPath: string, ref: string): string {
  if (isAbsolute(ref)) return resolve(ref);
  const viaWorkspace = resolve(workspace, ref);
  if (existsSync(viaWorkspace)) return viaWorkspace;
  return resolve(dirname(indexPath), ref);
}

function toRel(workspace: string, p: string): string {
  const r = relative(workspace, p);
  return r.startsWith("..") ? p : r;
}

/** Verify every source document is referenced in the index, and vice-versa. */
export const indexAggregatesDocuments: CheckFn = (workspace, entry, args, filesById): CheckOutcome => {
  const documentsId = String(args.documents_id);
  const indexListPath = String(args.index_list_path);
  const documentField = typeof args.document_field === "string" ? args.document_field : "file";

  const indexFiles = filesById[entry.id] ?? [];
  const documentFiles = filesById[documentsId] ?? [];
  const errors: CheckError[] = [];

  if (indexFiles.length === 0) {
    if (documentFiles.length === 0) return { skip: `no ${documentsId} documents and no index yet` };
    return [
      {
        file: entry.id,
        message: `${documentFiles.length} source document(s) (${documentsId}) but no index; run the index builder`,
      },
    ];
  }

  for (const indexPath of indexFiles) {
    let indexData: unknown;
    try {
      indexData = loadYaml(indexPath);
    } catch (e) {
      errors.push({ file: indexPath, message: `invalid YAML: ${(e as Error).message}` });
      continue;
    }

    const referenced = collectReferencedPaths(indexData, indexListPath, documentField);
    const referencedResolved = new Set(referenced.map((ref) => resolveAgainst(workspace, indexPath, ref)));
    const documentsSet = new Set(documentFiles.map((p) => resolve(p)));

    const missing = [...documentsSet].filter((d) => !referencedResolved.has(d)).sort();
    const extra = [...referencedResolved].filter((r) => !documentsSet.has(r)).sort();

    for (const m of missing) {
      errors.push({
        file: toRel(workspace, indexPath),
        message: `document not referenced in the index: ${toRel(workspace, m)}`,
      });
    }
    for (const x of extra) {
      errors.push({
        file: toRel(workspace, indexPath),
        message: `index reference without a source document: ${toRel(workspace, x)}`,
      });
    }
  }

  return errors;
};

/** accountant.yaml: the same semantic checks as `accountant config check` (SIREN Luhn, refs, secrets, ...). */
const configSemantics: CheckFn = (workspace, entry, _args, filesById) => {
  const files = filesById[entry.id] ?? [];
  if (files.length === 0) return { skip: "no accountant.yaml" };
  let data: unknown;
  try {
    data = loadYaml(files[0]!);
  } catch {
    return []; // reported by the schema pass
  }
  if (!isRecord(data)) return [];
  return semanticChecks(workspace, data as ConfigData).errors.map((message) => ({ file: "accountant.yaml", message }));
};

/**
 * decisions.yaml / open-questions.yaml: unique ids, supersedes references, secrets (the same checks as `accountant config check`).
 * The file is the one linked from accountant.yaml (`records.*`), so a custom path is honoured; its schema is validated here
 * only when the path differs from the manifest entry's default (the schema pass already covers the default path).
 */
const recordsSemantics: CheckFn = (workspace, entry, args) => {
  const kind = args.kind as RecordKind;
  if (!RECORD_KINDS.includes(kind)) return [{ file: entry.id, message: `records_semantics: unknown kind ${String(args.kind)}` }];
  let config: ConfigData = {};
  try {
    const p = resolve(workspace, "accountant.yaml");
    const data = existsSync(p) ? loadYaml(p) : null;
    if (isRecord(data)) config = data as ConfigData;
  } catch {
    /* reported by the accountant.yaml schema pass; fall back to the default path */
  }
  const rep = checkRecords(workspace, config, kind, resolve(workspace, "schemas"), isCustomPath(config, kind, entry));
  if (!rep.exists && rep.errors.length === 0) return { skip: `no ${rep.path}` };
  return rep.errors.map((message) => ({ file: rep.path, message }));
};

const isCustomPath = (config: ConfigData, kind: RecordKind, entry: MetaEntry): boolean => (config.records?.[kind] ?? entry.path) !== entry.path;

/** First line of a command's stderr, without the `error: ` prefix (the reason a receipt command refused to run). */
const reason = (err: string[]): string => (err[0] ?? "receipt command failed").replace(/^error: /, "");

/**
 * receipt v2 records: the `receipt_integrity` errors of `accountant receipt check --all`, so `verify` and
 * `receipt check` reach one verdict through one evaluation path (integrity.ts): source bytes match
 * file.sha256, id matches the hash, ids unique, duplicate_of exists, no impossible status. Integrity
 * warnings (stale status, month folder) stay with `receipt check`, as do the other rule groups
 * (arithmetic, VAT, dates, ...: review work of needs_review records, not corruption); schema errors are
 * already reported by the schema pass.
 */
const receiptIntegrity: CheckFn = (workspace, entry, _args, filesById) => {
  if ((filesById[entry.id] ?? []).length === 0) return { skip: "no receipt record" };
  const r = cmdReceiptCheck({ workspace, all: true, json: true });
  if (r.out.length === 0) return [{ file: RECEIPTS_DIR, message: reason(r.err) }];
  const payload = JSON.parse(r.out[0]!) as { results: { path: string; findings: { rule: string; level: string; path: string; message: string }[] }[] };
  return payload.results.flatMap((res) =>
    res.findings.filter((f) => f.rule === "integrity" && f.level === "error").map((f) => ({ file: res.path, message: `${f.path || "/"}: ${f.message}` })),
  );
};

/** receipts/_index.yaml: current with the v2 records (`accountant receipt index --check`). */
const receiptsIndexFresh: CheckFn = (workspace) => {
  if (scanStore(workspace).records.length === 0 && !existsSync(resolve(workspace, RECEIPTS_DIR, INDEX_FILE))) return { skip: "no receipt record" };
  const r = cmdReceiptIndex({ workspace, check: true, json: true });
  if (r.exitCode === 0) return [];
  if (r.out.length === 0) return [{ file: `${RECEIPTS_DIR}/${INDEX_FILE}`, message: reason(r.err) }];
  return [{ file: `${RECEIPTS_DIR}/${INDEX_FILE}`, message: "out of date or missing: run `accountant receipt index`" }];
};

export const CONSISTENCY_CHECKS: Record<string, CheckFn> = {
  receipt_integrity: receiptIntegrity,
  receipts_index_fresh: receiptsIndexFresh,
  index_aggregates_documents: indexAggregatesDocuments,
  config_semantics: configSemantics,
  records_semantics: recordsSemantics,
};
