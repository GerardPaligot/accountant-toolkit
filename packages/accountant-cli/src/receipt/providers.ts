/** Provider mappings (providers/<provider>.yaml): the label and comment `receipt show --for` returns. */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadYaml } from "../yaml.js";
import { PackError, type LoadedPack } from "./pack.js";
import { validateReceipt } from "./schema.js";
import type { Provider } from "./status.js";
import type { ProviderMappingFile } from "./types.generated.js";

/** Placeholders a comment_template may use. */
export const TEMPLATE_PLACEHOLDERS = ["short_description", "merchant", "category_label"] as const;
export type TemplateValues = Record<(typeof TEMPLATE_PLACEHOLDERS)[number], string>;

/** Bundled providers dir: works from src/ (dev, tests) and from dist/ (bundled CLI). */
export function bundledProvidersDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of ["..", "../..", "../../.."]) {
    const d = resolve(here, up, "providers");
    if (existsSync(join(d, "tiime.yaml"))) return d;
  }
  return resolve(here, "..", "providers");
}

/** Problems a schema cannot see: provider name, taxonomy coverage, unknown placeholders. */
export function mappingProblems(m: ProviderMappingFile, provider: Provider, taxonomy: LoadedPack["taxonomy"]): string[] {
  const problems: string[] = [];
  if (m.provider !== provider) problems.push(`provider is ${m.provider}, expected ${provider}`);
  const ids = new Set(taxonomy.map((c) => c.id));
  for (const id of ids) if (!(id in m.categories)) problems.push(`no mapping for taxonomy id ${id}`);
  for (const [id, c] of Object.entries(m.categories)) {
    if (!ids.has(id)) problems.push(`${id} is not a taxonomy id`);
    for (const [, name] of c.comment_template.matchAll(/\{([^}]*)\}/g)) {
      if (!(TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name!)) problems.push(`${id}: unknown placeholder {${name}}`);
    }
  }
  return problems;
}

/** Keyed by file and taxonomy version: a mapping checked against one taxonomy says nothing about another. */
const cache = new Map<string, ProviderMappingFile>();

/**
 * Load and check a provider mapping against the pack taxonomy. Any failure (unreadable file, YAML
 * syntax, schema, taxonomy coverage) throws PackError, which the CLI reports as invalid bundled data.
 */
export function loadProviderMapping(provider: Provider, pack: Pick<LoadedPack, "taxonomy" | "taxonomyVersion">, dir = bundledProvidersDir()): ProviderMappingFile {
  const file = join(dir, `${provider}.yaml`);
  const key = `${file}#${pack.taxonomyVersion}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let data: unknown;
  try {
    data = loadYaml(file);
  } catch (e) {
    throw new PackError(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const issues = validateReceipt("country-pack.schema.yaml#/$defs/provider_mapping_file", data);
  if (issues.length > 0) throw new PackError(`${file}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  const m = data as ProviderMappingFile;
  const problems = mappingProblems(m, provider, pack.taxonomy);
  if (problems.length > 0) throw new PackError(`${file}: ${problems.join("; ")}`);
  cache.set(key, m);
  return m;
}

export const renderComment = (template: string, v: TemplateValues): string =>
  template.replace(/\{(short_description|merchant|category_label)\}/g, (_, k: keyof TemplateValues) => v[k]);
