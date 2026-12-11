# Architecture — accountant-toolkit (repo-wide)

> Date: 2026-06-25 · Status: post-reset consolidation.
>
> This repository **is** the toolkit: its contents live at the repo root so the
> `.claude-plugin/marketplace.json` is found by `/plugin marketplace add`. This
> document covers the whole repo — the map, the decisions, and the known issues.

## What this repo is

A single home for everything needed to run an **accountant workspace** without
re-implementing it per project:

- the **skills** (a Claude Code and Codex plugin) that do the human-judgement work —
  reading a receipt, deciding what a transaction is;
- the **`accountant` CLI** that does the deterministic work — validating that the
  YAML the skills produced is well-formed and internally consistent;
- the **`revolut` CLI** that does the read-only API work — inventorying Revolut
  expenses so a skill doesn't have to scrape a browser;
- the **schemas + manifest** that encode the doctrine (what a valid record is).

## The core split: data vs doctrine

The design principle behind the whole toolkit:

```
ACCOUNTANT WORKSPACE (per project)        TOOLKIT (this repo, shared)
─────────────────────────────────        ───────────────────────────
receipts/2026-01/*.yaml      (data)       schemas/*.schema.yaml   (doctrine)
receipts/_index.yaml       (data)       meta-docs.yaml          (registry)
accountant/<topic>/_topic.yaml (data)     skills/                 (procedures)
_meta_docs.yaml  (optional override)      accountant verify        (enforcement)
```

A workspace contains only the records (data). The rules that say what a record
must look like, and the procedures that produce them, live in the toolkit and
are *installed*. A workspace may override the bundled schemas/manifest by
shipping its own `schemas/` + `_meta_docs.yaml`; otherwise the bundled ones
apply. Schema resolution is **workspace-copy-first, bundled-fallback**, so a bare
data folder validates with zero local config.

## Components & responsibilities

### Plugin — `plugins/accountant`

`.claude-plugin/plugin.json` declares the plugin for Claude Code and
`.codex-plugin/plugin.json` declares it for Codex; the repo-root
`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` list it
with a relative path. Skills are **auto-discovered** from `skills/<name>/SKILL.md`
— no manifest list. Skill text stays agent-neutral: it names actions (read a file,
run a command, ask the user), not one host's tool names.

Two skills (`tiime-receipt-upload`, `revolut-receipt-attach`) drive a
browser via Playwright MCP because the target tools have **no write API**.
`revolut-receipt-attach-cli` is the accelerated variant: it uses the
`revolut` CLI for the read/inventory phase (fast, cheap) and keeps Playwright
only for the upload.

The three skills never read the record files. They select with `accountant
receipt list --sync <provider>:pending`, read what to push with `accountant
receipt show <id> --for tiime|revolut` and record the outcome with `accountant
receipt sync set|batch`. The payload maps the taxonomy category to a provider
label and a comment template through the bundled mappings
`packages/accountant-cli/providers/<provider>.yaml` (schema
`country-pack.schema.yaml#/$defs/provider_mapping_file`). It also carries review
flags (`blockers`, `questions`, `warnings`) and `pushed_fingerprint_now`, which
`sync set` stores so a later change to the record shows as drift.

### `accountant` CLI — `packages/accountant-cli`

A faithful Node/TypeScript port of the workspace's former Python validator. It
reads the manifest (`_meta_docs.yaml`), resolves each declared family of YAML by
`path` or `path_pattern`, validates against the JSON Schema (Draft 2020-12 via
Ajv), then runs the registered consistency checks. Per-module mapping:

| Python source | Node module | Responsibility |
|---|---|---|
| `yaml_loader.py` | `src/yaml.ts` | Parse YAML keeping ISO dates as strings (CORE_SCHEMA), stringify keys. |
| `verify.py` (file discovery) | `src/manifest.ts` | Load `_meta_docs.yaml`; resolve files by `path` or `path_pattern` regex. |
| `verify.py` (validation loop) | `src/verify.ts` | JSON Schema (2020-12, via Ajv) validation + consistency dispatch. |
| `checks/consistency.py` | `src/checks/consistency.ts` | `index_aggregates_documents` cross-check + registry; `receipt_integrity` and `receipts_index_fresh` delegate to `accountant receipt check` / `receipt index --check`. |
| ANSI logging | `src/output.ts` | `[OK]/[FAIL]/[WARN]/[..]` output. |
| `argparse` entry | `src/index.ts` | `accountant verify` (commander), `--workspace/--manifest/--type/--strict`; `accountant migrate` (dry-run by default). |
| _(new)_ | `src/workspace.ts` | The one workspace-resolution rule used by every command. |
| _(new)_ | `src/config/*`, `src/commands/config.ts` | `accountant config`: schema validation + semantic checks (`check.ts`), defaults/get/set/unset/brief (`model.ts`), secrets guard, `init`, PROJECT.md importer (`from-project-md.ts`). |
| _(new)_ | `src/migrate.ts`, `src/migrate-tables.ts` | One-shot upgrade of French-era workspaces: table-driven renames/value maps, comment-preserving YAML edits (`yaml` package), journal + rollback (resumable after a crash). |
| _(new)_ | `src/migrate-receipts.ts` | Step `2026-receipts-2`: receipt v1 records → v2 in place, markdown sync logs → `sync.*`, v2 index; planned through the same journaled plan. |
| _(new)_ | `src/receipt/*`, `src/commands/receipt*.ts` | `accountant receipt`: schemas, country packs, rules, status evaluation, the CLI-owned receipt store (single writer, lock, index), `receipt_integrity` (`integrity.ts`). |

Faithfulness: Ajv runs with `validateFormats: false` to match Python's
`Draft202012Validator` *without* a format checker; `path_pattern` uses the
manifest's `^…$`-anchored regexes (Python `re.match` semantics); output and exit
code mirror the original (exit = `min(errors, 255)`). Build: **tsup** bundles
`src/index.ts` → `dist/index.js`; schemas + `meta-docs.yaml` ship via the package
`files` field and are read relative to the package root.

Why a separate deterministic CLI at all: the validation is pure computation. Done
by an LLM it would be slow, expensive in tokens, and non-reproducible. Done by a
CLI it is instant, free, and a hard gate. The skills produce; the CLI verifies.

### Workspace configuration ownership

| State | Single owner | Writer | Reader |
|---|---|---|---|
| Workspace path | `src/workspace.ts`: `--workspace` > `ACCOUNTANT_WORKSPACE` > walk-up to `accountant.yaml` > deprecated `workspace.properties` | user / env | every command and script |
| Structured facts (company, fiscal, operator, preferences, providers, firm, premises, merchants): a stable, rarely edited profile | `accountant.yaml` at the workspace root, schema `schemas/accountant-config.schema.yaml` | `accountant config init/set/add/unset`, `accountant migrate` | `accountant config get` (`--brief` for skill preambles) |
| Records (settled decisions, open questions) | their own files linked from the optional `records` block of `accountant.yaml` (defaults `decisions.yaml`, `open-questions.yaml`; relative paths inside the workspace; a missing file is an empty list), schemas `schemas/accountant-decisions.schema.yaml`, `schemas/accountant-open-questions.schema.yaml` | `accountant config add/set/unset decisions|open_questions` (file created by the first `add`), `accountant migrate` | `accountant config get decisions|open_questions`, `config show` |
| Narrative (overview, decision rationale) | `PROJECT.md` and files referenced by `decisions[].ref` | human | human, never parsed |
| Memory | free-form LLM notes, not a source of decisions | host | host |
| Secrets | never in the workspace config; Revolut credentials stay in `~/.config/revolut-cli` | `revolut auth` | `revolut` |

`accountant verify` validates `accountant.yaml` through the manifest (`workspace_config`) and the
records files (`workspace_decisions`, `workspace_open_questions`, optional entries; the
`records_semantics` check follows a custom `records.*` path) with the same validators and
semantic checks as `accountant config check` (unique ids, `supersedes` references, secrets).
Keeping the append-mostly records out of `accountant.yaml` keeps that file stable and its diffs
reviewable; the CLI edits each file atomically with comments preserved. The config holds professional data
only (no secrets, bank identifiers, personal-finance or household data); `set`/`init` refuse
secret-looking keys and values. `country` selects the vocabularies (France today: legal forms and
tax/VAT regimes are enumerated; other countries are free text until their enums are added).
`accountant migrate` converts a legacy `PROJECT.md` (step `2026-config-1`) into an `accountant.yaml` draft
(imported decisions and open questions go to their own records files) and moves inline
`decisions` / `open_questions` of an existing `accountant.yaml` to those files; step `2026-merchants-1`
then turns plain-string `known_merchants` into structured `{id, name}` entries. All journaled and
rollback-able (a created file edited since the migration is protected by its SHA-256).
Step `2026-receipts-2` converts receipt v1 records to v2 in place (id and status from the same
`recordId` / `evaluate()` as the receipt store), folds the four markdown sync logs into each record's
`sync.tiime` / `sync.revolut` and archives them (`_archived/receipt-logs/`, unmatched lines in
`unparsed.md`), and rebuilds the v2 index. Manifest v11 validates receipts against
`receipt.schema.yaml` (v2; v1 is kept as `receipt-v1.schema.yaml` for the migration) and
`receipts-index-v2.schema.yaml`; `verify` and the receipt commands exit 3 while v1 records remain.
`known_merchants` entries (`id`, `name`, `aliases`, identifiers, `category`, `gl_account`, `vat_rate_pct`, ...)
are validated against the active country pack by `config check` and on every `config set/add/unset`
(`src/receipt/merchants.ts`: normalization of names and aliases, matching, checks; the id, VAT-rate and GL
rules are shared with the receipt rules).

**Skill preamble.** Codex and MCP hosts only deliver SKILL.md text, so every skill inlines the same
block (source: `plugins/accountant/skills/_shared/preamble.md`, three variants mapped per skill in
`preamble-variants.json`): run `accountant config check --quiet`, then `accountant config get --brief`
and apply four rules (language, expertise, confirmation, provider gating). Write-capable skills
(`gated`: receipt-describe, receipt-enrich, inbox-dispatch, tiime-receipt-upload, revolut-receipt-attach,
revolut-receipt-attach-cli) hard-stop on a non-zero check and hand over to `workspace-configure`
(exit 3: `accountant migrate` first); reference skills and `project-bootstrap` (`notice`) only warn;
`workspace-configure` (`exempt`) is never gated. `npm run sync-preamble` re-inlines the block,
`npm run check-preamble` and a vitest drift test fail on divergence. `workspace-configure` is the only
interactive writer of `accountant.yaml` and writes it exclusively through `accountant config`.

### `revolut` CLI — `packages/revolut-cli`

A read-only client of the official Revolut Business API, generated from the
OpenAPI spec. The Revolut Business API has **no** receipt-upload or
expense-mutation endpoint, so this CLI cannot replace the Playwright upload — it
only replaces the slow, token-heavy *inventory* phase. Its generated client is
committed, so it builds and runs as-is.

## Decisions

1. **One monorepo.** Marketplace manifest, plugin and both CLIs share one tree,
   one test run. npm workspaces (`packages/*`) tie the CLIs together.
2. **Schemas bundled with the CLI**, with per-workspace override. This is the
   mechanism that turns a one-off workspace into a framework.
3. **Local install, no registry.** This toolkit is single-user, so the CLIs are
   distributed by building from this checkout and `npm link`-ing each package's
   `bin` (`accountant`, `revolut`) onto `$PATH` — not by publishing to npm.
   `npm link` symlinks the global bin at `dist/index.js`, so a later `npm run
   build` is picked up with no reinstall. Publishing to a registry (and the
   `files`/scoped-name/`publishConfig` work it needs) is an explicit non-goal
   until someone else consumes these; a Node SEA single-file binary is a future
   option if a Node-free install is ever wanted.
4. **Two separate binaries, not one.** A network API client (`revolut`) and a
   local file validator (`accountant`) are different concerns; they cohabit the
   repo but ship separately.
5. **Skills were copied, not moved**, from the original private data workspace
   during extraction, so that workspace kept working during the transition.
6. **One CLI package per bank.** Each bank integration is its own
   `packages/<bank>-cli` workspace package (today:
   `revolut-cli`; future: `qonto-cli`, `bnp-cli`, …). They share the toolkit's
   single `npm install` / `build` / `test`, which is what "compatible with the
   toolkit" means. A skill that drives a given bank depends on that bank's CLI.

## Known issues / cleanup (tracked in CONTRIBUTING.md)

1. **`gen` step is broken.** Each bank CLI's `gen` script points at
   `../json/business.json`, which was deleted with the spec folders. The
   *generated client is committed*, so build/run/test are unaffected — but
   regenerating after a Revolut spec change requires re-vendoring the spec
   (e.g. into `packages/revolut-cli/spec/business.json`) and repointing `gen`.

## Status

- ✅ Plugin + marketplace, 10 skills, `accountant verify` (full Python→Node port,
  validated against the original Python checks), bundled schemas, tests,
  `revolut` CLI.
- ⏳ The cleanup item above, plus the proposed-skills roadmap in
  CONTRIBUTING.md.
