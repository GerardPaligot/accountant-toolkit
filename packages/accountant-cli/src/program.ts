import { Command } from "commander";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { verify } from "./verify.js";
import { runMigrate } from "./migrate.js";
import { resolveWorkspace, emitWarnings } from "./workspace.js";
import { cmdAdd, cmdCheck, cmdGet, cmdInit, cmdPath, cmdSet, cmdShow, cmdUnset, type CmdResult } from "./commands/config.js";
import { cmdReceiptCheck, cmdReceiptSchema } from "./commands/receipt.js";
import {
  cmdReceiptAdd, cmdReceiptContext, cmdReceiptEnrich, cmdReceiptGaps, cmdReceiptInbox, cmdReceiptIndex, cmdReceiptIntake,
  cmdReceiptJudge, cmdReceiptList, cmdReceiptShow, cmdReceiptStatus, cmdReceiptSyncBatch, cmdReceiptSyncSet,
} from "./commands/receipt-store.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const BUNDLED_SCHEMAS_DIR = join(pkgRoot, "schemas");
const BUNDLED_MANIFEST = join(pkgRoot, "meta-docs.yaml");

/** Pick the manifest: explicit flag → workspace's own → bundled default. */
function resolveManifest(workspace: string, explicit?: string): string {
  if (explicit) return resolve(explicit);
  const inWorkspace = join(workspace, "_meta_docs.yaml");
  if (existsSync(inWorkspace)) return inWorkspace;
  return BUNDLED_MANIFEST;
}

/** `--workspace` > ACCOUNTANT_WORKSPACE > walk-up from cwd > deprecated workspace.properties > cwd (legacy default). */
function workspaceFor(flag?: string): string {
  const r = resolveWorkspace({ flag });
  emitWarnings(r);
  return r ? r.workspace : process.cwd();
}

function emit(r: CmdResult): never {
  for (const l of r.err) console.error(l);
  for (const l of r.out) console.log(l);
  process.exit(r.exitCode);
}

const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as { version: string };

/** The full command tree. Built at import, parsed only by the entry point (src/index.ts). Tests import it to check skill docs against the real commands and flags. */
export const program = new Command();
program.name("accountant").description("Validate and manage an accountant workspace's YAML files").version(pkg.version);

program
  .command("verify")
  .description("Validate workspace YAML against the schemas declared in the manifest, then run its consistency checks. Exit: 0 clean, 1 errors (the count is printed), 3 run `accountant migrate` first (receipt v1 records, or an unfinished receipt migration)")
  .option("--workspace <dir>", "workspace root to validate (default: resolved, see `accountant config path`)")
  .option("--manifest <path>", "manifest file (default: <workspace>/_meta_docs.yaml, else bundled)")
  .option("--type <id>", "target a single manifest entry by id")
  .option("--strict", "treat warnings as errors", false)
  .action((opts: { workspace?: string; manifest?: string; type?: string; strict?: boolean }) => {
    const workspace = workspaceFor(opts.workspace);
    const manifestPath = resolveManifest(workspace, opts.manifest);
    if (!existsSync(manifestPath)) {
      console.error(`error: manifest not found: ${manifestPath}`);
      process.exit(1);
    }
    const code = verify({
      workspace,
      manifestPath,
      bundledSchemasDir: BUNDLED_SCHEMAS_DIR,
      typeId: opts.type,
      strict: opts.strict,
    });
    process.exit(code);
  });

program
  .command("migrate")
  .description("Migrate a French-era workspace to the English layout and archive data of removed personal features into _archived/ (dry-run by default)")
  .option("--workspace <dir>", "workspace root to migrate (default: resolved, see `accountant config path`)")
  .option("--apply", "execute the migration (default: dry-run, print the plan only)", false)
  .option("--force", "allow --apply on a dirty git tree or outside a git repository", false)
  .option("--check", "dry-run: exit 1 if changes are pending", false)
  .option("--rewrite-project-headings", "also translate the French headings of PROJECT.md", false)
  .option("--output-language <code>", "add `Output language: <code>` under `## Preferences` in PROJECT.md if absent (ISO 639-1)")
  .option("--rollback", "undo the last applied migration using .accountant/migrate-journal.json (needs --apply to execute)", false)
  .option("--json", "dry-run plan as JSON", false)
  .action(
    (opts: {
      workspace?: string;
      apply: boolean;
      force: boolean;
      check: boolean;
      rewriteProjectHeadings: boolean;
      outputLanguage?: string;
      rollback: boolean;
      json: boolean;
    }) => {
      const result = runMigrate({
        workspace: workspaceFor(opts.workspace),
        apply: opts.apply,
        force: opts.force,
        check: opts.check,
        rewriteProjectHeadings: opts.rewriteProjectHeadings,
        outputLanguage: opts.outputLanguage,
        rollback: opts.rollback,
        json: opts.json,
        bundledSchemasDir: BUNDLED_SCHEMAS_DIR,
        bundledManifest: BUNDLED_MANIFEST,
        toolVersion: pkg.version,
      });
      for (const l of result.lines) console.log(l);
      process.exit(result.exitCode);
    },
  );

const cfg = program.command("config").description("Read, validate and edit the workspace configuration (accountant.yaml)");
const wsOpt = "workspace root (default: resolved, see `accountant config path`)";
const common = (o: { workspace?: string }) => ({ workspace: o.workspace });

cfg
  .command("path")
  .description("Print the resolved workspace directory (--all: plus the config and records files)")
  .option("--workspace <dir>", wsOpt)
  .option("--json", "workspace, config path, how it was resolved and the records files (decisions, open questions)", false)
  .option("--all", "also print the config path and the records files (decisions, open questions)", false)
  .action((o) => emit(cmdPath({ ...common(o), json: o.json, all: o.all })));

cfg
  .command("check")
  .description("Validate accountant.yaml and its linked records files (decisions, open questions). Exit: 0 ok, 1 invalid, 2 not found, 3 needs `accountant migrate` (legacy PROJECT.md without accountant.yaml)")
  .option("--workspace <dir>", wsOpt)
  .option("--quiet", "no output on success; one stderr line on failure (for skill gates)", false)
  .option("--json", "machine-readable result", false)
  .option("--strict", "treat warnings as errors", false)
  .action((o) => emit(cmdCheck({ ...common(o), quiet: o.quiet, json: o.json, strict: o.strict })));

cfg
  .command("get [key]")
  .description("Print the config (defaults applied) or one dotted key, e.g. preferences.output_language. `decisions` / `open_questions` are read from their linked files")
  .option("--workspace <dir>", wsOpt)
  .option("--json", "JSON output", false)
  .option("--brief", "compact summary embedded in skill preambles", false)
  .action((key: string | undefined, o) => emit(cmdGet({ ...common(o), key, json: o.json, brief: o.brief })));

cfg
  .command("set <key> <value>")
  .description("Set a dotted key (validated, comments preserved). Value: YAML/JSON (arrays and objects allowed). Quote bracket paths: 'decisions[0].status'. `decisions` / `open_questions` keys are stored in their own linked files (records.decisions / records.open_questions), not in accountant.yaml. To remove a key use `unset`")
  .option("--workspace <dir>", wsOpt)
  .action((key: string, value: string, o) => emit(cmdSet({ ...common(o), key, value })));

cfg
  .command("unset <key>")
  .description("Remove a key or an array item (decisions[0]); refused when a required field would be removed. Comments preserved")
  .option("--workspace <dir>", wsOpt)
  .action((key: string, o) => emit(cmdUnset({ ...common(o), key })));

cfg
  .command("add <key> <value>")
  .description("Append a YAML/JSON item to an array key (decisions, open_questions, known_merchants)")
  .option("--workspace <dir>", wsOpt)
  .action((key: string, value: string, o) => emit(cmdAdd({ ...common(o), key, value })));

cfg
  .command("init")
  .description("Create accountant.yaml in --workspace, else ACCOUNTANT_WORKSPACE, else the current directory")
  .option("--workspace <dir>", "target directory")
  .option("--country <code>", "ISO 3166-1 alpha-2 (default FR)")
  .option("--legal-name <name>")
  .option("--legal-form <form>")
  .option("--siren <siren>", "9 digits, FR only")
  .option("--registration-id <id>", "company registration number (any country; free format)")
  .option("--year-end <MM-DD>", "fiscal year end, e.g. 12-31")
  .option("--tax-regime <regime>")
  .option("--vat-regime <regime>")
  .option("--role <role>", "owner_manager | bookkeeper | accountant_staff | other")
  .option("--expertise <level>", "novice | informed | expert")
  .option("--display-name <name>")
  .option("--output-language <code>")
  .option("--conversation-language <code>")
  .option("--answers <file>", "YAML file merged into the config (flags win)")
  .option("--from-project-md", "draft from the workspace's PROJECT.md", false)
  .option("--force", "overwrite an existing accountant.yaml (kept as accountant.yaml.bak) or init inside an existing workspace", false)
  .action((o) => emit(cmdInit({ ...o, workspace: o.workspace })));

cfg
  .command("show")
  .description("Markdown rendering of the config (defaults applied)")
  .option("--workspace <dir>", wsOpt)
  .action((o) => emit(cmdShow(common(o))));

const receipt = program.command("receipt").description("Receipt records v2: the CLI is the only writer. intake/add/judge/enrich/sync write under receipts/.lock; check/show/list/status/gaps/context are read-only");
// Usage errors (missing required option, unknown option, missing argument) exit 2 like every other
// usage error of the receipt commands; commander's default is 1, which means "invalid" here.
// Set before the subcommands are created so they inherit it.
receipt.exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2));

receipt
  .command("check [targets...]")
  .description("Validate receipt records (paths or rcp_ ids), every record (--all) or one standalone extraction/judgment file (--file): schema, then arithmetic, VAT, ids, dates, assets, FX and alert-catalog rules from the workspace country pack, then receipt_integrity (errors: impossible status; for records of the store, source bytes match file.sha256, id matches the hash, unique ids, duplicate_of exists. Warnings: stale status, month folder). Read-only. Exit: 0 ok, 1 errors (or warnings with --strict), 2 usage/IO/no workspace, 3 v1 record or legacy workspace (run `accountant migrate`). Every file found is still checked and reported; with mixed outcomes the exit is the most severe: 2 > 3 > 1 > 0")
  .option("--workspace <dir>", wsOpt)
  .option("--all", "check every receipts/YYYY-MM/*.yaml record", false)
  .option("--file <path>", "check one file anywhere on disk (extraction JSON, judgment JSON or record), kind auto-detected")
  .option("--only <groups>", "comma list of rule groups: arithmetic,vat,ids,dates,assets,fx,confidence,catalog (schema always runs)")
  .option("--json", "machine-readable result", false)
  .option("--strict", "treat warnings as errors", false)
  .action((targets: string[], o) => emit(cmdReceiptCheck({ ...common(o), targets, all: o.all, file: o.file, only: o.only, json: o.json, strict: o.strict })));

receipt
  .command("schema")
  .description("Print a receipt JSON Schema (--format json, default kind record) or the Markdown reference generated from the schemas plus the pack's alert codes, categories and tax tables (--format md)")
  .option("--workspace <dir>", wsOpt)
  .option("--format <format>", "json or md", "json")
  .option("--kind <kind>", "record, extraction, judgment, pack or index")
  .action((o) => emit(cmdReceiptSchema({ ...common(o), format: o.format, kind: o.kind })));

const STORE_EXIT = "Exit: 0 ok, 1 validation error (nothing written), 2 usage/IO/lock busy/no workspace, 3 v1 records present (run `accountant migrate`), 4 exact duplicate refused, 5 id not found, 6 store blocked: a record cannot be loaded (see `accountant receipt check --all`)";
/** Read stdin only when one of the inputs is "-". */
const stdinFor = (...inputs: (string | undefined)[]) => (inputs.includes("-") ? readFileSync(0, "utf8") : undefined);
const writeFlags = (o: any) => ({ json: o.json, dryRun: o.dryRun, noIndex: o.index === false });
const withWrite = (c: Command) => c.option("--workspace <dir>", wsOpt).option("--json", "machine-readable result", false).option("--dry-run", "validate and report, write nothing", false).option("--no-index", "skip regenerating receipts/_index.yaml after the write (default: regenerate)");
const withRead = (c: Command) => c.option("--workspace <dir>", wsOpt).option("--json", "machine-readable result", false);

withWrite(receipt.command("intake <paths...>").description(`Copy files into the receipts/ inbox (exact duplicates of a record or an inbox file are skipped). ${STORE_EXIT}`))
  .option("--move", "remove each source after a verified copy", false)
  .action((paths: string[], o) => emit(cmdReceiptIntake({ ...common(o), ...writeFlags(o), paths, move: o.move })));

withRead(receipt.command("inbox").description("List inbox files with sha256 and any record with the same bytes. Read-only"))
  .action((o) => emit(cmdReceiptInbox({ ...common(o), json: o.json })));

withWrite(receipt.command("add <file>").description(`File one inbox document with its pass-1 extraction (JSON, - for stdin): copy to receipts/YYYY-MM/, write <base>.extraction.json and the record, remove the inbox file. Exact duplicate: exit 4, file stays in the inbox. A record whose facts carry errors is still filed, with status needs_review (exit 0); the findings and any possible-duplicate notice are reported as warnings (in warnings[] with --json), and \`receipt check\` reports the same errors. An interrupted add is finished by re-running it. ${STORE_EXIT}`))
  .requiredOption("--extraction <json>", "pass-1 extraction JSON file, or - for stdin")
  .option("--keep-duplicate", "file an exact duplicate anyway (id gets a -dN suffix, duplicate_of is set)", false)
  .option("--reextract <id>", "replace the facts of an existing record from the same file (the judgment becomes stale)")
  .action((file: string, o) => emit(cmdReceiptAdd({ ...common(o), ...writeFlags(o), file, extraction: o.extraction, keepDuplicate: o.keepDuplicate, reextract: o.reextract, stdin: stdinFor(o.extraction) })));

withRead(receipt.command("context <id>").description("Print the pass-2 context bundle (JSON) for one record: facts, alerts, pack slices, company profile (country, company, fiscal, premises), decisions, open questions, known merchant. Read-only"))
  .action((id: string, o) => emit(cmdReceiptContext({ ...common(o), id, json: o.json })));

withWrite(receipt.command("judge <id>").description(`Validate and apply a pass-2 judgment (JSON, - for stdin); recompute alerts and status; store the inputs fingerprint. ${STORE_EXIT}`))
  .requiredOption("--input <json>", "pass-2 judgment JSON file, or - for stdin")
  .option("--rejudge", "replace an existing judgment", false)
  .option("--allow-custom-gl", "accept a GL account outside the pack chart (raises GL_CUSTOM)", false)
  .action((id: string, o) => emit(cmdReceiptJudge({ ...common(o), ...writeFlags(o), id, input: o.input, rejudge: o.rejudge, allowCustomGl: o.allowCustomGl, stdin: stdinFor(o.input) })));

withRead(receipt.command("show <id>").description("Print one record (id or path) with its judgment freshness, or with --for <provider> the projection a sync skill pushes. Read-only. Exit: 0 ok, 2 usage, 3 v1 record, 5 id not found"))
  .option("--for <provider>", "tiime or revolut")
  .action((id: string, o) => emit(cmdReceiptShow({ ...common(o), id, json: o.json, for: o.for })));

withRead(receipt.command("list").description("List v2 records with filters (v1 records are skipped with a hint). Read-only"))
  .option("--status <list>", "comma list of statuses")
  .option("--month <YYYY-MM>", "document month")
  .option("--merchant <text>", "merchant name substring or known merchant id")
  .option("--sync <provider:state>", "e.g. tiime:pending (a missing entry counts as pending)")
  .option("--fields <list>", "comma list of dotted fields to print")
  .action((o) => emit(cmdReceiptList({ ...common(o), json: o.json, status: o.status, month: o.month, merchant: o.merchant, sync: o.sync, fields: o.fields })));

withRead(receipt.command("status").description("Summary: records by status, inbox size, stale or missing judgments, sync backlog per enabled provider. Read-only"))
  .action((o) => emit(cmdReceiptStatus({ ...common(o), json: o.json })));

withRead(receipt.command("gaps").description("Group open questions across receipts by theme (alert code, info to complete, stale or missing judgment). Read-only"))
  .option("--theme <code>", "only one theme")
  .action((o) => emit(cmdReceiptGaps({ ...common(o), json: o.json, theme: o.theme })));

withWrite(receipt.command("enrich <id>").description(`Apply user answers (JSON, - for stdin): business_context, notes, extra_info, resolve, rejudge. Unknown keys are rejected. ${STORE_EXIT}`))
  .requiredOption("--input <json>", "enrich JSON file, or - for stdin")
  .action((id: string, o) => emit(cmdReceiptEnrich({ ...common(o), ...writeFlags(o), id, input: o.input, stdin: stdinFor(o.input) })));

const sync = receipt.command("sync").description("Record provider sync state (the CLI never calls a provider)");
withWrite(sync.command("set <id>").description(`Set one provider sync state. synced needs --external-ref; blocked needs --blocker-reason and --requested-action; leaving synced or changing the external ref of a synced entry needs --force --reason (logged in the record notes). ${STORE_EXIT}`))
  .requiredOption("--provider <provider>", "tiime or revolut")
  .requiredOption("--state <state>", "pending, synced, blocked or skipped")
  .option("--external-ref <ref>", "provider-side id")
  .option("--note <text>", "free note")
  .option("--blocker-reason <text>", "why it is blocked")
  .option("--requested-action <text>", "what would unblock it")
  .option("--force", "allow leaving synced or replacing the external ref of a synced entry (needs --reason)", false)
  .option("--reason <text>", "why the forced change is made (kept in the record notes)")
  .action((id: string, o) => emit(cmdReceiptSyncSet({ ...common(o), ...writeFlags(o), id, provider: o.provider, state: o.state, externalRef: o.externalRef, note: o.note, blockerReason: o.blockerReason, requestedAction: o.requestedAction, force: o.force, reason: o.reason })));
withWrite(sync.command("batch").description(`Apply NDJSON sync requests ({id, provider, state, external_ref?, note?, blocker_reason?, requested_action?, force?, reason?} per line); each record is written atomically. ${STORE_EXIT}`))
  .option("--input <file>", "NDJSON file, or - for stdin", "-")
  .action((o) => emit(cmdReceiptSyncBatch({ ...common(o), ...writeFlags(o), input: o.input, stdin: stdinFor(o.input) })));

receipt
  .command("index")
  .description("Regenerate receipts/_index.yaml (v2 totals in the company currency; foreign receipts via settlement, unconverted ones listed). Writes under receipts/.lock and is refused with exit 6 while a record cannot be loaded. --check is read-only: exits 1 if the file is missing or stale and warns about unloadable records, orphan source files and interrupted adds. Exit 3 if v1 records are present")
  .option("--workspace <dir>", wsOpt)
  .option("--json", "machine-readable result", false)
  .option("--check", "compare only, write nothing", false)
  .option("--dry-run", "build and report, write nothing", false)
  .action((o) => emit(cmdReceiptIndex({ ...common(o), json: o.json, check: o.check, dryRun: o.dryRun })));

