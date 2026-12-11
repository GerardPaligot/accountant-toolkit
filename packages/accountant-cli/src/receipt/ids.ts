/** Deterministic record ids and file names of the receipt store (design §2.1). */
import { existsSync } from "node:fs";
import { extname, join } from "node:path";

export const ID_PATTERN = /^rcp_[0-9a-f]{12,16}(-d\d+)?$/;

/** `rcp_<sha256[:12]>`, or `[:16]` when the 12-char id is already taken by different bytes. */
export function recordId(sha256: string, taken: (id: string) => string | null): string {
  const short = `rcp_${sha256.slice(0, 12)}`;
  const owner = taken(short);
  return owner === null || owner === sha256 ? short : `rcp_${sha256.slice(0, 16)}`;
}

/** First free `<id>-dN` (N >= 2) for a kept duplicate. */
export function duplicateId(id: string, exists: (id: string) => boolean): string {
  for (let n = 2; ; n++) if (!exists(`${id}-d${n}`)) return `${id}-d${n}`;
}

/** Lowercase ASCII `[a-z0-9._-]`, at most 80 characters, without the extension. */
export function sanitizeBase(name: string): string {
  const stem = name.slice(0, name.length - extname(name).length);
  const s = stem
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 80)
    .replace(/[-._]+$/g, "");
  return s || "receipt";
}

export const normalizedExt = (name: string): string => {
  const e = extname(name).toLowerCase();
  return e === ".jpeg" ? ".jpg" : e;
};

/**
 * Inbox file name for `intake`: the sanitized base (same rules as `add`: lowercase ASCII, no leading
 * dots, at most 80 characters) plus the normalized extension when it is a plain one (1-10 [a-z0-9]).
 */
export function safeFileName(name: string): string {
  const ext = normalizedExt(name);
  return `${sanitizeBase(name)}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`;
}

/** `<base>` unique in the month folder: no source, record or extraction file uses it yet. */
export function uniqueBase(monthDir: string, base: string, ext: string): string {
  const free = (b: string) => ![`${b}${ext}`, `${b}.yaml`, `${b}.extraction.json`].some((f) => existsSync(join(monthDir, f)));
  if (free(base)) return base;
  for (let n = 2; ; n++) if (free(`${base}-${n}`)) return `${base}-${n}`;
}

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".heic": "image/heic",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".txt": "text/plain",
  ".eml": "message/rfc822",
  ".html": "text/html",
};

export const mimeOf = (name: string): string => MIME[normalizedExt(name)] ?? "application/octet-stream";

/** Page count of a PDF (count of page objects), 1 for images, null when unknown. */
export function pageCount(bytes: Buffer, mime: string): number | null {
  if (mime.startsWith("image/")) return 1;
  if (mime !== "application/pdf") return null;
  const n = (bytes.toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
  return n > 0 ? n : null;
}
