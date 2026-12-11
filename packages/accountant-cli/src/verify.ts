import { existsSync } from "node:fs";
import { join, basename, relative } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { loadYaml } from "./yaml.js";
import { loadManifest, findFiles } from "./manifest.js";
import { CONSISTENCY_CHECKS, type CheckError } from "./checks/consistency.js";
import { detectLegacyLayout, detectLegacyPersonalData } from "./migrate.js";
import { REMOVED_ALERT_CODES, RECEIPT_LOGS } from "./migrate-tables.js";
import { scanStore } from "./receipt/store.js";
import { RECEIPT_SCHEMA_FILES, isReceiptV2Schema } from "./receipt/schema.js";
import { readFileSync } from "node:fs";
import { logOk, logFail, logWarn, logSkip, logInfo, dim } from "./output.js";

export interface VerifyOptions {
  workspace: string;
  manifestPath: string;
  bundledSchemasDir: string;
  typeId?: string;
  strict?: boolean;
}

/**
 * Resolve a manifest schema path: prefer the workspace copy, fall back to the bundled one. A workspace
 * receipt record schema that is not v2 (a customized v1 copy) is skipped with a warning: the store holds
 * v2 records only, which a v1 schema would reject wholesale.
 */
function resolveSchemaPath(opts: VerifyOptions, schemaRel: string, warn: (msg: string) => void): string | null {
  const inWorkspace = join(opts.workspace, schemaRel);
  if (existsSync(inWorkspace)) {
    if (basename(schemaRel) !== RECEIPT_SCHEMA_FILES.record) return inWorkspace;
    let v2 = false;
    try {
      v2 = isReceiptV2Schema(loadYaml(inWorkspace));
    } catch {
      v2 = false;
    }
    if (v2) return inWorkspace;
    warn(`${schemaRel} is a receipt v1 schema (no \`schema_version: const 2\`): ignored, the receipt v2 records are validated with the bundled schema. Port your changes onto the bundled receipt.schema.yaml, or delete the copy.`);
  }
  const bundled = join(opts.bundledSchemasDir, basename(schemaRel));
  if (existsSync(bundled)) return bundled;
  return null;
}

function validateAgainstSchema(filePath: string, schema: object): string[] {
  let data: unknown;
  try {
    data = loadYaml(filePath);
  } catch (e) {
    return [`invalid YAML: ${(e as Error).message}`];
  }
  // Match the original Python (Draft202012Validator without a format checker):
  // collect all errors, do not enforce string formats.
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    return [`invalid schema: ${(e as Error).message}`];
  }
  if (validate(data)) return [];
  return (validate.errors ?? [])
    .map((err) => `${err.instancePath || "/"}: ${err.message}`)
    .sort();
}

const PAD = 28;

/** Exit code when the workspace still holds receipt v1 records (same as the receipt commands). */
export const VERIFY_NEEDS_MIGRATE = 3;

/**
 * Port of the original `verify.py`: schema validation (pass 1) then consistency checks (pass 2).
 * Exit codes: 0 valid; 1 errors (the count is printed in the summary); 3 the workspace needs
 * `accountant migrate` first (receipt v1 records, or an unfinished receipt migration), without validating.
 */
export function verify(opts: VerifyOptions): number {
  let warnings = 0;
  const warn = (msg: string) => {
    warnings++;
    logWarn(msg);
  };
  const legacy = detectLegacyLayout(opts.workspace);
  if (legacy.length > 0) {
    warn(`legacy (French-era) layout detected, e.g. ${legacy[0]} (${legacy.length} item(s)); run \`accountant migrate\` (dry-run first) to upgrade.`);
  }
  const personal = detectLegacyPersonalData(opts.workspace);
  if (personal.length > 0) {
    warn(`data of removed personal features found (${personal.join(", ")}); the toolkit only handles professional accounting. Run \`accountant migrate\` (dry-run first) to move it to _archived/.`);
  }
  const scan = scanStore(opts.workspace);
  const v1 = scan.legacy;
  if (v1.length > 0) {
    logFail(`${v1.length} receipt v1 record(s) found, e.g. ${v1[0]}: the manifest validates receipt v2 only. Run \`accountant migrate\` (dry-run first), then \`accountant migrate --apply\`.`);
    return VERIFY_NEEDS_MIGRATE;
  }
  const logs = RECEIPT_LOGS.map((l) => l.file).filter((f) => existsSync(join(opts.workspace, f)));
  if (logs.length > 0 && scan.invalid.length > 0) {
    // migrate keeps the logs while a record under receipts/ cannot be loaded: the sync states they hold
    // may belong to it, so the migration is not finished.
    logFail(`receipt migration incomplete: sync log(s) ${logs.join(", ")} wait for ${scan.invalid.length} record(s) that cannot be loaded, e.g. ${scan.invalid[0]!.rel} (${scan.invalid[0]!.message}). Fix them (\`accountant receipt check --all\`), then run \`accountant migrate --apply\`.`);
    return VERIFY_NEEDS_MIGRATE;
  }
  if (logs.length > 0) {
    warn(`legacy receipt sync log(s) ${logs.join(", ")}: the sync state now lives in each record (sync.tiime / sync.revolut). Run \`accountant migrate\` to fold them in and archive them.`);
  }
  const manifest = loadManifest(opts.manifestPath);
  const allEntries = manifest.meta_documents ?? [];

  if (opts.typeId && !allEntries.some((e) => e.id === opts.typeId)) {
    logFail(`No entry with id=${opts.typeId}`);
    return 1;
  }

  // Always scan every entry: a consistency check may reference an id other than --type.
  const filesById: Record<string, string[]> = {};
  for (const e of allEntries) {
    if (e.type === "index" || e.type === "document") filesById[e.id] = findFiles(opts.workspace, e);
  }

  const entries = opts.typeId ? allEntries.filter((e) => e.id === opts.typeId) : allEntries;
  const pad = (s: string) => s.padEnd(PAD);
  let totalFiles = 0;
  let totalErrors = 0;

  // Stale derived indexes still carrying alert codes of removed features.
  const removedCodes = [...REMOVED_ALERT_CODES];
  for (const entry of entries) {
    if (entry.type !== "index") continue;
    for (const fp of filesById[entry.id] ?? []) {
      let text: string;
      try {
        text = readFileSync(fp, "utf8");
      } catch {
        continue;
      }
      const hits = removedCodes.filter((c) => new RegExp(`\\b${c}\\b`).test(text));
      if (hits.length > 0) {
        warn(`${relative(opts.workspace, fp)} still contains removed alert code(s) ${hits.join(", ")}; the index is stale: run \`accountant receipt index\` (after \`accountant migrate\`).`);
      }
    }
  }

  // Pass 1 — schema validation
  for (const entry of entries) {
    if (entry.type !== "index" && entry.type !== "document") continue;
    const files = filesById[entry.id] ?? [];

    if (!entry.schema) {
      logInfo(`${pad(entry.id)} → ${files.length} file(s), no schema declared`);
      continue;
    }
    const schemaPath = resolveSchemaPath(opts, entry.schema, warn);
    if (!schemaPath) {
      logFail(`${pad(entry.id)} → schema missing: ${entry.schema}`);
      totalErrors++;
      continue;
    }
    let schema: object;
    try {
      schema = loadYaml(schemaPath) as object;
    } catch (e) {
      logFail(`${pad(entry.id)} → invalid schema YAML (${entry.schema}): ${(e as Error).message}`);
      totalErrors++;
      continue;
    }
    if (files.length === 0) {
      if (entry.optional) {
        logInfo(`${pad(entry.id)} → not present (optional)`);
        continue;
      }
      warn(
        entry.id === "workspace_config"
          ? `${pad(entry.id)} → no ${entry.path} (fresh workspace?): run \`accountant config init\`, or \`accountant migrate\` if a legacy PROJECT.md exists`
          : `${pad(entry.id)} → no file found for the pattern`,
      );
      continue;
    }

    const fileErrors: { file: string; errs: string[] }[] = [];
    for (const fp of files) {
      const errs = validateAgainstSchema(fp, schema);
      if (errs.length) fileErrors.push({ file: fp, errs });
    }
    totalFiles += files.length;

    if (fileErrors.length) {
      logFail(`${pad(entry.id)} → ${files.length} file(s), ${fileErrors.length} in error`);
      for (const fe of fileErrors) {
        const rel = relative(opts.workspace, fe.file);
        for (const err of fe.errs) {
          console.log(`       ${dim(rel)} ${err}`);
          totalErrors++;
        }
      }
    } else {
      logOk(`${pad(entry.id)} → ${files.length} file(s), schema OK`);
    }
  }

  // Pass 2 — consistency checks
  for (const entry of entries) {
    for (const check of entry.consistency_checks ?? []) {
      const fn = CONSISTENCY_CHECKS[check.id];
      const label = `${check.id} (${entry.id})`;
      if (!fn) {
        logFail(`unknown check: ${check.id} (on ${entry.id})`);
        totalErrors++;
        continue;
      }
      const outcome = fn(opts.workspace, entry, check.args ?? {}, filesById);
      if (!Array.isArray(outcome)) {
        logSkip(`${label} → ${outcome.skip}`);
        continue;
      }
      const errors: CheckError[] = outcome;
      if (errors.length) {
        logFail(`${label} → ${errors.length} inconsistency(ies)`);
        for (const e of errors) console.log(`       ${dim(`${e.file}: ${e.message}`)}`);
        totalErrors += errors.length;
      } else {
        logOk(label);
      }
    }
  }

  if (opts.strict && warnings > 0) {
    logFail(`--strict: ${warnings} warning(s) treated as error(s)`);
    totalErrors += warnings;
  }

  console.log();
  if (totalErrors === 0) {
    logOk(`Summary: ${totalFiles} file(s) validated, 0 error.`);
    return 0;
  }
  logFail(`Summary: ${totalFiles} file(s) validated, ${totalErrors} error(s).`);
  // Always 1, never the count: an error count of 3 would read as VERIFY_NEEDS_MIGRATE.
  return 1;
}
