import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Workspace resolution, used by EVERY command.
 *
 * Order:
 *   1. `--workspace` flag
 *   2. `ACCOUNTANT_WORKSPACE` environment variable
 *   3. walk up from the cwd to the first directory holding `accountant.yaml`;
 *      if none: to the first directory holding a legacy marker (PROJECT.md,
 *      PROJET.md, _meta_docs.yaml, .accountant/)
 *   4. DEPRECATED `plugins/accountant/workspace.properties` (warning)
 */

export const CONFIG_FILE = "accountant.yaml";
export const LEGACY_MARKERS = ["PROJECT.md", "PROJET.md", "_meta_docs.yaml", ".accountant"];

export type WorkspaceSource = "flag" | "env" | "walk-up" | "legacy-walk-up" | "properties";

export interface ResolvedWorkspace {
  workspace: string;
  source: WorkspaceSource;
  configPath: string;
  warnings: string[];
}

export interface ResolveOptions {
  flag?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Plugin root holding the deprecated workspace.properties (tests / non-standard installs). */
  pluginRoot?: string;
}

function parseProperties(file: string): string | null {
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    if (line.slice(0, i).trim() === "ACCOUNTANT_WORKSPACE") return line.slice(i + 1).trim() || null;
  }
  return null;
}

function walkUp(start: string, test: (dir: string) => boolean): string | null {
  let dir = resolve(start);
  for (;;) {
    if (test(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Candidate locations of the deprecated properties file. */
function propertiesCandidates(env: NodeJS.ProcessEnv, pluginRoot?: string): string[] {
  if (pluginRoot) return [join(pluginRoot, "workspace.properties")];
  // Checkout layout: packages/accountant-cli/{src,dist}/ -> ../../../plugins/accountant
  const repoPlugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "accountant");
  return [env.CLAUDE_PLUGIN_ROOT, repoPlugin].filter((r): r is string => Boolean(r)).map((r) => join(r, "workspace.properties"));
}

/** Resolve the workspace, or null when nothing identifies one (callers decide: error, or cwd for legacy commands). */
export function resolveWorkspace(opts: ResolveOptions = {}): ResolvedWorkspace | null {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const mk = (workspace: string, source: WorkspaceSource, warnings: string[] = []): ResolvedWorkspace => {
    const ws = resolve(workspace);
    return { workspace: ws, source, configPath: join(ws, CONFIG_FILE), warnings };
  };

  if (opts.flag) return mk(opts.flag, "flag");
  if (env.ACCOUNTANT_WORKSPACE) return mk(env.ACCOUNTANT_WORKSPACE, "env");

  const withConfig = walkUp(cwd, (d) => existsSync(join(d, CONFIG_FILE)));
  if (withConfig) return mk(withConfig, "walk-up");
  const legacy = walkUp(cwd, (d) => LEGACY_MARKERS.some((m) => existsSync(join(d, m))));
  if (legacy) return mk(legacy, "legacy-walk-up");

  for (const file of propertiesCandidates(env, opts.pluginRoot)) {
    if (!existsSync(file)) continue;
    const value = parseProperties(file);
    if (value) {
      return mk(value, "properties", [
        `${file} is deprecated and will be removed in a future release: run from inside the workspace (it is found via accountant.yaml) or set ACCOUNTANT_WORKSPACE.`,
      ]);
    }
  }
  return null;
}

/** Print resolver warnings to stderr (never stdout: stdout is machine-readable for some commands). */
export function emitWarnings(r: ResolvedWorkspace | null): void {
  for (const w of r?.warnings ?? []) console.error(`warning: ${w}`);
}
