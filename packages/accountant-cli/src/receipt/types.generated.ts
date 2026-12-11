// Generated from schemas/{receipt,receipt-extraction,receipt-judgment,country-pack,receipts-index-v2}.schema.yaml
// by src/receipt/schema-to-ts.ts. Do not edit: run `npm run gen:types -w packages/accountant-cli`.
/* eslint-disable */

// ── receipt.schema.yaml ──

/** Receipt record v2: one YAML file per source document in receipts/YYYY-MM/. Written only by the accountant CLI. Amounts are decimals in the document currency (never strings). Explicit null or [] instead of omitted fields. */
export type ReceiptV2 = {
  /** Record format version. */
  schema_version: 2;
  /** Stable id, "rcp_" + the first 12 (16 on collision) hex chars of file.sha256; "-dN" for a kept duplicate. */
  id: string;
  status: Status;
  /** Codes explaining needs_review; empty for every other status. */
  review_reasons: string[];
  created_at: Timestamp;
  updated_at: Timestamp;
  /** The source document stored next to the record. */
  file: {
    /** Current file name in the month folder. */
    name: string;
    /** File name when it entered the inbox. */
    original_name: string;
    /** Lowercase hex SHA-256 of the source bytes; null only when missing is true. */
    sha256: string | null;
    /** Source size in bytes. */
    bytes: number;
    /** Page count when known. */
    pages: number | null;
    /** MIME type of the source. */
    mime: string;
    /** True for a migrated record whose source file is gone. */
    missing?: boolean;
  };
  document_type: DocumentType;
  /** The seller as printed on the document, plus CLI-derived fields. */
  merchant: {
    /** Legal or canonical name (canonical when a known merchant matched). */
    name: string;
    /** Trading name when different from name. */
    trade_name: string | null;
    /** ISO 3166-1 alpha-2 country of the seller (best effort). */
    country: Iso2OrNull;
    /** CLI-computed position of the seller relative to the company's fiscal country. */
    region: "domestic" | "eu" | "non_eu" | "unknown";
    /** French company id (9 digits). */
    siren: string | null;
    /** French establishment id (14 digits). */
    siret: string | null;
    /** VAT number including its country prefix. */
    vat_number: string | null;
    /** Trade register entry (RCS or foreign register). */
    registration: string | null;
    /** Postal address as printed. */
    address: string | null;
    /** Marketplace that sold or facilitated the sale. */
    marketplace: string | null;
    /** Matched known_merchants[].id from accountant.yaml. */
    known_merchant: string | null;
  };
  /** Document identity. */
  document: {
    /** Document (issue) date; drives the month folder. */
    date: IsoDate;
    /** Time printed on the document. */
    time: string | null;
    /** Invoice or receipt number. */
    number: string | null;
    /** Payment or transaction reference. */
    payment_reference: string | null;
    /** Order reference. */
    order_reference: string | null;
  };
  /** Totals in the document currency. Credit notes carry negative amounts. */
  amounts: {
    currency: Currency;
    /** Total including tax. */
    total_incl_tax: Money;
    /** Total excluding tax. */
    total_excl_tax: Money;
    /** Discounts not already netted in the VAT bases. */
    discounts: MoneyOrNull;
    /** Cash rounding adjustment. */
    rounding: MoneyOrNull;
    /** One entry per VAT rate printed on the document. */
    vat_lines: VatLine[];
    payment_method: PaymentMethod;
  };
  /** Itemized lines when printed (may be empty). */
  lines: Line[];
  /** Foreign-currency block; non-null exactly when amounts.currency differs from the company's fiscal currency. */
  fx: null | Fx;
  /** Where the record's data came from. */
  provenance: {
    /** Origin of the facts. */
    source: "llm-extraction" | "migrated-v1" | "manual";
    /** Sibling raw pass-1 JSON (<base>.extraction.json). */
    extraction_file: string | null;
    extractor: {
      /** Model that ran pass 1 (self-reported). */
      model: string | null;
      run_at: TimestampOrNull;
    };
    confidence: {
      /** Overall extraction confidence (0..1). */
      overall: number | null;
      /** Per-field confidence keyed by dotted path. */
      fields: {
        [k: string]: number;
      };
    };
    /** Pass-2 provenance; null until judged. */
    judgment: null | {
      model: string | null;
      run_at: Timestamp;
      /** Hash of the pass-2 inputs (detects stale judgments). */
      inputs_fingerprint: string;
      /** Country pack version used. */
      pack_version: string;
      /** Set by `receipt enrich` with rejudge true; the judgment counts as stale until the next `receipt judge`. */
      rejudge_requested?: boolean;
    };
  };
  /** Pass-2 judgment applied by the CLI; null while status is extracted. */
  judgment: null | AppliedJudgment;
  /** Open alerts; codes come from the active country pack catalog. */
  alerts: Alert[];
  /** Id of the record this one duplicates (same bytes); excluded from totals. */
  duplicate_of: string | null;
  /** Ids of likely duplicates (fuzzy match); warning only. */
  duplicate_candidates: string[];
  /** Alerts resolved by the user, kept for audit. */
  resolutions: {
    alert_code: string;
    resolution: string;
    at: Timestamp;
    by: string;
  }[];
  /** Free notes provided after extraction. */
  notes: string[];
  sync: Sync;
};

/** Lifecycle state, recomputed by the CLI after every write. */
export type Status = "extracted" | "validated" | "filed" | "synced" | "needs_review";

/** Kind of document. */
export type DocumentType = "till_receipt" | "invoice" | "receipt" | "credit_note" | "statement" | "other";

/** How the document was paid, when printed. */
export type PaymentMethod = "card" | "bank_transfer" | "cash" | "meal_voucher" | "direct_debit" | "paypal" | "other" | null;

export type TaxStatus = "yes" | "no" | "conditional" | "not_applicable" | "not_assessed";

export type Severity = "info" | "warning" | "critical";

export type Iso2OrNull = string | null;

/** ISO 4217 currency code. */
export type Currency = string;

/** Decimal amount, at most the currency's minor-unit digits, within +/-1e12 (finite). */
export type Money = number;

export type MoneyOrNull = number | null;

export type IsoDate = string;

export type IsoDateOrNull = string | null;

/** ISO 8601 UTC timestamp (a real calendar date and time). */
export type Timestamp = string;

export type TimestampOrNull = string | null;

export type VatLine = {
  /** VAT rate in percent. */
  rate_pct: number;
  /** Taxable base excluding tax. */
  base_excl_tax: Money;
  /** VAT amount. */
  amount: Money;
};

export type Line = {
  description: string;
  quantity: number | null;
  unit_price: MoneyOrNull;
  total_excl_tax: MoneyOrNull;
  total_incl_tax: MoneyOrNull;
  vat_rate_pct: number | null;
};

export type ExtractionLine = {
  description: string;
  quantity?: number | null;
  unit_price?: number | null;
  total_excl_tax?: number | null;
  total_incl_tax?: number | null;
  vat_rate_pct?: number | null;
};

export type Fx = {
  /** Mirror of amounts.total_incl_tax. */
  original_amount: Money;
  /** Mirror of amounts.currency. */
  original_currency: Currency;
  /** Fiscal-currency units per 1 unit of the original currency. */
  rate: number | null;
  /** Amount charged in the fiscal currency; null when unknown. */
  settlement_amount: MoneyOrNull;
  /** Where rate or settlement came from. */
  source: "document" | "bank" | "ecb" | "user" | "unknown";
  rate_date: IsoDateOrNull;
};

export type AppliedJudgment = {
  /** Taxonomy id (packs/_common/taxonomy.yaml). */
  category: string;
  short_description: string;
  details: string[];
  gl_account: {
    /** Account number from the pack chart; null without a chart. */
    number: string | null;
    label: string | null;
    source: "known_merchant" | "pack_default" | "llm";
  };
  corporate_tax: {
    status: TaxStatus;
    reason: string;
    /** Reference ids from the pack. */
    references: string[];
  };
  vat: {
    status: TaxStatus;
    recoverable_amount: MoneyOrNull;
    reason: string | null;
    reverse_charge: boolean | null;
  };
  fixed_asset: {
    required: boolean;
    depreciation_years: number | null;
  };
  business_context: {
    link: string | null;
    guest: string | null;
    reason: string | null;
    location: string | null;
  };
  prior_decision: null | {
    /** decisions[].id. */
    id: string;
    position: string;
    date: IsoDateOrNull;
  };
  info_to_complete: {
    code: string;
    question: string;
  }[];
  /** Written in preferences.output_language. */
  summary: string;
};

export type Alert = {
  /** Code from the pack alert catalog. */
  code: string;
  severity: Severity;
  message: string;
  origin: "check" | "judgment" | "enrich";
  evidence?: string;
};

/** Per-provider sync state. */
export type Sync = {
  tiime?: SyncState;
  revolut?: SyncState;
};

/** synced needs at and external_ref; blocked needs a blocker. */
export type SyncState = {
  state: "pending" | "synced" | "blocked" | "skipped";
  at: TimestampOrNull;
  /** Provider id (transaction id, document id or URL). */
  external_ref: string | null;
  note: string | null;
  blocker: null | {
    reason: string;
    requested_action: string;
    at: Timestamp;
  };
  /** Hash of the provider projection last pushed. */
  pushed_fingerprint: string | null;
};

// ── receipt-extraction.schema.yaml ──

/** Pass-1 extraction contract: facts read from the document only (no category, account, deductibility, alerts or opinions). Emitted by the host LLM as JSON and passed to `accountant receipt add`. The CLI never invents a missing amount. */
export type Extraction = {
  /** Contract version. */
  extraction_version: 1;
  document_type: DocumentType;
  merchant: {
    /** Seller name as printed. */
    name: string;
    trade_name?: string | null;
    country?: Iso2OrNull;
    siren?: string | null;
    siret?: string | null;
    vat_number?: string | null;
    registration?: string | null;
    address?: string | null;
    marketplace?: string | null;
  };
  document: {
    date: IsoDate;
    time?: string | null;
    number?: string | null;
    payment_reference?: string | null;
    order_reference?: string | null;
  };
  amounts: {
    currency: Currency;
    /** Total including tax as printed. */
    total_incl_tax: number;
    /** Total excluding tax; null when not printed. */
    total_excl_tax: number | null;
    discounts?: number | null;
    rounding?: number | null;
    vat_lines: ({
      rate_pct: number;
      /** Null when the base is not printed. */
      base_excl_tax: number | null;
      amount: number;
    })[];
    payment_method?: PaymentMethod;
  };
  lines?: ExtractionLine[];
  /** Only what the document prints about the conversion. */
  fx?: null | {
    /** Amount charged in the company currency, when printed. */
    settlement_amount?: number | null;
    rate?: number | null;
    rate_date?: IsoDateOrNull;
  };
  /** Customer name printed on the document. */
  client_identity_on_document?: string | null;
  confidence: {
    /** Honest overall confidence (not 1.0 by default). */
    overall: number;
    fields?: {
      [k: string]: number;
    };
  };
  extractor?: {
    model?: string;
  };
  /** Dotted paths the extractor could not read. */
  unreadable?: string[];
};

// ── receipt-judgment.schema.yaml ──

/** Pass-2 judgment contract, emitted by the host LLM from the `receipt context` bundle and applied by `accountant receipt judge`. Alert severities come from the pack; fixed_asset threshold_exceeded is derived by the CLI. */
export type Judgment = {
  /** Contract version. */
  judgment_version: 1;
  /** Taxonomy id. */
  category: string;
  short_description: string;
  details?: string[];
  /** Omit to use the known-merchant or pack default. */
  gl_account?: {
    number: string;
    label?: string;
  };
  corporate_tax: {
    status: TaxStatus;
    reason: string;
    /** Reference ids from the pack. */
    references?: string[];
  };
  vat: {
    status: TaxStatus;
    recoverable_amount?: number | null;
    reason?: string;
    reverse_charge?: boolean;
  };
  fixed_asset?: {
    required: boolean;
    depreciation_years?: number | null;
  };
  business_context?: {
    link?: string;
    guest?: string;
    reason?: string;
    location?: string;
  };
  /** decisions[].id; the CLI expands position and date. */
  prior_decision_id?: string | null;
  alerts: {
    code: string;
    message: string;
    evidence?: string;
  }[];
  info_to_complete?: {
    code: string;
    question: string;
  }[];
  /** Written in preferences.output_language. */
  summary: string;
  judge?: {
    model?: string;
  };
};

// ── country-pack.schema.yaml ──

/** Country pack (packages/accountant-cli/packs/<code>/pack.yaml): tax rules as data. Selected by accountant.yaml `country`; unknown countries use `generic`. The shared files in packs/_common and the provider mappings in providers/<provider>.yaml are described in $defs. */
export type CountryPack = {
  /** Part of the pass-2 inputs fingerprint. */
  pack_version: string;
  /** ISO2 country */
  country: string;
  /** False for generic (structural checks only). */
  tax_advice: boolean;
  vat: {
    domestic_rates: {
      rate_pct: number;
      label: string;
    }[];
    plausible_range_foreign: [number, number];
    intra_eu_reverse_charge: boolean;
    recoverable_rules?: string[];
  };
  ids: {
    company_id?: "siren_luhn" | "none";
    merchant_id: ("siret_luhn" | "siren_luhn")[];
    vat_format: "eu_table";
  };
  chart_of_accounts: null | {
    system: string;
    accounts: {
      number: string;
      /** Official title of the account; a toolkit label when parent is set. */
      label: string;
      label_en?: string;
      categories: string[];
      asset?: boolean;
      /** Official account this custom sub-account belongs to; absent for official accounts. */
      parent?: string;
    }[];
    /** Taxonomy id to account number. */
    defaults: {
      [k: string]: string;
    };
  };
  asset: null | {
    threshold: number;
    /** Amount compared with the threshold; incl_tax is always used when the judgment says VAT is not recoverable. */
    basis: "excl_tax" | "incl_tax";
    scope: "line" | "document";
    currency: string;
  };
  /** Pack-specific alerts, added to the shared catalog in _common/checks.yaml. */
  alerts: AlertDef[];
  references: {
    id: string;
    citation: string;
    url?: string;
  }[];
  judgment_guidance: string[];
  tolerances?: TolerancesOverride;
};

export type AlertDef = {
  code: string;
  severity: "info" | "warning" | "critical";
  origin: ("check" | "judgment")[];
  description: string;
  resolved_by?: string;
  /** Whether `receipt enrich` may resolve the alert. Default: info and warning alerts are resolvable unless an error-level check finding carries the code; critical alerts are not. Set true to allow a critical alert that a person can settle without changing the facts (e.g. which duplicate is booked). */
  resolvable?: boolean;
  tax_only: boolean;
};

/** Check tolerances in major currency units (at least one minor unit is always allowed). */
export type TolerancesOverride = {
  /** Minimum absolute tolerance on totals. */
  total_abs?: number;
  /** Tolerance per VAT line on totals. */
  total_per_vat_line?: number;
  /** Absolute part of the VAT line tolerance. */
  vat_line_abs?: number;
  /** Relative part of the VAT line tolerance (fraction of the base). */
  vat_line_rel?: number;
  /** Minimum absolute tolerance on the sum of lines. */
  lines_abs?: number;
  /** Tolerance per itemized line. */
  lines_per_line?: number;
  /** Allowed relative gap between original x rate and settlement. */
  fx_rel?: number;
  /** A totals gap within band x tolerance is a warning when confidence is low. */
  warning_band?: number;
  /** Confidence under which the warning band applies. */
  warning_band_confidence?: number;
  /** Below this overall confidence */
  low_confidence?: number;
};

export type Tolerances = TolerancesOverride & Required<Pick<TolerancesOverride, "total_abs" | "total_per_vat_line" | "vat_line_abs" | "vat_line_rel" | "lines_abs" | "lines_per_line" | "fx_rel" | "warning_band" | "warning_band_confidence" | "low_confidence">>;

/** packs/_common/checks.yaml, shared by every pack. */
export type ChecksFile = {
  tolerances: Tolerances;
  alerts: AlertDef[];
};

export type TaxonomyFile = {
  taxonomy_version: string;
  categories: {
    id: string;
    label_en: string;
  }[];
};

export type EuVatFormatsFile = {
  /** ISO2 codes of the EU member states. */
  member_states: string[];
  /** VAT prefix to member state and number pattern (prefix included). */
  formats: {
    [k: string]: {
      country: string;
      pattern: string;
    };
  };
};

/** providers/<provider>.yaml, shipped with the CLI: what `receipt show --for <provider>` puts in label and comment. One entry per taxonomy id (a test enforces it). */
export type ProviderMappingFile = {
  provider: "tiime" | "revolut";
  /** Bump it when a label or template changes. */
  mapping_version: string;
  categories: {
    [k: string]: {
      /** Provider label or category to select; null keeps the provider's own choice (the skill asks when it matters). */
      label: null | string;
      /** English comment; placeholders {short_description}, {merchant}, {category_label}. The skill translates it into preferences.output_language. */
      comment_template: string;
    };
  };
};

// ── receipts-index-v2.schema.yaml ──

/** receipts/_index.yaml, derived by `accountant receipt index` after every receipt write; never edited by hand. Totals are in the company currency: a foreign receipt counts through its settlement amount, one without a settlement is listed under `unconverted` and left out. Duplicates are excluded. */
export type ReceiptsIndexV2 = {
  meta: {
    schema_version: "2";
    generated_at: string;
    scope: string;
    /** Company currency of every total (fiscal.currency */
    currency: string | null;
    pack: {
      code: string;
      version: string;
    };
    /** Every v2 record */
    entries_count: number;
  };
  global_totals: {
    /** Records included in the totals. */
    count: number;
    gross_incl_tax: Amount;
    net_excl_tax: Amount;
    vat: Amount;
    /** What was left out and why. */
    note: string | null;
  };
  /** Foreign receipts without a settlement amount (not in the totals). */
  unconverted: {
    id: string;
    currency: string;
    /** Total incl. tax in the document currency. */
    amount: number;
  }[];
  duplicates_excluded: {
    id: string;
    duplicate_of: string;
  }[];
  by_month: Buckets;
  by_category: Buckets;
  by_status: Counts;
  top_merchants: {
    /** Known merchant id */
    merchant: string;
    count: number;
    incl_tax: Amount;
  }[];
  alerts_by_code: Counts;
  alerts_by_severity: Counts;
  critical: {
    id: string;
    codes: string[];
  }[];
  entries: ({
    id: string;
    path: string;
    date: string;
    merchant: string;
    category: string | null;
    status: string;
    currency: string;
    /** In the document currency. */
    total_incl_tax: number;
    /** In the company currency; null when unconverted. */
    incl_tax: number | null;
  })[];
};

/** Amount in the company currency (major units). */
export type Amount = number;

export type Bucket = {
  count: number;
  incl_tax: Amount;
};

export type Buckets = {
  [k: string]: Bucket;
};

export type Counts = {
  [k: string]: number;
};
