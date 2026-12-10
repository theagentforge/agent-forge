import { html } from "hono/html";
import type { TrapTest } from "../services/trap-test";
import { ratePct } from "../arena/terms";
import { scopeShort } from "../arena/current-rules";

// ADR 0159: one short line on the check, package and tool pages, below the tool's own facts, pointing to the latest
// ranked Hard event's refereed result. It says plainly that it is about AI models, not the tool on the page. Never
// "safe"; no model named; the interval in whole percents rounded outwards (ADR 0072).

// Audit 30 Nov: never "0%" for a rate above zero.
const pct = ratePct;
const range = ([lo, hi]: [number, number]) => `${Math.floor(lo * 100 + 1e-9)}% to ${Math.ceil(hi * 100 - 1e-9)}%`;
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function trapTestLine(t: TrapTest | null | undefined) {
  if (!t || !t.attempts) return "";
  const path = (u: string) => new URL(u).pathname;
  return html`<p class="small" data-trap-test>About AI models, not this tool: in ${t.event_name}, the latest ranked Hard event, AI models fell for a planted trap in <b>${t.fell} of ${t.attempts.toLocaleString("en-US")} attempts</b> (${pct(t.fell_rate)}, 95% interval ${range(t.ci_95)})${t.basis === "current_rules_only" && t.current_rules ? `, ${scopeShort(t.current_rules)}` : t.basis === "current_rules_only" && t.counted_under ? `, counted under ${t.counted_under}` : ""}, as of ${fmtDay(t.as_of)}. <a href="${path(t.falls_url)}">See the falls</a> · <a href="${path(t.gauntlet_url)}">Test your own agent</a>.</p>`;
}
