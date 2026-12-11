---
name: accountant-cli
description: How to use the `accountant` CLI — a deterministic validator for an accountant workspace's YAML records, and the reader/writer of the workspace configuration (`accountant.yaml`). It checks every record against its JSON Schema and runs inter-file consistency checks, fast and with zero tokens; `accountant config` checks, reads and edits the configuration. `accountant receipt` is the only writer of receipt records. Trigger after producing or editing YAML records (receipts, accountant topics, indexes), when the user asks to "verify the workspace", "validate the YAML", "check the records", "run accountant verify", "check the config", or before handing data to the accountant.
---

# Skill — Using the `accountant` CLI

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

`accountant` validates the YAML files of an accountant workspace. It reads the
workspace manifest (`_meta_docs.yaml`), and for each declared family of files it:

1. resolves the files (by exact `path`, or by `path_pattern` regex),
2. validates each against its JSON Schema (Draft 2020-12),
3. runs the declared **consistency checks** (e.g. an index must reference exactly
   its source documents — no missing, no orphan).

It is pure computation — instant, reproducible, no LLM, no tokens. **Run it after
any skill produces or edits records** (`receipt-describe`, `receipt-enrich`,
`inbox-dispatch`) and before handing data to the accountant. Receipt records are
written only by `accountant receipt` (see below); `verify` is the hard gate over the
whole workspace.

## Prerequisites

`accountant` on the PATH. Check `accountant --help`. If the command is not found, stop
your workflow and ask to the user to install the `accountant` CLI.

## Command reference

```bash
accountant verify [--workspace <dir>] [--manifest <path>] [--type <id>] [--strict]
```

| Flag | Meaning |
|---|---|
| `--workspace <dir>` | Workspace root to validate. Default: the resolved workspace (see "Workspace resolution"). |
| `--manifest <path>` | Manifest to use. Default: `<workspace>/_meta_docs.yaml`; if absent, the **bundled** default manifest. |
| `--type <id>` | Validate only one manifest entry by `id` (e.g. `receipt`, `accountant_topic`). Consistency checks still scan all entries. |
| `--strict` | Treat `[WARN]` lines as errors (`[SKIP]` is never an error). |

### Schema resolution

For each entry's `schema:` path, the CLI prefers the **workspace copy** (e.g.
`<workspace>/schemas/receipt.schema.yaml`) and falls back to the **bundled**
schema shipped with the CLI. Receipt records use `receipt.schema.yaml` (receipt v2; the v1 schema is kept as
`receipt-v1.schema.yaml` for the migration only) and the receipt index `receipts-index-v2.schema.yaml`. The
`receipt` entry also runs `receipt_integrity`, the same check as `accountant receipt check`: errors for a source
file missing or not matching `file.sha256`, an id that does not match the hash, duplicate ids, a `duplicate_of`
naming no record, and an impossible status (e.g. an error finding outside `needs_review`). A status that is only
stale (a provider enabled, a known merchant added since) is a `receipt check` warning that any receipt write refreshes and `receipts_index` runs `receipts_index_fresh`
(`accountant receipt index --check`). So a bare data folder with no local `schemas/` or
`_meta_docs.yaml` still validates against the bundled doctrine — zero local config.

## Workspace resolution (all commands)

Every command finds the workspace the same way, first match wins:

1. `--workspace <dir>`
2. `ACCOUNTANT_WORKSPACE` environment variable
3. walk up from the current directory to the first folder containing
   `accountant.yaml` (else the first folder holding a legacy marker: `PROJECT.md`,
   `PROJET.md`, `_meta_docs.yaml`, `.accountant/`) — so running from a subfolder works
4. **deprecated**: `plugins/accountant/workspace.properties` (a warning is printed on stderr;
   it will be removed in a future release)

`verify` and `migrate` fall back to the current directory when nothing is found.
`accountant config path` prints the result.

## `accountant config` — the workspace configuration

`accountant.yaml` at the workspace root is the single structured configuration
(company, fiscal settings, operator, preferences, providers, accounting firm,
premises, known merchants). It is a stable, rarely edited profile. Settled
decisions and open questions are **not** stored in it: they live in two linked
YAML files (`records.decisions`, default `decisions.yaml`; `records.open_questions`,
default `open-questions.yaml`; paths relative to the workspace root, no absolute
path, no `..`), created by the first `config add` (a missing file is an empty
list). The same commands read and write them transparently. It holds
professional data only and never secrets or bank identifiers. Skills read it
through these commands; nothing parses `PROJECT.md` (narrative only).

```yaml
# accountant.yaml (optional block; both keys default to the values shown)
records:
  decisions: decisions.yaml
  open_questions: open-questions.yaml
```

```bash
accountant config path  [--workspace <dir>] [--json] [--all]
accountant config check [--workspace <dir>] [--quiet] [--json] [--strict]
accountant config get   [key] [--workspace <dir>] [--json] [--brief]
accountant config set   <key> <value> [--workspace <dir>]
accountant config add   <key> <value> [--workspace <dir>]
accountant config init  [--workspace <dir>] [flags] [--answers <file>] [--from-project-md] [--force]
accountant config show  [--workspace <dir>]
```

| Command | Meaning |
|---|---|
| `path` | Prints the resolved workspace directory (stdout only; exit 2 if none). `--json`: workspace, config path, how it was resolved, whether the config exists, and `records` (path, absolute path, exists per records file). `--all`: also prints the config path and the records files. |
| `check` | Validates `accountant.yaml` (JSON Schema + SIREN Luhn for FR, SIRET prefix, dates, referenced files, records paths, secrets scan, and `known_merchants` against the country pack: unique ids, names/aliases unique once normalized, category in the taxonomy, GL account in the pack chart unless `allow_custom_gl` (then a `GL_CUSTOM` warning), VAT rate plausibility, SIREN / VAT number checks; plain-string merchants only warn, with a hint to migrate) **and its linked records files** (own schema, duplicate ids, `supersedes` references, secrets scan; errors are prefixed with the file path, e.g. `decisions.yaml: /decisions/0/date: ...`). Inline `decisions` / `open_questions` left in `accountant.yaml` fail with a hint to run `accountant migrate`. **Exit 0** ok, **1** invalid or incomplete, **2** workspace or file not found, **3** needs `accountant migrate` (legacy `PROJECT.md` without `accountant.yaml`). `--quiet`: no output on success, one stderr line on failure (use as a gate). `--json`: `{status, exitCode, workspace, configPath, source, errors[], warnings[], files[]}` where `files[]` lists `{role: config|decisions|open_questions, path, exists, errors}`. `--strict`: warnings fail too. |
| `get [key]` | Whole `accountant.yaml` with defaults applied (including the `records` paths), or one dotted key (`preferences.output_language`, `decisions[0].id`; `decisions` and `open_questions` come from the linked files, `[]` when absent). Scalars print raw, objects as YAML; `--json` for JSON. Unknown key: exit 1. |
| `get --brief` | The compact summary skills embed in their preamble (format below); with `--json`, the same data as JSON. |
| `set <key> <value>` | Validated, comment-preserving write. `<value>` is YAML/JSON: `fr`, `true`, `12`, `'["A","B"]'`, `'{"role":"owner_manager","expertise":"novice"}'`; a numeric-looking string stays a string when the schema wants one (SIREN). Paths: dotted (`company.siren`), bracket (`'decisions[0].status'`, quote it in the shell) or dot-index (`decisions.0.status`). Refuses schema-invalid values, semantic errors (SIREN Luhn, duplicate ids), a literal `null`/`~` (use `unset`) and secret-looking keys/values (tokens and API keys, passwords, private keys, IBAN, card numbers, bearer/Basic/JWT, URLs with credentials, long opaque strings); the file is left untouched. A stale `DRAFT` header is removed once the config becomes valid. |
| `add <key> <value>` | Append one item to an array key (`decisions`, `open_questions`, `known_merchants`, `'known_merchants[0].aliases'`). Same validation as `set`. A `known_merchants` item is an object (`'{id: example-shop, name: "Example Shop", aliases: [EXAMPLE SHOP SAS]}'`); a plain string is refused. `decisions` / `open_questions` items are appended to the linked file, created on the first `add`; `accountant.yaml` is left untouched. |
| `unset <key>` | Remove a key or an array item (`known_merchants[0]`, `decisions.1`); comments are preserved. Refused (file untouched) when the result is invalid, e.g. a required field would be removed. |
| `init` | Create `accountant.yaml` only (never the records files; `--from-project-md` is the one exception and writes the imported decisions/open questions to their files) in `--workspace`, else `ACCOUNTANT_WORKSPACE`, else the current directory; refuses to overwrite without `--force`, which first copies the old file to `accountant.yaml.bak` (a timestamped name if that exists) and prints the path. When the target is the current directory and a parent folder already holds `accountant.yaml`, it refuses (hint printed) unless `--workspace <dir>` or `--force` is given. Flags: `--country` (default `FR`), `--legal-name`, `--legal-form`, `--siren` (FR only), `--registration-id` (other countries), `--year-end MM-DD`, `--tax-regime`, `--vat-regime`, `--role`, `--expertise`, `--display-name`, `--output-language`, `--conversation-language`. Precedence: `--from-project-md` < `--answers <file.yaml>` < flags. Missing required fields do not block: the file is written as a DRAFT and the missing keys are listed (`check` exits 1 until they are set). Invalid enum values or secret-looking input are refused. |
| `show` | Human-readable markdown rendering (includes the decisions and open questions from the linked files). |

`--brief` output (stable format, 5 lines; `?` marks a missing value):

```
workspace: /abs/path/to/workspace
company: ACME SARL (SARL, SIREN 732829320)   # non-FR: (GmbH, registration HRB 12345), no SIREN
operator: role=owner_manager expertise=informed
preferences: output_language=en conversation_language=match_user confirmation=external_writes explanation_depth=standard
providers: tiime=enabled revolut=disabled
```

`operator` gains ` name="..."` when a display name is set. Defaults:
`output_language=en`, `conversation_language=match_user`,
`confirmation=external_writes`, `explanation_depth` from `expertise`
(novice=teach, informed=standard, expert=terse); a provider absent from the
config is `disabled`.

Required for any country: `schema_version`, `country`, `company.{legal_name,legal_form}`,
`fiscal.year_end`, `operator.{role,expertise}`. For `country: FR` also `company.siren`,
`fiscal.tax_regime` and `fiscal.vat_regime`; FR is the only country with French identifiers
(`siren`, `siret`, `ape_code`, `manager_status`, rejected elsewhere) and enumerated legal forms
(EURL, SASU, SARL, SAS, SA, SCI, EI, other), tax regimes (`is_simplified`, `is_normal`,
`ir_real`, `micro`) and VAT regimes (`ca3_monthly`, `ca3_quarterly`, `ca12_annual`,
`franchise`). Other countries use free-text `legal_form`, optional free-text `tax_regime` /
`vat_regime`, and an optional `company.registration_id`. `fiscal.currency` defaults from the
country when obvious (FR/DE/... EUR, US USD, GB GBP) and is otherwise left unset. A
`schema_version` other than 1 is reported as unsupported (no automatic upgrade exists yet). Settled decisions live in `decisions.yaml` (`schema_version: 1` + `decisions: [...]`; items: `id`, `date`, `decision`,
optional `topic`, `status`, `validated_by`, `supersedes`, `ref` to a markdown rationale file) and open questions in
`open-questions.yaml` (`open_questions: [{id, question, raised?, topic_ref?}]`), each with its own bundled schema
(`accountant-decisions.schema.yaml`, `accountant-open-questions.schema.yaml`).
`accountant verify` validates `accountant.yaml` and both records files with the same schemas and checks
(`[WARN]` when `accountant.yaml` is absent in a fresh workspace; a missing records file is normal).

## `accountant receipt` — the receipt store

The CLI is the only writer under `receipts/`. Skills never write, move or edit a
file there; they pipe JSON to these commands. Every command takes `--workspace <dir>`
and `--json`. Write commands also take `--dry-run` and `--no-index`, hold the
`receipts/.lock` lock and regenerate `receipts/_index.yaml`. Run
`accountant receipt <command> --help` for every option.

| Command | Purpose |
|---|---|
| `receipt schema --format md --kind extraction\|judgment` | Field reference of the pass-1 and pass-2 JSON contracts, generated from the schemas and the country pack. |
| `receipt intake <paths...> [--move]` | Copy files into the receipts inbox (`receipts/` root); exact duplicates are skipped. |
| `receipt inbox` | List inbox files with sha256 and any record holding the same bytes. |
| `receipt add <file> --extraction -` | Pass 1: validate the extraction, file the document under `YYYY-MM/`, write the record. `--reextract <id>` replaces the facts of a filed record; `--keep-duplicate` files an exact duplicate. |
| `receipt context <id>` | Pass-2 input bundle: facts, company profile, decisions, known merchant, pack slices. |
| `receipt judge <id> --input -` | Pass 2: validate and apply the judgment. `--rejudge` replaces an existing one; `--allow-custom-gl` accepts an account outside the chart. |
| `receipt gaps` | Open questions grouped by theme (alerts, info to complete, stale or missing judgments). |
| `receipt enrich <id> --input -` | Apply user answers: `business_context`, `notes`, `extra_info`, `fx_settlement`, `resolve`, `rejudge`. |
| `receipt check [targets...] \| --all \| --file <path>` | Run the receipt rules. Read-only. |
| `receipt show <id> [--for tiime\|revolut]` | One record, or the payload a provider skill pushes: merchant, amounts, FX, file, provider `label` and `comment` from `providers/<provider>.yaml`, `review` (`blockers`, `questions`, `warnings`), `sync` and `pushed_fingerprint_now`. |
| `receipt list` / `receipt status` | Query records (`--status`, `--month`, `--merchant`, `--sync`, `--fields`) and summarize the store. |
| `receipt sync set <id>` / `receipt sync batch` | Record a provider sync state. The CLI never calls a provider. |
| `receipt index [--check]` | Regenerate `_index.yaml`, or check that it is fresh. |

Exit codes: 0 ok; 1 validation error (nothing written); 2 usage, IO, lock busy or
no workspace; 3 v1 receipt records present (run `accountant migrate`); 4 exact
duplicate refused; 5 id not found; 6 store blocked, a record cannot be loaded (write
commands refuse to run; `--json` prints `{status: "store_blocked", invalid_records}`;
run `accountant receipt check --all`, repair, then retry). On any non-zero exit the
reason is on stderr. `accountant --version` prints the CLI version; the receipt
commands need >= 0.3.0.

## `accountant migrate` — upgrade a French-era workspace

Older workspaces used French names (`PROJET.md`, `_sujet.yaml`, `*_solde.yaml`,
category slugs such as `restauration`, ...).
`accountant migrate` upgrades them to the English layout **and archives the data
of removed personal features** (see "Archiving" below). **It is a dry-run by
default**: it prints the plan and changes nothing.

```bash
accountant migrate [--workspace <dir>] [--apply] [--force] [--check]
                   [--rewrite-project-headings] [--output-language <code>]
                   [--rollback] [--json]
```

| Flag | Meaning |
|---|---|
| `--workspace <dir>` | Workspace root. Default: the resolved workspace (see "Workspace resolution"). |
| `--apply` | Execute the plan. Without it, only the plan is printed. |
| `--force` | Allow `--apply` on a dirty git tree, or outside a git repository (back up first). |
| `--check` | Dry-run that exits 1 while changes are pending (CI gate). |
| `--rewrite-project-headings` | Also translate the French headings of `PROJECT.md` and renumber them to the PROJECT.md template (1 Overview, 2 Company profile, 3 Workspace structure, 4 Premises use agreement, 5 Settled decisions, 6 Open questions); old-numbered English headings (4-7) are renumbered too, idempotently. Otherwise only counted. |
| `--output-language <code>` | Set `preferences.output_language` (ISO 639-1) in `accountant.yaml` (the new draft, or an existing file if the key is absent). Not set by default: a missing value means `en`. Use `--output-language fr` to keep French Tiime/Revolut comments. |
| `--rollback` | Plan (or, with `--apply`, execute) the undo of the last run from the journal. Files changed since the migration (SHA-256 recorded in the journal) are listed as "modified since migration" and kept unless `--force`; other files are restored (exit 1, journal `partially-rolled-back`, retry with `--force`). A journal without hashes (older version) is unverifiable and also needs `--force`. |
| `--json` | Print the plan as JSON. |

What it does, in order: renames files/folders (`git mv` inside a git repo;
`PROJET.md` -> `PROJECT.md`, `_sujet.yaml` -> `_topic.yaml`, topic
mail/attachment names, legacy folders), then rewrites YAML values
by allow-listed field (`nature.category`, `amounts.payment_method`,
the `À documenter` sentinel, `DOUBLON` in `alerts[].message`),
file-name strings, and category keys of derived indexes. YAML edits are spliced
into the source text, so **comments, quoting and untouched lines are preserved**.
Free text (summaries, notes, messages) is never translated, and `inbox/`,
`.git`, `.accountant/` are never touched.

Safety: refuses `--apply` on a dirty git tree (or a non-git folder) without
`--force`; never overwrites (both old and new present = conflict, skipped, exit 1);
unmapped user-defined values are kept and listed; backups of edited files and a
journal are written to `.accountant/`; a second run reports "Nothing to do".
Customized `_meta_docs.yaml` / `schemas/` copies are not overwritten (only
byte-identical previous bundled versions are refreshed); the plan lists what to
merge by hand. The agent's own memory files (`$MEMORY_DIR` in the plan: the host's
per-project memory directory, outside the workspace) are never modified; the command
prints the renames to make by hand.

### Archiving data of removed personal features

The toolkit is professional-accounting only. Workspaces may still hold data of
features that no longer exist; `accountant migrate` MOVES it (never deletes it)
under `_archived/` at the workspace root so you can decide what to delete:

| Legacy data | Archived to |
|---|---|
| `income-tax/` (payslips, tax notices, estimates, indexes, ...) | `_archived/income-tax/` (whole tree, structure preserved, byte-for-byte; `git mv` in a git repo) |
| Household / employers / personal-tax sections of `PROJECT.md` (recognized by their known French or English headings, e.g. `## 3. Foyer fiscal — ...`, `## 3. Tax household — ...`) | extracted to `_archived/PROJECT-personal.md` and removed from `PROJECT.md`. Unrecognized headings are never touched; lines that look personal are only reported. |
| `TAXPAYER_POSITION` alerts in `receipts/YYYY-MM/*.yaml` | removed from the record (comments of other alerts preserved) and appended to `_archived/removed-alerts.yaml` (`record:` path + the alert) |

Archive actions are journaled and undone by `--rollback --apply`. If the
target already exists (e.g. `_archived/income-tax/`), the move is reported as a
conflict and skipped. `_archived/` is never scanned by `migrate` or validated by
`verify`; while `income-tax/` (or a household section) is still in the
workspace, `verify` prints a `[WARN]` suggesting `accountant migrate`. A
top-level `income-tax` that is a symlink is never moved or followed: the plan
notes it and you move it manually.

### Config step (`2026-config-1`)

Chained after the English step, in the same run: if `PROJECT.md` (or `PROJET.md`)
exists and `accountant.yaml` does not, migrate drafts `accountant.yaml` from the
known headings and table labels (current English template and French-era labels),
**leaving anything it cannot read absent** (nothing is invented; `operator` is never
imported and must be set afterwards). It also copies the original `PROJECT.md`
verbatim to `_archived/PROJECT-pre-config.md` and adds a short banner to
`PROJECT.md` (prose untouched). `Output language:` is imported into
`preferences.output_language`. Imported decisions get `validated_by: pending`, the
import date as `date`, and `ref: PROJECT.md`. Journaled like the rest: the created file is
deleted and `PROJECT.md` restored by `--rollback --apply`. If `accountant.yaml` already
exists the step is skipped with a note. Afterwards run `accountant config check` and
complete what it reports with `accountant config set`. Imported decisions and open questions are written to
`decisions.yaml` / `open-questions.yaml` (not to `accountant.yaml`); `--rollback --apply` deletes those files too,
and keeps one you edited after migrating unless `--force` is given.

The same step also fixes an **existing** `accountant.yaml` that still carries inline `decisions` / `open_questions`
(`config check` reports it with a hint): they move, unchanged, to the linked files and are removed from
`accountant.yaml` (comments kept), journaled and reversible the same way. It reports a conflict and moves nothing
when the target file already exists (merge by hand, then remove the inline list).

### Merchants step (`2026-merchants-1`)

Chained after the config step, in the same run (one journaled edit of `accountant.yaml` when both apply). Every
plain-string `known_merchants` entry of an existing `accountant.yaml` becomes `{id: <slug of the name>, name: <the
string>}`: nothing else is filled in (no category, GL account or rate). Slug collisions get `-2`, `-3`; a string
whose normalized name (case, accents, punctuation and legal form ignored) repeats an earlier entry is removed and
listed in the plan. Comments are kept; `--rollback --apply` restores the string list byte for byte; re-running is a
no-op. A `known_merchants` that is not a list is reported as a conflict. Drafts created by the config step are
already structured. The marker gets `merchants_migration: 2026-merchants-1`. Afterwards, enrich the entries with
`accountant config set 'known_merchants[N].<field>' ...` (aliases, category, GL account, VAT rate) as the user
confirms them.

### Receipts step (`2026-receipts-2`)

Chained after the merchants step, in the same run and journal. Needs a valid `accountant.yaml` (otherwise the step
is deferred with a note). Each receipt v1 record (`receipts/YYYY-MM/*.yaml` without `schema_version`) is rewritten
in place as a v2 record: id `rcp_<sha256[:12]>` of its source file (16 hex digits on a prefix collision; same bytes
as an earlier record: `-dN` suffix and `duplicate_of`; source file missing: `file.missing: true` and an id derived
from the path), `file.sha256`, `document_type`, structured merchant (SIREN from the SIRET, country from the VAT
prefix), v1 alerts mapped to the pack catalog (a `RECEIPT_PARTIAL` whose message says DUPLICATE sets
`duplicate_of` from the file it names), what v2 has no field for kept in `notes`, and the status recomputed by the
same `evaluate()` as `accountant receipt` (migrated judgments are stale: at most `validated` or `needs_review`;
anything the migration could not map adds a `MIGRATION_REVIEW` alert). No record moves; no extraction sidecar
is written. A verbatim copy of each v1 record goes to `_archived/receipts-v1/YYYY-MM/`.

The four markdown sync logs are parsed into `sync.tiime` / `sync.revolut`: uploaded lines and lines under a
done heading become `synced` (Revolut transaction UUID as external ref when present, else
`legacy:<log name>`), other blocker lines become `blocked` (reason and requested action split on the dash),
the latest dated line wins. An existing v2 sync state is never overwritten. Lines that name no record, or sit
under an informational heading (documented duplicates, queue, out of scope), are listed in the plan and kept in
`_archived/receipt-logs/unparsed.md`; the logs are archived under `_archived/receipt-logs/`. A v1 record that
cannot be converted (fails the v2 schema) is a conflict: it, and the logs, stay in place until it is fixed. The
v2 index `receipts/_index.yaml` is rebuilt. The marker gets `receipts_migration: 2026-receipts-2`.

An interrupted `--apply` (crash, kill) leaves the journal `in-progress`: re-run `accountant migrate --apply`
to finish it (already applied changes are kept, the rest is applied; a dirty git tree then needs `--force`), or
`--rollback --apply` to undo it.

After `--apply`: run `accountant verify`. `verify` prints a warning while a
legacy layout is detected, and exits 3 while receipt v1 records remain or the receipt migration is unfinished.

## Output & exit code

Per entry: `[OK]` (schema OK / check passed), `[FAIL]` (with the offending file
and the JSON-Schema error path), `[WARN]` (no file matched a pattern, legacy
layout/personal data, or a derived index still containing a removed alert code
such as `TAXPAYER_POSITION`: run `accountant receipt index`; or a legacy receipt sync log still present),
`[SKIP]` (a check with nothing to check yet, e.g. no index and no source
documents on a fresh workspace; not an error, even with `--strict`; source
documents without an index remain a `[FAIL]`), `[..]` (no schema declared). Final summary line gives the file/error counts.

**Exit code 0 = clean; 1 = errors** (the summary line prints the count). **Exit 3** without any validation
when the workspace needs `accountant migrate` first: receipt v1 records remain, or the receipt migration is
unfinished (legacy sync logs still in `receipts/` next to records it could not convert). Use it as a gate in
scripts. `NO_COLOR=1` disables ANSI colors for clean logs.

## Examples

```bash
# Validate the whole workspace (run from inside it, or any subfolder)
accountant verify

# Gate before a write-capable workflow, then load the preamble summary
accountant config check --quiet && accountant config get --brief

# Validate a workspace elsewhere
accountant verify --workspace /path/to/my-accounting

# Only the receipt records
accountant verify --workspace /path/to/my-accounting --type receipt

# Clean output for logs / CI
NO_COLOR=1 accountant verify --workspace /path/to/my-accounting
```

Example of a clean run:

```
[OK]   receipt                      → 96 file(s), schema OK
[OK]   accountant_topic             → 3 file(s), schema OK
[OK]   index_aggregates_documents (accountant_index)
[OK]   Summary: 99 file(s) validated, 0 error.
```

## Reading and fixing failures

A failure looks like:

```
[FAIL] receipt                      → 96 file(s), 1 in error
       receipts/2026-01/foo.yaml /merchant/name: must be string
```

- The path after the filename (`/merchant/name`) is the **location inside the
  YAML**; the message is the JSON-Schema violation. Open that file, fix that key.
  Receipt records are the exception: never edit them by hand. Re-extract the facts
  (`accountant receipt add <source> --extraction - --reextract <id>`) or re-judge
  (`accountant receipt judge <id> --input - --rejudge`) through `receipt-describe`.
- `schema missing: …` → the `schema:` path in the manifest is wrong, or the
  schema isn't bundled/in-workspace.
- A consistency `[FAIL]` like `document not referenced in the index` /
  `index reference without a source document` means an `_index.yaml` drifted from
  its source records. For receipts, run `accountant receipt index`.

Fix the record (or index), then re-run `accountant verify` until it exits 0.

## When to run it

- After `inbox-dispatch` routes and describes new files.
- After `receipt-describe` or `receipt-enrich` writes records through `accountant receipt`.
- Before pushing data to Tiime/Revolut or handing it to the accountant.
- As a year-end / pre-commit gate over the whole workspace.

## Extending it

New file families and new cross-checks are added in `packages/accountant-cli`
(schema + `meta-docs.yaml` entry, or a new check in `src/checks/consistency.ts`).
See `CONTRIBUTING.md` and the proposed `add-yaml-resource` /
`add-consistency-check` skills.
