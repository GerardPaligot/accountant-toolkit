import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { cmdInit } from "../src/commands/config.js";
import { cmdReceiptAdd, cmdReceiptJudge, cmdReceiptSyncSet } from "../src/commands/receipt-store.js";
import { PackError } from "../src/receipt/pack.js";

// A broken bundled mapping must only stop the operation that needs it: `sync set --state synced`
// (it stores the projection fingerprint). Blocking or skipping a record does not read the mapping.
vi.mock("../src/receipt/providers.js", async (orig) => ({
  ...(await orig<typeof import("../src/receipt/providers.js")>()),
  loadProviderMapping: () => {
    throw new PackError("tiime.yaml: broken for the test");
  },
}));

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "receipt");
const NO_ENV = {} as NodeJS.ProcessEnv;
const FR_INIT = { legalName: "ACME SARL", legalForm: "SARL", siren: "732829320", yearEnd: "12-31", taxRegime: "is_simplified", vatRegime: "ca3_quarterly", role: "owner_manager", expertise: "novice" };

let root: string;
let ws: string;
const common = () => ({ workspace: ws, env: NO_ENV, cwd: ws, today: "2026-12-11", now: "2026-12-11T10:00:00Z", lockWaitMs: 0 });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "accountant-sync-mapping-")));
  ws = join(root, "ws");
  mkdirSync(ws);
  expect(cmdInit({ workspace: ws, env: NO_ENV, ...FR_INIT }).exitCode).toBe(0);
  const p = join(ws, "accountant.yaml");
  const doc = parseDocument(readFileSync(p, "utf8"));
  doc.setIn(["providers"], { tiime: { enabled: true } });
  writeFileSync(p, doc.toString());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("sync set with an invalid bundled mapping", () => {
  it("blocked and skipped still apply; synced fails with exit 2", () => {
    mkdirSync(join(ws, "receipts"));
    writeFileSync(join(ws, "receipts", "a.pdf"), "%PDF-1.4 a\n/Type /Page\n%%EOF\n");
    const added = cmdReceiptAdd({ ...common(), file: "receipts/a.pdf", extraction: "-", stdin: readFileSync(join(FIX, "extraction-valid.json"), "utf8"), json: true });
    const id = JSON.parse(added.out[0]!).id;
    cmdReceiptJudge({ ...common(), id, input: "-", stdin: readFileSync(join(FIX, "judgment-valid.json"), "utf8") });
    const set = (o: Record<string, unknown>) => cmdReceiptSyncSet({ ...common(), id, provider: "tiime", ...o });
    expect(set({ state: "blocked", blockerReason: "no match", requestedAction: "attach by hand" }).exitCode).toBe(0);
    expect(set({ state: "skipped" }).exitCode).toBe(0);
    const synced = set({ state: "synced", externalRef: "T-1" });
    expect(synced.exitCode).toBe(2);
    expect(synced.err.join("\n")).toContain("bundled provider mapping is invalid");
  });
});
