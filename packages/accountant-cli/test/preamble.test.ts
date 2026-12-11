import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const here = dirname(fileURLToPath(import.meta.url));
const skillsDir = resolve(here, "..", "..", "..", "plugins", "accountant", "skills");
const canonical = readFileSync(join(skillsDir, "_shared", "preamble.md"), "utf8");
const variants = JSON.parse(readFileSync(join(skillsDir, "_shared", "preamble-variants.json"), "utf8")) as Record<string, string>;

const blocks: Record<string, string> = {};
for (const m of canonical.matchAll(/<!-- accountant-preamble:start v\d+ (\w+) -->\n[\s\S]*?<!-- accountant-preamble:end -->/g)) blocks[m[1]] = m[0];

const skills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("_") && existsSync(join(skillsDir, d.name, "SKILL.md")))
  .map((d) => d.name)
  .sort();
const read = (s: string) => readFileSync(join(skillsDir, s, "SKILL.md"), "utf8");

describe("skill set", () => {
  it("has the 10 expected skills, workspace-configure present, project-maintain gone", () => {
    expect(skills).toHaveLength(10);
    expect(skills).toContain("workspace-configure");
    expect(skills).not.toContain("project-maintain");
  });

  it.each(skills)("%s: frontmatter name matches the directory and has a description", (s) => {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(read(s));
    expect(fm).not.toBeNull();
    const data = load(fm![1]) as { name?: string; description?: string };
    expect(data.name).toBe(s);
    expect((data.description ?? "").length).toBeGreaterThan(20);
  });
});

describe("canonical preamble", () => {
  it("defines the three variants", () => {
    expect(Object.keys(blocks).sort()).toEqual(["exempt", "gated", "notice"]);
  });

  it("maps every skill to a defined variant and nothing else", () => {
    expect(Object.keys(variants).sort()).toEqual(skills);
    for (const v of Object.values(variants)) expect(blocks[v]).toBeDefined();
  });

  it("gates the write-capable skills, only warns for reference skills, never gates workspace-configure", () => {
    for (const s of ["receipt-describe", "receipt-enrich", "inbox-dispatch", "tiime-receipt-upload", "revolut-receipt-attach", "revolut-receipt-attach-cli"]) expect(variants[s]).toBe("gated");
    for (const s of ["accountant-cli", "revolut-cli", "project-bootstrap"]) expect(variants[s]).toBe("notice");
    expect(variants["workspace-configure"]).toBe("exempt");
  });

  it.each(skills)("%s: contains its variant block byte-identical, exactly once, under the H1", (s) => {
    const text = read(s);
    const block = blocks[variants[s]];
    expect(text.split(block)).toHaveLength(2);
    expect((text.match(/<!-- accountant-preamble:start/g) ?? []).length).toBe(1);
    const h1 = /^# .*\n/m.exec(text)!;
    expect(text.slice(h1.index + h1[0].length).startsWith(`\n${block}\n`)).toBe(true);
  });
});

describe("skills consume the config, not PROJECT.md or memory files", () => {
  // accountant-cli legitimately documents the legacy handling of `accountant migrate`.
  it.each(skills.filter((s) => s !== "accountant-cli"))("%s: no legacy parsing instructions", (s) => {
    const text = read(s);
    expect(text).not.toMatch(/Output language:/);
    expect(text).not.toMatch(/## Preferences/);
    expect(text).not.toMatch(/project-maintain/);
    expect(text).not.toMatch(/\$MEMORY_DIR/);
    expect(text).not.toMatch(/workspace\.properties/);
  });
});
