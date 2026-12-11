/** French company identifiers: Luhn checksums and the VAT key. Shared by `config check` and receipt rules. */

export function luhn(digits: string): boolean {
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
 * SIREN of La Poste. Its headquarters SIRET (35600000000048) passes Luhn, but most of its
 * establishments' SIRETs do not: they use a digit sum that is a multiple of 5 instead.
 */
const LA_POSTE_SIREN = "356000000";

export const isSiren = (s: string): boolean => /^\d{9}$/.test(s) && luhn(s);

export function isSiret(s: string): boolean {
  if (!/^\d{14}$/.test(s)) return false;
  return luhn(s) || (s.startsWith(LA_POSTE_SIREN) && [...s].reduce((a, c) => a + Number(c), 0) % 5 === 0);
}

/** Two-digit key of a numeric French VAT number: (12 + 3 × (SIREN mod 97)) mod 97. */
export function frVatKey(siren: string): string {
  return String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, "0");
}
