# Contributing to accountant-toolkit

This repo bundles a Claude Code and Codex plugin (skills), Node CLIs, and the schemas
they enforce. Read [ARCHITECTURE.md](./ARCHITECTURE.md) first for the big
picture. This file covers dev setup, the common "how do I add X" recipes, and a
**roadmap of skills worth writing**.

## Dev setup

```bash
npm install        # npm workspaces — installs accountant-cli and revolut-cli
npm test           # all packages
npm run build      # all packages
npm run typecheck  # all packages
```

Per-package work:

```bash
npm test      -w @gpaligot/accountant-cli
npm run build -w @gpaligot/accountant-cli
```

Conventions: TypeScript (ESM, `moduleResolution: bundler`), `tsup` for the bin,
`vitest` for tests with tmp-dir fixtures (no committed fixture trees). Match the
existing module layout — one responsibility per file.

## How to add a new validated YAML family

1. Write `packages/accountant-cli/schemas/<thing>.schema.yaml`
   (JSON Schema 2020-12).
2. Add an entry to `packages/accountant-cli/meta-docs.yaml`:
   `id`, `type: document|index`, `path_pattern` (anchored regex) or `path`,
   `schema: schemas/<thing>.schema.yaml`, and optional `consistency_checks`.
3. Add a `verify.test.ts`-style case proving a good file passes and a bad one
   fails.
4. Run `accountant verify --workspace <a real folder>` to confirm.

(See the proposed `add-yaml-resource` skill below — it automates exactly this.)

## How to add a consistency check

1. Implement the check in `packages/accountant-cli/src/checks/consistency.ts`
   with signature `(workspace, entry, args, filesById) => CheckError[] | { skip }`
   (`{ skip: "<why>" }` when there is nothing to check yet). A check that a CLI
   command already performs calls that command (as `receipt_integrity` calls
   `cmdReceiptCheck`) instead of duplicating it.
2. Register it in the `CONSISTENCY_CHECKS` map.
3. Reference it from a manifest entry's `consistency_checks`.
4. Add a unit test in `test/checks.test.ts`.

## How to add a skill

Skills are **auto-discovered** — just create the folder:

```
plugins/accountant/skills/<skill-name>/SKILL.md
```

`SKILL.md` needs YAML frontmatter (`name`, `description` with clear triggers).
No registration anywhere — the plugin picks it up. Every skill must carry the
canonical **configuration preamble** under its H1 title: add the skill to
`plugins/accountant/skills/_shared/preamble-variants.json` (`gated` for skills that
write data, `notice` for reference skills, `exempt` only for `workspace-configure`) and
run `npm run sync-preamble`. Never edit the inlined copies; the drift test
(`packages/accountant-cli/test/preamble.test.ts`) fails if they differ from
`_shared/preamble.md`. Skills read facts through `accountant config get`, never by
parsing `PROJECT.md`. Keep any helper scripts in the
skill folder, but prefer adding an `accountant` subcommand over shipping a
script: the toolkit is Node-only.

## How to add a CLI for a new bank

Each bank integration is its own workspace package, named `<bank>-cli`, living
next to `revolut-cli`. `revolut-cli` is the reference implementation.

1. Create `packages/<bank>-cli/` with a `package.json` whose
   `name` is `@gpaligot/<bank>-cli` and whose `bin` exposes a single command
   (e.g. `qonto`). It is picked up automatically by the root `workspaces:
   ["packages/*"]` — no extra registration.
2. Keep it read-only and deterministic where the bank's API allows; document any
   capability the API lacks (e.g. Revolut has no receipt-upload, so a Playwright
   skill still does the write). Mirror `revolut-cli`'s structure: generated
   client (committed) + thin command layer + tests.
3. The skill that drives that bank depends on this CLI for its fast read/inventory
   phase, exactly as `revolut-receipt-attach-cli` uses `revolut`.
4. `npm install && npm test` from the repo root covers the new package.

---

## Proposed skills roadmap

Scope reminder: the toolkit covers **professional (company) accounting only**; personal-finance features (payslips, personal income tax) are intentionally out of scope and proposals for them will be declined.

Grounded in the real accountant workspace this toolkit was extracted from. The
current 10 skills cover the **expense** side (company receipts and invoices)
and two push targets (Tiime, Revolut). The gaps below are the obvious next
contributions, prioritized.

### Tier 1 — meta-skills that make the toolkit self-extending

| Skill | What it does | Why it matters |
|---|---|---|
| `add-yaml-resource` | Walks a contributor through adding a new YAML family end-to-end: schema + `meta-docs.yaml` entry + consistency check + test, then runs `accountant verify`. | This existed in the original workspace but was **not** carried over. It is the keystone that lets the framework grow without tribal knowledge. Write it first. |
| `verify-workspace` | Runs `accountant verify`, reads the failures, explains each in plain language and proposes a concrete fix to the offending record. | The missing bridge between the deterministic CLI and the LLM. Turns a raw `[FAIL] /merchant: must be string` into an actionable edit. |
| `add-consistency-check` | Scaffolds a new cross-file check (function + registration + manifest wiring + test). | Consistency rules are where most real accounting bugs hide (an index that drifts from its sources). Lowering the cost to add one pays off. |

### Tier 2 — domain coverage gaps (revenue & reconciliation)

| Skill | What it does | Why it matters |
|---|---|---|
| `issued-invoice-describe` | Describe **issued/outgoing** invoices (revenue) into YAML records, mirroring `receipt-describe` on the income side. | The toolkit currently only sees expenses. Revenue is the other half of the books; without it no turnover/VAT-collected view exists. Highest-value domain gap. |
| `bank-statement-describe` | Parse bank statements (`statements/`) into YAML and reconcile each line against existing receipt/expense records, flagging unmatched movements. | Reconciliation is the audit backbone — it catches missing receipts and phantom entries. Pairs naturally with a new `statement_reconciles_documents` consistency check. |
| `vat-return` | Aggregate recoverable VAT (from `receipts_index`) and collected VAT (from issued invoices) into a periodic VAT-return worksheet. | Recurring obligation; the data already exists in the indexes, only the aggregation/report is missing. |

### Tier 3 — remaining document families & year-end

| Skill | What it does | Why it matters |
|---|---|---|
| `insurance-contract-describe` | Describe insurance/contract/legal documents (`assurance/`, `contrat/`, `juridique/`) into YAML with renewal dates and deadline tracking. | These folders exist but are unstructured. Renewal/deadline tracking is a concrete, recurring pain. |
| `premises-costs-describe` | Structure home-office cost allocation (`premises-costs/`) — the home-office deduction (FR pack) — into a defensible YAML record. | A guide already exists in prose; turning it into validated records makes the deduction audit-ready. |
| `year-end-closing` | Year-end closing orchestrator: rebuild every index, run `accountant verify`, and produce a single hand-off summary for the accountant. | One ritual that ties all the indexes together; reduces a stressful manual checklist to one skill. |

---

## Toolchain cleanup tasks (good first contributions)

These are tracked in [ARCHITECTURE.md](./ARCHITECTURE.md) → *Known issues*:

1. **Re-vendor the Revolut spec.** The `revolut-cli` `gen` script points at the
   deleted `../json/business.json`. Vendor the spec into
   `packages/revolut-cli/spec/business.json` and repoint `gen`, so the client can
   be regenerated after a Revolut API change.

## Before opening a PR

- `npm test` and `npm run typecheck` pass at the repo root.
- New YAML families ship a schema **and** a test.
- New skills have clear `description` triggers and don't duplicate an existing
  skill's scope (link to the twin instead, as `revolut-receipt-attach-cli`
  does).
