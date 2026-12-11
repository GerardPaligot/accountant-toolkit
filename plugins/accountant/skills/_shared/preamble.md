# Canonical skill preamble (v1)

Source of truth for the block inlined at the top of every `skills/*/SKILL.md`
(just under the H1 title). Codex and MCP hosts only deliver SKILL.md text, so
the block is copied into each skill, never referenced. Do not edit the copies:
edit this file, then run `npm run sync-preamble`. `npm test` fails if a copy
drifts. Variant per skill: `preamble-variants.json`.

- `gated`: write-capable skills. Hard stop when the config check fails.
- `notice`: reference skills and `project-bootstrap`. One-line notice, then continue.
- `exempt`: `workspace-configure` only. Never gated.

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

<!-- accountant-preamble:start v1 exempt -->
> **Workspace configuration (this skill is never gated)**
>
> This skill creates and repairs the configuration, so it runs even when the configuration is missing or invalid. This skill requires accountant CLI >= 0.3.0. If the `accountant` command is not found, stop and ask the user to install the CLI. If `accountant --version` prints a version below 0.3.0 or rejects the option, or `accountant config` is an unknown command, the CLI is too old: stop and ask the user to update it to >= 0.3.0. Otherwise run `accountant config check --json` to learn the state, and when the check passes run `accountant config get --brief` and apply `conversation_language`, `explanation_depth` and `confirmation` to the session (`match_user` = the user's own language). Without a valid config, talk in the user's language and explain terms as for a novice.
<!-- accountant-preamble:end -->
