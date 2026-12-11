/**
 * Minimal JSON Schema → TypeScript generator for the receipt and pack schemas.
 * Supports the subset those schemas use: type (incl. arrays), const, enum, oneOf/anyOf,
 * allOf (+ required), properties, additionalProperties, items, prefixItems, local and
 * cross-file `$defs` refs. if/then/else is validation-only and ignored. Throws on a
 * def-name collision so two schemas can never silently share a type.
 */

type Node = Record<string, any>;

export interface SchemaSource {
  file: string;
  schema: Node;
}

const pascal = (s: string) => s.replace(/(^|[_-])([a-z0-9])/g, (_m, _p, c: string) => c.toUpperCase());
const lit = (v: unknown) => JSON.stringify(v);
const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
const paren = (t: string) => (/[|&]/.test(t) ? `(${t})` : t);

function comment(desc: unknown, pad: string): string {
  return typeof desc === "string" ? `${pad}/** ${desc.trim().replace(/\s+/g, " ").replace(/\*\//g, "*\\/")} */\n` : "";
}

function toType(n: Node | boolean, pad: string): string {
  if (n === true) return "unknown";
  if (n === false) return "never";
  if (n.$ref) {
    const m = /#\/\$defs\/([\w-]+)$/.exec(n.$ref as string);
    if (!m) throw new Error(`unsupported $ref ${n.$ref}`);
    return pascal(m[1]!);
  }
  if ("const" in n) return lit(n.const);
  if (Array.isArray(n.enum)) return n.enum.map(lit).join(" | ");
  const alts = n.oneOf ?? n.anyOf;
  if (Array.isArray(alts)) return alts.map((a: Node) => toType(a, pad)).join(" | ");
  const typed = (n.allOf ?? []).filter((a: Node) => !("if" in a));
  if (typed.length > 0) {
    const parts = typed.map((a: Node) => paren(toType(a, pad)));
    if (Array.isArray(n.required) && parts.length === 1) parts.push(`Required<Pick<${parts[0]}, ${n.required.map(lit).join(" | ")}>>`);
    return parts.join(" & ");
  }
  const types: string[] = Array.isArray(n.type) ? n.type : n.type ? [n.type] : n.properties ? ["object"] : [];
  if (types.length === 0) return "unknown";
  return types.map((t) => scalar(t, n, pad)).join(" | ");
}

function scalar(t: string, n: Node, pad: string): string {
  switch (t) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      if (Array.isArray(n.prefixItems)) return `[${n.prefixItems.map((i: Node) => toType(i, pad)).join(", ")}]`;
      return `${paren(toType(n.items ?? true, pad))}[]`;
    case "object":
      return objectType(n, pad);
    default:
      throw new Error(`unsupported type ${t}`);
  }
}

function objectType(n: Node, pad: string): string {
  const props: Record<string, Node> = n.properties ?? {};
  const req = new Set<string>(n.required ?? []);
  const inner = pad + "  ";
  const fields = Object.entries(props).map(([k, v]) => `${comment(v.description, inner)}${inner}${key(k)}${req.has(k) ? "" : "?"}: ${toType(v, inner)};\n`);
  const ap = n.additionalProperties;
  if (ap && typeof ap === "object") fields.push(`${inner}[k: string]: ${toType(ap, inner)};\n`);
  if (fields.length === 0) return ap === false ? "{}" : "Record<string, unknown>";
  return `{\n${fields.join("")}${pad}}`;
}

/** Generate one TypeScript module from the given schemas (root type named by `title`). */
export function schemasToTs(sources: SchemaSource[], header: string): string {
  const out: string[] = [header];
  const seen = new Map<string, string>();
  const claim = (name: string, file: string) => {
    const prev = seen.get(name);
    if (prev) throw new Error(`type name ${name} defined by both ${prev} and ${file}`);
    seen.set(name, file);
  };
  for (const { file, schema } of sources) {
    const title = schema.title as string | undefined;
    if (!title || !/^[A-Z]\w*$/.test(title)) throw new Error(`${file}: title must be a PascalCase type name`);
    claim(title, file);
    out.push(`\n// ── ${file} ──\n\n${comment(schema.description, "")}export type ${title} = ${toType({ ...schema, $defs: undefined }, "")};\n`);
    for (const [name, def] of Object.entries((schema.$defs ?? {}) as Record<string, Node>)) {
      claim(pascal(name), file);
      out.push(`\n${comment(def.description, "")}export type ${pascal(name)} = ${toType(def, "")};\n`);
    }
  }
  return out.join("");
}
