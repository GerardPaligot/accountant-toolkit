---
name: receipt-enrich
description: Use this skill to complete existing receipt records with information only the user knows. Lists open alerts, `info_to_complete` items and stale or missing judgments with `accountant receipt gaps`, asks the user targeted questions theme by theme, applies the answers with `accountant receipt enrich`, then re-judges the records whose judgment became stale. Trigger when the user asks to complete or enrich the receipts, answer the open questions, or resolve the warnings.
---

# Skill: enrich receipts with the user's answers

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

Companion of `receipt-describe`. After the two passes, many records still wait for facts that are not on the document: a guest's name, a trip's purpose, whether a client reimbursed an expense, the business use of an item. This skill lists those gaps, asks the user, and records the answers through the CLI. A record whose answers change the analysis is then re-judged.

The CLI is the only writer under `receipts/`. This skill never edits a record or `_index.yaml` by hand. Every write goes through `accountant receipt enrich` or `accountant receipt judge`.

## When to use

- The user asks to "complete the records", "enrich the receipts", "answer the warnings" or "provide the missing information".
- Before an audit or a handover to the accountant.
- After a batch of `receipt-describe`.

**Do not use to** change facts read from the document (amounts, dates, VAT lines, merchant ids). `enrich` rejects them. Re-extract them through `receipt-describe` ("Re-extract a filed record").

## Rules for every CLI call

- Add `--workspace "$WORKSPACE"` to every command (see the preamble). The examples below omit it for brevity.
- Pass JSON through stdin with `-` and add `--json` when you parse the output.
- Exit codes. On any non-zero exit, read stderr for the reason.
  - 0 ok.
  - 1 validation error, nothing written. Fix the input from the stderr errors.
  - 2 usage, IO, lock busy or no workspace.
  - 3 v1 records present. Stop and tell the user to run `accountant migrate`.
  - 5 id not found.
  - 6 store blocked: a record cannot be loaded. Stop and do not retry. Run `accountant receipt check --all` and report its errors.
- If the CLI answers that `receipt` or one of its subcommands is an unknown command, it is too old. Stop and ask the user to update it to >= 0.3.0.
- Confirmation follows the preamble. Under `every_write`, show each enrich JSON before running it. Under `batch`, show one summary per theme and ask once. Under `external_writes`, no confirmation is needed, since enrich neither moves files nor calls an external service.

## Procedure

### Step 1. Bootstrap

In a new conversation, run `project-bootstrap` first. Read the settled decisions with `accountant config get decisions --json` so you do not reopen a settled pattern.

### Step 2. List the gaps

```bash
accountant receipt gaps --json
```

The output is `{themes: [{theme, kind, severity, title, question, receipts: [{id, path, date, merchant, amount, status, detail}]}], summary}`. `kind` is one of:

| Kind | Meaning | How it is closed |
|---|---|---|
| `alert` | An open alert code across receipts. `question` is the pack's `resolved_by` hint. | Depends on the alert (see "Which alerts to ask about"). |
| `info_to_complete` | A question that pass 2 left for the user. | Answer, and `resolve` the item's code. |
| `stale_judgment` | The judgment's inputs changed since it was made. | Re-judge (step 5). No question to ask. |
| `not_judged` | Pass 1 only. | Run pass 2 through `receipt-describe` ("Re-judge a record" without `--rejudge`, since there is no judgment yet). |

To work on one theme only, run `accountant receipt gaps --theme <code> --json`.

### Step 3. Present the themes

Show a short recap, for example:

```
12 receipts have open questions, in 4 themes:
  - [5] RECEIPT_INCOMPLETE: guest and purpose of a meal (Example Bistro x3, Sample Cafe x2)
  - [3] POSSIBLE_DOUBLE_BILLING: was the trip reimbursed separately?
  - [2] stale_judgment: re-judge after earlier answers
  - [2] not_judged
Which theme first?
```

Write it in `conversation_language` and scale the explanation to `explanation_depth`. Leave out the alerts that are not questions (see below). Let the user choose the order.

### Step 4. Ask, then apply each answer

For each receipt of the chosen theme:

1. Run `accountant receipt show <id> --json`. If `record.notes`, `record.resolutions` or `record.judgment.business_context` already answer the question, do not ask it again: go to step 5 for that record.
2. Announce it in one line: id, date, merchant, amount, and the `detail` from `gaps`.
3. Ask the question. Use a structured choice for yes/no or option questions, and free text for names and purposes.
4. Build the enrich JSON from the answer. Only these keys are accepted:

   | Key | Content | Notes |
   |---|---|---|
   | `business_context` | `{link, guest, reason, location}`, strings or `null` | Needs a judged receipt. |
   | `notes` | a string or a list of strings | Appended to the record's notes and never removed. An identical note is not added twice. Use it for anything the user states. |
   | `extra_info` | `{key: string \| number \| boolean}` | Stored as a `key: value` note. |
   | `fx_settlement` | `{amount, source}`, `source` is `bank` or `user` | Sets `fx.settlement_amount`, the amount charged in the company currency. Foreign-currency records only. |
   | `resolve` | `[{alert_code, resolution}]` | Closes an `info_to_complete` item or a resolvable alert. |
   | `rejudge` | `true` | Marks the judgment stale without other changes. |

5. Apply it.

   ```bash
   echo '{"business_context":{"guest":"A. Sample (Example Corp)","reason":"Project kickoff"},"resolve":[{"alert_code":"RECEIPT_INCOMPLETE","resolution":"Guest and purpose provided"}]}' \
     | accountant receipt enrich rcp_0123456789ab --input - --json
   ```

   The output is `{id, path, status, review_reasons, changes, judgment_freshness}`. It has no alerts: read them with `accountant receipt show <id> --json` or the next `gaps`.
6. When a trip or event covers several receipts, apply the same answer to each of them.

### Which alerts to ask about

Resolve an alert only when it asks a real question and the user's answer settles it. `resolve` can close every `info_to_complete` code, a warning or info alert that no error finding backs, and a critical code the pack marks resolvable (`DUPLICATE`, `MIGRATION_REVIEW`). The CLI refuses the rest with exit 1.

- **Questions for the user**, such as `RECEIPT_INCOMPLETE`, `POSSIBLE_DOUBLE_BILLING` or `PERSONAL_PAYMENT`: ask, record the answer, and resolve the code when the answer settles it.
- **Treatment alerts** say how to book the receipt, such as `EU_REVERSE_CHARGE_REQUIRED` or `ASSET_THRESHOLD_EXCEEDED`. **Info alerts** state a consequence, such as `FOREIGN_VAT_NON_DEDUCTIBLE` or `GL_CUSTOM`. Neither asks the user anything. Do not ask about them and do not resolve them: they stay for the accountant.
- **Critical judgment alerts**, such as `LIKELY_PERSONAL_PURPOSE`: record the user's answer in `notes` or `business_context`, then re-judge. If the alert survives a re-judge that saw the answer, leave it for the accountant. Do not ask again.
- **Fact findings**, such as `TOTALS_MISMATCH` or `VAT_MISMATCH`: re-extract the record through `receipt-describe`, at most once per error. If the document really prints those figures, add a note saying so and leave the record in `needs_review` for the accountant.
- `LOW_EXTRACTION_CONFIDENCE`: confidence reflects how legible the document is. Never re-extract with a higher confidence to clear the status. Leave it for the accountant, or ask the user for a better scan.
- `FX_SETTLEMENT_MISSING`: ask for the amount the bank charged, in the company currency, and store it with `enrich fx_settlement` (for example `{"fx_settlement": {"amount": 42.10, "source": "user"}}`). The alert clears and a filed record stays filed. Never put the bank amount into an extraction: an extraction holds only what the document prints.
- `POSSIBLE_DUPLICATE`: when the user confirms the receipts are separate expenses, resolve it with their reason. The CLI has no command to retire a record that is a real duplicate. Record the user's confirmation in `notes` (for example "Same expense as rcp_0123456789ab, do not book twice"), keep the alert open, and leave the record for the accountant. Never delete a document.
- A migrated record with `file.missing: true` cannot be re-extracted. Leave it for the accountant.

### Step 5. Re-judge stale records

Notes, `extra_info` and resolutions are inputs of the judgment. The FX settlement is not: it only changes the company-currency amount. An enrich that adds them makes the judgment stale and caps the status at `validated`. The enrich output then reports `judgment_freshness` as stale. For each such record, and for every `stale_judgment` theme:

1. `accountant receipt context <id> --json`. The bundle now carries the user's notes and business context.
2. Emit a new judgment JSON from the bundle, following `accountant receipt schema --format md --kind judgment` and the rules in `receipt-describe` (step 5). Do not add an `info_to_complete` question that the notes, resolutions or business context already answer.
3. `echo '<judgment JSON>' | accountant receipt judge <id> --input - --rejudge --json`.

Under `every_write`, ask before each `judge`.

### Step 6. Report

```bash
accountant receipt status --json
accountant receipt gaps --json
```

Give a short recap: receipts enriched, status changes (for example `validated` to `filed`), alerts left for the accountant, and the questions the user left for later.

## Guardrails

- Never invent an answer. If the user cannot answer, leave the gap open.
- To correct an earlier answer, add a new note. Notes are append-only history.
- Never write under `receipts/` and never edit a record by hand.
- A lasting position (for example "all meals with Example Corp are client meals") belongs in the decisions file, through `workspace-configure`. It is not a note on one receipt.

## See also

- `accountant receipt enrich --help` and `accountant receipt gaps --help`
- Skill `receipt-describe` for extraction, judgment, re-extraction and re-judgment
- Skill `workspace-configure` to record settled decisions and known merchants
