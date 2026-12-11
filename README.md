# accountant-toolkit

A reusable toolkit for managing the **professional accounting** of a company
(country packs: FR, generic) — a folder of company receipts, invoices and correspondence with
the accounting firm, described as validated YAML records, then pushed to
Tiime and Revolut Business. Personal finances (payslips, personal income tax)
are out of scope.

It ships four things from one repo:

1. **A plugin for Claude Code and Codex** (`plugins/accountant`) — skills
   that turn source documents into YAML records and push their metadata to Tiime
   and Revolut Business.
2. **`accountant` CLI** (`packages/accountant-cli`) — validates
   the YAML the skills produce against bundled JSON Schemas, plus inter-file
   consistency checks. Deterministic, no LLM, fast, low token cost.
3. **`accountant-mcp` MCP server** (`packages/accountant-mcp`) — exposes every
   skill as an MCP prompt, so an MCP client without native skill support
   (Cursor, Zed, local LLMs) can load them too.
4. **`revolut` CLI** (`packages/revolut-cli`) — a read-only
   client of the official Revolut Business API, used by the
   `revolut-receipt-attach-cli` skill to inventory expenses without
   driving a browser.

**The idea:** any accountant folder holds *only data*. The schemas, validation
logic and skills live here, in the toolkit, and are installed — not copied — into
each project. That is what makes it reusable.

## Layout

```
.                                       # repo root IS the toolkit
├── .claude-plugin/marketplace.json     # makes this repo a Claude Code plugin marketplace
├── .agents/plugins/marketplace.json    # makes this repo a Codex plugin marketplace
├── plugins/accountant/                 # the plugin — skills auto-discovered
│   ├── .claude-plugin/plugin.json      # Claude Code manifest
│   ├── .codex-plugin/plugin.json       # Codex manifest
│   └── skills/<skills>/SKILL.md
├── packages/
│   ├── accountant-cli/                 # YAML validator (Node/TS) + bundled schemas + manifest
│   ├── accountant-mcp/                 # skills as MCP prompts, for clients without skill support
│   └── revolut-cli/                    # one CLI per bank (Revolut today; qonto-cli, … later)
├── docs/superpowers/plans/             # implementation plans
├── package.json                        # npm workspaces root (packages/*)
├── README.md                           # (this file)
├── CHANGELOG.md                        # release notes
├── AGENTS.md                           # instructions for coding agents working in this repo
├── ARCHITECTURE.md                     # architecture & decisions
├── CONTRIBUTING.md                     # how to contribute + proposed skills roadmap
└── LICENSE                             # MIT
```

## The skills

| Skill | Role |
|---|---|
| `project-bootstrap` | Load project context at session start (config summary, PROJECT.md narrative, indexes). |
| `workspace-configure` | Create, update, repair or migrate the workspace configuration (`accountant.yaml`) through an adaptive interview, writing only through `accountant config` (settled decisions and open questions go to their own linked files). |
| `receipt-describe` | Analyze receipts in two passes (extraction, judgment); the `accountant receipt` CLI files each record. |
| `receipt-enrich` | Complete receipt records with the user's answers (`accountant receipt gaps` / `enrich`), then re-judge. |
| `inbox-dispatch` | Detect the type of each file dropped in `inbox/` and route it to the right sub-skill. |
| `tiime-receipt-upload` | Push filed receipt records to Tiime (Playwright MCP): payload from `accountant receipt show --for tiime`, outcome with `receipt sync set`. |
| `revolut-receipt-attach` | Attach receipt files to Revolut Business transactions (Playwright MCP): payload from `receipt show --for revolut`, outcome with `receipt sync set`. |
| `revolut-receipt-attach-cli` | Same, with the inventory done by the `revolut` CLI; the upload stays in Playwright. |
| `accountant-cli` | How to use the `accountant` CLI to validate workspace YAML. |
| `revolut-cli` | How to use the `revolut` CLI to read Revolut Business data. |

## Quickstart

### Install the skills (plugin)

Claude Code:

```
/plugin marketplace add GerardPaligot/accountant-toolkit
/plugin install accountant@accountant-toolkit
```

Codex:

```bash
codex plugin marketplace add GerardPaligot/accountant-toolkit
codex plugin add accountant@accountant-toolkit
```

Both read the same `plugins/accountant/skills/<name>/SKILL.md` files. Skills are
auto-discovered, nothing else to declare. The skills call the `accountant` CLI, so
install it too (below).

The browser skills (`tiime-receipt-upload`, `revolut-receipt-attach`,
`revolut-receipt-attach-cli`) drive a logged-in Chromium through a
[Playwright MCP server](https://github.com/microsoft/playwright-mcp). Configure one
in your agent (Claude Code: `claude mcp add`; Codex: `[mcp_servers]` in
`~/.codex/config.toml`) before running them. The other skills need no MCP server.

### Install the CLIs (local, no registry)

This is a single-user toolkit, so the CLIs are **installed locally from this
checkout** — not published to a package registry. Build once, then `npm link`
each package to put its command on your `$PATH`:

```bash
npm install                              # npm workspaces: deps for both CLIs
npm run build                            # builds every package → dist/
npm test                                 # runs every package's tests

# expose the bins globally (symlinks into this checkout)
( cd packages/accountant-cli  && npm link )   # → `accountant`
( cd packages/revolut-cli     && npm link )   # → `revolut`
( cd packages/accountant-mcp  && npm link )   # → `accountant-mcp`  (MCP server)
```

Because `npm link` symlinks the global command at `dist/index.js`, a later
`npm run build` is picked up automatically — no reinstall. (To remove a bin:
`npm rm -g @gpaligot/accountant-cli` / `npm rm -g revolut-business-cli`.) If you
prefer not to link, run a CLI directly:
`node packages/accountant-cli/dist/index.js verify …`.

### Use skills from another MCP client (Cursor, Zed, …)

Claude Code and Codex load the skills natively through the plugin and do not need
this server. For an MCP client without skill support, the `accountant-mcp` server
exposes every skill as an MCP prompt. Any client that supports `prompts/get` can
load a skill into its context:

```json
{
  "mcpServers": {
    "accountant-skills": {
      "command": "accountant-mcp"
    }
  }
}
```

Call `prompts/list` to enumerate skills, `prompts/get` with a skill name to
inject it. Override the skills directory with `--skills-dir <path>` or
`ACCOUNTANT_SKILLS_DIR=<path>` if the server runs outside this checkout.

Skills use three placeholders the agent resolves itself: `$WORKSPACE` (the
`workspace:` line of `accountant config get --brief`), `$SKILL_DIR` (the directory of
the `SKILL.md` being followed) and `$MEMORY_DIR` (the client's per-project memory
directory, if it has one).

### Validate an accountant workspace

```bash
# from inside the accountant folder, or pass --workspace
accountant verify --workspace /path/to/accountant-folder
```

`accountant verify` reads the workspace's `_meta_docs.yaml` (or the bundled
default), validates each declared family of YAML against its schema, then runs
the consistency checks. Exit code is non-zero on any error. Receipt records are
validated against the receipt v2 schema (`accountant receipt schema --format md`) and
the index against `receipts-index-v2`; the `receipt_integrity` check (source bytes
match `file.sha256`, ids match and are unique, no impossible status) and `receipts_index_fresh` run
the same code as `accountant receipt check` / `receipt index --check`. A workspace
still holding receipt v1 records makes `verify` exit 3: run `accountant migrate`.

### Workspace configuration (`accountant.yaml`)

Structured facts about the company (fiscal settings, operator, preferences such as
the output language, enabled providers, accounting firm, ...)
live in one file at the workspace root, `accountant.yaml`, managed with the
`accountant config` commands. `PROJECT.md` is narrative only and is never parsed.
The file holds professional data only, never secrets or bank identifiers. It is a stable,
rarely edited profile: settled decisions and open questions live in their own YAML files,
linked from its optional `records` block (`decisions.yaml` and `open-questions.yaml` by
default, relative to the workspace root; created by the first `accountant config add decisions ...`;
a missing file is an empty list). `accountant config get|add|set|unset decisions|open_questions`
read and write them transparently.

```bash
cd /path/to/workspace
accountant config init --legal-name "ACME SARL" --legal-form SARL --siren 732829320 \
  --year-end 12-31 --tax-regime is_simplified --vat-regime ca3_quarterly \
  --role owner_manager --expertise informed
accountant config check          # exit 0 ok, 1 invalid, 2 not found, 3 needs `accountant migrate`
accountant config get --brief    # compact summary used by skills
accountant config set preferences.output_language fr
accountant config unset company.employees   # remove a key or an array item
accountant config add decisions '{"id":"D-001","date":"2026-01-15","decision":"Client meals are deductible with the guest list noted.","validated_by":"accountant"}'
accountant config add known_merchants '{id: example-cloud, name: "Example Cloud", aliases: ["EXAMPLE CLOUD LTD"], category: software-saas, gl_account: "651100"}'
accountant config path --all     # workspace, accountant.yaml and the records files
```

The schema is country-neutral: `siren`, `siret`, `ape_code`, `manager_status` and the French
legal-form / tax / VAT enums apply only to `country: FR` (where `siren` is required). Other
countries use free-text legal form and regimes plus an optional `company.registration_id`, e.g.
`accountant config init --country DE --legal-name "Example GmbH" --legal-form GmbH --year-end 12-31 --role owner_manager --expertise informed`.

The workspace is found by: `--workspace` > `ACCOUNTANT_WORKSPACE` > walking up from the
current directory to `accountant.yaml` > the **deprecated** `plugins/accountant/workspace.properties`
(warning; it will be removed in a future release). A starting example is in
`packages/accountant-cli/examples/accountant.example.yaml` (plus `decisions.example.yaml` and
`open-questions.example.yaml` for the linked files). See
`plugins/accountant/skills/accountant-cli/SKILL.md` for the full reference.

### Migrate an older workspace

Workspaces created before the English migration (`PROJET.md`, `_sujet.yaml`,
French category slugs, ...) or still holding data of the removed personal
features are upgraded with:

```bash
accountant migrate --workspace /path/to/workspace            # dry-run: prints the plan
accountant migrate --workspace /path/to/workspace --apply    # needs a clean git tree (or --force)
accountant migrate --workspace /path/to/workspace            # second run: "Nothing to do"
```

Use `--output-language fr` to keep French comments written to Tiime/Revolut (stored as
`preferences.output_language` in `accountant.yaml`).

**Config step.** If `PROJECT.md` (or `PROJET.md`) exists and `accountant.yaml` does not,
`migrate` also drafts `accountant.yaml` from it (what it cannot read stays absent, nothing
is invented), copies the original to `_archived/PROJECT-pre-config.md`, and adds a short
banner to `PROJECT.md` (prose untouched). Afterwards run `accountant config check` and
complete the reported fields (`operator` is never imported; values that look like secrets or bank identifiers are skipped and reported, never written). Imported decisions and
open questions are written to `decisions.yaml` / `open-questions.yaml`; an `accountant.yaml` that still has them inline gets them moved the same way. Same journal and
`--rollback --apply` as the rest (created files are deleted, unless edited since).

**Merchants step.** Plain-string `known_merchants` entries of an existing `accountant.yaml`
become structured `{id, name}` entries (step `2026-merchants-1`, same run, same journal;
nothing else is filled in). Then add aliases, category, GL account or VAT rate with
`accountant config set 'known_merchants[0].category' software-saas`; `config check` validates
them against the country pack (taxonomy, chart of accounts, VAT rates, SIREN / VAT number).

**Receipts step.** Receipt v1 records (no `schema_version`) become v2 records in place
(step `2026-receipts-2`, same run, same journal): content-derived id `rcp_<sha256[:12]>`,
`file.sha256`, `document_type`, structured merchant, status recomputed by the same
evaluation as `accountant receipt` (migrated judgments are marked stale, so a record is at
most `validated` or `needs_review`; nothing is filed by the migration). No record moves and
no extraction sidecar is written. A verbatim copy of each v1 record goes to
`_archived/receipts-v1/`. The four markdown sync logs (`receipts/_tiime_uploaded.md`,
`_tiime_blockers.md`, `_revolut_uploaded.md`, `_revolut_blockers.md`) are folded into each
record's `sync.tiime` / `sync.revolut`, then archived under `_archived/receipt-logs/`; lines
that name no record are reported and kept in `_archived/receipt-logs/unparsed.md`. The v2
index `receipts/_index.yaml` is rebuilt. A v1 record that cannot be converted is a conflict:
it and the logs stay in place until it is fixed.

**Archiving.** The toolkit is professional-accounting only. Data of the removed
personal features is never deleted: `migrate` moves it under `_archived/` so you
can decide what to delete — `income-tax/` → `_archived/income-tax/` (whole tree),
the household/employers sections of `PROJECT.md` → `_archived/PROJECT-personal.md`,
and `TAXPAYER_POSITION` alerts of receipt records → `_archived/removed-alerts.yaml`.
Archive moves are journaled and covered by `--rollback --apply` (files you edited
after the migration are kept unless `--force`; a symlinked `income-tax` is never moved).
`accountant verify` ignores `_archived/`, warns while `income-tax/` is still present or
an index still holds a removed alert code, and skips index checks on an empty workspace.
See `plugins/accountant/skills/accountant-cli/SKILL.md` for all flags, safety
rules and rollback. Skills were renamed too (e.g. `bootstrap-projet` ->
`project-bootstrap`); re-install the plugin to pick them up.

### Use the Revolut CLI

```bash
revolut auth setup                                   # one-time OAuth consent
revolut expenses list --state missing_info --from 2026-01-01 --to 2026-02-01
```

See `packages/revolut-cli/README.md` for the full command set.

## Documentation

- [CHANGELOG.md](./CHANGELOG.md) — release notes.
- [ARCHITECTURE.md](./ARCHITECTURE.md) — design, the data/doctrine split, the Python→Node port, decisions, known issues.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — dev setup, how to add a schema / check / skill / bank CLI, and the **proposed-skills roadmap**.
- `docs/superpowers/plans/` — implementation plans.

## License

[MIT](./LICENSE)
