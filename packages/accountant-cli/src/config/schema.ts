import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";
import { loadYaml } from "../yaml.js";

export const CONFIG_SCHEMA_VERSION = 1;
export const CONFIG_SCHEMA_FILE = "accountant-config.schema.yaml";

export interface ValidationIssue {
  path: string;
  message: string;
  keyword: string;
}

export type ConfigData = Record<string, any>;

/** Bundled schemas dir: works from src/ (dev, tests) and from dist/ (bundled CLI). */
export function bundledSchemasDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of ["..", "../.."]) {
    const d = resolve(here, up, "schemas");
    if (existsSync(join(d, CONFIG_SCHEMA_FILE))) return d;
  }
  return resolve(here, "..", "schemas");
}

/** Validate any data against a JSON Schema; the single validator used by `verify` and `config`. */
export function validateData(data: unknown, schema: object): ValidationIssue[] {
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  const validate = ajv.compile(schema);
  return validate(data) ? [] : formatAjvErrors(validate.errors ?? []);
}

/** Ajv errors as sorted, readable issues (shared with the receipt validators). */
export function formatAjvErrors(errors: ErrorObject[]): ValidationIssue[] {
  return errors
    .filter((e) => e.keyword !== "if") // the `if/then` wrapper adds a noisy summary error
    .map((e) => {
      if (e.keyword === "additionalProperties") {
        const prop = (e.params as { additionalProperty: string }).additionalProperty;
        return { path: `${e.instancePath}/${prop}`, keyword: e.keyword, message: `unknown property "${prop}"` };
      }
      if (e.keyword === "false schema") return { path: e.instancePath || "/", keyword: e.keyword, message: "not applicable for this country (French identifier; use company.registration_id)" };
      return {
        path: e.instancePath || "/",
        keyword: e.keyword,
        message: e.keyword === "required" ? `missing required field "${(e.params as { missingProperty: string }).missingProperty}"` : e.message ?? "invalid",
      };
    })
    .sort((a, b) => (a.path + a.message < b.path + b.message ? -1 : 1));
}

/** A bundled schema by file name; a copy in `schemasDir` (workspace override) wins. */
export function loadSchemaFile(file: string, schemasDir?: string): object {
  const custom = schemasDir ? join(schemasDir, file) : null;
  return loadYaml(custom && existsSync(custom) ? custom : join(bundledSchemasDir(), file)) as object;
}

export function loadConfigSchema(schemasDir?: string): object {
  return loadSchemaFile(CONFIG_SCHEMA_FILE, schemasDir);
}

/** Hint shown instead of "unknown property" when accountant.yaml still carries the old inline arrays. */
export const INLINE_RECORDS_HINT =
  "settled decisions and open questions no longer live in accountant.yaml: run `accountant migrate` (dry-run first, then --apply) to move them to their own files (records.decisions / records.open_questions)";

export function validateConfig(data: unknown, schemasDir?: string): ValidationIssue[] {
  return validateData(data, loadConfigSchema(schemasDir)).map((i) =>
    i.keyword === "additionalProperties" && (i.path === "/decisions" || i.path === "/open_questions") ? { ...i, message: INLINE_RECORDS_HINT } : i,
  );
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}
