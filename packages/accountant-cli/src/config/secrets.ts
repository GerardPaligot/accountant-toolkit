/** Guard: the config only holds non-secret professional settings. */

const SECRET_KEY = /(^|[_\-.\s])(token|secret|password|passwd|api[_-]?key|apikey|private[_-]?key|credentials?|bearer|iban|bic|swift|refresh[_-]?token)([_\-.\s]|$)/i;

/** Each label carries its own article, so messages read "looks like an IBAN-like number". */
const SECRET_VALUES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, "a JWT"],
  // sk-live_..., sk-ant-api03-..., pk_test_...: hyphens and underscores allowed; a digit is required so hyphenated words do not match.
  [/\b(?:sk|pk|rk)[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}/, "an API key"],
  [/\bAIza[0-9A-Za-z_-]{30,}/, "a Google API key"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/, "a GitLab access token"],
  [/\b(?:ghp|gho|ghs|github_pat|xox[abp]|AKIA)[-_A-Za-z0-9]{12,}/, "an access token"],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i, "a bearer token"],
  // HTTP Basic credentials: base64 body that carries a digit, "+", "/" or "=" (so "Basic Subscription" is not flagged).
  [/\bbasic\s+(?=[A-Za-z0-9+/]*(?:[0-9+/]|=))[A-Za-z0-9+/]{12,}={0,2}/i, "HTTP Basic credentials"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i, "a URL with embedded credentials"],
  // IBAN: case-insensitive, optional space or hyphen between groups of 4.
  [/\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){3,7}(?:[ -]?[A-Z0-9]{1,4})?\b/i, "an IBAN-like number"],
  [/^[A-Fa-f0-9]{32,}$/, "a long hex string"],
  [/^[A-Za-z0-9+/_-]{40,}={0,2}$/, "a long opaque token"],
];

function luhn(digits: string): boolean {
  let sum = 0;
  [...digits].reverse().forEach((ch, i) => {
    let n = Number(ch);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  });
  return sum % 10 === 0;
}

/**
 * A Luhn-valid payment card number. Lengths 15-19 always count; a 13-digit number only with the Visa prefix (4).
 * 14 digits is deliberately NOT checked: that is a SIRET (Luhn-valid by construction), and 14-digit cards are legacy.
 * A 9-digit SIREN is never in range.
 */
export function looksLikeCardNumber(value: string): boolean {
  for (const m of value.matchAll(/(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g)) {
    const d = m[0].replace(/[ -]/g, "");
    if (d.length === 14) continue;
    if (d.length === 13 && !d.startsWith("4")) continue;
    if (luhn(d)) return true;
  }
  return false;
}

export interface SecretHit {
  path: string;
  reason: string;
}

function scan(node: unknown, path: string, out: SecretHit[]): void {
  if (Array.isArray(node)) {
    node.forEach((v, i) => scan(v, `${path}[${i}]`, out));
  } else if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (SECRET_KEY.test(k)) out.push({ path: p, reason: `key name "${k}" looks like a secret or bank identifier` });
      scan(v, p, out);
    }
  } else if (typeof node === "string") {
    let hit = SECRET_VALUES.find(([re]) => re.test(node))?.[1];
    if (!hit && looksLikeCardNumber(node)) hit = "a payment card number";
    if (hit) out.push({ path, reason: `value looks like ${hit}` });
  }
}

/** Scan a value (optionally under a dotted path prefix) for secret-looking keys and values. */
export function findSecrets(value: unknown, path = ""): SecretHit[] {
  const out: SecretHit[] = [];
  for (const seg of path.split(".").filter(Boolean)) {
    if (SECRET_KEY.test(seg)) out.push({ path, reason: `key name "${seg}" looks like a secret or bank identifier` });
  }
  scan(value, path, out);
  return out;
}
