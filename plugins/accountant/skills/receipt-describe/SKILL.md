---
name: receipt-describe
description: Use this skill to analyze new company receipts and invoices waiting in the `$WORKSPACE/receipts/` inbox, or to re-extract or re-judge an existing record. Runs two passes through the `accountant receipt` CLI (extraction with `receipt add`, judgment with `receipt judge`); the CLI files the document, writes the record and refreshes the index. Trigger when the user asks to analyze or process new receipts, drops files in the receipts folder, or asks to re-judge a receipt.
---

# Skill: describe receipts (extraction and judgment)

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

Each receipt goes through two model passes. The `accountant receipt` CLI validates and stores the output of both.

1. **Pass 1, extraction.** Read the document and emit facts only, as JSON. `accountant receipt add` validates the JSON, files the document under `receipts/YYYY-MM/` and writes the record.
2. **Pass 2, judgment.** Read the record's context bundle and emit the accounting judgment, as JSON. `accountant receipt judge` validates it against the country pack and recomputes alerts and status.

The CLI is the only writer under `receipts/`. This skill never writes, moves or renames a file there, and never edits a record by hand. Every write goes through an `accountant receipt` command.

## When to use

- The user drops PDF or image files in `$WORKSPACE/receipts/` (the root of that folder is the inbox), or `inbox-dispatch` hands over.
- The user asks to "analyze the receipts", "process the new till slips" or "describe this invoice".
- The user asks to re-judge a receipt (pass 2 only), or says a filed receipt was misread (re-extraction).

**Do not use for** customer (sales) invoices, home-office or premises costs, or mileage expense reports. They have their own logic.

## Rules for every CLI call

- Add `--workspace "$WORKSPACE"` to every command (see the preamble). The examples below omit it for brevity.
- Pass JSON through stdin with `-` (for example `--extraction -`). Use `--json` whenever you parse the output.
- Exit codes. On any non-zero exit, read stderr: it carries the reason even when stdout has a JSON body.

  | Exit | Meaning | What to do |
  |---|---|---|
  | 0 | ok | Continue. |
  | 1 | validation error, nothing written | Under `--json`, a `{status: "invalid", errors}` body appears only for schema and catalog errors. Every other refusal (bad JSON, already judged, wrong source file) is on stderr only. Fix the input and retry, at most twice, then leave the file in place and report it. |
  | 2 | usage, IO, lock busy or no workspace | Read the message. A busy lock means another write is running: wait and retry once. |
  | 3 | v1 receipt records are present | Stop. Tell the user to run `accountant migrate` (dry-run, then `--apply` once they approve). |
  | 4 | exact duplicate refused | The file stays in the inbox. Report the existing id (`duplicate_of`). |
  | 5 | id not found | Check the id with `accountant receipt list --json`. |
  | 6 | store blocked: a record cannot be loaded | Stop. Do not retry. Run `accountant receipt check --all`, report its errors to the user, and resume only after the record is repaired. |

- If the CLI answers that `receipt` or one of its subcommands is an unknown command, it is too old. Stop and ask the user to update it to >= 0.3.0.
- Confirmation follows the preamble. `add` moves the document out of the inbox, so under `external_writes` confirm the batch once before the first `add`. Under `every_write`, ask before each `add` and each `judge`. Under `batch`, ask once after showing the inbox list. When `inbox-dispatch` hands over a plan the user already approved, do not ask again for the same files.

## Procedure

### Step 1. Bootstrap

In a new conversation, run `project-bootstrap` first. The preamble already guarantees a valid configuration.

### Step 2. List the inbox

```bash
accountant receipt inbox --json
```

The output is `{inbox: [{name, path, bytes, mime, sha256, duplicate_of}], count}`. Stop if `count` is 0. A file whose `duplicate_of` is set has the same bytes as a filed record (an id) or as another inbox file (`inbox:<name>`). Skip it, since `add` would refuse it with exit 4. It stays in the inbox and is skipped on every run, so tell the user to remove it. Show the list to the user and confirm according to the confirmation level.

### Step 3. Load the contracts once per session

```bash
accountant receipt schema --format md --kind extraction
accountant receipt schema --format md --kind judgment
```

These are the field references for passes 1 and 2. They are generated from the schemas the CLI validates against, so read them at runtime. Never write the fields from memory.

### Step 4. Pass 1, extract and file each document

1. Read the document with `Read`.
2. Emit one extraction JSON. It holds facts printed on the document only. It has no category, account, deductibility, alert or opinion.
   - Never guess a missing value. Use `null`, and list the dotted path in `unreadable` when the document is illegible there.
   - `confidence.overall` measures how legible the document is, between 0 and 1. Do not default to 1.0. A value below 0.6, or any `unreadable` entry, raises `LOW_EXTRACTION_CONFIDENCE`. Never raise it to clear a status.
   - Fill `fx` only from what the document prints (a settlement amount or a rate). Never copy in a bank amount the user or a statement gives.
   - Copy the client name or VAT number printed on the document into `client_identity_on_document`.
3. File it.

   ```bash
   echo '<extraction JSON>' | accountant receipt add "<inbox path>" --extraction - --json
   ```

   Pass the JSON through a quoted heredoc when it contains quotes. The success output is `{id, path, status, review_reasons, alerts, warnings, duplicate_of, duplicate_candidates}`. Keep the `id` for pass 2.
4. Handle the result.
   - **Exit 1**: see the exit table. Retry at most twice.
   - **Exit 4** returns `{status: "duplicate", duplicate_of}`. Report the existing id. Use `--keep-duplicate` only when the user confirms that the same bytes are a separate expense. The record then gets a critical `DUPLICATE` alert. A re-run after an interrupted `add` can also end in exit 4 when the first run already filed the file: the record exists, so tell the user to remove the inbox copy.
   - **`status: needs_review` with exit 0.** The record is filed, but its facts carry errors (totals, VAT, ids, dates), listed in `warnings`. Re-read the document once per error. If you misread it, re-extract (see "Re-extract a filed record"). If the document really prints those figures, add a note through `receipt-enrich` saying so and leave the record in `needs_review` for the accountant. Do not re-extract it again.
   - **`duplicate_candidates` not empty** means a possible duplicate (same merchant, date and total, different bytes). Report it. The user settles it in `receipt-enrich`.
   - Re-running an interrupted `add` on the same inbox file finishes it (`resumed: true`).

### Step 5. Pass 2, judge each new record

1. Get the bundle.

   ```bash
   accountant receipt context <id> --json
   ```

   It holds the extracted facts, the user's notes, resolutions and business context, the company profile, settled decisions, open questions, the known merchant entry, and the country pack slices (`gl_table`, `alert_catalog`, `references`, `taxonomy`, `asset`, `judgment_guidance`). Base the judgment on this bundle only. Do not re-read the document.
2. Emit one judgment JSON that follows the judgment contract and the bundle.
   - `category` comes from `pack.taxonomy`, and `gl_account.number` from `pack.gl_table.accounts[].number`. Omit `gl_account` to take the known merchant or pack default.
   - Apply every rule in `pack.judgment_guidance`. It covers marketplaces, reverse charge, payment processors, meals and fixed assets for the active country.
   - Alert codes come from `pack.alert_catalog` only. The CLI sets the severity. Never emit a check-origin code such as `POSSIBLE_DUPLICATE`, `TOTALS_MISMATCH` or `FX_SETTLEMENT_MISSING`: the CLI computes those and keeps them.
   - When a settled decision applies, set `prior_decision_id` to its `id` and do not re-flag that pattern.
   - When `pack.tax_advice` is false (generic pack), set `corporate_tax.status` and `vat.status` to `not_assessed`, and omit `references`, `gl_account` and the whole `fixed_asset` key. The generic pack rejects any `fixed_asset` value.
   - Ask through `info_to_complete` for what only the user knows (guest, purpose, missing invoice). Do not invent a business context. Do not ask what the notes, resolutions or business context in the bundle already answer.
   - Write `summary` and every free text in `output_language`.
   - Documents about the manager's remuneration or other personal matters are out of scope. Flag them with `LIKELY_PERSONAL_PURPOSE` when the pack has it. On the generic pack, which has no such code, ask about the purpose through `info_to_complete` instead. Do not analyze them further.
3. Apply it.

   ```bash
   echo '<judgment JSON>' | accountant receipt judge <id> --input - --json
   ```

   The output is `{id, status, review_reasons, alerts, gl_account, inputs_fingerprint}`. On exit 1 (unknown category, alert code or account) fix the JSON and retry, at most twice. Use `--allow-custom-gl` only when the user asks for an account outside the chart. It raises `GL_CUSTOM`.

### Step 6. Re-judge what the batch made stale

Filing a record can add a `duplicate_candidates` entry to an earlier record, which makes the earlier judgment stale. After the last record of the batch:

```bash
accountant receipt gaps --theme stale_judgment --json
```

Re-judge each listed id (see "Re-judge a record").

### Step 7. Report

```bash
accountant receipt status --json
accountant receipt list --status needs_review --json
```

Give a short recap: records filed, status counts, critical alerts to validate with the accountant, duplicates (not to be booked twice), duplicate files left in the inbox, and foreign receipts still lacking a settlement amount (`FX_SETTLEMENT_MISSING`). Point to `receipt-enrich` for open questions. The depth follows `explanation_depth`.

## Re-extract a filed record

Use this when the facts of a filed record are wrong (a misread total, date or VAT line). Re-extract at most once per error.

1. `accountant receipt show <id> --json` gives `path` (the record file, relative to the workspace) and `record`.
2. The source document is `$WORKSPACE/<dirname of path>/<record.file.name>`. Read it again and emit a corrected extraction JSON.
3. Run `echo '<extraction JSON>' | accountant receipt add "<source path>" --extraction - --reextract <id> --json`. The bytes must match `file.sha256`.
4. The CLI keeps the previous extraction file and the judgment, but marks the judgment stale. Re-judge (next section).

A migrated record with `file.missing: true` (`sha256` null) has no source to read. Do not re-extract it: leave it for the accountant.

## Re-judge a record

Use this when the judgment is stale (after a re-extraction, an enrich that added notes or resolutions, a new duplicate candidate, or a change to decisions, known merchants or the pack), or when the user disputes it.

1. `accountant receipt context <id> --json`.
2. Emit a new judgment JSON from the bundle.
3. Run `echo '<judgment JSON>' | accountant receipt judge <id> --input - --rejudge --json`.

Without `--rejudge`, `judge` refuses a record that already has a judgment (exit 1). To find every stale or missing judgment, run `accountant receipt gaps --json` and look at the `stale_judgment` and `not_judged` themes.

After `accountant migrate`, every migrated judgment is stale. Re-judge them by month, oldest first, about 20 records per batch. Report progress after each batch and let the user stop between batches.

## Guardrails

- Never write, move, rename or delete anything under `receipts/`. Never edit a record or `_index.yaml` by hand. The CLI writes the index after every write.
- Never put the one-off details of a receipt into the configuration, `PROJECT.md` or memory. A lasting position goes into the decisions file, through `workspace-configure`.
- Never delete a duplicate document. The user and the accountant decide which one is booked.

## See also

- `accountant receipt --help` and `accountant receipt <command> --help` for the full command reference
- Skill `receipt-enrich` to answer open questions and resolve alerts
- Skill `inbox-dispatch` to route files from `inbox/` into the receipts inbox
- Skill `workspace-configure` to record settled decisions and known merchants
