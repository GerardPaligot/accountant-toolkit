import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrate } from "../src/migrate.js";
import { cmdAdd, cmdCheck, cmdGet, cmdInit, cmdPath, cmdSet, cmdShow, cmdUnset } from "../src/commands/config.js";
import { validateConfig } from "../src/config/schema.js";
import { loadYaml } from "../src/yaml.js";
import { recordsPathError } from "../src/config/records.js";
import { verify } from "../src/verify.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const ex = (name: string) => readFileSync(join(pkgRoot, "examples", name), "utf8");
const PROFILE = ex("accountant.example.yaml");

let root: string;
let ws: string;
const NO_ENV = {} as NodeJS.ProcessEnv;
const common = () => ({ workspace: ws, env: NO_ENV });
const put = (rel: string, content: string) => {
  const p = join(ws, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const read = (rel: string) => readFileSync(join(ws, ...rel.split("/")), "utf8");
const has = (rel: string) => existsSync(join(ws, ...rel.split("/")));
const D2 = '{"id": "D-002", "date": "2026-03-01", "decision": "Mileage allowance is not claimed."}';

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-records-")));
  ws = join(root, "ws");
  mkdirSync(ws);
  put("accountant.yaml", PROFILE);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("records files: read and write through `config`", () => {
  it("a missing file reads as an empty list, checks clean and is not created by reads", () => {
    expect(cmdGet({ ...common(), key: "decisions", json: true }).out).toEqual(["[]"]);
    expect(cmdGet({ ...common(), key: "open_questions", json: true }).out).toEqual(["[]"]);
    expect(cmdGet({ ...common(), key: "decisions[0].id" }).exitCode).toBe(1);
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(cmdShow(common()).exitCode).toBe(0);
    expect(has("decisions.yaml")).toBe(false);
    expect(has("open-questions.yaml")).toBe(false);
  });

  it("add creates the file lazily; get/set/unset use it; accountant.yaml stays byte-identical", () => {
    const before = read("accountant.yaml");
    expect(cmdAdd({ ...common(), key: "decisions", value: D2 }).exitCode).toBe(0);
    expect(has("decisions.yaml")).toBe(true);
    expect(read("decisions.yaml")).toContain("schema_version: 1");
    expect(JSON.parse(cmdGet({ ...common(), key: "decisions", json: true }).out[0]!)).toHaveLength(1);
    expect(cmdSet({ ...common(), key: "decisions[0].status", value: "superseded" }).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "decisions[0].status" }).out).toEqual(["superseded"]);
    expect(cmdAdd({ ...common(), key: "open_questions", value: '{"id": "Q-001", "question": "Is it deductible?"}' }).exitCode).toBe(0);
    expect(cmdSet({ ...common(), key: "open_questions[0].raised", value: "2026-03-02" }).exitCode).toBe(0);
    expect(read("open-questions.yaml")).toContain("raised: 2026-03-02");
    expect(cmdUnset({ ...common(), key: "open_questions.0" }).exitCode).toBe(0);
    expect(cmdGet({ ...common(), key: "open_questions", json: true }).out).toEqual(["[]"]);
    expect(cmdUnset({ ...common(), key: "decisions[0].topic" }).exitCode).toBe(1); // key not found: nothing written
    expect(read("accountant.yaml")).toBe(before);
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(readdirSync(ws).filter((f) => f.includes(".tmp-"))).toEqual([]); // atomic writes leave no temp file
  });

  it("preserves comments in a records file", () => {
    put("decisions.yaml", ex("decisions.example.yaml").replace("    status: settled", "    status: settled   # keep me"));
    expect(cmdAdd({ ...common(), key: "decisions", value: D2 }).exitCode).toBe(0);
    expect(cmdSet({ ...common(), key: "decisions[1].validated_by", value: "self" }).exitCode).toBe(0);
    expect(read("decisions.yaml")).toContain("# keep me");
    expect(read("decisions.yaml")).toContain("# Example decisions.yaml");
  });

  it("refuses an invalid item, a duplicate id and a dangling supersedes before writing", () => {
    put("decisions.yaml", ex("decisions.example.yaml"));
    const before = read("decisions.yaml");
    expect(cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-009"}' }).exitCode).toBe(1);
    const dup = cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-001", "date": "2026-03-01", "decision": "dup"}' });
    expect(dup.exitCode).toBe(1);
    expect(dup.err.join("\n")).toContain("duplicate id");
    const dangling = cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-002", "date": "2026-03-01", "decision": "x", "supersedes": "D-404"}' });
    expect(dangling.exitCode).toBe(1);
    expect(dangling.err.join("\n")).toContain("unknown decision id");
    expect(read("decisions.yaml")).toBe(before);
    expect(cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-002", "date": "2026-03-01", "decision": "x", "supersedes": "D-001"}' }).exitCode).toBe(0);
  });

  it("the secrets guard fires on add and nothing is created", () => {
    const r = cmdAdd({ ...common(), key: "decisions", value: '{"id": "D-001", "date": "2026-03-01", "decision": "Pay FR7630006000011234567890189"}' });
    expect(r.exitCode).toBe(1);
    expect(r.err.join("\n")).toMatch(/refused.*IBAN.*decisions\.yaml/);
    expect(has("decisions.yaml")).toBe(false);
  });

  it("show lists the decisions and open questions from the linked files", () => {
    put("decisions.yaml", ex("decisions.example.yaml"));
    put("open-questions.yaml", ex("open-questions.example.yaml"));
    const md = cmdShow(common()).out[0]!;
    expect(md).toContain("D-001");
    expect(md).toContain("Q-001");
  });

  it("a custom records.decisions path (sub-directory) works and is the only file written", () => {
    expect(cmdSet({ ...common(), key: "records.decisions", value: "records/decisions.yaml" }).exitCode).toBe(0);
    expect(cmdAdd({ ...common(), key: "decisions", value: D2 }).exitCode).toBe(0);
    expect(has("records/decisions.yaml")).toBe(true);
    expect(has("decisions.yaml")).toBe(false);
    expect(cmdGet({ ...common(), key: "decisions[0].id" }).out).toEqual(["D-002"]);
    expect(cmdCheck(common()).exitCode).toBe(0);
    const p = JSON.parse(cmdPath({ ...common(), json: true }).out[0]!);
    expect(p.records.decisions).toMatchObject({ path: "records/decisions.yaml", exists: true });
    expect(p.records.open_questions).toMatchObject({ path: "open-questions.yaml", exists: false });
    expect(cmdPath({ ...common(), all: true }).out.join("\n")).toContain("records/decisions.yaml");
  });

  it("rejects `..` escapes, absolute paths and look-alikes (check, get, add, set)", () => {
    for (const bad of ["../outside.yaml", "a/../../outside.yaml", "/etc/decisions.yaml", "C:\\x\\decisions.yaml", "notes.txt", "accountant.yaml"]) {
      put("accountant.yaml", PROFILE.replace("decisions: decisions.yaml", `decisions: '${bad}'`));
      const check = cmdCheck(common());
      expect(check.exitCode, bad).toBe(1);
      expect(check.out.join("\n"), bad).toContain("records");
      expect(cmdGet({ ...common(), key: "decisions" }).exitCode, bad).toBe(1);
      expect(cmdAdd({ ...common(), key: "decisions", value: D2 }).exitCode, bad).toBe(1);
    }
    expect(has("../outside.yaml")).toBe(false);
    expect(cmdSet({ ...common(), key: "records.decisions", value: "../x.yaml" }).exitCode).toBe(1);
    expect(cmdSet({ ...common(), key: "records.decisions", value: "/abs/x.yaml" }).exitCode).toBe(1);
    expect(recordsPathError(ws, "ok/dir/file.yml")).toBeNull();
  });

  it("both kinds must use different files", () => {
    put("accountant.yaml", PROFILE.replace("open_questions: open-questions.yaml", "open_questions: decisions.yaml"));
    expect(cmdCheck(common()).out.join("\n")).toContain("same file");
  });
});

describe("config check with records files", () => {
  it("reports an invalid records file with its path (text and JSON), and lists the files", () => {
    put("decisions.yaml", 'schema_version: 1\ndecisions:\n  - id: D-001\n    date: "yesterday"\n    decision: x\n');
    put("open-questions.yaml", "schema_version: 1\nopen_questions: [unclosed\n");
    const r = cmdCheck(common());
    expect(r.exitCode).toBe(1);
    expect(r.out.join("\n")).toContain("decisions.yaml: /decisions/0/date");
    expect(r.out.join("\n")).toContain("open-questions.yaml: invalid YAML");
    const j = JSON.parse(cmdCheck({ ...common(), json: true }).out[0]!);
    expect(j.errors.length).toBe(2);
    expect(j.files).toEqual([
      { role: "config", path: "accountant.yaml", exists: true, errors: 0 },
      { role: "decisions", path: "decisions.yaml", exists: true, errors: 1 },
      { role: "open_questions", path: "open-questions.yaml", exists: true, errors: 1 },
    ]);
    expect(j.status).toBe("invalid");
  });

  it("a hand-edited duplicate id and a secret in a records file are reported", () => {
    put("decisions.yaml", ex("decisions.example.yaml") + '  - id: D-001\n    date: "2026-03-02"\n    decision: dup\n  - id: D-002\n    date: "2026-03-02"\n    decision: "ghp_abcdefghijklmnop1234"\n');
    const out = cmdCheck(common()).out.join("\n");
    expect(out).toContain("decisions.yaml: /decisions/1/id: duplicate id");
    expect(out).toMatch(/decisions\.yaml: .*access token/);
  });

  it("--json keeps the existing fields", () => {
    const j = JSON.parse(cmdCheck({ ...common(), json: true }).out[0]!);
    expect(Object.keys(j)).toEqual(expect.arrayContaining(["status", "exitCode", "workspace", "configPath", "source", "errors", "warnings"]));
    expect(j.exitCode).toBe(0);
  });

  it("inline decisions / open_questions in accountant.yaml fail with a hint to migrate", () => {
    put("accountant.yaml", PROFILE.replace(/\nrecords:[\s\S]*$/, "") + "\ndecisions:\n  - id: D-001\n    date: '2026-01-15'\n    decision: x\nopen_questions:\n  - id: Q-001\n    question: y\n");
    const r = cmdCheck(common());
    expect(r.exitCode).toBe(1);
    expect(r.out.join("\n")).toContain("/decisions: settled decisions and open questions no longer live in accountant.yaml: run `accountant migrate`");
    expect(r.out.join("\n")).toContain("/open_questions:");
    expect(r.out.join("\n")).not.toContain("unknown property");
    expect(validateConfig({ ...(loadYaml(join(pkgRoot, "examples", "accountant.example.yaml")) as object), decisions: [] }).length).toBe(1);
  });
});

describe("init", () => {
  it("creates accountant.yaml only (no records files) and explains where decisions and questions live", () => {
    const fresh = join(root, "fresh");
    mkdirSync(fresh);
    const r = cmdInit({ workspace: fresh, env: NO_ENV, country: "FR", legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", yearEnd: "12-31", role: "owner_manager", expertise: "informed" });
    expect(r.exitCode).toBe(0);
    expect(readdirSync(fresh)).toEqual(["accountant.yaml"]);
    expect(r.out.join("\n")).toMatch(/decisions\.yaml.*open-questions\.yaml/);
  });
});

describe("migrate: inline records move to their own files", () => {
  const INLINE = PROFILE.replace(/\nrecords:[\s\S]*$/, "\n") + ex("decisions.example.yaml").replace(/^[\s\S]*?(decisions:)/, "$1") + "\n" + ex("open-questions.example.yaml").replace(/^[\s\S]*?(open_questions:)/, "$1");
  const migrate = (extra: Record<string, unknown> = {}) => runMigrate({ workspace: ws, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    put("accountant.yaml", INLINE);
    put("receipts/.keep", "");
  });
  afterEach(() => vi.restoreAllMocks());

  it("check fails before, passes after --apply; items are preserved; dry-run changes nothing", () => {
    expect(cmdCheck(common()).exitCode).toBe(1);
    const dry = migrate().lines.join("\n");
    expect(dry).toMatch(/decisions \(1 item\(s\)\) -> decisions\.yaml/);
    expect(read("accountant.yaml")).toBe(INLINE);
    expect(has("decisions.yaml")).toBe(false);

    expect(migrate({ apply: true, force: true }).exitCode).toBe(0);
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(read("accountant.yaml")).not.toContain("D-001");
    expect(read("accountant.yaml")).toContain("# Example accountant.yaml");
    expect(cmdGet({ ...common(), key: "decisions[0].id" }).out).toEqual(["D-001"]);
    expect(cmdGet({ ...common(), key: "open_questions[0].id" }).out).toEqual(["Q-001"]);
    // idempotent
    const again = migrate({ apply: true, force: true }).lines.join("\n");
    expect(again).toContain("Nothing to do");
    expect(cmdGet({ ...common(), key: "decisions" , json: true }).out[0]).toContain("D-001");
  });

  it("--rollback restores accountant.yaml and removes the created files", () => {
    migrate({ apply: true, force: true });
    expect(has("decisions.yaml")).toBe(true);
    const r = migrate({ rollback: true, apply: true });
    expect(r.exitCode).toBe(0);
    expect(read("accountant.yaml")).toBe(INLINE);
    expect(has("decisions.yaml")).toBe(false);
    expect(has("open-questions.yaml")).toBe(false);
  });

  it("--rollback keeps a records file edited after the migration (unless --force)", () => {
    migrate({ apply: true, force: true });
    put("decisions.yaml", read("decisions.yaml") + "# edited after migrating\n");
    const r = migrate({ rollback: true, apply: true });
    expect(r.exitCode).toBe(1);
    expect(r.lines.join("\n")).toContain("modified since migration: decisions.yaml");
    expect(read("decisions.yaml")).toContain("# edited after migrating");
    expect(migrate({ rollback: true, apply: true, force: true }).exitCode).toBe(0);
    expect(has("decisions.yaml")).toBe(false);
    expect(read("accountant.yaml")).toBe(INLINE);
  });

  it("an existing target file is a conflict: nothing is moved", () => {
    put("decisions.yaml", "schema_version: 1\n");
    const r = migrate({ apply: true, force: true });
    expect(r.lines.join("\n")).toMatch(/decisions\.yaml: already exists/);
    expect(read("accountant.yaml")).toContain("D-001"); // decisions kept inline (conflict) ...
  });

  it("honours a custom records path and combines with --output-language in one edit", () => {
    put("accountant.yaml", INLINE.replace("  output_language: en\n", "") + "records:\n  decisions: records/decisions.yaml\n");
    migrate({ apply: true, force: true, outputLanguage: "fr" });
    expect(has("records/decisions.yaml")).toBe(true);
    expect(read("accountant.yaml")).toContain("output_language: fr");
    expect(cmdCheck(common()).exitCode).toBe(0);
    expect(migrate({ rollback: true, apply: true }).exitCode).toBe(0);
    expect(has("records")).toBe(false);
  });
});

describe("verify with records files", () => {
  let out: string[];
  beforeEach(() => {
    put("receipts/.keep", "");
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });
  afterEach(() => vi.restoreAllMocks());
  const run = () => verify({ workspace: ws, manifestPath: join(pkgRoot, "meta-docs.yaml"), bundledSchemasDir: join(pkgRoot, "schemas") });

  it("missing records files are fine (optional)", () => {
    expect(run()).toBe(0);
    expect(out.join("\n")).toMatch(/workspace_decisions.*not present \(optional\)/);
  });

  it("validates the default files and reports schema and semantic errors; a custom path is validated too", () => {
    put("decisions.yaml", ex("decisions.example.yaml"));
    put("open-questions.yaml", ex("open-questions.example.yaml"));
    expect(run()).toBe(0);
    expect(out.join("\n")).toMatch(/\[OK\].*workspace_decisions/);
    out.length = 0;
    put("decisions.yaml", ex("decisions.example.yaml") + '  - id: D-001\n    date: "2026-03-02"\n    decision: dup\n');
    expect(run()).toBeGreaterThan(0);
    expect(out.join("\n")).toContain("duplicate id");
    out.length = 0;
    rmSync(join(ws, "decisions.yaml"));
    put("accountant.yaml", PROFILE.replace("decisions: decisions.yaml", "decisions: custom/decisions.yaml"));
    put("custom/decisions.yaml", 'schema_version: 1\ndecisions:\n  - id: D-001\n    date: "bad"\n    decision: x\n');
    expect(run()).toBeGreaterThan(0);
    expect(out.join("\n")).toContain("custom/decisions.yaml: /decisions/0/date");
  });
});

describe("migrate from PROJECT.md writes the records files", () => {
  const PROJECT = `# PROJECT - Dupont Conseil EURL

## 2. Company profile

| Field | Value |
|---|---|
| SIREN | 732829320 |
| Legal form | EURL |

## 5. Settled decisions

- Client meals are deductible with the guest list noted on the receipt.
- Pay FR7630006000011234567890189 by transfer.

## 6. Open questions

- Does the new laptop follow the fixed-asset threshold?
`;
  const migrate = (extra: Record<string, unknown> = {}) => runMigrate({ workspace: ws, bundledSchemasDir: join(pkgRoot, "schemas"), bundledManifest: join(pkgRoot, "meta-docs.yaml"), ...extra });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    rmSync(join(ws, "accountant.yaml"));
    put("PROJECT.md", PROJECT);
  });
  afterEach(() => vi.restoreAllMocks());

  it("dry-run lists the files; --apply writes them (secrets dropped, accountant.yaml holds neither); idempotent", () => {
    const dry = migrate().lines.join("\n");
    expect(dry).toContain("records files created: decisions.yaml, open-questions.yaml");
    expect(has("decisions.yaml")).toBe(false);

    expect(migrate({ apply: true, force: true }).exitCode).toBe(0);
    const decisions = loadYaml(join(ws, "decisions.yaml")) as any;
    expect(decisions.schema_version).toBe(1);
    expect(decisions.decisions).toHaveLength(1);
    expect(decisions.decisions[0]).toMatchObject({ id: "D-001", status: "settled", validated_by: "pending", ref: "PROJECT.md" });
    expect(read("decisions.yaml")).not.toContain("FR76");
    expect((loadYaml(join(ws, "open-questions.yaml")) as any).open_questions[0].id).toBe("Q-001");
    expect(read("accountant.yaml")).not.toMatch(/D-001|Q-001|decisions|open_questions/);
    expect(cmdGet({ ...common(), key: "decisions[0].id" }).out).toEqual(["D-001"]);

    const snapshot = [read("accountant.yaml"), read("decisions.yaml"), read("open-questions.yaml")];
    expect(migrate({ apply: true, force: true }).lines.join("\n")).toMatch(/Nothing to do|skipped/);
    expect([read("accountant.yaml"), read("decisions.yaml"), read("open-questions.yaml")]).toEqual(snapshot);
  });

  it("--rollback removes the created records files; an edited one is protected until --force", () => {
    migrate({ apply: true, force: true });
    put("open-questions.yaml", read("open-questions.yaml") + "# my note\n");
    const r = migrate({ rollback: true, apply: true });
    expect(r.exitCode).toBe(1);
    expect(has("decisions.yaml")).toBe(false); // untouched since migrating: removed
    expect(read("open-questions.yaml")).toContain("# my note"); // edited: kept
    expect(migrate({ rollback: true, apply: true, force: true }).exitCode).toBe(0);
    expect(has("open-questions.yaml")).toBe(false);
    expect(has("accountant.yaml")).toBe(false);
    expect(read("PROJECT.md")).toBe(PROJECT);
  });

  it("`config init --from-project-md` writes imported records only when there are some, never overwriting", () => {
    const r = cmdInit({ workspace: ws, env: NO_ENV, fromProjectMd: true, today: "2026-03-01" });
    expect(r.exitCode).toBe(0);
    expect(r.out.join("\n")).toContain("imported)");
    expect(has("decisions.yaml")).toBe(true);
    expect(read("accountant.yaml")).not.toContain("D-001");
  });
});
