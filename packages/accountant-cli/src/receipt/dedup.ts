/** Duplicate detection (design Q4): exact by sha256, fuzzy by merchant, date and total. */
import { merchantKey } from "./merchants.js";
import { toMinor } from "./money.js";
import type { ReceiptV2 } from "./types.generated.js";

type Facts = Pick<ReceiptV2, "id" | "merchant" | "document" | "amounts" | "file">;

/** Records with the same bytes (sha256). */
export const exactDuplicates = <T extends { data: Facts }>(records: readonly T[], sha256: string): T[] => records.filter((r) => r.data.file.sha256 === sha256);

const sameMerchant = (a: Facts["merchant"], b: Facts["merchant"]) =>
  a.known_merchant !== null && b.known_merchant !== null ? a.known_merchant === b.known_merchant : merchantKey(a.name) !== "" && merchantKey(a.name) === merchantKey(b.name);

const docNumber = (n: string | null | undefined) => (n ? n.replace(/[\s\-./]/g, "").toUpperCase() : "");

/** Two printed document numbers that both exist and differ mean two distinct documents. */
const distinctNumbers = (a: Facts, b: Facts) => {
  const x = docNumber(a.document.number);
  const y = docNumber(b.document.number);
  return x !== "" && y !== "" && x !== y;
};

/**
 * Same known merchant (or normalized name), same date, same currency, total within one minor unit,
 * different bytes, and no conflicting document numbers. The relation is symmetric: the caller also
 * records the new id on each candidate (see addCandidate).
 */
export function fuzzyDuplicates(records: readonly { data: Facts }[], r: Facts): string[] {
  return records
    .map((x) => x.data)
    .filter((x) => x.id !== r.id && x.file.sha256 !== r.file.sha256)
    .filter((x) => !distinctNumbers(x, r))
    .filter((x) => x.document.date === r.document.date && x.amounts.currency === r.amounts.currency)
    .filter((x) => Math.abs(toMinor(x.amounts.total_incl_tax, r.amounts.currency) - toMinor(r.amounts.total_incl_tax, r.amounts.currency)) <= 1)
    .filter((x) => sameMerchant(x.merchant, r.merchant))
    .map((x) => x.id)
    .sort();
}

/** `candidates` plus `id`, sorted, or null when already present (idempotent annotation of the older record). */
export function addCandidate(candidates: readonly string[], id: string): string[] | null {
  return candidates.includes(id) ? null : [...candidates, id].sort();
}
