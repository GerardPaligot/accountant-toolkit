/**
 * Table-driven data for `accountant migrate`.
 *
 * Everything the command renames or rewrites is declared here, so a future
 * migration (`MIGRATION_ID` chaining) only needs a new table, not new logic.
 * Official French identifiers (DGFiP, URSSAF, CGI, PCG numbers, EURL) are
 * deliberately NOT migrated.
 *
 * The toolkit is professional-accounting only. Data of the removed personal
 * features (personal income tax, payslips, household data in PROJECT.md) is not
 * translated: it is ARCHIVED under `_archived/` (see the ARCHIVE_* tables).
 */

export const MIGRATION_ID = "2026-english-2";
export const LAYOUT_ID = "english-1";

/** Second step of the chain: PROJECT.md facts -> accountant.yaml (see `config/from-project-md.ts`). */
export const CONFIG_MIGRATION_ID = "2026-config-1";
export const CONFIG_LAYOUT_ID = "config-1";
/** Third step: plain-string `known_merchants` of accountant.yaml -> structured `{id, name}` entries. */
export const MERCHANTS_MIGRATION_ID = "2026-merchants-1";
export const MERCHANTS_LAYOUT_ID = "merchants-1";
/** Fourth step: receipt records v1 -> v2 and the four markdown sync logs -> `sync` blocks (see `migrate-receipts.ts`). */
export const RECEIPTS_MIGRATION_ID = "2026-receipts-2";
export const RECEIPTS_LAYOUT_ID = "receipts-2";
/** File (under `_archived/`) holding a verbatim copy of PROJECT.md taken before the config step. */
export const ARCHIVE_PRE_CONFIG_FILE = "PROJECT-pre-config.md";

/** Workspace folder receiving data of removed features (never scanned, never validated). */
export const ARCHIVE_DIR = "_archived";

/** Directory names never traversed (hidden dirs are skipped too). */
export const SKIP_DIRS = new Set([".git", "node_modules", ".accountant"]);
/** Top-level workspace folders left strictly untouched (input files are real data). */
export const SKIP_TOP_LEVEL = new Set(["inbox", ARCHIVE_DIR]);

/** Top-level folders / files that mark a directory as an accountant workspace. */
export const WORKSPACE_MARKERS = [
  "receipts",
  "income-tax",
  "accountant",
  "inbox",
  "PROJET.md",
  "PROJECT.md",
  "_meta_docs.yaml",
  "accountant.yaml",
];

// ─── Path renames ──────────────────────────────────────────────────────────

export interface RenameRule {
  id: string;
  /** Matches the workspace-relative POSIX path of the PARENT directory ("" = root). */
  parent: RegExp;
  /** Matches the entry name (NFC-normalized); capture groups usable in `to`. */
  name: RegExp;
  to: string;
  kind: "file" | "dir";
}

export const RENAME_RULES: RenameRule[] = [
  { id: "project-doc", parent: /^$/, name: /^PROJET\.md$/, to: "PROJECT.md", kind: "file" },
  // Legacy folders (no current skill produces them; renamed for consistency).
  { id: "legacy-dir", parent: /^$/, name: /^juridique$/, to: "legal", kind: "dir" },
  { id: "legacy-dir", parent: /^$/, name: /^contrat$/, to: "contracts", kind: "dir" },
  { id: "legacy-dir", parent: /^$/, name: /^factures$/, to: "invoices", kind: "dir" },
  { id: "legacy-dir", parent: /^$/, name: /^relevés$/, to: "statements", kind: "dir" },
  { id: "legacy-dir", parent: /^$/, name: /^frais-locaux$/, to: "premises-costs", kind: "dir" },
  { id: "legacy-dir", parent: /^$/, name: /^assurance$/, to: "insurance", kind: "dir" },
  // Accountant topics.
  { id: "topic-file", parent: /^accountant\/[^/]+$/, name: /^_sujet\.yaml$/, to: "_topic.yaml", kind: "file" },
  { id: "topic-attachments-dir", parent: /^accountant\/[^/]+$/, name: /^annexes$/, to: "attachments", kind: "dir" },
  { id: "topic-attachment", parent: /^accountant\/[^/]+$/, name: /^annexe-(.+)$/, to: "attachment-$1", kind: "file" },
  { id: "topic-mail", parent: /^accountant\/[^/]+$/, name: /^(mail-\d{4}-\d{2}-\d{2})-envoi\.md$/, to: "$1-sent.md", kind: "file" },
  { id: "topic-mail", parent: /^accountant\/[^/]+$/, name: /^(mail-\d{4}-\d{2}-\d{2})-reponse\.md$/, to: "$1-reply.md", kind: "file" },
  { id: "topic-mail", parent: /^accountant\/[^/]+$/, name: /^(mail-\d{4}-\d{2}-\d{2})-relance\.md$/, to: "$1-follow-up.md", kind: "file" },
];

/**
 * Context-free token rewrites applied to string values inside YAML and to
 * markdown text: file names quoted in `file:`, `path:`, `cycle[].file`, tracking
 * files, `links.project_todo`, ... Patterns are deliberately precise (with
 * extension / date prefix) so free text is not touched by accident.
 */
export const PATH_TOKEN_RULES: Array<[RegExp, string]> = [
  [/\bPROJET\.md\b/g, "PROJECT.md"],
  [/_sujet\.yaml\b/g, "_topic.yaml"],
  [/\b(mail-\d{4}-\d{2}-\d{2})-envoi\.md\b/g, "$1-sent.md"],
  [/\b(mail-\d{4}-\d{2}-\d{2})-reponse\.md\b/g, "$1-reply.md"],
  [/\b(mail-\d{4}-\d{2}-\d{2})-relance\.md\b/g, "$1-follow-up.md"],
  [/(?<![\w-])annexes\//g, "attachments/"],
  [/(?<![\w-])annexes$/g, "attachments"],
  [/(?<![\w-])annexe-(?=[\w.])/g, "attachment-"],
];

// ─── Value maps ────────────────────────────────────────────────────────────

export const CATEGORY: Record<string, string> = {
  restauration: "restaurant",
  alimentation: "groceries",
  "materiel-informatique": "it-equipment",
  "logiciel-saas": "software-saas",
  fournitures: "supplies",
  mobilier: "furniture",
  "deplacement-transport": "travel-transport",
  "deplacement-hebergement": "travel-accommodation",
  "deplacement-stationnement": "travel-parking",
  energie: "energy",
  honoraires: "professional-fees",
  formation: "training",
  "abonnement-presse": "press-subscription",
  divers: "miscellaneous",
};
/** Categories that are already valid in the new vocabulary (not reported as unmapped). */
export const CATEGORY_NEW = new Set([...Object.values(CATEGORY), "telecom"]);

export const PAYMENT_METHOD: Record<string, string> = {
  CB: "card",
  virement: "bank-transfer",
  especes: "cash",
  "titre-restaurant": "meal-voucher",
  prelevement: "direct-debit",
  autre: "other",
};
/** Values valid after english-2, plus the receipt v2 spellings (underscores), so migrated records are not reported as unmapped. */
export const PAYMENT_METHOD_NEW = new Set([...Object.values(PAYMENT_METHOD), "paypal", "bank_transfer", "meal_voucher", "direct_debit"]);

export const REASON_SENTINEL = { from: "À documenter", to: "To be documented" };

// ─── Allow-listed YAML dot-paths ───────────────────────────────────────────
// Path syntax used by the walker: map keys joined by ".", sequence items add "[]".

export interface ValueRule {
  id: string;
  path: RegExp;
  map: Record<string, string>;
  known: Set<string>;
  /** Value is checked NFC-normalized (accents). */
  nfc?: boolean;
}

export const VALUE_RULES: ValueRule[] = [
  { id: "category", path: /(^|\.)nature\.category$/, map: CATEGORY, known: CATEGORY_NEW },
  { id: "payment_method", path: /(^|\.)amounts\.payment_method$/, map: PAYMENT_METHOD, known: PAYMENT_METHOD_NEW },
];

export const REASON_PATH = /(^|\.)business_context\.reason$/;
export const ALERT_MESSAGE_PATH = /(^|\.)alerts\[\]\.message$/;

/** `DOUBLON CONFIRMÉ` -> `DUPLICATE CONFIRMED`, then any DOUBLON(NÉE)? -> DUPLICATE. Case-insensitive, rest of sentence kept. */
export const DOUBLON_RULES: Array<[RegExp, string]> = [
  [/(?<!\p{L})DOUBLON\s+CONFIRM[ÉE]E?(?!\p{L})/giu, "DUPLICATE CONFIRMED"],
  [/(?<!\p{L})DOUBLON(?:N[ÉE]E?)?(?!\p{L})/giu, "DUPLICATE"],
];

/** Map KEYS to rename (category slugs used as keys in derived indexes). */
export const CATEGORY_KEY_PATHS: RegExp[] = [
  /(^|\.)by_category$/,
  /(^|\.)by_month\.[^.[]+\.categories$/,
];

// ─── Markdown ──────────────────────────────────────────────────────────────

/** Exact-heading rewrites for `_revolut_*.md` tracking files (prefix match, remainder kept). */
export const REVOLUT_HEADINGS: Array<[string, string]> = [
  ["# Suivi attachements Revolut Business — session", "# Revolut Business attachment tracking — session"],
  ["## Total session", "## Session total"],
  ["## ✅ Bilan complet", "## ✅ Full summary"],
  ["## 🛑 Décision ouverte", "## 🛑 Open decision"],
  ["## 🟡 À signaler au cabinet", "## 🟡 To flag to the accountant"],
  ["## 🔴 Transactions sans YAML correspondant", "## 🔴 Transactions without a matching YAML"],
  ["## ℹ️ Hors périmètre du skill", "## ℹ️ Out of scope for the skill"],
  ["## ✅ Transactions déjà enrichies manuellement", "## ✅ Transactions already enriched manually"],
  ["## Doublons documentés (audit)", "## Documented duplicates (audit)"],
  ["## ⏭️ Queue exhaustive pour session future", "## ⏭️ Exhaustive queue for a future session"],
];

/**
 * PROJECT.md headings (only with --rewrite-project-headings). Prefix match on full lines.
 * Targets match the legacy project-maintain template (pre-workspace-configure): 1 Overview, 2 Company profile,
 * 3 Workspace structure, 4 Premises use agreement, 5 Settled decisions, 6 Open questions.
 * Sources cover the French headings and the English headings (old numbering 4-7) written
 * by the previous migration version, so the rewrite is idempotent on already-English files.
 */
export const PROJECT_HEADINGS: Array<[string, string]> = [
  ["# PROJET — ", "# PROJECT — "],
  ["> Document méta du workspace. Lu en premier par toute nouvelle conversation Claude.", "> Workspace meta document. Read first by every new Claude conversation."],
  ["**Dernière mise à jour** :", "**Last updated**:"],
  ["## 1. Vue d'ensemble", "## 1. Overview"],
  ["## 2. Profil société (constants)", "## 2. Company profile (constants)"],
  ["### Gérant et associé unique", "### Manager and sole shareholder"],
  ["### Activité commerciale", "### Business activity"],
  ["## 4. Structure du workspace", "## 3. Workspace structure"],
  ["## 5. Convention de mise à disposition du local", "## 4. Premises use agreement"],
  ["## 6. Décisions arrêtées", "## 5. Settled decisions"],
  ["## 7. Questions ouvertes", "## 6. Open questions"],
  // English headings with the old numbering (previous migration version).
  ["## 4. Workspace structure", "## 3. Workspace structure"],
  ["## 5. Premises use agreement", "## 4. Premises use agreement"],
  ["## 6. Settled decisions", "## 5. Settled decisions"],
  ["## 7. Open questions", "## 6. Open questions"],
];

// ─── Bundled copies (workspace `schemas/` and `_meta_docs.yaml`) ───────────

/**
 * SHA-256 of every previously shipped version of the bundled files. A workspace
 * copy matching one of these hashes is unmodified and safe to replace with the
 * new bundled copy; anything else is customized and is only reported.
 * test/bundled-hashes.test.ts fails when a committed version is missing here.
 */
export const LEGACY_BUNDLED_SHA256: Record<string, string[]> = {
  "meta-docs.yaml": [
    "36ce3e2976cd7456806acf4520c03fe824678902ce7d9144cd4912a82c0e3522",
    "d1122efb633cf0d56a3d73c9b8f87b2578c764d14d78a2c2868e03f7dabb273e",
    "c0308d71a9a82559d138e5357555338895aa8cd107445e82656da76abe4e113f", // v8 (before the professional-only scope)
    "eb2cf30aad8e3681f97b32cf70f26004f4c37267a98ba7cc8668871ffb3ababc", // v9 (before accountant.yaml)
    "72e41fd1bfa76135819ca9bb8cd8521d09e9f0bc09228a9df8118665614ad1ab", // v10 (receipt v1 records and markdown sync logs)
    "5304528d82a22e18ed26dc3d367b9273d826a411b45b0333a56ab923431720ca", // v11 (skill roles before the receipt CLI flow)
    "c67e308f083ba58330b2aa95667cf8ea504232a42fa74af3fed496dc08fd0526", // v12 (provider skill roles before phase 6)
    "8a1edc9dfb7f7b2ec1f3f86ee2991c1fd3da4897cac0041df357de600f130e4e", // v13 (workspace note pointing at the Python helper)
  ],
  "accountant-config.schema.yaml": [
    "d898a9f9d76e15a803dabfe090fe264f444d4cda386aef7ef4494c2fc37bdbb8", // v1 (before structured known_merchants)
    "9a4e60a6ed03710a4124b7ff7ed3e43b17c7eaa3130c1fec28c46de060576697", // before providers.<p>.labels
  ],
  "accountant-index.schema.yaml": ["c79ae71bc160b627b82027add5f8df09ffab5fb0ff2208c5bee92403b90e8127"],
  "country-pack.schema.yaml": ["8df15770b7429d861fafdf167d24a5db0b1346a0ddbdff32e46a4bc540487600"], // before the provider mapping $defs
  "accountant-topic.schema.yaml": ["c997af2f8edc87b0c1f29030b505325dcd449c112daa8b3e492dd275a27e30e3"],
  "receipt.schema.yaml": [
    "01ae83934ec515bf8ba27b9a9ea14d82ea701d6099ed01ae19d3a99ffadce173",
    "7ad6dd5b47ffb8387c3bff6ee1d31b016aee114b3bcb930d4d7a2cec49ba6ab4", // v1 record schema (now receipt-v1.schema.yaml)
  ],
  "receipt-extraction.schema.yaml": ["2828339d1f3d358b16f42bf8d50793726031fb6ac4beadf0075799255ad8b7bd"],
  "receipt-judgment.schema.yaml": ["79cc525a1cdcccce3a9bd2dbfd8819749753878ba0cf61b45ea2e9e20249dae6"],
  "receipts-index.schema.yaml": [
    "3c46613ca2e444682350d9dda2f22212f3219cf21a3050b945d6d450b8bce3c3",
    "a7339b58ab57d36048ee09e4d2354f59fc4869a82701ff42ab1d2fc0685106f0", // English description (before the v1-only note)
    "8db51e6f579b64752e75b7124f0bb904d292691ae272913f43ab9a03286f7c8d", // v1-only note naming the deleted Python builder
  ],
};

/** Tokens that flag a customized workspace manifest / schema copy as needing manual edits. */
export const LEGACY_CONFIG_TOKENS = [
  "_sujet",
  "PROJET.md",
  "bootstrap-projet",
  "projet-maintenir",
  "justificatif",
  "bulletin-salaire-describe",
  "fiches-fiscales-describe",
  "dispatch-inbox",
  "impots-fr",
  "enum: [M, C, D, V, O]",
  // Removed personal features (professional-accounting-only scope).
  "payslip-describe",
  "tax-document-describe",
  "fr-income-tax-advisor",
  "payslips_index",
  "tax_documents_index",
  "income-tax/",
  // Receipt v1 (manifest v10 and earlier): v1 index schema, Python index builder, markdown sync logs.
  "schemas/receipts-index.schema.yaml",
  "build_index.py",
  "receipts/_tiime_uploaded.md",
  "receipts/_revolut_uploaded.md",
];

/** Schemas no longer bundled, with why: a leftover workspace copy is reported (never deleted). */
const PERSONAL_SCHEMA = "schema of a removed personal feature, no longer used";
export const OBSOLETE_SCHEMAS: Readonly<Record<string, string>> = {
  "payslip.schema.yaml": PERSONAL_SCHEMA,
  "payslips-index.schema.yaml": PERSONAL_SCHEMA,
  "tax-document.schema.yaml": PERSONAL_SCHEMA,
  "tax-documents-index.schema.yaml": PERSONAL_SCHEMA,
  "income-tax-estimate.schema.yaml": PERSONAL_SCHEMA,
  // The receipt v2 schema shipped under this name during the v2 rollout; it is receipt.schema.yaml now.
  "receipt-v2.schema.yaml": "obsolete (the receipt v2 schema is schemas/receipt.schema.yaml), no longer used",
};

// ─── Archiving data of removed features ────────────────────────────────────

/** Top-level workspace folders moved as-is (structure preserved) under `_archived/<name>`. */
export const ARCHIVE_TOP_LEVEL_DIRS = ["income-tax"];

/** File (under `_archived/`) receiving the personal sections extracted from PROJECT.md. */
export const ARCHIVE_PROJECT_FILE = "PROJECT-personal.md";
/** File (under `_archived/`) receiving the alerts removed from receipt records. */
export const ARCHIVE_ALERTS_FILE = "removed-alerts.yaml";

/**
 * H2 headings (French and English, numbered or not) of the personal/household
 * sections of PROJECT.md. A matching section runs until the next `#`/`##` heading.
 * Anything not matching is never touched (only reported when it looks personal).
 */
export const PERSONAL_PROJECT_HEADINGS: RegExp[] = [
  /^##\s+(?:\d+\.\s*)?(?:Foyer fiscal|Tax household|Household|Foyer)\b/i,
  /^##\s+(?:\d+\.\s*)?(?:Employeurs(?: connus)?|(?:Known )?employers?)\b/i,
  /^##\s+(?:\d+\.\s*)?(?:Impôt sur le revenu|Impôts personnels|Personal income tax)\b/i,
];

/** Lines of PROJECT.md hinting at personal data outside a recognized section (reported only). */
export const PERSONAL_HINT = /\b(?:household|foyer fiscal|marital|spouse|conjoint|situation familiale|payslips?|bulletins? de (?:paie|salaire)|personal income tax)\b/i;

/** Alert codes (in receipt records) of the removed personal-tax features: moved to the archive. */
export const REMOVED_ALERT_CODES = new Set(["TAXPAYER_POSITION"]);

// ─── Advice for things migrate cannot touch ────────────────────────────────

export const MEMORY_ADVICE: string[] = [
  "Memory directory ($MEMORY_DIR, outside the workspace) is never modified. Rename by hand:",
  "  convention_locaux_decision.md -> premises_agreement_decision.md",
  "  memory key scope_des_documents_globaux -> global_documents_scope",
  "Memory files about personal income tax (e.g. impots_ir_setup.md) are no longer used by the toolkit: delete them by hand if you wish.",
  "workspace.properties / ACCOUNTANT_WORKSPACE are never modified (workspace.properties is deprecated: run commands from inside the workspace, it is found via accountant.yaml).",
  "Skills were renamed (e.g. bootstrap-projet -> project-bootstrap, dispatch-inbox -> inbox-dispatch): update any personal shortcuts or prompts.",
  "Derived _index.yaml files had their paths/keys rewritten; regenerate receipts/_index.yaml with `accountant receipt index` and run `accountant verify`.",
];

// ─── Receipts v1 -> v2 (step 2026-receipts-2, design §7) ───────────────────

/** v1 `file.type` -> v2 `document_type`. `note` has no v2 equivalent: other, with a plan note. */
export const DOCUMENT_TYPE_V2: Record<string, string> = {
  "cash-receipt": "till_receipt",
  invoice: "invoice",
  receipt: "receipt",
  note: "other",
  other: "other",
};

/** v1 `merchant.country` (a region, not a country) -> v2 `merchant.region`. */
export const REGION_V2: Record<string, string> = { FR: "domestic", EU: "eu", NON_EU: "non_eu" };

/** VAT number prefixes that are not the ISO 3166 code of the country. */
export const VAT_PREFIX_COUNTRY: Record<string, string> = { EL: "GR", XI: "GB" };

/** Payment methods after english-2 (hyphens) -> v2 enum (underscores). Unknown values become `other` with a note. */
export const PAYMENT_METHOD_V2: Record<string, string> = {
  card: "card",
  "bank-transfer": "bank_transfer",
  bank_transfer: "bank_transfer",
  cash: "cash",
  "meal-voucher": "meal_voucher",
  meal_voucher: "meal_voucher",
  "direct-debit": "direct_debit",
  direct_debit: "direct_debit",
  paypal: "paypal",
  other: "other",
};

/** v1 tax statuses -> v2 TaxStatus. Unknown values become `not_assessed`. */
export const TAX_STATUS_V2: Record<string, string> = { yes: "yes", no: "no", conditional: "conditional", "not-applicable": "not_applicable", not_applicable: "not_applicable" };

/** v1 alert codes renamed in the v2 pack catalog. */
export const ALERT_CODE_V2: Record<string, string> = { FIXED_ASSET_THRESHOLD: "ASSET_THRESHOLD_EXCEEDED" };

/** v1 alert that carried duplicates (with "DUPLICATE" in its message after english-2). */
export const LEGACY_DUPLICATE_ALERT = "RECEIPT_PARTIAL";

/** Alert (critical, resolvable) that keeps a converted record in needs_review until a person confirms it. */
export const MIGRATION_REVIEW_CODE = "MIGRATION_REVIEW";

/** The four markdown sync logs of v1, replaced by the records' `sync` blocks. */
export const RECEIPT_LOGS: { file: string; provider: "tiime" | "revolut"; kind: "uploaded" | "blockers" }[] = [
  { file: "receipts/_tiime_uploaded.md", provider: "tiime", kind: "uploaded" },
  { file: "receipts/_tiime_blockers.md", provider: "tiime", kind: "blockers" },
  { file: "receipts/_revolut_uploaded.md", provider: "revolut", kind: "uploaded" },
  { file: "receipts/_revolut_blockers.md", provider: "revolut", kind: "blockers" },
];

/** Verbatim copies of converted v1 records: `<dir>/<YYYY-MM>/<name>.yaml`. */
export const ARCHIVE_RECEIPTS_V1_DIR = `${ARCHIVE_DIR}/receipts-v1`;
/** Archived sync logs and the lines no record could take. */
export const ARCHIVE_RECEIPT_LOGS_DIR = `${ARCHIVE_DIR}/receipt-logs`;
export const ARCHIVE_UNPARSED_FILE = `${ARCHIVE_RECEIPT_LOGS_DIR}/unparsed.md`;
