import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";
import { bundledSchemasDir, formatAjvErrors, type ValidationIssue } from "../config/schema.js";
import { loadYaml } from "../yaml.js";
import { join } from "node:path";
import { schemasToTs } from "./schema-to-ts.js";

/** Receipt v2 schemas, by kind. `record` is the stored file; `extraction` / `judgment` are the LLM pass contracts; `index` is receipts/_index.yaml. */
export const RECEIPT_SCHEMA_FILES = {
  record: "receipt.schema.yaml",
  extraction: "receipt-extraction.schema.yaml",
  judgment: "receipt-judgment.schema.yaml",
  pack: "country-pack.schema.yaml",
  index: "receipts-index-v2.schema.yaml",
} as const;

/**
 * Whether a receipt record schema (parsed YAML) is the v2 one: it pins `schema_version: const 2`. A
 * workspace `schemas/receipt.schema.yaml` without it is a (customized) receipt v1 schema.
 */
export const isReceiptV2Schema = (schema: unknown): boolean => (schema as any)?.properties?.schema_version?.const === 2;

export type SchemaKind = keyof typeof RECEIPT_SCHEMA_FILES;
export const SCHEMA_KINDS = Object.keys(RECEIPT_SCHEMA_FILES) as SchemaKind[];
export type JsonSchema = Record<string, any>;

export const GENERATED_TYPES_FILE = "src/receipt/types.generated.ts";

let cache: { schemas: Record<SchemaKind, JsonSchema>; ajv: Ajv2020 } | null = null;

function load() {
  if (cache) return cache;
  const dir = bundledSchemasDir();
  const schemas = Object.fromEntries(SCHEMA_KINDS.map((k) => [k, loadYaml(join(dir, RECEIPT_SCHEMA_FILES[k])) as JsonSchema])) as Record<SchemaKind, JsonSchema>;
  // strictNumbers rejects NaN and Infinity (YAML .nan / .inf); only the date-time format is used.
  const ajv = new Ajv2020({ allErrors: true, strict: false, strictNumbers: true, validateFormats: true });
  ajv.addFormat("date-time", { type: "string", validate: isUtcDateTime });
  for (const k of SCHEMA_KINDS) ajv.addSchema(schemas[k]);
  cache = { schemas, ajv };
  return cache;
}

/** The bundled schema of a kind (receipt schemas are not overridable per workspace). */
export const receiptSchema = (kind: SchemaKind): JsonSchema => load().schemas[kind];

/** Every receipt schema keyed by its `$id` (resolves cross-file `$ref`s). */
export const receiptSchemasById = (): Record<string, JsonSchema> =>
  Object.fromEntries(SCHEMA_KINDS.map((k) => [RECEIPT_SCHEMA_FILES[k], receiptSchema(k)]));

/** Validate against a receipt schema, or a `$defs` entry of one (`ref` like `country-pack.schema.yaml#/$defs/taxonomy_file`). */
export function validateReceipt(kindOrRef: SchemaKind | string, data: unknown): ValidationIssue[] {
  const { ajv } = load();
  const id = kindOrRef in RECEIPT_SCHEMA_FILES ? RECEIPT_SCHEMA_FILES[kindOrRef as SchemaKind] : kindOrRef;
  const validate = ajv.getSchema(id);
  if (!validate) throw new Error(`unknown schema ${id}`);
  if (validate(data)) return [];
  // A oneOf summary ("must match exactly one schema") repeats what its branches already said, and
  // a "must be null" from a nullable oneOf's null branch is noise next to the object branch's errors.
  const noise = (e: ErrorObject) => e.keyword === "oneOf" || (e.keyword === "type" && /\/oneOf\/\d+\/type$/.test(e.schemaPath) && (e.params as { type: unknown }).type === "null");
  return formatAjvErrors((validate.errors ?? []).filter((e) => !noise(e)));
}

/** `YYYY-MM-DDTHH:MM:SS(.fff)Z` naming a real UTC instant (no Feb 30, no hour 24). */
export function isUtcDateTime(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === se;
}

/** Source of src/receipt/types.generated.ts (kept in sync by a test). */
export function generateReceiptTypes(): string {
  const header = "// Generated from schemas/{receipt,receipt-extraction,receipt-judgment,country-pack,receipts-index-v2}.schema.yaml\n// by src/receipt/schema-to-ts.ts. Do not edit: run `npm run gen:types -w packages/accountant-cli`.\n/* eslint-disable */\n";
  return schemasToTs(SCHEMA_KINDS.map((k) => ({ file: RECEIPT_SCHEMA_FILES[k], schema: receiptSchema(k) })), header);
}
