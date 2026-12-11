---
name: inbox-dispatch
description: Use this skill when the user wants to triage and dispatch new documents deposited in the unified `inbox/` folder at the workspace root. Detects each file's type (company receipt/invoice, or unknown), hands company receipts to the receipts inbox through `accountant receipt intake`, then invokes `receipt-describe` to file them. Only professional (company) documents are handled. Trigger when the user asks to sort the inbox, dispatch the new documents, categorize or auto-sort their documents, or runs `/inbox-dispatch`. Do NOT trigger when the user explicitly invokes a specific `*-describe` skill or drops files directly into a specialized inbox.
---

# Dispatching the unified inbox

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

Orchestrator skill that handles the triage and analysis of a pile of heterogeneous documents dropped into `inbox/` at the workspace root. **No business extraction here**: this skill routes, the `*-describe` sub-skills do the analysis.

Pipeline: `$WORKSPACE/inbox/foo.pdf`, then type detection, then `accountant receipt intake` into the receipts inbox, then `receipt-describe`, which files the record through the CLI.

This skill never writes under `receipts/` itself. `accountant receipt intake` copies each file there, skips exact duplicates and never overwrites a name.

## When to use

- The user has dropped several PDF/JPG files into `inbox/` and wants to process everything at once
- Explicit triggers: "sort the inbox", "dispatch the new documents", "categorize my documents", "process the inbox", "/inbox-dispatch"

**Do not use for**:
- A single document whose type is obvious (the user can invoke `receipt-describe` directly)
- Documents already filed in the right inbox (nothing to dispatch)
- Types out of scope (personal documents of any kind, Revolut statements, CA3, mileage notes, client invoices, accountant letters) — for now these types have no dedicated skill, handle them manually

## Procedure

### Step 1 — Bootstrap

If the session is fresh, run the `project-bootstrap` skill to load the configuration summary + workspace state. Otherwise, skip this step.

### Step 2 — Inventory of `inbox/`

List the files to process:

```bash
ls "$WORKSPACE/inbox/"
```

Every path in this skill is under `$WORKSPACE`. Never use a path relative to the current directory.

**Scan scope**:
- Include: PDF, JPG, JPEG, PNG files **at the root** of `inbox/`
- Exclude: `_README.md`, `_unknown/` (subfolder), any other subfolder, any file starting with `_` or `.`

If the inbox is empty or contains only exclusions → announce "nothing to dispatch" and stop.

### Step 3 — Classification (one file at a time)

For each file to process, classify into one type among:

| Type | Target |
|---|---|
| `receipt` | Cash receipt, vendor invoice, merchant receipt: a company expense document |
| `unknown` | Not a company receipt/invoice, OR the type is uncertain |

**Classification procedure** (in this order):

1. **Heuristic on the file name**: merchant or supplier names listed in `known_merchants` (`accountant config get known_merchants --json`: a list of objects; compare the file name with each entry's `name` **and** its `aliases`, ignoring case, accents, punctuation and legal forms such as SAS, SARL or GmbH; a plain string is the not-yet-migrated form and counts as a name), invoice/receipt numbering patterns (`facture`, `invoice`, `ticket`, `receipt`).
2. **Read the 1st page of the PDF** (open the `.pdf` file with the agent's file-read tool, which renders the page visually). A receipt has a SIRET/VAT number of a vendor, TTC/HT/TVA amounts, line-item labels and a transaction date.
3. **In case of doubt** → mark `unknown` (do not guess). The doubt costs less than a wrong route.

### Step 4 — Routing plan + confirmation

Present a recap table to the user:

```
Routing plan (N files):

  File                                            Detected type     Destination
  ─────────────────────────────────────────────  ────────────────  ───────────────────────────────
  example-supplier-invoice-2026-03.pdf            receipt           receipts/ (inbox)
  ─────────────────────────────────────────────  ────────────────  ───────────────────────────────
  scan-0042.pdf                                   unknown           inbox/_unknown/

Confirm moving the files and launching the sub-skills (yes / correct)?
```

**Wait for explicit confirmation** before moving anything. If the user wants to correct a type, take their decision and re-confirm.

### Step 5 — Moves

Add `--workspace "$WORKSPACE"` to every `accountant` command, as the preamble says.

**Receipts.** Hand all confirmed receipts to the CLI in one call:

```bash
accountant receipt intake "$WORKSPACE/inbox/<file1>" "$WORKSPACE/inbox/<file2>" --move --json
```

The output is `{intake: [{source, dest, status, duplicate_of?, message?}]}`, with `status` one of:

- `added`: copied into the receipts inbox under a collision-safe name, and the source removed (`--move`).
- `duplicate`: the same bytes are already filed (`duplicate_of` is the record id) or already waiting in the receipts inbox (`duplicate_of` is `inbox:<name>`). The source stays in `inbox/` and every later run skips it again, so tell the user to remove it.
- `error`: the file was not copied. Report `message`.

On any non-zero exit, read stderr for the reason:

- 1: the CLI refused the call. Report the stderr lines and stop.
- 2: a path is missing (see the `error` items) or the receipts store is locked. Retry a busy lock once.
- 3: v1 receipt records remain. Stop and tell the user to run `accountant migrate`.
- 6: the receipts store is blocked because a record cannot be loaded. Stop and do not retry. Run `accountant receipt check --all` and report its errors.

If the CLI answers that `receipt` or one of its subcommands is an unknown command, it is too old: stop and ask the user to update it to >= 0.3.0. Never fall back to `mv` into `receipts/`.

**Unknown files.** Move them yourself, outside the receipts store:

```bash
mkdir -p "$WORKSPACE/inbox/_unknown" && mv "$WORKSPACE/inbox/<file>" "$WORKSPACE/inbox/_unknown/<file>"
```

Before each `mv`, check that the destination name is free (`test -e "$WORKSPACE/inbox/_unknown/<file>"`). If it is taken, keep the file in `inbox/` and note it in the report.

### Step 6 — Hand off to `receipt-describe`

Run `accountant receipt inbox --json` to confirm what now waits in the receipts inbox. If it lists at least one file, invoke `receipt-describe` and tell it the user already approved the routing plan for these files, so it does not ask again. It runs both passes and files each record through the CLI, which refreshes `_index.yaml`.

Run sub-skills one at a time, never in parallel. The CLI holds a lock on the receipts store during each write.

### Step 7 — Global validation

After the sub-skills, run a full check:

```bash
accountant verify --workspace "$WORKSPACE"
```

If it reports errors, flag them in the report and invite the user to fix them.

### Step 8 — Report

Final structured recap:

```
Dispatch complete.

  Receipts            : N new record(s) in receipts/YYYY-MM/

  Duplicates skipped  : <list if applicable; still in inbox/, to remove>
  Unknowns pending    : inbox/_unknown/ (N file(s))

  Validation          : <result of accountant verify>
```

Write the routing plan and the report in the `conversation_language` (the user's language when `match_user`).

## Classification rules

To speed up case-by-case detection:

### Usual merchants → `receipt`
Known company merchants (accounting software, supplier invoices, professional tools, restaurants, etc.) — the merchant list specific to this workspace is `known_merchants` in the configuration (`accountant config get known_merchants`; match on `name` and `aliases`); suggest adding frequent new merchants, or a new spelling as an alias of an existing one, through `workspace-configure`.

### Ambiguous cases to arbitrate
- **Accounting firm invoice** → `receipt` (company expense — accounting fees).
- **Accounting software invoice** → `receipt` (company expense — software subscription).
- **Receipt that may be a personal purchase** → `receipt` (`receipt-describe` judges business or personal use).
- **Any non-company document** → `unknown`: out of scope of this toolkit.

## Safeguards

- **NEVER** move a file without explicit confirmation from the user on the routing plan (Step 4).
- **NEVER** write under `receipts/` yourself. Receipts enter it only through `accountant receipt intake`.
- **NEVER** overwrite an existing file at the destination — keep it in `inbox/` and flag it.
- **NEVER** modify the PDF/JPG files (read them, never write them).
- **Do NOT guess**: in case of doubt, mark `unknown` and let the user arbitrate later.
- **Do not parallelize** the sub-skills. The receipts store accepts one writer at a time.
- **If the inbox contains > 30 files**, do a mini-batch (10 files max) and re-ask for confirmation between each batch — classification cost is reasonable, but mostly for readability.

## See also

- `inbox/_README.md` — human doc for the inbox
- Skills called downstream:
  - `receipt-describe` — for company receipts
- `project-bootstrap` — loaded at the start of the session if needed
- `accountant receipt intake --help` and `accountant receipt inbox --help`
- `accountant verify` — final workspace validation (step 7)

## Skill maintenance

Update when:
- A new recurring document type is added to the workspace (auto-processed Revolut statements, etc.) → add a classification branch + a new `*-describe` sub-skill
- The batch threshold (30 files) needs adjusting
- The naming convention of the `inbox/` folder changes (unlikely)
