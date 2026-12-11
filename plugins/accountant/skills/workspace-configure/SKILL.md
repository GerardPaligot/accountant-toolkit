---
name: workspace-configure
description: Use this skill to create, update, repair or migrate the workspace configuration file `accountant.yaml` (company, fiscal settings, operator, language and confirmation preferences, enabled providers, accounting firm, premises, known merchants, settled decisions, open questions). Runs an adaptive interview, then writes the file only through the `accountant config` CLI. Trigger when the user asks to configure or initialize the workspace, change the output or conversation language, enable or disable Tiime or Revolut, record a settled decision, fix configuration errors, or when another skill or `accountant config check` reports that the configuration is missing, invalid, or needs `accountant migrate`.
---

# Skill — Configure the workspace (`accountant.yaml`)

<!-- accountant-preamble:start v1 exempt -->
> **Workspace configuration (this skill is never gated)**
>
> This skill creates and repairs the configuration, so it runs even when the configuration is missing or invalid. This skill requires accountant CLI >= 0.3.0. If the `accountant` command is not found, stop and ask the user to install the CLI. If `accountant --version` prints a version below 0.3.0 or rejects the option, or `accountant config` is an unknown command, the CLI is too old: stop and ask the user to update it to >= 0.3.0. Otherwise run `accountant config check --json` to learn the state, and when the check passes run `accountant config get --brief` and apply `conversation_language`, `explanation_depth` and `confirmation` to the session (`match_user` = the user's own language). Without a valid config, talk in the user's language and explain terms as for a novice.
<!-- accountant-preamble:end -->

## Overview

`accountant.yaml` at the workspace root is the **single source of truth** for workspace facts and preferences. This skill is its only interactive owner. Hard rules:

- **Write `accountant.yaml` only through the CLI** (`accountant config init|set|add`). Never open it with an editor or the `Write`/`Edit` tools, never rewrite it as text. The CLI validates, preserves comments and refuses secrets.
- Read it only through `accountant config get|show|check`. Never parse it by hand, and never parse `PROJECT.md` for facts.
- `PROJECT.md` is **narrative only** (free-text overview and rationale). This skill may write prose there, never a fact that also lives in the config (legal name, SIREN, regimes, language, decisions...).
- **Professional scope only.** Never ask for or record personal or household data (family situation, personal tax, personal employers, payslips, remuneration strategy, health insurance, personal bank accounts).
- **No secrets, no bank identifiers**: no IBAN, passwords, tokens, API keys. Revolut credentials stay in the `revolut` CLI store (`revolut auth setup`). If the user volunteers one, do not record it and say why.

## When to use

- The workspace has no `accountant.yaml` (mode **create**).
- The user wants to change something: language, providers, firm, a decision, regimes (mode **update**).
- `accountant config check` exits 1 (mode **repair**) or 3 (mode **migrate-assist**), typically reported by another skill's gate.

**Do not use for**: one-off accounting tasks, or recording receipt-level details (those stay in the receipt record, through `receipt-enrich`).

## Procedure

### Step 1 — Detect the mode

```bash
accountant config check --json
```

Read `exitCode` and `errors[]` from the JSON.

| Exit | Meaning | Mode |
|---|---|---|
| 2 | no workspace or no `accountant.yaml` | **create** (confirm the target workspace with the user first; `accountant config path` shows what resolved) |
| 0 | valid | **update** (ask what should change) |
| 1 | invalid or incomplete | **repair** |
| 3 | legacy `PROJECT.md` or older `schema_version` | **migrate-assist** |

If the user arrived with an explicit request ("change the output language"), go straight to **update** even when the check is 0.

### Step 2 — Adapt the interview to the operator

In **create** mode, ask the operator's role and expertise first, then adapt everything else:

- `expertise=novice`: explain each term in one sentence and why it is needed (what a SIREN is, what the VAT regime changes, what a "settled decision" is for), propose defaults, ask one small group of questions at a time.
- `informed`: short questions, explain only the non-obvious ones.
- `expert`: ask all fields of a section in one block, no explanations.

Ask the user directly, using a structured question tool if your host has one, for enumerations; use free conversation for text. Confirm each section before moving on. **Never invent a value**: an unknown field is left unset and reported by `config check`.

### Step 3a — Mode create

Collect, in this order:

1. **Operator**: role (`owner_manager`, `bookkeeper`, `accountant_staff`, `other`), expertise (`novice`, `informed`, `expert`), optional display name.
2. **Languages**: language for text written to external services such as Tiime or Revolut (ISO 639-1, `output_language`, default `en`) and the language to talk in (`conversation_language`: a code, or `match_user`, the default).
3. **Company**: country (default `FR`), legal name, legal form, VAT number, activity description, employees (yes/no). Ask these **only when country is `FR`**: SIREN (9 digits, required), optional SIRET, APE code, manager status. For any other country do not ask for a SIREN; ask for the company registration number instead (optional `company.registration_id`, free format).
4. **Fiscal**: year-end (MM-DD, usually 12-31), first financial year (start and end), tax regime, VAT regime (both required for `FR`, optional free text elsewhere; the currency is derived from the country when obvious, otherwise ask for it). For `FR`: tax regimes `is_simplified`, `is_normal`, `ir_real`, `micro`; VAT regimes `ca3_monthly`, `ca3_quarterly`, `ca12_annual`, `franchise`.
5. **Providers**: is Tiime used (`providers.tiime.enabled`)? Is Revolut Business used (`providers.revolut.enabled`, environment `production` or `sandbox`)? A provider left out is disabled. Remind the user that Revolut credentials are set once with `revolut auth setup`, not stored here.
6. **Accounting firm**: name, channel (`email`, `portal`, `other`), contact role. No personal contact data.
7. **Known merchants**: recurring suppliers and merchants of the company (used by `inbox-dispatch` and receipt matching). Each one is a structured entry: `id` (lowercase slug, unique) and `name` are required; optional `aliases` (other spellings seen on receipts), `country`, `siren` (FR), `vat_number`, `category` (receipt taxonomy id), `gl_account` (must be in the country pack chart; a custom account needs `allow_custom_gl: true` and is flagged `GL_CUSTOM` for the accountant), `vat_rate_pct`, `reverse_charge`, `business_link`, `notes`. Ask only what the user knows: never guess a category, GL account or rate. Names and aliases are compared without case, accents, punctuation or legal form (SAS, SARL, GmbH, Ltd), and must be unique across merchants.
8. **Premises** (only if the company uses premises made available by its manager, e.g. a home office): professional ratio, regime (`free` or `rent`), signature date, validated by (`accountant`, `self`, `pending`), path of the agreement document.
9. **Confirmation level**: `every_write`, `external_writes` (default) or `batch`; optionally `explanation_depth` (otherwise derived from expertise).
10. **Settled decisions** and **open questions** (see Step 4).

Then write everything in one call. Put the answers in a temporary YAML file **outside the workspace** (never commit it), or use flags:

```bash
accountant config init --workspace <dir> \
  --country FR --legal-name "<name>" --legal-form <form> --siren <9 digits> \
  --year-end 12-31 --tax-regime <regime> --vat-regime <regime> \
  --role <role> --expertise <level> [--display-name "<name>"] \
  --output-language <code> --conversation-language <code|match_user>
# --siren is FR only; other countries: --registration-id <id> instead
# or: accountant config init --workspace <dir> --answers /tmp/answers.yaml  (flags win over the file)
# optional shortcut when an old PROJECT.md exists: --from-project-md
```

Fields without a flag (providers, firm, premises, merchants, `confirmation`) are added afterwards with `config set` / `config add`; decisions and open questions with `config add` (Step 4). `init` refuses to overwrite an existing file (`--force` only with the user's explicit approval; the old file is first copied to `accountant.yaml.bak`, tell the user the path). It also refuses to create a nested config inside an existing workspace unless `--workspace <dir>` is given on purpose. Missing required fields do not block creation: the file is a DRAFT until `config check` passes.

### Step 3b — Mode update

Show the current state (`accountant config get --brief`, or `accountant config show` for everything), ask only what should change, then apply targeted edits:

```bash
accountant config set preferences.output_language fr
accountant config set preferences.confirmation every_write
accountant config set providers.tiime.enabled true
accountant config set providers.revolut '{"enabled":true,"environment":"production"}'
accountant config set accounting_firm '{"name":"<firm>","channel":"email"}'
accountant config set premises '{"enabled":true,"professional_ratio":0.2,"regime":"free","signed":"2026-01-15","validated_by":"pending"}'
accountant config add known_merchants '{id: example-shop, name: "Example Shop", aliases: ["EXAMPLE SHOP SAS"], category: supplies}'
accountant config add 'known_merchants[0].aliases' "Example-Shop.fr"
accountant config set 'known_merchants[0].gl_account' '"606400"'   # quote numbers: GL accounts are strings
accountant config unset accounting_firm.contact_role     # remove a key (comments are kept)
accountant config unset 'known_merchants[0]'             # remove an array item
```

Paths are dotted (`company.siren`). Array items use brackets or a dot index: `'decisions[0].status'` (quote it, the shell would otherwise expand the brackets) or `decisions.0.status`. `set` refuses a literal `null`/`~`: use `unset`. `unset` refuses to remove a required field. Once the config is valid, any stale `DRAFT` header comment disappears on its own. `accountant.yaml` is a stable, rarely edited profile: `decisions` and `open_questions` keys are transparently read from and written to their own linked files (Step 4), so these commands never touch `accountant.yaml` for them.

`known_merchants` edits are checked against the country pack: a duplicate alias (even with different case or accents), an unknown category, a GL account outside the pack chart (without `allow_custom_gl: true`) or an invalid SIREN / VAT number is refused. A plain string (`config add known_merchants "Shop"`) is refused too: the old string form only survives in workspaces not yet migrated (`config check` warns; `accountant migrate` converts it to `{id, name}`).

A refused edit leaves the file untouched: read the error, fix the value, retry. Show each change and its result to the user.

### Step 3c — Mode repair

```bash
accountant config check --json
```

For every entry in `errors[]`: explain it in the user's terms, ask only for the failing value, apply it with `config set`, and re-run the check. Repeat until the exit code is 0. Handle `warnings[]` (missing referenced files, VAT-number shape...) by asking whether to fix or ignore them. A value rejected as a secret is dropped, never rephrased to get past the filter.

### Step 3d — Mode migrate-assist (exit code 3)

1. Explain: the workspace still has the pre-config layout; `accountant migrate` imports what it can from `PROJECT.md` into `accountant.yaml`, archives the original and never touches personal sections beyond archiving them.
2. Dry run first and show the plan: `accountant migrate --workspace <dir>`. Ask for approval, then `accountant migrate --workspace <dir> --apply`. (`--rollback` undoes it.)
3. Run `accountant config check --json`. Migration never invents the operator or conversation language and leaves unparseable fields empty, so continue in **repair** mode to fill what is missing (operator role and expertise first).
4. Offer to review the imported decisions (`accountant config get decisions`; they come in as `validated_by: pending`) and open questions. A workspace whose `accountant.yaml` still carries inline `decisions` / `open_questions` (check says `no longer live in accountant.yaml`) is fixed by the same `accountant migrate` run: it moves them to the linked files and `--rollback` undoes it.

### Step 4 — Decisions and open questions

Settled positions and open questions are records, kept **out of** `accountant.yaml` (which stays a stable profile) in two files linked from its optional `records` block: `decisions.yaml` (`records.decisions`) and `open-questions.yaml` (`records.open_questions`), paths relative to the workspace root (no absolute path, no `..`). They are created by the first `add` (a missing file is an empty list). They live there, **not** in memory files and not in `PROJECT.md`. Always go through `accountant config get|add|set|unset decisions|open_questions`; never hand-edit or hand-parse them. `accountant config path --all` shows where they are. Ask: "Any settled accounting or tax position to record, so it is not re-questioned each session?" For each one:

```bash
accountant config add decisions '{"id":"D-002","date":"2026-03-01","topic":"meals","decision":"<one line, max 500 chars>","status":"settled","validated_by":"accountant","ref":"decisions/D-002.md"}'
accountant config add open_questions '{"id":"Q-002","question":"<question>","raised":"2026-03-01"}'
```

Use the next free `D-nnn` / `Q-nnn` id (`accountant config get decisions --json`; duplicate ids are refused). `validated_by`: `accountant`, `self` or `pending`. If a position needs a longer rationale, write it in a markdown file in the workspace and point `ref` to it (the check warns if the file is missing). Mark an obsolete decision with `config set 'decisions[<i>].status' superseded` and record its replacement with `"supersedes":"D-001"` (the id must exist); never delete history.

### Step 5 — Narrative PROJECT.md (optional)

Offer to write or refresh `$WORKSPACE/PROJECT.md` as **free prose only**: what the company does, how the workspace is organised, context a newcomer needs. Do not copy facts from the config (no legal name table, no regimes, no language, no decision list): point to `accountant config show` instead. If the file exists, preserve it and change only what the user approves.

### Step 6 — Verify and conclude

```bash
accountant config check
accountant config get --brief
accountant config show
```

Report the final state (what was set, what is still missing, warnings). If the check is not 0, say which skills stay blocked until it is. Tell the user (in their language) that other skills read this configuration at the start of each session.

## Guardrails

- Only the `accountant config` CLI writes `accountant.yaml`.
- Never invent values; never record personal/household data or secrets.
- Ask before `--force`, before `migrate --apply`, and before overwriting prose in `PROJECT.md`.
- Keep temporary answer files outside the workspace and delete them afterwards.

## See also

- Skill `accountant-cli` — full `accountant config` reference and exit codes
- Skill `project-bootstrap` — session start, summarises the configuration
- Skills `receipt-describe`, `receipt-enrich`, `inbox-dispatch`, `tiime-receipt-upload`, `revolut-receipt-attach`, `revolut-receipt-attach-cli` — refuse to run until `accountant config check` exits 0

## Skill maintenance

Update this skill when the schema (`accountant-config.schema.yaml`) gains, renames or requires a field, or when a skill starts consuming a new config key (add the question to Step 3a).
