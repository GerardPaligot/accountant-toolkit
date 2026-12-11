# Changelog

All notable changes to this project are documented here. Versions follow
[Semantic Versioning](https://semver.org/).

## 0.3.0

First public release. The root package, the `accountant` CLI, the plugin
manifests and the Claude marketplace entry share version 0.3.0. The CLI and
the plugin go straight from 0.1.0 to 0.3.0 to align with the root package.
They have no 0.2.0 release.

### Breaking

These items only affect workspaces created with earlier, pre-public versions.
New users have nothing to migrate.

- **Receipt v2.** Receipt records use the v2 schema: content-derived ids
  (`rcp_<sha256[:12]>`), `file.sha256`, `document_type`, structured merchant,
  and a status derived from separate extraction and judgment passes. Every
  `accountant receipt` command, and `accountant verify`, exits 3 while receipt
  v1 records remain. Run `accountant migrate` (dry-run, then `--apply`) to
  convert them in place. It archives a verbatim copy of each v1 record and
  folds the old markdown sync logs into each record's `sync` block.
- **Workspace configuration.** Company facts live in `accountant.yaml`,
  managed with `accountant config`. `PROJECT.md` is narrative only and is never
  parsed. `accountant migrate` drafts `accountant.yaml` from an existing
  `PROJECT.md`. Plain-string `known_merchants` entries become structured
  entries.
- **Professional accounting only.** The personal income-tax and payslip skills
  and schemas are removed. `accountant migrate` moves their data under
  `_archived/`.

### Added

- **CLI-owned receipt store.** The `accountant receipt` commands are the only
  writers of `receipts/`: `intake`, `inbox`, `add`, `context`, `judge`, `show`,
  `list`, `status`, `gaps`, `enrich`, `sync set|batch`, `index`, `check` and
  `schema`. A store lock serializes writes.
- **Country packs** (`_common`, `fr`, `generic`): taxonomy, chart of accounts,
  VAT rates, and SIREN/SIRET and VAT-number checks.
- **Provider mappings for Tiime and Revolut** in the bundled
  `providers/tiime.yaml` and `providers/revolut.yaml`.
  `accountant receipt show --for tiime|revolut` returns the label, comment and
  review payload the provider skills push. `accountant.yaml` accepts
  `providers.<name>.labels` overrides.
- `accountant --version`. Every skill's configuration preamble requires
  accountant CLI >= 0.3.0.
- **Codex support.** `plugins/accountant/.codex-plugin/plugin.json` and
  `.agents/plugins/marketplace.json` make the plugin installable with
  `codex plugin marketplace add`. Skill text no longer assumes Claude Code.
- `AGENTS.md` for coding agents working in this repository.
- MIT license.

### Changed

- The receipt-describe, receipt-enrich, inbox-dispatch, tiime-receipt-upload,
  revolut-receipt-attach and revolut-receipt-attach-cli skills drive the
  `accountant receipt` CLI instead of editing YAML files.
- `accountant-mcp` 0.1.1 reports its package version to MCP clients instead of
  a hard-coded `1.0.0`. Its docs target MCP clients without native skill
  support.
- `plugins/accountant/workspace.properties` stays as a deprecated workspace
  fallback. It will be removed in a future release.

### Removed

- The legacy Python receipt helpers (`build_index.py`, `apply_update.py`,
  `scan_gaps.py`) and the shared Python config module. The `accountant` CLI
  replaces them.
- The Gemini CLI adapter (`plugins/accountant/GEMINI.md`). An MCP client can
  still load the skills through `accountant-mcp`.
