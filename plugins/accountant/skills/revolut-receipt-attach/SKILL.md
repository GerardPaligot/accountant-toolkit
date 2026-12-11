---
name: revolut-receipt-attach
description: Use this skill to attach receipt files to Revolut Business transactions through a Chromium driven by Playwright MCP. It selects the records with `accountant receipt list --sync revolut:pending --status filed`, matches each one to a transaction that still needs expense information, reads the payload (source file, description, category) with `accountant receipt show <id> --for revolut --json`, uploads the file, fills the description and records the outcome with `accountant receipt sync set`. Trigger when the user wants to complete Revolut transactions with receipts, attach PDFs to Revolut, or push the receipt records to Revolut.
---

# Skill: attach receipts to Revolut Business transactions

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

## Overview

Drives the Revolut Business web interface (`business.revolut.com`) through Playwright MCP to attach receipt files to bank transactions. Tiime holds the books. Revolut holds the proofs on the bank side. The skill completes the transactions with status **"Terminée · Informations de la dépense requises"** ("Completed · Expense information required") with:

- the receipt file;
- a short **Description**;
- a **Catégorie** (category) only when the mapping names one.

> Quoted French strings in this skill ("Dépenses", "Charger", "Envoyer", ...) are Revolut Business UI labels that Playwright must match exactly. Do not translate them. English glosses are given in parentheses on first use. The selectors were validated on the French UI only: see "UI language" before driving an account in another language.

The `accountant` CLI owns the records. The skill reads them through `receipt list` and `receipt show --for revolut`, and writes only through `receipt sync set` and `receipt sync batch`. It never reads or edits the files under `receipts/`.

The sibling skill `revolut-receipt-attach-cli` replaces the browser inventory (Step 3) with the `revolut` CLI and reuses the upload helpers below.

## When to use

- The records are filed (`receipt-describe`, then `receipt-enrich` if needed).
- Revolut transactions still show "Informations de la dépense requises".
- The user wants the bank side documented for internal use or a tax audit.

**Do not use for** internal transfers, direct debits (social contributions, insurance, bank subscription) or bank fees. They have no receipt to attach.

## Prerequisites

1. **Playwright MCP** configured and started.
2. **Revolut Business tab** open and logged in in the driven Chromium.
3. **"Dépenses" (Expenses) module enabled** in Revolut Business. Otherwise a "Set up Expenses" button appears instead of the normal flow. The user enables it once in the UI.
4. **Revolut enabled**: the preamble shows `revolut=enabled`. Otherwise stop and offer `accountant config set providers.revolut.enabled true` through `workspace-configure`. Settled decisions: `accountant config get decisions --json`.

> **Output language**: the Description is addressed to the accountant. The `comment` field of `show --for revolut` is an English template: write it in `output_language`. Revolut category names stay as they are.

> **Logged-in session**: Revolut Business holds sensitive banking data. Work with local commands and Playwright only, and do not bring other data sources or web pages into the same session. Do not look up exchange rates online: the amount the bank charged is the one that counts.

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
- `sync batch` exits 1 (or 5 when an id is unknown) as soon as one line fails, but the valid lines are applied. Read `results[]` (pass `--json`) and fix only the failed lines. Re-sending a line already applied is harmless.
- Never mark a record synced before Revolut has confirmed the upload (see "Idempotency and crash recovery").
- Under `every_write`, approving an upload also approves recording its outcome. Never ask separately for the `sync set` that follows a confirmed upload.

## Procedure

### Step 1. Bootstrap

Run `project-bootstrap` if the session is new.

### Step 2. Select the records

```bash
accountant receipt list --sync revolut:pending --status filed --json --fields id,document.date,merchant.name,merchant.trade_name,amounts.total_incl_tax,amounts.currency,fx.settlement_amount,fx.rate
```

- Leave `revolut:blocked` records out unless the user asks to retry them (`accountant receipt list --sync revolut:blocked --json`; `receipt show <id> --for revolut --json` gives the blocker in `sync.blocker`).
- Records pending but not filed are not ready: point the user to `receipt-enrich`.
- Synced records are done. A re-run never attaches them again.

### Step 3. Inventory the transactions

1. Navigate to `https://business.revolut.com/transactions` and walk the history (see "Navigation").
2. List the transactions with status "Informations de la dépense requises".
3. Match each one to a record (see "Matching rules").
4. Sort them into four buckets: unique match, transaction with no record (orphan), several candidates, and pending record with no open transaction. The last bucket may hold records a crashed run already attached: see "Idempotency and crash recovery".

### Matching rules

These rules are the same in `revolut-receipt-attach-cli`.

- **Date**: the transaction date is within 2 days of `document.date`.
- **Merchant**: similar to `merchant.trade_name` or `merchant.name`.
- **Amount, company-currency record**: the amount Revolut charged matches `amounts.total_incl_tax` within 0.01.
- **Amount, foreign-currency record**: `amounts.total_incl_tax` and `amounts.currency` match Revolut's original-currency amount within 0.01. The detail panel shows it next to the amount charged. When `fx.settlement_amount` is set, it must also match the amount charged within 0.01.
- **No original amount visible**: compare the amount charged with `fx.settlement_amount`. If that is null too, compare it with `amounts.total_incl_tax × fx.rate`, within the relative tolerance `fx_tolerance_rel` of `receipt show <id> --for revolut --json`. Never hard-code a tolerance. A pair matched this way needs the user's confirmation, one pair at a time.
- **One to one**: each transaction is assigned to at most one record per run, and each record to at most one transaction. More than one candidate on either side: ask the user, or block the records with "ambiguous match".
- **One receipt for several debits, or several receipts for one debit**: ask the user. Never split or merge on your own.
- **Settlement learnt from the bank**: for a matched foreign-currency record with a null `fx.settlement_amount`, the amount charged is the settlement. Collect these amounts and store each one before the record's `sync set`:

```bash
echo '{"fx_settlement": {"amount": 99.36, "source": "bank"}}' | accountant receipt enrich <id> --input - --json
```

  `enrich fx_settlement` keeps the record filed and clears the Tiime question. A record whose amount the user does not confirm stays pending; the rest of the batch goes on.

### Step 4. Read each payload

```bash
accountant receipt show <id> --for revolut --json
```

- `file`: the source file, relative to the workspace. Pass its absolute path to the upload. The real extension (`.pdf`, `.jpg`, ...) is in the name.
- `comment`: the Description template.
- `label`: the Revolut category to select. `null` keeps the category Revolut detected.
- `review.blockers` not empty: do not attach. For `file_missing` or `duplicate`, record a blocker (Step 7).
- `review.warnings`: mention them in the recap.

### Step 5. Recap and validation

Present:

- transactions to complete;
- unique matches;
- ambiguous transactions (several candidate records, user arbitration);
- transactions with no record (orphans).

Wait for explicit validation before any change. The preamble's confirmation level sets how often to ask afterwards.

A decision the user takes during the batch (an orphan, a personal expense) applies to this run when the payload stays as it is. If it would change the payload, block the record with the question as the reason. After the batch, record the decision with `workspace-configure`, then re-judge the affected records through `receipt-enrich` (they show `stale_judgment`).

### Step 6. Per transaction: upload, describe, record

Run Phases A to C (see "Upload flow" and "Reusable helpers"). `openDialog` returns the number of receipts already attached: when it is not 0, or `null` (unknown), do not open the chooser and see "Idempotency and crash recovery". Once the status turns to plain "Terminée", record it right away, before the next transaction:

```bash
accountant receipt sync set <id> --provider revolut --state synced --external-ref <viewId> --note "<description>"
```

The external ref is the `viewId` in the URL of the open panel (`openDialog` returns it). `revolut-receipt-attach-cli` stores the same kind of ref.

### Step 7. Record blockers and skips

- **Blocked** (several candidates, upload failure, source file missing): `accountant receipt sync set <id> --provider revolut --state blocked --blocker-reason "<reason>" --requested-action "<action>"`.
- **Skipped** (the user decides this receipt never goes to Revolut): `accountant receipt sync set <id> --provider revolut --state skipped --note "<why>"`.
- Several at once: `accountant receipt sync batch --input - --json` with one NDJSON line per record, for example `{"id":"rcp_0123456789ab","provider":"revolut","state":"skipped","note":"paid in cash"}`. Each line applies on its own. Read `results[]` for the lines that failed. Record each synced transaction with its own `sync set` right after its upload.
- Transactions without a record (direct debits, transfers, receipts still to provide) have no record to carry a state. Report them in the recap. Record a lasting position as a decision with `workspace-configure`.

### Step 8. Stop rules

Stop and record a blocker, or report, if:

- a non-recurring debit has no candidate record;
- more than one candidate matches within 0.01 on either side (see "Matching rules");
- the "Dépenses" module is not enabled ("Set up Expenses" visible);
- the upload fails or Revolut shows a network error;
- the Revolut session expires.

**Never** attach a file to a transaction without a match under "Matching rules" (date, amount, merchant).

## Idempotency and crash recovery

- **Re-runs.** Step 2 selects `revolut:pending` only. A synced record is never attached again. Revolut also drops completed transactions from "Informations de la dépense requises".
- **Crash between the upload and `sync set`.** The transaction has the receipt but the record is still pending. On the next run, the transaction no longer shows "Informations de la dépense requises", so the record lands in the fourth bucket (pending record with no open transaction). Search the whole history, all statuses, for a transaction within 2 days of `document.date` with the same amount (see "Matching rules"). Open it and compare the attached file with the record (name, date, amount). If it is the same document, run `sync set --state synced` with its `viewId` and do not upload again. If you are not sure, ask the user.
- **Uploads are the risky step.** Each upload adds a receipt to the expense. Never upload to a transaction that already has one, or whose receipt count is unknown, without the user's agreement.
- **Corrections.** If a record changed after its push, `show --for revolut` returns a `pushed_fingerprint_now` that differs from `sync.pushed_fingerprint`. With the user's agreement, update the Description in Revolut, then run `sync set --state synced --external-ref <same ref>`: it refreshes the fingerprint and needs no force. A null `sync.pushed_fingerprint` (records migrated from v1) means unknown, not changed: do not re-push on that alone. A new bundled mapping (`mapping_version`) or a label override is not a record change either.
- **`--force --reason`** is only for a correction the user confirms: the receipt was attached to the wrong transaction (new external ref), or the record must leave synced. The CLI logs the reason in the record notes. Never use it to get past an error.

## Navigation

- **Transactions list**: `https://business.revolut.com/transactions`
- **Detail panel**: `aside.PageSide__Container-rui__sc-10nkgiu-0` (opens on the right when a row is clicked).
- **Open-panel URL**: `?viewId={uuid}&viewSide=sell`
- **Statuses**:
  - `Terminée`: nothing to do.
  - `Terminée · Informations de la dépense requises`: the target of this skill.
  - `Terminée · Prélèvement automatique` (direct debit): do not touch.
- **Table columns**: `Transaction / Date / Créé par / Statut / Compte / Montant`. Row selector: `tr` or `[role="row"]`. The row text holds merchant, date, creator, status, account and amount.

## Upload flow

**⚠️ Revolut changed its "Dépenses" UI in May 2026.** The sub-form became a full-screen dialog that replaces the detail panel. The flow below is validated on that UI. If the dialog is not found, the DOM changed again.

The flow takes 3 to 4 tool calls.

### Phase A: find the row, open the expense dialog, then the file chooser (1-2 evals)

1. **Press Home first** with `browser_press_key('Home')`. `window.scrollBy` does not work: the scroll is on `document.documentElement` and can stick at the bottom.
2. **Scroll-find the row** by text (merchant, date, amount). The virtual scroll unloads rows outside the viewport, so scroll slowly:
```js
const scroller = document.scrollingElement || document.documentElement;
let row = null;
for (let i = 0; i < 50; i++) {
  for (const r of document.querySelectorAll('[role="row"], tr')) {
    if (matchTerms.every(m => r.textContent.includes(m))) { row = r; break; }
  }
  if (row) { row.scrollIntoView({ block: 'center' }); break; }
  scroller.scrollTo({ top: scroller.scrollTop + 300, behavior: 'instant' });
  await new Promise(r => setTimeout(r, 500));  // 500ms+ lets the virtual scroll re-render
}
row.click();  // opens the right panel
await new Promise(r => setTimeout(r, 1500));
```
3. **Click "DépensesDonnées requises"** (concatenated text, no space). It opens a full-screen dialog with the sections "Reçus" (Receipts), "Description", "Catégorie comptable" (accounting category) and "Taux de TVA" (VAT rate).
4. **Count the receipts already attached** in "Reçus". Go on only when the count is 0.
5. **Click `input[type="file"][accept*="application/pdf"]` directly.** The dialog holds a hidden 1×1 px file input. Do not look for the visible "Charger" (Upload) button.

`openDialog` and `openChooser` (see "Reusable helpers") run these steps.

### Phase B: upload (1-2 tool calls)

```
browser_file_upload({ paths: ["<absolute path of file>"] })
```

⚠️ The file chooser sometimes closes too early (about half the time). If `browser_file_upload` fails with "can only be used when there is related modal state present", run:
```js
document.querySelectorAll('input[type="file"][accept*="application/pdf"]')[0].click();
```
then call `browser_file_upload` again.

To cancel an open chooser without uploading (wrong transaction, receipt already attached), call `browser_file_upload` with no `paths`: Playwright MCP closes the chooser and nothing is uploaded.

⚠️ The path must name the exact file: `setFiles` fails with `ENOENT` otherwise. Use `file` from the payload as is.

### Phase C: Description and "Envoyer" (1 eval)

The dialog stays open after the upload. Its layout depends on the OCR:

- Revolut filled the description: a **"Modifier"** (Edit) button next to "Description".
- Description empty: an **"Ajouter"** (Add) button next to "Description".
- Warning "Le reçu ne correspond pas au montant" ("the receipt does not match the amount", typical for foreign currency): the panel is taller and the button moves down.

One selector covers the three cases: text `Ajouter` or `Modifier`, top between 500 and 800, left > 1000.

```js
let descBtn = null;
for (const b of document.querySelectorAll('button')) {
  if (!b.offsetParent) continue;
  const t = b.textContent.trim();
  if (t !== 'Ajouter' && t !== 'Modifier') continue;
  const r = b.getBoundingClientRect();
  if (r.top > 500 && r.top < 800 && r.left > 1000) { descBtn = b; break; }
}
```

Then:

1. Click the button. A centered Description modal opens with a `<textarea>`.
2. Set its value with the native setter and dispatch `input` and `change`. This replaces an OCR value.
3. Click **"Enregistrer"** (Save) in the modal (`left < 800`, to avoid another "Enregistrer").
4. If `label` is not null, set "Catégorie comptable" to it. Otherwise leave the category alone.
5. Click **"Envoyer"** (Submit) at the top of the dialog (`top < 260, left > 700`).
6. Click **"Fermer"** (Close; `top < 120`). Back to the list.

The status turns from "Terminée · Informations de la dépense requises" to plain **"Terminée"**. That is the confirmation Step 6 waits for.

## UI language

The selectors were validated on the French Revolut Business UI (May 2026). The text matches (row statuses, "Dépenses", "Reçus", "Ajouter", "Modifier", "Enregistrer", "Envoyer", "Fermer") fail on another UI language. In that case:

- Rely on what does not depend on the language: the hidden file input (by its `accept` attribute), buttons by position and role, rows by amount and date.
- Take a snapshot of the panel and the dialog, read the labels in that language, and pass them to the helpers through their `labels` argument.
- Ask the user to confirm that label mapping before the first write. When a label does not match what the snapshot shows, stop and ask.

## Stable Playwright selectors (tested May 2026, French UI)

| Action | Selector |
|---|---|
| Transactions list | `tr` or `[role="row"]` whose text holds date and amount |
| Click a row | search by text (date, merchant, amount) |
| Detail panel | `aside.PageSide__Container-rui__sc-10nkgiu-0` |
| Close-panel button | `button` with exact text `"Fermer"` |
| Actions menu | `button` with exact text `"Plus"` |
| Open the expense dialog | `button` with concatenated text `"DépensesDonnées requises"` |
| Receipt file input | `input[type="file"][accept*="application/pdf"]` (after the expense dialog opens) |
| Description button | `Ajouter` / `Modifier`, top 500-800, left > 1000 |

⚠️ Revolut CSS classes are generated (`-rui__sc-XXXX-0` suffixes). Match by text or by semantic attributes (`accept`, `aria-label`).

## Reusable helpers

### Labels

Every helper takes the UI labels as an argument. The default is the French UI. For another language, pass the labels confirmed under "UI language".

```js
const FR = { expense: 'Dépenses', required: 'requises', receipts: 'Reçus', add: 'Ajouter', edit: 'Modifier', save: 'Enregistrer', submit: 'Envoyer', close: 'Fermer' };
```

### Helper A1: `openDialog` from the list (eval 1)

Scroll-finds the row, opens the panel and the expense dialog, and returns the number of receipts already attached. `receiptCount` is `null` when the "Reçus" section cannot be located: take a snapshot and count by eye before going on.

```js
async function openDialog(rowMatchTerms, L = FR) {
  // 1. Scroll-find the row (virtual scroll; press Home before calling)
  const scroller = document.scrollingElement || document.documentElement;
  let row = null;
  for (let i = 0; i < 50; i++) {
    for (const r of document.querySelectorAll('[role="row"], tr')) {
      if (rowMatchTerms.every(m => r.textContent.includes(m))) { row = r; break; }
    }
    if (row) { row.scrollIntoView({ block: 'center' }); break; }
    scroller.scrollTo({ top: scroller.scrollTop + 300, behavior: 'instant' });
    await new Promise(r => setTimeout(r, 500));
  }
  if (!row) return { status: 'row not found' };
  row.click();
  await new Promise(r => setTimeout(r, 1500));
  return openDialogFromPanel(rowMatchTerms, L);
}
```

### Helper A2: `openDialogFromPanel` from an open panel (eval 1, deep-link path)

Starts from a detail panel that is already open, for example after the deep link of `revolut-receipt-attach-cli`. It checks that the panel shows the expected amount, date and merchant first. On `panel mismatch`, fall back to `openDialog` from the list.

```js
async function openDialogFromPanel(expectedTerms, L = FR) {
  const panel = document.querySelector('aside');
  if (!panel || !expectedTerms.every(m => panel.textContent.includes(m))) return { status: 'panel mismatch' };
  const viewId = new URL(location.href).searchParams.get('viewId');
  // "DépensesDonnées requises" opens the full-screen expense dialog
  const open = [...document.querySelectorAll('button')].find(b => { const t = b.textContent.trim(); return t.startsWith(L.expense) && t.includes(L.required); });
  if (!open) return { status: 'expense button not found', viewId };
  open.click();
  await new Promise(r => setTimeout(r, 1500));
  // Count the receipts in the "Reçus" section: the smallest block holding its heading and the file input
  const heading = [...document.querySelectorAll('h1, h2, h3, h4, p, span, div')].find(e => e.children.length === 0 && e.textContent.trim() === L.receipts);
  let section = heading ? heading.parentElement : null;
  while (section && section !== document.body && !section.querySelector('input[type="file"]')) section = section.parentElement;
  const receiptCount = section && section !== document.body ? section.querySelectorAll('img, canvas, embed, object').length : null;
  return { status: 'dialog open', viewId, receiptCount };
}
```

### Helper A3: `openChooser` (eval 2)

Call it only when `receiptCount` is 0.

```js
function openChooser() {
  const input = document.querySelector('input[type="file"][accept*="application/pdf"]');
  if (!input) return 'file input not found';
  input.click();
  return 'file chooser ready';
}
```

If you need to back out once the chooser is open, cancel it with `browser_file_upload` and no `paths`.

### Tool call B: upload

```js
// Tool: browser_file_upload
{ paths: ["<absolute path of file>"] }
```

### Helper C: Description, "Envoyer", "Fermer" (eval 3)

```js
async function fillDescriptionAndSubmit(description, L = FR) {
  // 1. Description button: Ajouter (empty) or Modifier (OCR filled), top 500-800, left > 1000
  let descBtn = null;
  for (const b of document.querySelectorAll('button')) {
    if (!b.offsetParent) continue;
    const t = b.textContent.trim();
    if (t !== L.add && t !== L.edit) continue;
    const r = b.getBoundingClientRect();
    if (r.top > 500 && r.top < 800 && r.left > 1000) { descBtn = b; break; }
  }
  if (!descBtn) return 'description button not found';
  descBtn.click();
  await new Promise(r => setTimeout(r, 1000));
  // 2. Fill the textarea with the native setter + events
  const ta = document.querySelector('textarea');
  if (!ta) return 'textarea not found';
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, description);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  // 3. "Enregistrer" (Save) in the Description modal
  for (const b of document.querySelectorAll('button')) {
    if (b.textContent.trim() === L.save && b.getBoundingClientRect().left < 800) { b.click(); break; }
  }
  await new Promise(r => setTimeout(r, 1500));
  // 4. "Envoyer" (Submit) at the top of the dialog
  for (const b of document.querySelectorAll('button')) {
    const r = b.getBoundingClientRect();
    if (b.textContent.trim() === L.submit && r.width > 0 && r.top < 260 && r.left > 700) { b.click(); break; }
  }
  await new Promise(r => setTimeout(r, 2000));
  // 5. "Fermer" (Close)
  for (const b of document.querySelectorAll('button')) {
    const r = b.getBoundingClientRect();
    if (b.textContent.trim() === L.close && r.width > 0 && r.top < 120) { b.click(); break; }
  }
  return 'done';
}
```

About 25 seconds per transaction. The upload needs Playwright orchestration (`browser_file_upload`), not JS alone: trigger the chooser in an eval, upload at tool level, then continue in an eval.

## Special cases

- **Direct debits** (`Prélèvement automatique`): do not attach. A contract documents them. Mention them for the accountant if useful.
- **Orphan transaction** (debit with no record): the receipt has not been dropped in yet, it is a refund to adjust, or it is a personal expense on the company card. Report it for the user's decision.
- **Several candidate records** (same amount, same day): ask which one to attach, or block both with "ambiguous match". The other is probably a duplicate to settle on the record side.
- **One receipt for several debits, or several receipts for one debit** (split payment, instalments, a grouped invoice): ask the user.

## Anti-patterns

- ❌ Using `window.scrollBy(0, X)` or `window.scrollTo(0, 0)`. Use `browser_press_key('Home')` and `document.scrollingElement.scrollTo`.
- ❌ Looking for the "Charger" button. Click the hidden file input.
- ❌ Clicking "Ajouter" without the position constraint. The dialog has several (Description, "Catégorie comptable", "Taux de TVA").
- ❌ Clicking "Envoyer" before "Enregistrer" in the Description modal.
- ❌ Relying on a single `browser_file_upload` call.
- ❌ Attaching a file without a match under "Matching rules", or to a transaction that already has a receipt.
- ❌ Assigning one transaction to two records, or one record to two transactions, in the same run.
- ❌ Changing the category Revolut detected when `label` is null.
- ❌ Marking a record synced before the status turns to "Terminée".
- ❌ Looking up an exchange rate online. The amount the bank charged is the one that counts.
- ❌ Reading or editing the record files under `receipts/`. Use `receipt show --for revolut` and `receipt sync set`.

## Skill maintenance

Update when Revolut changes its DOM or its "Dépenses" workflow (split, multiple receipts). A new default category or Description belongs in `packages/accountant-cli/providers/revolut.yaml`, not in this skill.

## See also

- `revolut-receipt-attach-cli`: same goal, inventory through the `revolut` CLI.
- `tiime-receipt-upload`: the accounting side.
- `receipt-describe` and `receipt-enrich`: produce and complete the records.
- `project-bootstrap`: company context.
- `accountant config get decisions`: settled positions.
