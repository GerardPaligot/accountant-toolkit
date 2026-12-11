/**
 * Markdown reference for the receipt schemas and a loaded pack, generated from the
 * schema descriptions so the docs cannot drift from the contract.
 */
import type { LoadedPack } from "./pack.js";
import type { JsonSchema } from "./schema.js";

interface Row {
  path: string;
  type: string;
  required: boolean;
  description: string;
}

const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

function resolveRef(ref: string, current: JsonSchema, byId: Record<string, JsonSchema>): { schema: JsonSchema; doc: JsonSchema } {
  const [file, pointer = ""] = ref.split("#");
  const doc = file ? byId[file] : current;
  if (!doc) throw new Error(`unresolved $ref ${ref}`);
  let node: any = doc;
  for (const part of pointer.split("/").filter(Boolean)) node = node?.[part];
  if (!node) throw new Error(`unresolved $ref ${ref}`);
  return { schema: node, doc };
}

/** Follow $refs and unwrap `oneOf [null, X]`; returns the effective node plus a type label. */
function effective(s: JsonSchema, doc: JsonSchema, byId: Record<string, JsonSchema>, seen = new Set<string>()): { s: JsonSchema; doc: JsonSchema; type: string; description?: string } {
  const description = s.description;
  if (s.$ref && !seen.has(s.$ref)) {
    seen.add(s.$ref);
    const r = resolveRef(s.$ref, doc, byId);
    const e = effective(r.schema, r.doc, byId, seen);
    return { ...e, description: description ?? e.description };
  }
  const variants: JsonSchema[] | undefined = s.oneOf ?? s.anyOf;
  if (variants) {
    const nonNull = variants.filter((v) => v.type !== "null");
    if (nonNull.length === 1) {
      const e = effective(nonNull[0], doc, byId, seen);
      return { ...e, type: `${e.type} \\| null`, description: description ?? e.description };
    }
    return { s, doc, type: variants.map((v) => effective(v, doc, byId, new Set(seen)).type).join(" \\| "), description };
  }
  if (s.const !== undefined) return { s, doc, type: `\`${JSON.stringify(s.const)}\``, description };
  if (s.enum) return { s, doc, type: s.enum.map((v: unknown) => `\`${v}\``).join(", "), description };
  const t = Array.isArray(s.type) ? s.type.join(" \\| ") : (s.type ?? (s.properties ? "object" : "any"));
  return { s, doc, type: t, description };
}

function walk(s: JsonSchema, doc: JsonSchema, byId: Record<string, JsonSchema>, prefix: string, rows: Row[], depth: number): void {
  const props: Record<string, JsonSchema> = s.properties ?? {};
  const required = new Set<string>(s.required ?? []);
  for (const [name, raw] of Object.entries(props)) {
    const e = effective(raw, doc, byId);
    const path = `${prefix}${name}`;
    const isArray = e.s.type === "array" || (Array.isArray(e.s.type) && e.s.type.includes("array"));
    const items = isArray && e.s.items ? effective(e.s.items, e.doc, byId) : null;
    const type = items ? `${items.type === "object" ? "object" : items.type}[]${e.type.includes("null") ? " \\| null" : ""}` : e.type;
    rows.push({ path, type, required: required.has(name), description: e.description ?? "" });
    if (depth > 4) continue;
    if (items?.s.properties) walk(items.s, items.doc, byId, `${path}[].`, rows, depth + 1);
    else if (e.s.properties) walk(e.s, e.doc, byId, `${path}.`, rows, depth + 1);
  }
}

/** Field table of one schema. */
export function schemaToMarkdown(title: string, schema: JsonSchema, byId: Record<string, JsonSchema>): string[] {
  const rows: Row[] = [];
  walk(schema, schema, byId, "", rows, 0);
  return [
    `## ${title}`,
    "",
    ...(schema.description ? [cell(schema.description), ""] : []),
    "| Field | Type | Required | Description |",
    "|---|---|---|---|",
    ...rows.map((r) => `| \`${r.path}\` | ${r.type} | ${r.required ? "yes" : "no"} | ${cell(r.description)} |`),
    "",
  ];
}

/** Alert catalog, taxonomy and the pack's tax tables. */
export function packToMarkdown(p: LoadedPack): string[] {
  const pk = p.pack;
  const out = [
    `## Pack \`${p.code}\` (${pk.pack_version})${p.fallback ? ` - fallback for ${p.requestedCountry}` : ""}`,
    "",
    `Country: ${pk.country}. Tax advice: ${pk.tax_advice ? "yes" : "no (statuses stay not_assessed)"}.`,
    "",
    `VAT rates: ${pk.vat.domestic_rates.length > 0 ? pk.vat.domestic_rates.map((r) => `${r.rate_pct}% (${r.label})`).join(", ") : "none (range check only)"}; plausible foreign range ${pk.vat.plausible_range_foreign[0]}-${pk.vat.plausible_range_foreign[1]}%.`,
    "",
    `Asset threshold: ${pk.asset ? `${pk.asset.threshold} ${pk.asset.currency} ${pk.asset.basis.replace("_", ". ")} per ${pk.asset.scope}` : "none"}.`,
    "",
    "### Alerts",
    "",
    "| Code | Severity | Origin | Tax only | Description |",
    "|---|---|---|---|---|",
    ...[...p.alerts.values()].map((a) => `| \`${a.code}\` | ${a.severity} | ${a.origin.join(", ")} | ${a.tax_only ? "yes" : "no"} | ${cell(a.description)} |`),
    "",
    "### Categories",
    "",
    "| Id | Label | Default account |",
    "|---|---|---|",
    ...p.taxonomy.map((c) => `| \`${c.id}\` | ${cell(c.label_en)} | ${pk.chart_of_accounts?.defaults[c.id] ?? "-"} |`),
    "",
  ];
  if (pk.chart_of_accounts) {
    out.push(`### Chart of accounts (${pk.chart_of_accounts.system})`, "", "| Number | Label | English | Categories |", "|---|---|---|---|");
    for (const a of pk.chart_of_accounts.accounts) out.push(`| ${a.number} | ${cell(a.label)} | ${cell(a.label_en ?? "")} | ${a.categories.join(", ")} |`);
    out.push("");
  }
  if (pk.references.length > 0) {
    out.push("### References", "", "| Id | Citation |", "|---|---|");
    for (const r of pk.references) out.push(`| \`${r.id}\` | ${cell(r.citation)} |`);
    out.push("");
  }
  return out;
}
