import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommanderError } from "commander";
import { program } from "../src/program.js";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string };

describe("accountant --version", () => {
  it("prints the package version, so skills can check the CLI floor", async () => {
    let printed = "";
    program.exitOverride().configureOutput({ writeOut: (s) => (printed += s) });
    const err = await program.parseAsync(["node", "accountant", "--version"]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CommanderError);
    expect((err as CommanderError).exitCode).toBe(0);
    expect(printed.trim()).toBe(pkg.version);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});
