import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verify } from "../src/verify.js";

const SCHEMA = `$schema: https://json-schema.org/draft/2020-12/schema
$id: thing.schema.yaml
type: object
required: [name]
additionalProperties: true
properties:
  name: { type: string }
`;

const MANIFEST = `meta_documents:
  - id: thing
    type: document
    path_pattern: '^data/[^_][^/]*\\.yaml$'
    schema: .schemas/thing.schema.yaml
`;

let ws: string;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "accountant-verify-"));
  mkdirSync(join(ws, "data"), { recursive: true });
  mkdirSync(join(ws, ".schemas"), { recursive: true });
  writeFileSync(join(ws, "_meta_docs.yaml"), MANIFEST);
  writeFileSync(join(ws, ".schemas", "thing.schema.yaml"), SCHEMA);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function opts(extra: Record<string, unknown> = {}) {
  return {
    workspace: ws,
    manifestPath: join(ws, "_meta_docs.yaml"),
    bundledSchemasDir: join(ws, ".schemas"),
    ...extra,
  };
}

describe("verify", () => {
  it("returns 0 when every file matches its schema", () => {
    writeFileSync(join(ws, "data", "good.yaml"), "name: ok");
    expect(verify(opts())).toBe(0);
  });

  it("returns nonzero when a file violates its schema", () => {
    writeFileSync(join(ws, "data", "bad.yaml"), "value: 1"); // missing required `name`
    expect(verify(opts())).toBeGreaterThan(0);
  });

  it("F10: exits 1 on errors whatever their count (3 errors never read as 3, run migrate), and prints the count", () => {
    for (const n of ["a", "b", "c"]) writeFileSync(join(ws, "data", `${n}.yaml`), "value: 1");
    expect(verify(opts())).toBe(1);
    const logged = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("3 error(s)");
  });

  it("falls back to the bundled schema when the workspace lacks it", () => {
    rmSync(join(ws, ".schemas", "thing.schema.yaml"));
    const bundled = mkdtempSync(join(tmpdir(), "accountant-bundled-"));
    writeFileSync(join(bundled, "thing.schema.yaml"), SCHEMA);
    writeFileSync(join(ws, "data", "good.yaml"), "name: ok");
    expect(verify(opts({ bundledSchemasDir: bundled }))).toBe(0);
    rmSync(bundled, { recursive: true, force: true });
  });

  it("fails on an unknown manifest --type", () => {
    expect(verify(opts({ typeId: "nope" }))).toBe(1);
  });

  it("ignores _archived/ even when archived files would match a pattern or violate the schema", () => {
    mkdirSync(join(ws, "_archived", "data"), { recursive: true });
    writeFileSync(join(ws, "_archived", "data", "bad.yaml"), "value: 1");
    writeFileSync(join(ws, "data", "good.yaml"), "name: ok");
    const manifest = `meta_documents:\n  - id: thing\n    type: document\n    path_pattern: '(^|/)data/[^_][^/]*\\.yaml$'\n    schema: .schemas/thing.schema.yaml\n`;
    writeFileSync(join(ws, "_meta_docs.yaml"), manifest);
    expect(verify(opts())).toBe(0);
  });

  it("warns (without failing) when income-tax/ legacy personal data is still present", () => {
    writeFileSync(join(ws, "data", "good.yaml"), "name: ok");
    mkdirSync(join(ws, "income-tax", "payslips"), { recursive: true });
    const log = vi.mocked(console.log);
    expect(verify(opts())).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toContain("[WARN]");
    expect(out).toContain("income-tax/");
    expect(out).toContain("accountant migrate");
  });

  it("does not warn once the legacy data is archived", () => {
    writeFileSync(join(ws, "data", "good.yaml"), "name: ok");
    mkdirSync(join(ws, "_archived", "income-tax"), { recursive: true });
    const log = vi.mocked(console.log);
    expect(verify(opts())).toBe(0);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("removed personal features");
  });

  const IDX_MANIFEST = `meta_documents:
  - id: doc
    type: document
    path_pattern: '^data/[^_][^/]*\\.yaml$'
  - id: idx
    type: index
    path: data/_index.yaml
    consistency_checks:
      - id: index_aggregates_documents
        args: { documents_id: doc, index_list_path: items, document_field: file }
`;

  it("SKIPs the index check on an empty workspace: exit 0, also with --strict", () => {
    writeFileSync(join(ws, "_meta_docs.yaml"), IDX_MANIFEST);
    const log = vi.mocked(console.log);
    expect(verify(opts({ strict: true }))).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toContain("[SKIP]");
    expect(out).toContain("index_aggregates_documents (idx)");
    expect(out).not.toContain("[FAIL]");
  });

  it("FAILs when source documents exist but the index is absent", () => {
    writeFileSync(join(ws, "_meta_docs.yaml"), IDX_MANIFEST);
    writeFileSync(join(ws, "data", "a.yaml"), "name: ok");
    const log = vi.mocked(console.log);
    expect(verify(opts())).toBeGreaterThan(0);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("but no index; run the index builder");
  });

  it("passes the index check when the index references every document", () => {
    writeFileSync(join(ws, "_meta_docs.yaml"), IDX_MANIFEST);
    writeFileSync(join(ws, "data", "a.yaml"), "name: ok");
    writeFileSync(join(ws, "data", "_index.yaml"), "items:\n  - file: data/a.yaml\n");
    expect(verify(opts())).toBe(0);
  });

  it("warns on a stale index containing a removed alert code (error only with --strict)", () => {
    writeFileSync(join(ws, "_meta_docs.yaml"), IDX_MANIFEST);
    writeFileSync(join(ws, "data", "a.yaml"), "name: ok");
    writeFileSync(join(ws, "data", "_index.yaml"), "items:\n  - file: data/a.yaml\n    alerts: [TAXPAYER_POSITION]\n");
    const log = vi.mocked(console.log);
    expect(verify(opts())).toBe(0);
    const out = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).toContain("[WARN]");
    expect(out).toContain("TAXPAYER_POSITION");
    expect(out).toContain("accountant receipt index");
    expect(verify(opts({ strict: true }))).toBeGreaterThan(0);
  });
});
