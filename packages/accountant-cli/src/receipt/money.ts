/** Integer minor-unit arithmetic for receipt amounts (ISO 4217 minor units; 2 when unlisted). */

const MINOR_DIGITS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export const minorDigits = (currency: string): number => MINOR_DIGITS[currency] ?? 2;

const scale = (currency: string) => 10 ** minorDigits(currency);

/** Amount in integer minor units (cents for EUR, yen for JPY). */
export const toMinor = (amount: number, currency: string): number => Math.round(amount * scale(currency));

/** A tolerance in minor units; never below one minor unit. */
export const tolMinor = (major: number, currency: string): number => Math.max(1, Math.round(major * scale(currency)));

/** True when the amount has no more decimals than the currency allows. */
export function fitsMinorUnits(amount: number, currency: string): boolean {
  const x = amount * scale(currency);
  return Math.abs(x - Math.round(x)) < 1e-6;
}

export const formatMinor = (minor: number, currency: string): string => `${(minor / scale(currency)).toFixed(minorDigits(currency))} ${currency}`;
