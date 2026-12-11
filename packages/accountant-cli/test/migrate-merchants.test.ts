import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrate } from "../src/migrate.js";
import { cmdCheck } from "../src/commands/config.js";
import { loadYaml } from "../src/yaml.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const EXAMPLE = readFileSync(join(pkgRoot, "examples", "accountant.example.yaml"), "utf8");
const NO_ENV = {} as NodeJS.ProcessEnv;

/** A pre-2026 accountant.yaml: plain-string known_merchants, with comments. */
const LEGACY = EXAMPLE.replace(
  /known_merchants:\n(  .*\n)+/,
  [
    "known_merchants:",
    "  # cloud and tooling",
    "  - Example Cloud Provider # monthly invoice",
    "  - Café Dupont SARL",
    "  - CAFE DUPONT",
    "  - Café Dupont & Fils",
    "  - Café-Dupont & Fils!",
    "  - Cafe Dupont Fils",
    "  - Mega Store",
    "  - Ωmega Store",
    "",
  ].join("\n"),
);

let ws: string;
const put = (rel: string, content: string) => {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const has = (rel: string) => existsSync(join(ws, ...rel.split("/")));
const text = (r: { lines: string[] }) => r.lines.join("\n");
const merchants = () => (loadYaml(join(ws, "accountant.yaml")) as { known_merchants: unknown[] }).known_merchants;
const migrate = (extra: Record<string, unknown> = {}) =>
  runMigrate({ workspace: ws, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });

beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), "accountant-mermig-")));
  vi.spyOn(console, "log").mockImplementation(() => {});
  put("accountant.yaml", LEGACY);
  put("receipts/.keep", "");
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("migrate merchants step (2026-merchants-1)", () => {
  it("dry-run lists the conversion and changes nothing", () => {
    const out = text(migrate());
    expect(out).toContain("Merchants (2026-merchants-1): 5 plain-string known_merchants entries");
    expect(out).toContain('"Example Cloud Provider" -> id example-cloud-provider');
    expect(out).toContain('"CAFE DUPONT" -> removed (same normalized name as cafe-dupont-sarl');
    expect(read("accountant.yaml")).toBe(LEGACY);
  });

  it("--apply converts strings to {id, name} only, keeps comments, handles slug collisions and duplicates", () => {
    expect(cmdCheck({ workspace: ws, env: NO_ENV }).out.join("\n")).toMatch(/plain-string merchants are deprecated/);
    expect(migrate({ apply: true, force: true }).exitCode).toBe(0);
    expect(merchants()).toEqual([
      { id: "example-cloud-provider", name: "Example Cloud Provider" },
      { id: "cafe-dupont-sarl", name: "Café Dupont SARL" },
      { id: "cafe-dupont-fils", name: "Café Dupont & Fils" },
      { id: "mega-store", name: "Mega Store" },
      { id: "mega-store-2", name: "Ωmega Store" },
    ]);
    const yaml = read("accountant.yaml");
    expect(yaml).toContain("# cloud and tooling");
    expect(yaml).toContain("# monthly invoice");
    expect(yaml).toContain("# Example accountant.yaml");
    expect(read(".accountant/workspace-layout.yaml")).toContain("merchants_migration: 2026-merchants-1");
    const c = cmdCheck({ workspace: ws, env: NO_ENV });
    expect(c.exitCode).toBe(0);
    expect(c.out.join("\n")).not.toMatch(/deprecated/);
  });

  it("is idempotent", () => {
    migrate({ apply: true, force: true });
    const yaml = read("accountant.yaml");
    expect(text(migrate())).not.toContain("Merchants (2026-merchants-1)");
    migrate({ apply: true, force: true });
    expect(read("accountant.yaml")).toBe(yaml);
  });

  it("--rollback restores the string list byte for byte", () => {
    migrate({ apply: true, force: true });
    expect(migrate({ rollback: true, apply: true }).exitCode).toBe(0);
    expect(read("accountant.yaml")).toBe(LEGACY);
  });

  it("chains with the records move of 2026-config-1 in a single run (one journaled edit of accountant.yaml)", () => {
    const decisions = readFileSync(join(pkgRoot, "examples", "decisions.example.yaml"), "utf8").replace(/^[\s\S]*?(decisions:)/, "$1");
    const inline = LEGACY.replace(/\nrecords:[\s\S]*$/, "\n") + decisions;
    put("accountant.yaml", inline);
    const r = migrate({ apply: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(text(r)).toMatch(/Records \(2026-config-1\)[\s\S]*Merchants \(2026-merchants-1\)/);
    expect(has("decisions.yaml")).toBe(true);
    expect(read("accountant.yaml")).not.toContain("D-001");
    expect(merchants()[0]).toEqual({ id: "example-cloud-provider", name: "Example Cloud Provider" });
    expect(migrate({ rollback: true, apply: true }).exitCode).toBe(0);
    expect(read("accountant.yaml")).toBe(inline);
    expect(has("decisions.yaml")).toBe(false);
  });

  it("a flow-style list is converted too; a non-list is a conflict", () => {
    put("accountant.yaml", LEGACY.replace(/known_merchants:\n(  .*\n)+/, "known_merchants: [Alpha, Beta SAS]\n"));
    migrate({ apply: true, force: true });
    expect(merchants()).toEqual([{ id: "alpha", name: "Alpha" }, { id: "beta-sas", name: "Beta SAS" }]);
    put("accountant.yaml", LEGACY.replace(/known_merchants:\n(  .*\n)+/, "known_merchants: Alpha\n"));
    const r = migrate();
    expect(r.exitCode).toBe(1);
    expect(text(r)).toContain("known_merchants is not a list");
  });
});
