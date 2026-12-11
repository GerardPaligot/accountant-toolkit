---
name: project-bootstrap
description: Use when starting a new conversation in the workspace or whenever the agent needs to refresh its context about the project's accounting/fiscal situation. Loads the workspace configuration summary (`accountant config`), the PROJECT.md narrative, the accountant index and optional memory notes, checks the workspace for new files, and produces a state summary before any other action. Points to `workspace-configure` when the workspace is not configured.
---

# Project bootstrap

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

## Overview

Skill to bootstrap a conversation in the workspace. It loads the full project state (company profile, settled decisions, open questions, document inventory) in a minimal number of steps, and tells the user what has changed since the last session.

## When to use

- **Always** at the start of a new conversation where this skill is installed, or when the user asks to "refresh the context" of the project.
- Before any audit, fiscal analysis, or drafting of a note for the accountant
- When the agent's memory is suspected to be stale (e.g. after a long interruption)

**Do not use for**: one-off technical tasks in other workspaces, general French-tax questions unrelated to the company in this workspace, and anything about personal (non-company) finances, which this toolkit does not handle.

## Bootstrap procedure (run in order)

### Configuration

**Step 0 — resolve the workspace and check the configuration.**

The preamble above already ran `accountant config check --quiet` and, when it passed, `accountant config get --brief`. Resolution of the workspace path belongs to the CLI (`accountant config path`); never read a properties file or derive the path any other way. `$WORKSPACE` is the `workspace:` line of the brief. Pass `--workspace "$WORKSPACE"` to every `accountant` command, or run it from inside the workspace.

If the check failed (the notice was shown), say so in the announcement (Step 4), recommend `workspace-configure` (exit code 3: `accountant migrate` first), and continue with the steps below using what exists in the workspace.

- `$WORKSPACE` — resolved workspace directory
- `$SKILL_DIR` — absolute path to the directory containing the current skill's `SKILL.md` (the agent derives it from the path it loaded this `SKILL.md` from: Claude Code and Codex both read the file from the installed plugin's `skills/project-bootstrap/` directory; used to read co-located files without hardcoding a path)

### Step 1 — Load the configuration (if the check passed)

```bash
accountant config get --brief
accountant config show
```

`config show` renders the full profile: company, fiscal settings, firm, premises, known merchants, settled decisions and open questions (read from their own linked files, `decisions.yaml` / `open-questions.yaml`; `accountant config get decisions` is the authoritative list). Do not parse `PROJECT.md` or memory files for these facts.

### Step 2 — Read the narrative and optional memory notes

Read `$WORKSPACE/PROJECT.md` if it exists: it is free-text narrative (overview, rationale, workspace organisation) and nothing in it is authoritative for facts. If the host provides a memory index (for example `MEMORY.md` in the host's project memory directory), read it for free-form notes; where a memory note contradicts the configuration, the configuration wins. Do not look for specific memory file names.

### Step 2b — Load the accountant index
Read `$WORKSPACE/accountant/_index.yaml` to immediately get the list of open accountant topics, their status (draft, sent, reply-received, resolved) and the upcoming deadlines.

When the user asks "where do we stand with the accounting firm?", "which reply are we waiting for?" or "what is left to confirm?", this is the first source to consult before the configuration's `open_questions`.

If the session involves creating or updating an accountant topic (drafting a note, sending an email, recording a reply), read `$SKILL_DIR/SCHEMA-accountant-topic.md` — the normative `_topic.yaml` schema, bundled with this skill — to stay conformant.

### Step 2c — (optional) Load the meta-docs index
Read `$WORKSPACE/_meta_docs.yaml` if the session involves:
- Modifying the structure of a meta document (`receipts/_index.yaml`, the bundled receipt schemas, `accountant/_index.yaml`)
- Regenerating a meta document from scratch
- Checking the consistency of the tracking files vs the actual tool state (Tiime, Revolut)
- Adding / removing a meta document (to reflect in this index)

This file is the machine-readable index of all the tracking/reference files of the workspace, with their owner_skill, structure, and regeneration procedure.

### Step 3 — Scan the workspace structure
Run the commands below, substituting `$WORKSPACE` with the resolved absolute path:
```bash
ls $WORKSPACE/
ls $WORKSPACE/receipts/ 2>/dev/null | wc -l
ls $WORKSPACE/accountant/ 2>/dev/null
ls $WORKSPACE/inbox/ 2>/dev/null  # unified inbox (inbox-dispatch)
```

Also list any other top-level folder the workspace contains (for example `fiscal/` for monthly VAT returns or `expense/` for mileage expense reports) and count its files. Compare the file count per folder with what the PROJECT.md narrative describes for the workspace structure. Folders that only appear in older workspaces (for example legacy folders for invoices, bank statements or legal documents) are optional: mention them only if they exist.

What each standard folder holds:
- `receipts/`: expense receipts, organized in `YYYY-MM/` subfolders, with their YAML records and `_index.yaml`. PDF/JPG files at the root are the inbox of `receipt-describe`.
- `accountant/`: one subfolder per accountant topic (note, emails sent and received, attachments, `_topic.yaml`) + `_index.yaml` + `README.md`. Any new subfolder = a new open accountant topic. (The topic schema is bundled with this skill as `SCHEMA-accountant-topic.md`, not stored in the workspace.)
- `schemas/`: formal JSON Schemas (written in YAML) validated by `accountant verify --workspace $WORKSPACE`. One file per family (`receipt`, `accountant-topic`) + their respective index.
- `inbox/`: unified inbox for any not-yet-sorted document. If it contains files at the root (other than `_README.md` and `_unknown/`), suggest the `inbox-dispatch` skill, which detects the type and routes to the right sub-skill.

Any significant gap compared with the last known state = a new document to analyze.

### Step 4 — Announce the state to the user
Produce a short, structured message at the end of the bootstrap:

```
I have bootstrapped the project context. Here is the current state:

📋 Profile: <company line of the brief> — activity <company.activity.description>,
    year-end <fiscal.year_end>.

⚙️ Configuration: <"OK" | the problem and "run workspace-configure" (or "accountant migrate" first on exit code 3)>

🌐 Languages: output <output_language>, conversation <conversation_language>

🗂️ Workspace: <X> documents in <Y> folders — <Z new since the last known state>.

⏳ Open actions, by priority:
    1. <from the open questions (`accountant config get open_questions`, linked file `open-questions.yaml`) and the accountant index>
    2. ...

❓ Would you like to: (a) handle a specific open action, (b) audit a
    new document, (c) change the configuration (workspace-configure), (d) something else?
```

Reply in the user's language (`conversation_language`).
