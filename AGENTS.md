# AGENTS.md

Instructions for coding agents (Codex, Claude Code, others) working in this
repository. Users of the installed plugin do not need this file: the skills
carry their own instructions.

## Layout

- `plugins/accountant/` is the plugin. `skills/<name>/SKILL.md` are the skills.
  `.claude-plugin/plugin.json` (Claude Code) and `.codex-plugin/plugin.json`
  (Codex) describe the same plugin. Keep their `name`, `version` and
  `description` in sync.
- `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` list
  the plugin for each host.
- `packages/accountant-cli` (`accountant`), `packages/revolut-cli` (`revolut`)
  and `packages/accountant-mcp` (skills as MCP prompts) are npm workspaces.

## Placeholders used in skills

- `$WORKSPACE`: the `workspace:` line of `accountant config get --brief`
  (or `accountant config path`). Never derive it another way.
- `$SKILL_DIR`: the directory holding the `SKILL.md` being followed. Resolve it
  from the path you loaded the skill from (inside the installed plugin, or
  `plugins/accountant/skills/<name>/` in this checkout).
- `$MEMORY_DIR`: the host's per-project memory directory, outside the
  workspace. The CLI never writes to it.

Keep skill text agent-neutral. Name actions (read the file, run the command, ask
the user) rather than one host's tool names. Playwright MCP tool names
(`browser_*`) are fine: they come from the MCP server, not the host.

## Rules

- The configuration preamble at the top of every skill is generated. Edit
  `plugins/accountant/skills/_shared/preamble.md`, then run
  `npm run sync-preamble`.
- Changing a bundled `packages/accountant-cli/meta-docs.yaml` or
  `schemas/*.yaml` that is already released: add the released file's sha256 to
  `LEGACY_BUNDLED_SHA256` (`test/bundled-hashes.test.ts` enforces it).
- Skills must only name `accountant receipt` commands and flags that exist: the
  drift test (`test/skill-cli-drift.test.ts`) checks the skills, the READMEs and
  this file.
- No personal or business data in the repo: examples use the ACME test company
  and `example` names.

## Checks

```bash
npm run typecheck
npm run build
npm test
npm run check-preamble
claude plugin validate .
```
