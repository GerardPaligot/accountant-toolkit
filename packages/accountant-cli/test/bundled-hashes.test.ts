import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_BUNDLED_SHA256 } from "../src/migrate-tables.js";

// `accountant migrate` refreshes a workspace copy of a bundled file only when its hash is listed as a
// previously shipped version. Every committed version that differs from the current file must be listed.

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: pkgDir, encoding: "buffer", stdio: ["ignore", "pipe", "ignore"] });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const inGit = (() => {
  try {
    git("rev-parse", "--is-inside-work-tree");
    return !git("rev-parse", "--is-shallow-repository").toString().startsWith("true");
  } catch {
    return false;
  }
})();

const bundled = [...readdirSync(join(pkgDir, "schemas")).filter((f) => f.endsWith(".schema.yaml")).map((f) => join("schemas", f)), "meta-docs.yaml"];

describe.skipIf(!inGit)("LEGACY_BUNDLED_SHA256 covers every committed version of the bundled files", () => {
  it.each(bundled)("%s", (rel) => {
    const repoPath = relative(git("rev-parse", "--show-toplevel").toString().trim(), join(pkgDir, rel));
    const current = sha(readFileSync(join(pkgDir, rel)));
    const commits = git("log", "--diff-filter=d", "--format=%H", "--", `:(top)${repoPath}`).toString().split("\n").filter(Boolean);
    const missing = commits
      .map((c) => ({ c: c.slice(0, 7), h: sha(git("show", `${c}:${repoPath}`)) }))
      .filter(({ h }) => h !== current && !(LEGACY_BUNDLED_SHA256[rel.replace(/^schemas\//, "")] ?? []).includes(h));
    if (rel === "meta-docs.yaml") expect(commits.length).toBeGreaterThan(0); // guards against a pathspec that matches nothing
    expect(missing).toEqual([]);
  });
});
