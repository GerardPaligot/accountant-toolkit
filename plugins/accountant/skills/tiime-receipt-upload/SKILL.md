---
name: tiime-receipt-upload
description: Use this skill to push filed receipt records into Tiime through a Chromium driven by Playwright MCP. It selects the records with `accountant receipt list --sync tiime:pending --status filed`, reads each payload (mapped Tiime label, comment, amounts, FX block, review flags) with `accountant receipt show <id> --for tiime --json`, finds or uploads the document in Tiime, completes its metadata (date, amount, VAT, label, invoice number, intra-EU VAT number, company id) and records the outcome with `accountant receipt sync set`. Never saves the first document without human confirmation. Trigger when the user wants to upload receipts to Tiime, push receipts into Tiime, or complete Tiime from the receipt records.
---

# Skill: push receipt records into Tiime with Playwright

<!-- accountant-preamble:start v1 gated -->
> **Workspace configuration (run first, before anything else)**
>
> 1. This block requires accountant CLI >= 0.3.0. Run `accountant --version`. If the `accountant` command is not found, stop and ask the user to install the CLI. If it prints a version below 0.3.0, or rejects `--version` as an unknown option, the CLI is too old: stop and ask the user to update it to >= 0.3.0 (do not route to `workspace-configure`, which needs the same CLI). Later in the session, an "unknown command" error from any `accountant config` or `accountant receipt` subcommand means the same. Then run `accountant config check --quiet` (add `--workspace <dir>` if the workspace is known).
> 2. If the exit code is not 0, **stop**: this skill writes data and must not run on a missing or invalid configuration. Tell the user why (the stderr line of the check), then hand over to the `workspace-configure` skill. On exit code 3 run `accountant migrate` first (dry-run, then `--apply` once the user approves), then `workspace-configure`. Resume this skill only when the check exits 0.
> 3. Run `accountant config get --brief` and apply it for the whole session:
>    - **Workspace**: the `workspace:` line is `$WORKSPACE`. Pass `--workspace "$WORKSPACE"` to every `accountant` command, or run it from inside the workspace (resolution walks up to `accountant.yaml`). Never derive the path another way.
>    - **Language**: talk to the user in `conversation_language` (`match_user` = the user's own language); write every text addressed to an external service or to the accountant (Tiime, Revolut, notes) in `output_language`.
>    - **Expertise**: `explanation_depth=teach` = explain accounting terms and why each question is asked; `standard` = short context only; `terse` = no explanations unless asked.
>    - **Confirmation**: `every_write` = ask before every file write and external action (approving a push also approves recording its outcome: never ask separately for the `sync set` that follows a confirmed save); `external_writes` = ask before writes to external services (Tiime, Revolut) and before moving or deleting files; `batch` = one approval per batch, after summarising it.
>    - **Providers**: if `providers` shows `<name>=disabled`, do not run that provider's steps; tell the user it is off and how to enable it (`accountant config set providers.<name>.enabled true`).
>    - Facts about the company come from `accountant config get <key>`, never from parsing `PROJECT.md` (narrative only).
<!-- accountant-preamble:end -->

> Quoted French strings in this skill (menu items, field labels, buttons, placeholders) are Tiime UI texts that Playwright must match exactly. Do not translate them. English glosses are given in parentheses on first use.

## Overview

Drives the Tiime web interface (apps.tiime.fr) through Playwright MCP to push filed receipt records into Tiime supplier invoices. The bank sync usually creates the Tiime document already, so the skill mostly enriches existing documents and uploads only the missing ones.

The `accountant` CLI owns the records. The skill reads them through `receipt list` and `receipt show --for tiime`, and writes only through `receipt sync set` and `receipt sync batch`. It never reads or edits the files under `receipts/`.

## When to use

- The user has described receipts with `receipt-describe` and they are filed (no open critical alert, nothing left to complete).
- The user wants to fill in or correct Tiime documents from those records.
- A Chromium session logged in to Tiime is available to Playwright MCP.

**Do not use to** create a Tiime account, manage mileage expense reports (*Notes de frais → Trajets*, Expense reports → Trips), or push customer sales invoices (*Facturation*, Invoicing).

## Prerequisites

1. **Playwright MCP** configured and started in the current session.
2. **Tiime tab** open in the driven Chromium and logged in to the target company. Check with `browser_tabs(action: list)`.
3. **Tiime enabled**: the preamble shows `tiime=enabled`. Otherwise stop and offer `accountant config set providers.tiime.enabled true` through `workspace-configure`.
4. Settled decisions that may affect a label or a comment: `accountant config get decisions --json`.

> **Output language**: the comments written into Tiime ("Commentaire Facture", "Commentaire transaction bancaire") are addressed to the accountant. The `comment` field of `show --for tiime` is an English template; write it in `output_language`. Functional values (account numbers, Tiime label names such as HONORAIRES) stay as they are.

> **Logged-in session**: this skill drives a logged-in Tiime session. Work with local commands and Playwright only, and do not bring other data sources or web pages into the same session.

## Rules for every CLI call

- Add `--workspace "$WORKSPACE"` to every command (see the preamble). The examples below omit it for brevity.
- Add `--json` when you parse the output.
- Exit codes. On any non-zero exit, read stderr for the reason.
  - 0 ok.
  - 1 validation error, nothing written (for example an illegal sync transition, or `synced` without `--external-ref`). Fix the request from stderr.
  - 2 usage, IO, lock busy or no workspace. A lock busy error clears when the other command ends. Retry once, then report.
  - 3 v1 records present. Stop and tell the user to run `accountant migrate`.
  - 4 duplicate refused. `sync` commands do not return it. Report it if seen.
  - 5 id not found. Re-run `receipt list` and check the id.
  - 6 store blocked: a record cannot be loaded. Stop and do not retry. Run `accountant receipt check --all` and report its errors.
- If the CLI answers that `receipt` or one of its subcommands is an unknown command, it is too old. Stop and ask the user to update it to >= 0.3.0.
- `sync batch` exits 1 (or 5 when an id is unknown) as soon as one line fails, but the valid lines are applied. Read `results[]` (pass `--json`) and fix only the failed lines. Re-sending a line already applied is harmless: the same state is written again.
- Never mark a record synced before Tiime has confirmed the save (see "Idempotency and crash recovery").
- Under `every_write`, approving a push also approves recording its outcome. Never ask separately for the `sync set` that follows a confirmed save.

## Procedure

### Step 1. Bootstrap

Run `project-bootstrap` if the session is new.

### Step 2. Select the records

```bash
accountant receipt list --sync tiime:pending --status filed --json --fields id,document.date,merchant.name,amounts.total_incl_tax,amounts.currency,judgment.category
```

- Process the records in ascending date order.
- Leave `tiime:blocked` records out unless the user asks to retry them: `accountant receipt list --sync tiime:blocked --json` lists them, and `receipt show <id> --for tiime --json` gives the blocker in `sync.blocker`.
- Records still pending but not filed are not ready. `accountant receipt list --sync tiime:pending --json` shows them with their status. Point the user to `receipt-enrich` and do not push them.
- Synced records are done. A re-run never pushes them again.

### Step 3. Read each payload

```bash
accountant receipt show <id> --for tiime --json
```

The payload holds everything to push (see "Payload → Tiime fields"). Its `review` block decides what happens next.

- `review.blockers` not empty (`status_<status>`, `file_missing`, `duplicate`): do not push. For `file_missing` or `duplicate`, record a blocker (Step 8). For a status blocker, leave the record pending and report it.
- `review.questions` not empty: ask the user before pushing.
  - `corporate_tax_no`: the expense is not deductible. Ask whether to push it anyway.
  - `corporate_tax_conditional_undecided`: deductibility depends on a decision nobody has recorded. Ask for the arbitration. If the answer leaves the payload as it is, push the record in this run. If it would change the label, the comment or an amount, block the record with the question as the reason. After the batch, record the decision with `workspace-configure`, then re-judge the affected records through `receipt-enrich` (they show `stale_judgment`).
  - `fx_settlement_missing`: foreign currency without the amount charged in the company currency. See "Foreign currency".
  - If the user answers "hold", record a blocker with the question as the reason.
  - Collect the questions of the whole batch and ask them together in the recap (Step 4). A record waiting for an answer never holds back the others.
- `review.warnings`: open warning alerts. Mention them in the recap. They do not block.
- `label: null`: no default Tiime label. Keep the label Tiime suggests, or ask the user. The labels come from the bundled defaults, which the user can override per category with `providers.tiime.labels` in `accountant.yaml`.

### Step 4. Recap and validation

Present the batch: number of records, totals (`amount.total_incl_tax`, `amount.vat`), the records with blockers or questions, and the labels to apply. Wait for explicit validation before touching Playwright. The preamble's confirmation level sets how often to ask afterwards. Under `batch`, one approval covers the summarized batch.

### Step 5. Playwright connection

```
browser_tabs(action: list)
```

If there is no Tiime tab, stop and ask the user. Otherwise navigate to *Dépenses → Factures* (Expenses → Invoices).

### Step 6. Per record

#### 6.1 Find the document in Tiime

Locate the row by `date` + `company_amount` (the "Montant TTC" Tiime shows, within 0.01) + merchant name. The bank sync names the entry after the bank merchant, which may differ from `merchant.name`. Use the search box `getByPlaceholder('Rechercher dans mes factures...')` when the list is long.

Each Tiime document is assigned to at most one record per run. If two documents fit one record, or one document fits two records, ask the user, or block both records with "ambiguous match".

- **Found, receipt attached** (the panel shows a PDF canvas, or an `<img>` with a `blob:` source): open the detail and enrich it (6.2). If its fields already match the payload, a previous run pushed it: record it as synced without editing (see "Idempotency and crash recovery").
- **Found, no receipt attached** (typically a "Document — ..." entry the bank sync created): attach `file` through the hidden `input[type=file]` of the action bar (see "Document named 'Document — ...'"), check the preview appears, then fill the fields (6.2).
- **Absent, source file available**: upload `file` (workspace-relative; pass its absolute path) through "Importer un document" (see "Manual PDF upload"). Check the "Demandes" (Requests) inbox first: an earlier run may have uploaded it already.
- **Absent, no source file**: report to the user. Do not invent a document.

"Fields match" means: "Date" equals `date`, "Montant TTC" equals `company_amount` within 0.01, "Facture n°" equals `document_number` (when not null), and "Commentaire Facture" is not empty.

#### 6.2 Open the detail

Click the row. A panel opens on the right with the PDF preview and the metadata form. **Always click "Voir plus"** (Show more) to expose the advanced fields ("Facture n°", IBAN, "SIREN/SIRET", "N° TVA intracommunautaire", "Montant en devise").

#### 6.3 Fill the fields

Fill the fields from the payload (see "Payload → Tiime fields"), then the two comment fields (see "Two comment fields"). Apply the label (see "Changing a Label").

#### 6.4 Stop rules

Stop and ask if:

- Tiime rejects a value (unknown label, non-standard VAT rate).
- A payload field has no clear Tiime counterpart, or Tiime shows a different company id or VAT number than the payload. Report it. If the record is wrong, the fix is a re-extraction with `receipt-describe`, never a Tiime-only edit.
- The expected selector is not found (the DOM changed).
- The Tiime session expires (login screen).

**Never fabricate a value.** Stopping ten times is better than polluting the books.

#### 6.5 First document step by step

For the first document of the batch, whatever the confirmation level (this overrides `batch`):

1. Show the user the panel state (filled versus empty fields).
2. List the proposed changes.
3. Wait for explicit validation before filling.
4. Fill the fields (`browser_fill_form` or targeted `browser_type`).
5. Do not click "Valider" (Confirm) before the user confirms.
6. Then continue on autopilot, stopping at every ambiguity.

#### 6.6 Save and record

1. Click "Valider" in the footer (see "Lifecycle of a document edit").
2. Check the save took: the footer disappears and the values stay after closing and reopening the panel.
3. Check the receipt is attached: the panel shows a PDF canvas or a `blob:` image preview. Without it, the record is not synced: attach the file (6.1) or record a blocker.
4. Record it right away, before the next document:

```bash
accountant receipt sync set <id> --provider tiime --state synced --external-ref <tiime-document-id> --note "<what was done>"
```

The external ref is the document id from the Tiime URL of the open detail panel. If none is visible, use the full URL.

### Step 7. Batch recap

Report:

- documents enriched, with invoice number and label;
- documents set aside, with the reason;
- anomalies for the accountant (label that does not match `gl_account`, VAT to adjust).

### Step 8. Record blockers and skips

- **Blocked** (document not found, label to create, arbitration needed, source file missing): `accountant receipt sync set <id> --provider tiime --state blocked --blocker-reason "<reason>" --requested-action "<action>"`.
- **Skipped** (the user decides this record never goes to Tiime): `accountant receipt sync set <id> --provider tiime --state skipped --note "<why>"`.
- Several at once: `accountant receipt sync batch --input - --json` with one NDJSON line per record, for example `{"id":"rcp_0123456789ab","provider":"tiime","state":"blocked","blocker_reason":"label to create","requested_action":"create the label in Tiime"}`. Each line applies on its own. Read `results[]` for the lines that failed. Use the batch for blockers and skips. Record each synced document with its own `sync set` right after its save, so a crash loses at most one.

## Idempotency and crash recovery

- **Re-runs.** Step 2 selects `tiime:pending` only. A synced record is never pushed again.
- **Crash between the save and `sync set`.** Tiime holds the data but the record is still pending: a pending record whose Tiime document is already filled. On the next run, 6.1 finds the document. If its fields match the payload and the receipt is attached, record it as synced with its document id and do not edit or upload again. If only some fields match, or the receipt is missing, finish the enrichment: setting a field to the same value is harmless.
- **Uploads are the risky step.** "Importer un document" creates a new document each time. Before any upload, search the invoice list and the "Demandes" inbox for the file. If you are not sure whether an earlier run uploaded it, ask the user instead of uploading.
- **Retrying a blocked record.** When `sync.blocker.reason` mentions an upload (for example "uploaded, waiting for Tiime OCR"), never upload again unless the user explicitly agrees. Look for the document in "Demandes" and in the invoice list, starting from `sync.external_ref` when it is set.
- **Corrections.** If a record changed after its push, `show --for tiime` returns a `pushed_fingerprint_now` that differs from `sync.pushed_fingerprint`. With the user's agreement, update the Tiime document, then run `sync set --state synced --external-ref <same ref>`: it refreshes the fingerprint and needs no force. A null `sync.pushed_fingerprint` (records migrated from v1) means unknown, not changed: do not re-push on that alone. The fingerprint leaves out the label and the comment, so a new bundled mapping (`mapping_version`) or a label override is not a record change either.
- **`--force --reason`** is only for a correction the user confirms: the Tiime document was deleted or replaced (new external ref), or the record must leave synced. The CLI logs the reason in the record notes. Never use it to get past an error.

## Payload → Tiime fields

| Tiime field | Payload (`show --for tiime`) | Notes |
|---|---|---|
| "Nom du document" (Document name) | `merchant.trade_name`, else `merchant.name` | Often pre-filled from OCR. Rename a "Document — ..." entry. |
| **"Date"** | `date` | Displayed as a French long date ("1 avril 2026"). See "Datepicker". |
| **"Date d'échéance"** (Due date) | case by case | Direct debit already paid: the debit date. Card payment: leave empty or copy `date`. |
| **"Intitulé"** (Title) | `merchant.name` | Pre-filled by Tiime. |
| **"Montant TTC"** (Amount incl. tax) | `company_amount` | Equals `amount.total_incl_tax` in the company currency. |
| **"Total TVA"** (Total VAT) | `amount.vat` | `total_incl_tax − total_excl_tax`, in the document currency. Tiime reads it in the company currency: for a foreign record see "Foreign currency". |
| **"Facture n°"** (Invoice no.) | `document_number` | Optional for till receipts. |
| **"Montant en devise"** (Foreign amount) | `amount.total_incl_tax` when `fx` is not null | Currency in `amount.currency`. |
| **"SIREN/SIRET"** | `merchant.siret`, else `merchant.siren` | Leave empty when both are null. |
| **"N° TVA intracommunautaire"** | `merchant.vat_number` | Includes its country prefix. |
| IBAN | not carried | Ignore unless the user asks. |
| **"Label"** | `label` | `null`: keep Tiime's suggestion or ask. See "Changing a Label". |
| **"Commentaire Facture"** | `comment`, in `output_language` | One sentence, 10-15 words. |
| **"Commentaire transaction bancaire"** | short form of `comment` | Inline on `/account/transactions`. See "Two comment fields". |

When no Tiime label fits `gl_account`, pick the least wrong one and name the account in the comment for the accountant ("account <gl_account>", in `output_language`).

## Two comment fields

Tiime has two separate comment fields. Fill both.

| Field | Location | Selector | Visible from |
|---|---|---|---|
| **"Commentaire Facture"** | Invoice detail panel, under "Voir plus" | `getByPlaceholder('Ajouter un commentaire')` (textarea) | The document in `/expense/expense-invoice` |
| **"Commentaire transaction bancaire"** | Inline column of the transactions table | `tr.cdk-row input[placeholder="Ajouter un commentaire"]` | The list `/account/transactions` |

Tiime shows bank transactions with their own comment column, independent of the attached invoice. One invoice can be linked to several transactions, each with its own comment.

- The invoice comment is the accounting version.
- The transaction comment is a short triage version.
- For recurring charges (bank fees, insurance, SaaS subscriptions), always fill the transaction comment: the user mostly reads that list.

Use the `setBankTransactionComments` helper below. The `blur` event triggers the save. Check persistence after a page reload.

## Foreign currency

- `fx` holds the original amount and currency, the rate, `settlement_amount`, its `source` and `rate_date`. `company_amount` is the settlement amount in `company_currency`.
- Enter `amount.total_incl_tax` in "Montant en devise" and `company_amount` in "Montant TTC".
- `fx_settlement_missing` (`company_amount` is null): ask for the amount charged on the bank statement. Do not look up an exchange rate: the bank amount is the one that counts. Collect the answers for the whole batch, store each with `enrich fx_settlement`, then re-read the payload and push:

```bash
echo '{"fx_settlement": {"amount": 99.36, "source": "user"}}' | accountant receipt enrich <id> --input - --json
```

  Use `"source": "bank"` when the amount comes from a bank export, `"user"` when the user reads it out. The record stays filed and the question clears. A record still without an amount stays pending; the rest of the batch goes on.
- "Total TVA" is in the company currency. VAT charged abroad is usually not recoverable: when `vat_recoverable` is 0 or null, leave "Total TVA" at 0 and flag it in the comment. When it is recoverable, convert `amount.vat` with the ratio `company_amount / amount.total_incl_tax`, round to the cent, and show the figure to the user before saving.

## Tiime UI label glossary (French UI text → English gloss)

Playwright selectors use the exact French strings. Glosses for reference only:

| UI string | Meaning |
|---|---|
| Nom du document / Intitulé | Document name / Title |
| Date / Date d'échéance | Date / Due date |
| Montant TTC / Total TVA | Amount incl. tax / Total VAT |
| Facture n° / Montant en devise | Invoice no. / Amount in foreign currency |
| SIREN/SIRET / N° TVA intracommunautaire | Company ids / Intra-EU VAT number |
| Label / Commentaire Facture / Commentaire transaction bancaire | Label / Invoice comment / Bank transaction comment |
| Ajouter un commentaire / Aucune information | Add a comment / No information (placeholders) |
| Importer un document / Voir plus / Voir moins | Import a document / Show more / Show less |
| Ajouter un label / Créer le label | Add a label / Create the label |
| Valider / Annuler / Supprimer | Confirm / Cancel / Delete |

## Tiime navigation: stable landmarks

- **Invoice list URL**: `https://apps.tiime.fr/companies/{companyId}/expense/expense-invoice`
- **Menu**: *Dépenses → Factures* (selector `getByRole('link', { name: 'Factures' })`)
- *Dépenses* submenus:
  - **Factures** (Invoices): supplier invoices, the target of this skill.
  - **Notes de frais** (Expense reports): expenses advanced personally, to be reimbursed.
  - **Trajets** (Trips): mileage.
- **Routing**: paid with the company card → *Factures*. Paid with a personal card → *Notes de frais*.

## Lifecycle of a document edit

1. **Click the row**: the detail panel opens on the right with the PDF and the form.
2. **Click "Voir plus"** to expose all fields.
3. **Edit the fields**: after the first change, a footer appears with "Annuler / Valider".
4. **Click "Valider" in the footer**: it commits. The footer disappears and further edits remain possible.
5. **Click the close cross** at the top of the panel.
6. **Click the next document** for a new cycle.

> The footer "Valider" is the only validation button. There is no "Valider la facture" button further down.

> The PDF preview intercepts clicks on the table rows underneath. Close the panel with the cross before clicking another row.

> The close cross is the button whose `mat-icon` has `data-mat-icon-name === 't-ic_close-bold-filled'`, at `top < 50px` and width ≥ 30px. The DOM holds three close candidates and only this one closes the panel. The `tc_icon-close` icon near (1022, 52) does not. Reliable selector:
> ```js
> page.locator('button').filter({ has: page.locator('mat-icon[data-mat-icon-name="t-ic_close-bold-filled"]') }).first()
> ```

## Stable Playwright selectors (tested on Tiime, May 2026)

> Prefer `getByRole` / `getByLabel` / `getByPlaceholder` to generated CSS selectors.

| Action | Selector |
|---|---|
| Nav *Dépenses → Factures* | `getByRole('link', { name: 'Factures' })` (submenu unfolded) |
| Search in invoices | `getByPlaceholder('Rechercher dans mes factures...')` |
| Import a document | `getByRole('button', { name: 'Importer un document' })` |
| Click an invoice row | `getByRole('row', { name: '{date} {merchant}.' })` (short date such as "01 avr.") |
| Voir plus / Voir moins | `getByRole('button', { name: 'Voir plus' })` / `'Voir moins'` |
| Nom du document | `getByLabel('Nom du document')` |
| Date | textbox under the "Date" label (placeholder "Aucune information") |
| Date d'échéance | textbox under "Date d'échéance" |
| Intitulé | textbox under "Intitulé" |
| Montant TTC | spinbutton in the "Montant TTC" block |
| Total TVA | spinbutton in the "Total TVA" block |
| Facture n° | textbox under "Facture n°" |
| SIREN/SIRET | textbox under "SIREN/SIRET" |
| N° TVA intracommunautaire | textbox under "N° TVA intracommunautaire" |
| Invoice comment (on `/expense/expense-invoice`) | `textarea` with `getByPlaceholder('Ajouter un commentaire')` |
| Bank transaction comment (on `/account/transactions`) | `tr.cdk-row input[placeholder="Ajouter un commentaire"]` |
| Label selector | `app-label-selector button.label-button` (data-cy `label__btn-add`): opens an overlay `.cdk-overlay-pane.tiime-overlay-panel` with 5 suggestions and a free search |

⚠️ Snapshot refs (`e2210` and so on) change between snapshots. Take a fresh snapshot before each action and use accessible selectors.

### Changing a Label

The **Label** column shows either a Tiime label or, when none is attached, a category guessed by OCR (LOCATIONS DIVERSES and so on).

The selector has two states:

- **No label attached**: `app-label-selector button.label-button[data-cy="label__btn-add"]` (text "Ajouter un label"). Click it to open the picker.
- **Label attached**: `app-label-chip[data-cy="label__btn-edit"]`. Click the chip to open the picker in edit mode.

Test the chip first, then the button.

1. Click the opener.
2. An overlay `.cdk-overlay-pane.tiime-overlay-panel` opens with a **Suggestions** section (5 labels) and a free-search `<input>`.
3. Type a fragment of the label name to filter (the options match on the label name as written in Tiime).
4. Click the `<span class="right-padded">` holding the target label. The click propagates to the clickable parent row.
5. The overlay closes and `app-label-selector` shows the label initials and name.
6. The "Annuler / Valider" footer appears. Validate as for the other edits.

### Creating a new Label

If the label does not exist, the picker offers **"Créer le label"**. Create a label only after the user confirms its exact name.

1. Open the picker.
2. Type the exact label name.
3. If nothing matches, the overlay shows one item, "Créer le label". Click it.
4. Tiime creates the label and applies it to the current document.
5. Validate in the footer.

The new label is then available for every document of the company: create it on the first document of a series and pick it by search on the next ones.

### Datepicker: opening and navigation

The trigger is `app-document-date-metadata > .datepicker-trigger` (a `<span>`, not a button). A direct JS click works.

Once open, the calendar exposes:

- `button[aria-label="<day> <month> <year>"]` for each day, with French month names ("6 janvier 2026" = 6 January 2026);
- `.mat-icon.tiime-mat-calendar-previous-button` and `...next-button` for navigation. They are icons, not buttons: click them directly. The calendar always opens on the current month.

⚠️ With the calendar open, the backdrop intercepts native Playwright clicks (TimeoutError "intercepts pointer events"). Use `browser_evaluate` with a JS `click()`.

### Datepicker: multi-year view (corrupted dates such as "0006")

Three views: `mat-month-view` (days), `mat-year-view` (months), `mat-multi-year-view` (24 years per page).

- **Period button**: `<div class="mat-calendar-period-button" role="button">`, not a `<button>` (`document.querySelector('.mat-calendar-period-button')`). Each click goes up one level.
- **Next page**: `.tiime-mat-calendar-next-button` (an icon) advances 24 years. From 0006 to 2026 takes about 84 clicks:
```js
for (let i = 0; i < 84; i++) { next.click(); await new Promise(r => setTimeout(r, 30)); }
```

Then click the year (`button[aria-label="2026"]`), the month (`button[aria-label="janvier 2026"]`) and the day (`button[aria-label="6 janvier 2026"]`).

### Deleting a document in Tiime

Delete only after the user confirms (duplicate, empty row).

1. Click the row to open the detail panel.
2. Click the actions button `button[data-cy="document-informations__btn-actions"]` (icon `t-ic_more-material-filled`, top of the panel).
3. A menu opens with one option, **"Supprimer"** (`.mat-mdc-menu-item`).
4. A confirmation dialog opens (`mat-dialog-container`, "Êtes-vous sûr de vouloir supprimer 'X' ?").
5. Click "Supprimer" in the dialog, not "Annuler".

If the deleted document was the external ref of a synced record, the record needs a forced correction (see "Idempotency and crash recovery").

### Manual PDF upload (document absent from Tiime)

For documents outside the bank flow (personal payments, invoices paid by transfer):

1. Navigate to `/expense/expense-invoice`.
2. Click **"Importer un document"** at the top of the table.
3. A file chooser opens. Playwright MCP reports `Modal state: [File chooser]`.
4. Call `browser_file_upload({ paths: ["<absolute path of file>"] })`.
5. Tiime runs its OCR, which can take minutes.

⚠️ The upload may land in a separate OCR inbox (the "Demandes" counter on the home page goes up) and not appear in `/expense/expense-invoice` for a while. Do not mark the record synced on the upload alone. Record a blocker, with the Tiime document id as external ref when one is visible, and finish the enrichment on a later run:

```bash
accountant receipt sync set <id> --provider tiime --state blocked --external-ref <tiime-document-id> --blocker-reason "uploaded, waiting for Tiime OCR" --requested-action "check the Demandes card in Tiime, then re-run"
```

The record stays out of `tiime:pending` until the user asks to retry `tiime:blocked`. On that retry, never upload again without the user's explicit agreement.

### Overwrite or preserve the existing comment

- **Set if empty** (default): write the comment only when the field is empty. This keeps a comment the user typed by hand.
- **Overwrite**: replace the existing comment. Use it for comments Tiime generated automatically, or comments that do not follow the workspace conventions, after the user agrees.

### URL filters and sort

Tiime rewrites the invoice list URL with default parameters:

- `?sort=metadata.date:desc` (forced; `metadata.created_at:desc` is not supported);
- `&accountable=true&with_total_amount=true&with_total_amount_excluding_taxes=true`.

Documents without a total (amount 0, OCR pending) are filtered out of the default view and the URL cannot remove the filter. Use the UI, or accept that the script does not see them.

### Document named "Document — ..."

Tiime created the entry from the bank sync. A receipt may still be attached: the preview is then an `<img>` with `src="blob:..."`, not a PDF canvas. If no receipt is attached, attach `file` through the hidden `input[type=file]` of the action bar (Playwright `setInputFiles` bypasses `display:none`) and wait for the preview. In both cases rename the entry with a business name (`<input formcontrolname="name">`).

## Best practices

1. **Chain edits in one JS eval** (set values → Valider → close → next row). It is much faster than separate `browser_click` calls.
2. **Use the native value setter** on `<input>` and `<textarea>` (`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set`), then dispatch `input`, `change` and `blur`. Otherwise the Angular form does not see the change and the footer does not appear.
3. **The date input is read-only**: use the datepicker, not `fill()`.
4. **A host security hook, if you run one, can block `browser_evaluate`** when the code holds a number that looks like fetched data (false positive). Rephrase the comment without the number.
5. **Label series**: create a new label on the first document, then pick it by search on the next ones.
6. **Old documents**: start from the oldest with `?sort=metadata.date:asc`. Tiime rewrites the URL to `desc`, but the initial sort stays until the next reload.

## Observed anti-patterns

- ❌ Clicking a `tr.cdk-row` while the preview panel is open. Close the panel first with the `t-ic_close-bold-filled` cross.
- ❌ Reusing snapshot `eXXXX` refs between two interactions.
- ❌ Clicking `tc_icon-close` as the panel close cross.
- ❌ Looking for a second validation button after the footer "Valider".
- ❌ Looking for a `<button>` as the datepicker period button. It is a `<div role="button">`.
- ❌ Looking up an exchange rate online. Ask the user for the bank amount: it is the one that counts.
- ❌ Filling only the invoice comment and leaving the bank transaction comment empty.
- ❌ Marking a record synced before Tiime confirmed the save, without an attached receipt, or after an upload still waiting for OCR.
- ❌ Uploading again without searching Tiime first, or after a blocker that mentions an upload without the user's agreement.
- ❌ Reading or editing the record files under `receipts/`. Use `receipt show --for tiime` and `receipt sync set`.
- ❌ Correcting a company id or amount in Tiime only. Fix the record through `receipt-describe`, then push.

## Reusable pattern: `processPiece` helper

Chains click row → "Voir plus" → set fields → "Valider" → close in one `browser_evaluate`. It writes the comment only when the field is empty.

```js
async function processPiece(rowMatch, intraEuVat, comment) {
  // 1. Click row by text match
  for (const r of document.querySelectorAll('tr.cdk-row')) {
    if (rowMatch.every(m => r.textContent.includes(m))) { r.click(); break; }
  }
  await new Promise(r => setTimeout(r, 700));
  // 2. "Voir plus" (Show more)
  for (const b of document.querySelectorAll('button')) {
    if ((b.textContent || '').trim().startsWith('Voir plus')) { b.click(); break; }
  }
  await new Promise(r => setTimeout(r, 400));
  // 3. Set intra-EU VAT number + comment (only if empty)
  const inpSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  document.querySelectorAll('app-document-string-metadata').forEach(el => {
    const input = el.querySelector('input');
    if (input && el.textContent.includes('TVA intracommunautaire') && !input.value && intraEuVat) {
      inpSetter.call(input, intraEuVat);
      ['input','change','blur'].forEach(e => input.dispatchEvent(new Event(e, { bubbles: true })));
    }
  });
  const ta = document.querySelector('textarea[placeholder*="ommentaire"]');
  if (ta && !ta.value && comment) {
    taSetter.call(ta, comment);
    ['input','change','blur'].forEach(e => ta.dispatchEvent(new Event(e, { bubbles: true })));
  }
  await new Promise(r => setTimeout(r, 500));
  // 4. "Valider" (Confirm) + close
  for (const b of document.querySelectorAll('button')) {
    if (b.textContent.trim() === 'Valider') { b.click(); break; }
  }
  await new Promise(r => setTimeout(r, 700));
  for (const b of document.querySelectorAll('button')) {
    const ic = b.querySelector('mat-icon');
    const iconName = ic ? ic.getAttribute('data-mat-icon-name') : null;
    const rr = b.getBoundingClientRect();
    if (iconName === 't-ic_close-bold-filled' && rr.top < 50 && rr.width > 30) { b.click(); break; }
  }
  await new Promise(r => setTimeout(r, 500));
}
```

About 2-3 seconds per document. It enriches the invoice on `/expense/expense-invoice` only. Add a pass of the next helper for the bank transaction comments. Run `sync set` for each document once its save is confirmed, not once per batch of evals.

## Reusable pattern: `setBankTransactionComments` helper

Fills the inline comment of bank transactions on `/account/transactions`:

```js
// On /account/transactions
async function setBankTransactionComments(targets) {
  // targets = [{ match: ['12 janv.', '-35,00', 'Example SaaS plan'], comment: '...' }, ...]
  const inpSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const results = [];
  for (const t of targets) {
    const rows = Array.from(document.querySelectorAll('tr.cdk-row'));
    const row = rows.find(r => t.match.every(m => r.textContent.includes(m)));
    if (!row) { results.push({ match: t.match.join(' / '), status: 'not found' }); continue; }
    const input = row.querySelector('input[placeholder="Ajouter un commentaire"]');
    if (!input) { results.push({ status: 'no input' }); continue; }
    if (input.value) { results.push({ status: 'already filled', existing: input.value }); continue; }
    inpSetter.call(input, t.comment);
    ['input', 'change', 'blur'].forEach(e => input.dispatchEvent(new Event(e, { bubbles: true })));
    await new Promise(r => setTimeout(r, 350));
    results.push({ match: t.match.join(' / '), status: 'set' });
  }
  return results;
}
```

About 400 ms per transaction, no detail panel needed.

## Skill maintenance

Update when Tiime changes its DOM or a new OCR quirk appears. A new default label or comment belongs in `packages/accountant-cli/providers/tiime.yaml`, not in this skill.

## See also

- `receipt-describe`: produces the records.
- `receipt-enrich`: completes them until they are filed.
- `revolut-receipt-attach`: the bank side.
- `project-bootstrap`: company context.
- `workspace-configure`: enables Tiime, records decisions.
- `accountant receipt show <id> --for tiime --json`: the payload this skill pushes.
