# accountant — plugin for Claude Code and Codex

Skills to manage the professional accounting of a company workspace (country packs: FR, generic). Personal finances (payslips, personal income tax) are out of scope. Each skill turns a class of
source documents into validated YAML records, or pushes that data to an external
tool. They pair with the `accountant` CLI (`packages/accountant-cli`), which
validates the produced YAML against the bundled schemas.

## Skills

| Skill | Role |
|---|---|
| `project-bootstrap` | Load project context at session start (config summary, PROJECT.md narrative, indexes). |
| `workspace-configure` | Create, update, repair or migrate the workspace configuration (`accountant.yaml`) through an adaptive interview, writing only through `accountant config` (settled decisions and open questions go to their own linked files, `decisions.yaml` and `open-questions.yaml`). |
| `receipt-describe` | Analyze receipts in two passes (extraction, judgment); the `accountant receipt` CLI files each record. |
| `receipt-enrich` | Complete receipt records with the user's answers (`accountant receipt gaps` / `enrich`), then re-judge. |
| `inbox-dispatch` | Detect the type of each file dropped in `inbox/` and route it to the right sub-skill. |
| `tiime-receipt-upload` | Push filed receipt records to Tiime (Playwright MCP): payload from `accountant receipt show --for tiime`, outcome with `receipt sync set`. |
| `revolut-receipt-attach` | Attach receipt files to Revolut Business transactions (Playwright MCP): payload from `receipt show --for revolut`, outcome with `receipt sync set`. |
| `revolut-receipt-attach-cli` | Same, with the inventory done by the `revolut` CLI; the upload stays in Playwright. |
| `accountant-cli` | How to use the `accountant` CLI to validate workspace YAML. |
| `revolut-cli` | How to use the `revolut` CLI to read Revolut Business data. |

## Install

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

Skills are auto-discovered from `skills/<name>/SKILL.md` — no extra declaration.
The browser skills (`tiime-receipt-upload`, `revolut-receipt-attach`,
`revolut-receipt-attach-cli`) need a Playwright MCP server configured in your agent.

## Companion CLIs

- `accountant` — validates the workspace YAML (`packages/accountant-cli`).
- `revolut` — read-only Revolut Business API client used by
  `revolut-receipt-attach-cli` (`packages/revolut-cli`).
