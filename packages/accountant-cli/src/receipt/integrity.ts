/**
 * `receipt_integrity` (design §5 and §8, phase 4): invariants of a stored v2 record that the schema and
 * the rules cannot see. `receipt check` runs them, and `verify` reads them through `receipt check --all`
 * (one evaluation path, one verdict). Contract violations: they always run, whatever `--only` selects.
 *
 * On every record (`statusFindings`):
 * - errors: the impossible states of `statusContradictions` (status.ts), the one predicate;
 * - warning: a stored status that differs from today's `evaluate()` (a provider enabled since, a known
 *   merchant added, a decision changed). It is stale, not wrong, and any receipt write refreshes it.
 *   Not reported when the status is already contradictory.
 *
 * On records of the store, receipts/YYYY-MM/ (`storeFindings`):
 * - the source file `dirname(record)/file.name` exists, is a regular file, and its bytes hash to
 *   `file.sha256` (not checked when `file.missing`: there are no bytes);
 * - the id is `rcp_` + the first 12 (16 on a prefix collision) hex digits of `file.sha256`, a `-dN`
 *   duplicate suffix aside;
 * - ids are unique across the store, and `duplicate_of` names a record of the store;
 * - warning: the month folder is the month of `document.date`. A warning, not an error: records
 *   converted from v1 stay where v1 filed them (the migration moves nothing), and v1 filed some by
 *   payment or upload month.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256Of } from "./fsx.js";
import { statusContradictions, type Evaluation } from "./status.js";
import type { Finding } from "./rules.js";
import type { ReceiptV2 } from "./types.generated.js";

export interface IntegrityContext {
  /** Record files of the store by id (every receipts/YYYY-MM/*.yaml that parses and carries an id). */
  ids: ReadonlyMap<string, readonly string[]>;
}

const finding = (level: "error" | "warning", path: string, message: string): Finding => ({ rule: "integrity", level, code: null, path, message });

/** Status findings of any record: contradictions are errors, a stale status is a warning. */
/** `live` is `evaluate()` for the current workspace (providers, merchants, decisions of today); null when the session cannot open. */
export function statusFindings(r: ReceiptV2, checkFindings: readonly Finding[], live: ((r: ReceiptV2) => Evaluation) | null): Finding[] {
  const contradictions = statusContradictions(r, checkFindings);
  if (contradictions.length > 0) return contradictions.map((c) => finding("error", c.path, c.message));
  if (!live) return [];
  const now = live(r).record;
  if (now.status === r.status) return [];
  return [finding("warning", "/status", `stored status ${r.status} is stale (today: ${now.status}${now.review_reasons.length ? `: ${now.review_reasons.join(", ")}` : ""}); any receipt write refreshes it`)];
}

/** Findings that need the store around a record: source bytes, id, unique ids, duplicate target, month folder. */
export function storeFindings(r: ReceiptV2, recordFile: string, ctx: IntegrityContext): Finding[] {
  const out: Finding[] = [];
  const bad = (path: string, message: string) => out.push(finding("error", path, message));

  const sha = r.file.sha256;
  if (!r.file.missing) {
    const src = join(dirname(recordFile), r.file.name);
    let st: ReturnType<typeof statSync> | null = null;
    try {
      st = statSync(src);
    } catch {
      /* reported below */
    }
    if (!st) bad("/file/name", `source file ${r.file.name} is missing next to the record: restore it, or mark the record file.missing`);
    else if (!st.isFile()) bad("/file/name", `source ${r.file.name} is not a regular file`);
    else if (sha) {
      const actual = sha256Of(readFileSync(src));
      if (actual !== sha) bad("/file/sha256", `source file ${r.file.name} does not hash to file.sha256 (${actual.slice(0, 12)}…, expected ${sha.slice(0, 12)}…): the source was replaced or edited after filing`);
    }
  }
  if (sha) {
    const hex = r.id.replace(/^rcp_/, "").replace(/-d\d+$/, "");
    if (!(hex.length === 12 || hex.length === 16) || !sha.startsWith(hex)) bad("/id", `id ${r.id} does not match file.sha256 (expected rcp_${sha.slice(0, 12)}): the id or the hash was edited by hand`);
  }
  const others = (ctx.ids.get(r.id) ?? []).filter((f) => f !== recordFile);
  if (others.length > 0) bad("/id", `id ${r.id} is also the id of ${others.map((f) => `${basename(dirname(f))}/${basename(f)}`).join(", ")}: ids are unique across the store`);
  if (r.duplicate_of !== null && !ctx.ids.has(r.duplicate_of)) bad("/duplicate_of", `duplicate_of ${r.duplicate_of} is not a record of the store`);
  const month = basename(dirname(recordFile));
  if (r.document.date && !r.document.date.startsWith(`${month}-`)) {
    out.push(finding("warning", "/document/date", `the record sits in ${month}/ but document.date is ${r.document.date}`));
  }
  return out;
}
