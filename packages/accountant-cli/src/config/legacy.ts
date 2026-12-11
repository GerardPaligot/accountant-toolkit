import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Marker present in PROJECT.md once its facts were moved to accountant.yaml. */
export const CONFIG_BANNER_MARKER = "accountant:config-banner";

export const CONFIG_BANNER = [
  `<!-- ${CONFIG_BANNER_MARKER} -->`,
  "> **Note:** structured facts (company, fiscal settings, preferences, decisions, ...) now live in `accountant.yaml`, managed with `accountant config`. This file is narrative only and is never parsed.",
].join("\n");

/** A PROJECT.md / PROJET.md that has not been bannered yet (i.e. still carries facts to migrate). */
export function hasLegacyProjectDoc(ws: string): boolean {
  for (const f of ["PROJECT.md", "PROJET.md"]) {
    const p = join(ws, f);
    if (!existsSync(p)) continue;
    try {
      if (!readFileSync(p, "utf8").includes(CONFIG_BANNER_MARKER)) return true;
    } catch {
      return true;
    }
  }
  return false;
}
