import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { program } from "../src/program.js";
import { ENRICH_KEYS } from "../src/receipt/enrich.js";

// Skills tell the model which `accountant receipt` commands and flags to run. This test fails when a
// doc names a subcommand, a flag, a required option or a positional count that the commander
// definitions do not have, so a CLI rename cannot silently break a skill.

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const skillsDir = join(repo, "plugins/accountant/skills");
/** Skills whose prose is about the receipt store only: every standalone `--flag` span is a receipt flag. */
const RECEIPT_SKILLS = ["receipt-describe", "receipt-enrich", "inbox-dispatch"];
/** Provider skills, with the flags of other tools they may name in a standalone span. */
const PROVIDER_SKILLS: Record<string, string[]> = {
  "tiime-receipt-upload": [],
  "revolut-receipt-attach": [],
  "revolut-receipt-attach-cli": ["--sandbox", "--pretty"],
};

function docFiles(): string[] {
  const skills = readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
    .map((d) => join(skillsDir, d.name, "SKILL.md"))
    .filter(existsSync);
  const extra = ["plugins/accountant/README.md", "README.md", "ARCHITECTURE.md", "CONTRIBUTING.md", "AGENTS.md"]
    .map((p) => join(repo, p))
    .filter(existsSync);
  return [...skills, ...extra];
}

interface Line { line: number; text: string; fenced: boolean }

/** Split into logical lines: a trailing backslash joins the next line; `fenced` marks lines inside ``` blocks. */
export function logicalLines(text: string): Line[] {
  const out: Line[] = [];
  let fenced = false;
  let pending: Line | undefined;
  text.split("\n").forEach((raw, i) => {
    if (!pending && /^\s*```/.test(raw)) { fenced = !fenced; return; }
    const cur = pending ? { ...pending, text: `${pending.text} ${raw.trim()}` } : { line: i + 1, text: raw, fenced };
    if (/\\\s*$/.test(cur.text)) pending = { ...cur, text: cur.text.replace(/\\\s*$/, "").trimEnd() };
    else { out.push(cur); pending = undefined; }
  });
  if (pending) out.push(pending);
  return out;
}

interface Mention { file: string; line: number; text: string; fenced: boolean }

/**
 * Every `accountant receipt ...` invocation, plus every inline-code span that starts with `receipt `.
 * A span ends at a backtick, the end of the line, a shell pipe, `&&` or `;`.
 */
export function receiptMentions(file: string, text: string): Mention[] {
  const out: Mention[] = [];
  for (const l of logicalLines(text)) {
    const push = (s: string, fenced: boolean) => out.push({ file, line: l.line, fenced, text: s.split(/`| \| |&&|;/)[0].trim() });
    for (const m of l.text.matchAll(/accountant receipt(?=\s)[^\n]*/g)) push(m[0].slice("accountant ".length), l.fenced);
    for (const m of l.text.matchAll(/`(receipt [^`]+)`/g)) push(m[1], false);
  }
  return out;
}

/** Quote-aware split; drops a shell redirect and what follows it. */
export function tokenize(s: string): string[] {
  const tokens = [...s.matchAll(/"[^"]*"|'[^']*'|\S+/g)].map((m) => m[0]);
  const stop = tokens.findIndex((t) => /^\d?>/.test(t));
  return stop < 0 ? tokens : tokens.slice(0, stop);
}

const longFlags = (c: Command) => new Set([...c.options.map((o) => o.long).filter((l): l is string => !!l), "--help"]);
const receiptCmd = () => program.commands.find((c) => c.name() === "receipt")!;

/**
 * Union of the flags of every `receipt` subcommand and of `migrate` (exit 3 sends the user to
 * `accountant migrate --apply`), plus the program-level `--help` and `--version`.
 */
function receiptFlagUnion(): Set<string> {
  const all = new Set(["--help", "--version"]);
  const walk = (c: Command) => { longFlags(c).forEach((f) => all.add(f)); c.commands.forEach(walk); };
  walk(receiptCmd());
  walk(program.commands.find((c) => c.name() === "migrate")!);
  return all;
}

/**
 * Resolve `receipt <sub> [<sub2>] ...` against the program; return the problems found. With `full`
 * (a concrete invocation in a code block) also check required options and the positional count.
 */
export function checkMention(text: string, full = false): string[] {
  const tokens = tokenize(text);
  let cmd = receiptCmd();
  let i = 1;
  while (i < tokens.length && /^[a-z][a-z-]*$/.test(tokens[i]) && cmd.commands.length > 0) {
    const sub = cmd.commands.find((c) => c.name() === tokens[i]);
    if (!sub) return [`unknown subcommand '${tokens.slice(0, i + 1).join(" ")}'`];
    cmd = sub;
    i++;
  }
  // `receipt <command> --help` and similar placeholders name no concrete command.
  if (tokens[i]?.startsWith("<") && cmd.name() === "receipt") return [];
  const known = longFlags(cmd);
  const problems: string[] = [];
  const seen = new Set<string>();
  const positionals: string[] = [];
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j];
    const flag = t.match(/^(--[a-z][a-z-]*)/)?.[1];
    if (!flag) { positionals.push(t); continue; }
    seen.add(flag);
    const opt = cmd.options.find((o) => o.long === flag);
    if (!opt && !known.has(flag)) { problems.push(`'${cmd.name()}' has no option ${flag}`); continue; }
    const takesValue = opt && (opt.required || (opt.optional && tokens[j + 1] !== undefined && !tokens[j + 1].startsWith("-")));
    if (takesValue && !t.includes("=")) j++;
  }
  if (!full || seen.has("--help") || cmd.commands.length > 0) return problems;
  for (const o of cmd.options) if (o.mandatory && !seen.has(o.long!)) problems.push(`'${cmd.name()}' needs ${o.long}`);
  const args = cmd.registeredArguments;
  const min = args.filter((a) => a.required).length;
  const max = args.some((a) => a.variadic) ? Infinity : args.length;
  if (positionals.length < min || positionals.length > max) {
    problems.push(`'${cmd.name()}' takes ${min === max ? min : `${min}..${max}`} argument(s), got ${positionals.length}`);
  }
  return problems;
}

/** Strip the synced preamble: it names `accountant config` and `migrate` flags, not receipt flags. */
const withoutPreamble = (text: string) =>
  text.replace(/<!-- accountant-preamble:start[\s\S]*?<!-- accountant-preamble:end -->/g, (block) => block.replace(/[^\n]/g, ""));

/** Standalone inline-code spans that start with a long flag, e.g. `--rejudge` or `--extraction -`. */
export function standaloneFlags(file: string, text: string): Mention[] {
  const out: Mention[] = [];
  for (const l of logicalLines(withoutPreamble(text))) {
    for (const m of l.text.matchAll(/`(--[a-z][^`]*)`/g)) out.push({ file, line: l.line, fenced: false, text: m[1] });
  }
  return out;
}

describe("skill docs name only real `accountant receipt` commands and flags", () => {
  const files = docFiles();
  const mentions = files.flatMap((f) => receiptMentions(relative(repo, f), readFileSync(f, "utf8")));

  it("finds the receipt commands the skills rely on", () => {
    const named = new Set(mentions.map((m) => m.text.split(/\s+/).slice(0, 2).join(" ")));
    for (const c of ["receipt add", "receipt judge", "receipt context", "receipt gaps", "receipt enrich", "receipt intake", "receipt inbox", "receipt schema"]) {
      expect(named, c).toContain(c);
    }
    expect(mentions.filter((m) => m.fenced).length).toBeGreaterThan(5);
  });

  it("every mention resolves to a subcommand and its options; code-block invocations are complete", () => {
    const problems = mentions.flatMap((m) => checkMention(m.text, m.fenced).map((p) => `${m.file}:${m.line}: ${p} in \`${m.text}\``));
    expect(problems).toEqual([]);
  });

  const flagProblems = (skills: string[], allowed: (skill: string) => string[]) => {
    const union = receiptFlagUnion();
    const spans = skills.flatMap((s) => {
      const f = join(skillsDir, s, "SKILL.md");
      return standaloneFlags(relative(repo, f), readFileSync(f, "utf8")).map((m) => ({ ...m, skill: s }));
    });
    const problems = spans.flatMap((m) =>
      [...m.text.matchAll(/--[a-z][a-z-]*/g)].map((x) => x[0]).filter((f) => !union.has(f) && !allowed(m.skill).includes(f)).map((f) => `${m.file}:${m.line}: no receipt command has ${f}`),
    );
    return { count: spans.length, problems };
  };

  it("every standalone `--flag` span in the receipt skills is a receipt flag", () => {
    const { count, problems } = flagProblems(RECEIPT_SKILLS, () => []);
    expect(count).toBeGreaterThan(3);
    expect(problems).toEqual([]);
  });

  it("every standalone `--flag` span in the provider skills is a receipt flag or an allowed tool flag", () => {
    const { count, problems } = flagProblems(Object.keys(PROVIDER_SKILLS), (s) => PROVIDER_SKILLS[s]);
    expect(count).toBeGreaterThan(3);
    expect(problems).toEqual([]);
  });

  it("every enrich key a skill names is an ENRICH_KEYS entry; the provider skills apply fx_settlement", () => {
    // Keys appear as `enrich <key>` spans, or as the first key of a shell-quoted JSON object on a line that runs enrich.
    const named = files.flatMap((f) => logicalLines(readFileSync(f, "utf8")).flatMap((l) => [
      ...[...l.text.matchAll(/`enrich ([a-z_]+)`/g)].map((m) => ({ where: `${relative(repo, f)}:${l.line}`, key: m[1] })),
      ...(/receipt enrich/.test(l.text) ? [...l.text.matchAll(/'\{\s*"([a-z_]+)"\s*:/g)].map((m) => ({ where: `${relative(repo, f)}:${l.line}`, key: m[1] })) : []),
    ]));
    expect(named.filter((n) => !(ENRICH_KEYS as readonly string[]).includes(n.key))).toEqual([]);
    for (const s of Object.keys(PROVIDER_SKILLS)) expect(named.some((n) => n.key === "fx_settlement" && n.where.includes(`/${s}/`)), s).toBe(true);
  });

  it("the checker rejects unknown subcommands, flags, missing required options and wrong argument counts", () => {
    expect(checkMention("receipt describe <file>")).toEqual(["unknown subcommand 'receipt describe'"]);
    expect(checkMention("receipt add <file> --extract -")).toEqual(["'add' has no option --extract"]);
    expect(checkMention("receipt sync set <id> --provider tiime --state synced", true)).toEqual([]);
    expect(checkMention("receipt sync push <id>")).toEqual(["unknown subcommand 'receipt sync push'"]);
    expect(checkMention("receipt judge <id> --json", true)).toEqual(["'judge' needs --input"]);
    expect(checkMention("receipt add --extraction - --json", true)).toEqual(["'add' takes 1 argument(s), got 0"]);
    expect(checkMention(`receipt add "a b.pdf" extra --extraction - --json`, true)).toEqual(["'add' takes 1 argument(s), got 2"]);
    expect(checkMention("receipt intake a.pdf b.pdf --move --json 2> err.txt", true)).toEqual([]);
  });

  it("joins backslash continuations and tracks code fences", () => {
    const lines = logicalLines("text\n```bash\necho x \\\n  | accountant receipt enrich <id> --input - --json\n```\nafter");
    expect(lines).toEqual([
      { line: 1, text: "text", fenced: false },
      { line: 3, text: "echo x | accountant receipt enrich <id> --input - --json", fenced: true },
      { line: 6, text: "after", fenced: false },
    ]);
  });
});
