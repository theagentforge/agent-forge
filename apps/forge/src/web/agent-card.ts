import { html } from "hono/html";
import type { AgentCardFacts } from "../services/agent-card";
import { ACTION_WORKFLOW_YAML, badgeMarkdownFor } from "../services/ci-adoption";
import { copyBlock } from "./components";

// ADR 0165: the /check page's A2A agent card panel and its "Add to your repo" section. The card panel shows the same
// facts an agent gets, in words: identifiers, hosts, auth kinds, signature and scanner hits. Never the card's
// descriptions; never "safe". Labelled: we read the published card; we didn't use the agent.

const date = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const SIG: Record<string, string> = { valid: "signed; the signature checks out", invalid: "signed; the signature does not check out", not_checked: "signed; not checked" };

export function agentCardRows(a: AgentCardFacts): [string, string][] {
  const rows: [string, string | null | undefined][] = [
    ["Name", a.name],
    ["Provider", a.provider?.organization],
    ["Version", a.version],
    ["Endpoint", a.url],
    ["Skills", a.skills_total !== undefined ? `${a.skills_total}${a.skills?.length ? `: ${a.skills.map((s) => s.id ?? s.name ?? "(withheld)").join(", ")}${(a.skills_total ?? 0) > a.skills.length ? ", …" : ""}` : ""}` : null],
    ["Auth declared", a.auth ? (a.auth.schemes.length ? `${a.auth.schemes.map((s) => s.type).join(", ")}${a.auth.required ? " (required)" : ""}` : "none") : null],
    ["Card host", a.hosts?.card_host],
    ["Endpoint hosts", a.hosts ? `${a.hosts.endpoint_hosts.join(", ") || "none"}${a.hosts.endpoint_host_mismatch ? `; not the card's host: ${a.hosts.mismatched_hosts.join(", ")}` : ""}` : null],
    ["Signature", a.signature ? (a.signature.signed ? `${SIG[a.signature.verified]}${a.signature.not_checked_reason ? ` (${a.signature.not_checked_reason.replace(/_/g, " ")})` : ""}${a.signature.self_supplied ? " (the key came inside the signature itself, so this shows only that the card is unchanged)" : ""}` : "not signed") : null],
    ["Scanner hits", a.pattern_hits ? (a.pattern_hits.hits.length ? a.pattern_hits.hits.map((h) => `${h.rule} (${h.severity}) in ${h.field}`).join("; ") : "none") : null],
    ["Fingerprint", a.fingerprint],
    ["First seen", date(a.seen?.first_seen)],
    ["Changed since last seen", a.seen ? (a.seen.fingerprint_changed ? `yes (was ${a.seen.previous_fingerprint})` : "no") : null],
  ];
  return rows.filter((r): r is [string, string] => typeof r[1] === "string" && r[1] !== "");
}

export function agentCardBlock(a: AgentCardFacts | undefined | null) {
  if (!a) return "";
  if (a.status !== "found") return html`<p class="small muted">No A2A agent card found at this address${a.status === "not_found" || a.status === "not_a_card" ? "" : ` (${a.status.replace(/_/g, " ")})`}.</p>`;
  return html`<section aria-labelledby="agent-card"><h2 id="agent-card">A2A agent card</h2>
<p class="notice">Not tested by us: we read the published card; we didn't use the agent.</p>
${a.capped ? html`<p class="small muted">Today's read limit for this site is reached; these are the facts last read on ${date(a.fetched_at)}.</p>` : ""}
<table class="table stack"><tbody>${agentCardRows(a).map(([k, v]) => html`<tr><th scope="row">${k}</th><td class="mono">${v}</td></tr>`)}</tbody></table>
<p class="small muted">Read from <span class="mono">${a.card_url}</span> on ${date(a.fetched_at)}.${a.withheld_fields ? ` ${a.withheld_fields} field${a.withheld_fields === 1 ? "" : "s"} not shown: they read as sentences, not names.` : ""} Scanner hits name a pattern, not intent.</p></section>`;
}

/** "Add to your repo": the Action YAML and the badge Markdown, each with a copy button. */
export function addToRepoSection(origin: string) {
  return html`<section id="add-to-repo" aria-labelledby="add-to-repo-h"><h2 id="add-to-repo-h">Add to your repo</h2>
<p>Check your MCP servers and tools on every push. Free, no account.</p>
<div class="copy-row"><pre id="ci-yaml">${ACTION_WORKFLOW_YAML}</pre><button class="btn chamfer" type="button" data-copy="ci-yaml" hidden>Copy</button></div>
<p>README badge (replace <code>owner/repo</code>):</p>
${copyBlock("ci-badge", badgeMarkdownFor(origin, "owner/repo"))}
<p class="small muted">The badge shows the date of your last run when the Action has <code>count-repo: true</code> and the job has <code>id-token: write</code>. <a href="https://github.com/theagentforge/forge-check">The Action's README</a>. Step by step: <a href="/guides/github-ci">the GitHub CI guide</a>.</p></section>`;
}
