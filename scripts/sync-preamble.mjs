#!/usr/bin/env node
// Inlines the canonical preamble (plugins/accountant/skills/_shared/preamble.md)
// into every skills/*/SKILL.md, right after the H1 title. Idempotent.
// Usage: node scripts/sync-preamble.mjs [--check]   (--check: exit 1 on drift, write nothing)
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, "plugins/accountant/skills");
const check = process.argv.includes("--check");

const canonical = readFileSync(join(skillsDir, "_shared/preamble.md"), "utf8");
const variants = JSON.parse(readFileSync(join(skillsDir, "_shared/preamble-variants.json"), "utf8"));
const blockRe = /<!-- accountant-preamble:start v\d+ (\w+) -->\n[\s\S]*?<!-- accountant-preamble:end -->/g;
const blocks = {};
for (const m of canonical.matchAll(blockRe)) blocks[m[1]] = m[0];

const anyBlockRe = /<!-- accountant-preamble:start v\d+ \w+ -->\n[\s\S]*?<!-- accountant-preamble:end -->/;
let drift = 0;
const dirs = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("_") && existsSync(join(skillsDir, d.name, "SKILL.md")));
for (const d of dirs) {
  const variant = variants[d.name];
  if (!variant || !blocks[variant]) {
    console.error(`no preamble variant mapped for skill '${d.name}'`);
    process.exit(1);
  }
  const file = join(skillsDir, d.name, "SKILL.md");
  const text = readFileSync(file, "utf8");
  let next;
  if (anyBlockRe.test(text)) {
    next = text.replace(anyBlockRe, () => blocks[variant]);
  } else {
    const h1 = text.match(/^# .*\n/m);
    if (!h1) {
      console.error(`${file}: no H1 title found`);
      process.exit(1);
    }
    const at = h1.index + h1[0].length;
    next = `${text.slice(0, at)}\n${blocks[variant]}\n${text.slice(at)}`;
  }
  if (next !== text) {
    drift++;
    if (check) console.error(`drift: ${d.name}`);
    else {
      writeFileSync(file, next);
      console.log(`synced ${d.name} (${variant})`);
    }
  }
}
if (check && drift) process.exit(1);
if (!check && !drift) console.log("preamble already in sync");
