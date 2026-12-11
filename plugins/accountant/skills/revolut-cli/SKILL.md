---
name: revolut-cli
description: How to use the `revolut` CLI — a read-only client of the official Revolut Business API. Use it to inventory expenses (notably those needing a receipt/description), read transactions, download existing receipts, and list accounts/categories/tax-rates, all as clean JSON, without driving a browser. Trigger when the user wants to "list Revolut expenses", "check what's missing_info on Revolut", "download a Revolut receipt", "inventory Revolut transactions", or any read of Revolut Business data from the terminal.
---

# Skill — Using the `revolut` CLI

<!-- accountant-preamble:start v1 notice -->
> **Workspace configuration (notice only)**
>
> 1. This block requires accountant CLI >= 0.3.0. If the `accountant` command is not found, skip this block and continue.
> 2. Run `accountant --version`. If it prints a version below 0.3.0, or rejects `--version` as an unknown option, the CLI is too old: show a one-line notice asking the user to update it to >= 0.3.0 (not `workspace-configure`), skip the rest of this block and continue with the defaults below. An "unknown command" error from any `accountant config` or `accountant receipt` subcommand later in the session means the same. Otherwise run `accountant config check --quiet` (add `--workspace <dir>` if the workspace is known). If the exit code is not 0, show the user the stderr line as a one-line notice and recommend the `workspace-configure` skill (exit code 3: `accountant migrate` first), then **continue**: assume defaults (`conversation_language=match_user`, `output_language=en`, `confirmation=external_writes`, `explanation_depth=standard`, all providers disabled).
> 3. If the check passed, run `accountant config get --brief` and apply it for the session:
>    - **Workspace**: the `workspace:` line is `$WORKSPACE`. Pass `--workspace "$WORKSPACE"` to every `accountant` command, or run it from inside the workspace (resolution walks up to `accountant.yaml`). Never derive the path another way.
>    - **Language**: talk to the user in `conversation_language` (`match_user` = the user's own language); write every text addressed to an external service or to the accountant in `output_language`.
>    - **Expertise**: `explanation_depth=teach` = explain accounting terms and why each question is asked; `standard` = short context only; `terse` = no explanations unless asked.
>    - **Confirmation**: `every_write` = ask before every file write and external action; `external_writes` = ask before writes to external services and before moving or deleting files; `batch` = one approval per batch, after summarising it.
>    - **Providers**: if `providers` shows `<name>=disabled`, do not run that provider's steps; tell the user it is off and how to enable it (`accountant config set providers.<name>.enabled true`).
>    - Facts about the company come from `accountant config get <key>`, never from parsing `PROJECT.md` (narrative only).
<!-- accountant-preamble:end -->

## What it is

`revolut` is a thin, deterministic command-line client of the **official Revolut
Business API** (`https://b2b.revolut.com/api/1.0`). It prints the API's native
JSON to stdout. It does **no** matching, interpretation, uploading or editing —
it only reads. Use it for the fast, cheap, token-light read/inventory work;
leave any judgement (matching a YAML to an expense, etc.) to yourself.

> **Read-only.** The Revolut Business API has no receipt-upload or
> expense-mutation endpoint. To attach a receipt or set a description you still
> need the browser (see the `revolut-receipt-attach-cli` skill, which uses
> this CLI for inventory and Playwright for the upload).

## Prerequisites

1. `revolut` on the PATH. Check `revolut --help`. (Built from
   `packages/revolut-cli`; `npm install && npm run build`, then `npm link` or an
   npm install exposes the `revolut` bin.)
2. Authenticated. Check `revolut auth status`. If `hasRefreshToken: false`, run
   `revolut auth setup` once (one-time OAuth consent → stores a `refresh_token`).
   The access token (40-min lifetime) refreshes itself afterwards.

## Command reference

```bash
revolut auth setup                          # one-time OAuth consent → store refresh_token
revolut auth status                         # report token validity (no secrets printed)

revolut expenses list --from <iso> --to <iso> [--state <state>] [--type <type>]
revolut expenses get <id>                   # full detail of one expense

revolut transactions list --from <iso> --to <iso> [--type <type>] [--account <id>]
revolut transactions get <id>

revolut receipts download <expenseId> --out <dir> [--receipt <id>]

revolut accounts list
revolut categories list                     # accounting categories (mapping reference)
revolut tax-rates list                      # VAT rates (reference)
```

Global flags (before the subcommand): `--sandbox` targets the sandbox host;
`--pretty` renders a human table instead of JSON.

- `--from` / `--to` take ISO dates or date-times (`2026-01-01`). `list` commands
  **auto-paginate** the whole window (no cursor handling needed).
- `expenses list --state` enum: `missing_info` (= UI "Information required"),
  `awaiting_review`, `reverted`, `pending_reimbursement`, `refund_requested`,
  `refunded`, `approved`, `rejected`.
- `--type` enum (expenses & transactions): `atm`, `card_payment`, `fee`,
  `transfer`, `external`, `mileage_reimbursement`.

## Output

`list` commands print `{ "<resource>": [ … ] }` — the API's native JSON,
snake_case, verbatim. `get` prints the single object. Errors go to **stderr**
with a non-zero exit code (no partial JSON on stdout). Pipe to `jq` to shape it.

## Examples

```bash
# Expenses still needing info for January 2026 (the receipt-attach target set)
revolut expenses list --state missing_info --from 2026-01-01 --to 2026-02-01

# Compact triage view: date, merchant, amount, has-receipt, description
revolut expenses list --state missing_info --from 2026-01-01 --to 2026-02-01 \
  | jq -r '.expenses[] | [.expense_date, .merchant,
      (.spent_amount.amount|tostring)+" "+.spent_amount.currency,
      (if (.receipt_ids|length)>0 then "receipt" else "NO-receipt" end),
      (.description // "—")] | @tsv'

# Full detail of one expense (merchant, splits, category, tax_rate, receipt_ids…)
revolut expenses get 8f3c1e2a-1b4d-4c9a-9f21-7a6b5c4d3e2f

# Download the receipt(s) already attached to an expense
revolut receipts download 8f3c1e2a-… --out /tmp/revolut-receipts

# Category / tax-rate references (to map a record's category to Revolut's)
revolut categories list
revolut tax-rates list

# Sandbox + table output
revolut --sandbox --pretty transactions list --from 2026-01-01 --to 2026-02-01
```

## Per-expense fields worth knowing (from `expenses list` / `get`)

| Field | Meaning |
|---|---|
| `id` | expense id (feed to `expenses get` / `receipts download`) |
| `transaction_id` | the underlying transaction (browser deep-link key) |
| `merchant`, `expense_date`, `spent_amount {amount,currency}` | matching terms |
| `description` | `null` → no remark yet |
| `receipt_ids` | `[]` → no receipt attached yet |
| `splits[].category`, `splits[].tax_rate` | `null` → not categorized |

## Gotchas

- ❌ **Don't expect it to upload/edit** — read-only API. Writing is browser-only.
- ❌ **Don't require strict amount equality in foreign currency** — Revolut shows
  the card amount (commission/FX included), which can differ from an invoice's
  EUR figure. Compare loosely; document the gap downstream.
- ❌ **Don't re-list to "find what's done"** — once a receipt+description are sent
  in the UI, the expense leaves `missing_info`, so `--state missing_info` already
  excludes finished ones for free.
- If a command errors, read **stderr** — don't guess. Auth errors point to
  `revolut auth setup`.

## See also

- `revolut-receipt-attach-cli` — uses this CLI for inventory, Playwright for upload.
- `packages/revolut-cli/README.md` — install, auth, client regeneration.
- `accountant-cli` — the local YAML validator and `accountant config` reference (different tool, different job).
- `workspace-configure` — whether Revolut is enabled and its environment live in `accountant.yaml` (`providers.revolut`); credentials never do, they stay in this CLI's own store (`revolut auth setup`).
