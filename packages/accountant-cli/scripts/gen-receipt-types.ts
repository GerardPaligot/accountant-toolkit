// Regenerates src/receipt/types.generated.ts from the receipt and pack schemas.
// Usage: npm run gen:types   (test/receipt-schema.test.ts fails when the file is stale)
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATED_TYPES_FILE, generateReceiptTypes } from "../src/receipt/schema.js";

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", GENERATED_TYPES_FILE), generateReceiptTypes());
console.log(`wrote ${GENERATED_TYPES_FILE}`);
