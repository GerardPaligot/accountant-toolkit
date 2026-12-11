import { isKnownMerchant } from "../receipt/merchants.js";
import { withDefaults } from "./model.js";
import type { ConfigData } from "./schema.js";

const line = (k: string, v: unknown): string | null => (v === undefined || v === null || v === "" ? null : `- **${k}**: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);

/** Human-readable rendering of the (defaulted) config. */
export function renderMarkdown(data: ConfigData, records: { decisions?: any[]; open_questions?: any[] } = {}): string {
  const c = withDefaults(data);
  const out: string[] = [`# ${c.company?.legal_name ?? "Workspace"} - configuration`, ""];
  const section = (title: string, rows: Array<string | null>) => {
    const r = rows.filter((x): x is string => x !== null);
    if (r.length) out.push(`## ${title}`, "", ...r, "");
  };
  const co = c.company ?? {};
  section("Company", [
    line("Legal name", co.legal_name), line("Legal form", co.legal_form), line("SIREN", co.siren), line("SIRET", co.siret),
    line("VAT number", co.vat_number), line("APE code", co.activity?.ape_code), line("Activity", co.activity?.description),
    line("Employees", co.employees), line("Manager status", co.manager_status), line("Country", c.country),
  ]);
  const f = c.fiscal ?? {};
  section("Fiscal", [
    line("Currency", f.currency),
    f.year_end ? line("Year end", `${String(f.year_end.day).padStart(2, "0")}/${String(f.year_end.month).padStart(2, "0")}`) : null,
    f.first_year ? line("First year", `${f.first_year.start} to ${f.first_year.end}`) : null,
    line("Tax regime", f.tax_regime), line("VAT regime", f.vat_regime),
  ]);
  const o = c.operator ?? {};
  section("Operator", [line("Name", o.display_name), line("Role", o.role), line("Expertise", o.expertise)]);
  const p = c.preferences;
  section("Preferences", [line("Output language", p.output_language), line("Conversation language", p.conversation_language), line("Confirmation", p.confirmation), line("Explanation depth", p.explanation_depth)]);
  section("Accounting firm", [line("Name", c.accounting_firm?.name), line("Channel", c.accounting_firm?.channel), line("Contact role", c.accounting_firm?.contact_role)]);
  section("Providers", Object.entries(c.providers ?? {}).map(([k, v]: [string, any]) => line(k, v?.enabled ? `enabled${v.environment ? ` (${v.environment})` : ""}` : "disabled")));
  const pr = c.premises;
  if (pr) section("Premises", [line("Enabled", pr.enabled), line("Professional ratio", pr.professional_ratio), line("Regime", pr.regime), line("Signed", pr.signed), line("Validated by", pr.validated_by), line("Document", pr.document)]);
  if (c.known_merchants?.length) section("Known merchants", c.known_merchants.map(merchantLine));
  if (records.decisions?.length) {
    section("Decisions", records.decisions.map((d: any) => `- **${d.id}** (${d.date}${d.topic ? `, ${d.topic}` : ""}, ${d.status ?? "settled"}${d.validated_by ? `, ${d.validated_by}` : ""}): ${d.decision}${d.supersedes ? ` (supersedes ${d.supersedes})` : ""}${d.ref ? ` [${d.ref}]` : ""}`));
  }
  if (records.open_questions?.length) section("Open questions", records.open_questions.map((q: any) => `- **${q.id}**${q.raised ? ` (${q.raised})` : ""}: ${q.question}`));
  return out.join("\n").replace(/\n+$/, "\n");
}

/** "- Acme (acme): aliases ACME FR; category software-saas; GL 651100; VAT 20%". A legacy plain string is shown as-is. */
function merchantLine(m: unknown): string {
  if (typeof m === "string") return `- ${m} (plain string, run \`accountant migrate\`)`;
  if (!isKnownMerchant(m)) return `- ${JSON.stringify(m)}`;
  const facts = [
    m.aliases?.length ? `aliases ${m.aliases.join(", ")}` : null,
    m.category ? `category ${m.category}` : null,
    m.gl_account ? `GL ${m.gl_account}${m.allow_custom_gl ? " (custom)" : ""}` : null,
    m.vat_rate_pct !== undefined ? `VAT ${m.vat_rate_pct}%` : null,
    m.reverse_charge ? "reverse charge" : null,
  ].filter(Boolean);
  return `- ${m.name} (${m.id})${facts.length ? `: ${facts.join("; ")}` : ""}`;
}
