import type { CheckQuery } from "@forge/shared";
import type { Advisory, AdvisoryResult } from "./advisories";
import type { CheckResult } from "./forge";
import { arenaShare, listShare, type Share } from "./receipts";
import type { ExposureMatch, ExposureResult } from "./exposure";
import { compactFacts } from "./registry-facts";
import { compactTrapTest, type TrapTest } from "./trap-test";
import { compactAgentCard } from "./agent-card";
import { ciOffer, compactCiOffer, type CiOffer } from "./ci-adoption";

// Compact answers (ADR 0056). On 26 Oct a live `forge_check pypi:litellm` came back as ~15 KB of JSON: 25 full advisory
// objects and every field, most of them null or 0, with the verdict somewhere in the middle. An agent pays for every
// byte in its context window, for what is mostly a yes/no question. Agent channels (MCP and A2A) now answer with:
// - `summary` first: verdict, security status, counts, the top 3 advisories (exploited in the wild, then malicious,
//   then newest) with the fixed versions above the version asked about, and the receipt and page links;
// - long lists capped, each with `truncated: true`, the count shown and a link to the full list;
// - null fields and empty lists left out;
// - `related`: the natural next calls as ready-to-send arguments (data, never instructions).
// `detail: "full"` returns every field as before (plus `summary` and `related`). REST (/api/v1/check), which the
// plugin, CLI and GitHub Action read, keeps its full shape and gains `summary` and `related`.

/**
 * ADR 0126 (build list item 11): the owner step inside anonymous check and scan answers, as data. The link opens the
 * /connect link step with a first-touch tag (services/owners.ts OWNER_FROM), so a sign-in started from an answer is
 * attributed in the owner funnel (`owner:new:check-answer`, `visit:tag:check-answer`). Signed-in answers (/mcp with a
 * token) carry none: that agent already has an owner.
 */
export const OWNER_CLAIM_FROM = { check: "check-answer", scan: "scan-answer" } as const;
export interface OwnerClaim {
  url: string;
  what: string;
  /** What a linked agent has that an anonymous one doesn't (stable ids). */
  enables: ("forge_report" | "agent_page" | "per_agent_check_limit")[];
}
export const OWNER_CLAIM_WHAT = "links this agent to a verified human owner (one GitHub sign-in)";
export const ownerClaim = (origin: string, kind: keyof typeof OWNER_CLAIM_FROM): OwnerClaim => ({
  url: `${origin}/connect?from=${OWNER_CLAIM_FROM[kind]}#link-step`,
  what: OWNER_CLAIM_WHAT,
  enables: ["forge_report", "agent_page", "per_agent_check_limit"],
});

/** Advisories kept in a compact answer's list; the rest are counted and linked. */
export const COMPACT_ADVISORIES = 5;
/** Advisories named in `summary.top_advisories`. */
export const TOP_ADVISORIES = 3;
/** Reports and other lists kept in a compact answer. */
export const COMPACT_LIST = 5;

export type Detail = "compact" | "full";

/**
 * Orders two version strings: numbers compare as numbers, a pre-release tag (1.2.0rc1, 1.2.0-beta.1) sorts before its
 * release, build metadata (+…) is ignored. Good enough to pick fixed versions above an asked one; not a full PEP 440
 * or semver implementation.
 */
export function compareVersions(a: string, b: string): number {
  const tok = (v: string) => (v.toLowerCase().replace(/^v/, "").split("+")[0]!.match(/\d+|[a-z]+/g) ?? []) as string[];
  const x = tok(a);
  const y = tok(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return q !== undefined && /^\d/.test(q) ? -1 : 1;
    if (q === undefined) return /^\d/.test(p) ? 1 : -1;
    const pn = /^\d/.test(p);
    const qn = /^\d/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d) return Math.sign(d);
    } else if (pn !== qn) return pn ? 1 : -1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** Exploited in the wild first, then malicious-package records, then the most recently changed. */
export function rankAdvisories(list: Advisory[]): Advisory[] {
  const when = (a: Advisory) => a.modified ?? a.published ?? "";
  return [...list].sort(
    (a, b) =>
      Number(!!b.exploited_in_wild) - Number(!!a.exploited_in_wild) ||
      Number(b.kind === "malicious") - Number(a.kind === "malicious") ||
      when(b).localeCompare(when(a)),
  );
}

/** The fixed versions that matter for the asked version (those above it), lowest first; all of them without one. */
export function fixedAbove(fixed: string[], asked: string | null): string[] {
  const list = asked ? fixed.filter((f) => compareVersions(f, asked) > 0) : fixed;
  return [...new Set(list)].sort(compareVersions).slice(0, 3);
}

/** OSV's own list of every advisory for a package, for a capped list's `full_list_url`. */
export const osvListUrl = (ps: Pick<AdvisoryResult, "ecosystem" | "package">) =>
  `https://osv.dev/list?ecosystem=${encodeURIComponent(ps.ecosystem)}&q=${encodeURIComponent(ps.package)}`;

/** One ready-to-send next call, labelled by how it relates to this answer. Data only. */
export interface Related {
  relation: "full_answer" | "scan_skill_file" | "candidate" | "watch_fingerprint" | "check_match" | "rescan" | "watch_server";
  tool: "forge_check" | "forge_scan" | "forge_watch";
  arguments: Record<string, unknown>;
  /** Set when the tool lives on another endpoint than the one answering (the signed-in /mcp has no forge_scan). */
  mcp_server?: string;
}

const askedOf = (q: CheckQuery) => (q.id ? { id: q.id } : q.url ? { url: q.url } : { fingerprint: q.fingerprint! });

/** github.com/<owner>/<repo>[/path] → the github.com URL forge_scan reads the SKILL.md from. */
export function skillFileUrl(id: string): string | null {
  const m = /^github\.com\/([a-z0-9][a-z0-9_.-]*)\/([a-z0-9_.-]+)(\/.*)?$/i.exec(id);
  if (!m) return null;
  const rest = (m[3] ?? "").replace(/\/+$/, "");
  if (/^\/(tree|blob)\//.test(rest)) return `https://github.com/${m[1]}/${m[2]}${rest}`;
  return rest ? `https://github.com/${m[1]}/${m[2]}/tree/HEAD${rest}` : `https://github.com/${m[1]}/${m[2]}`;
}

/** The natural next calls after a check, as data: the full answer when lists were cut, the skill file, candidates. */
export function checkRelated(r: CheckResult, q: CheckQuery, opts: { truncated: boolean; publicServer?: string }): Related[] {
  const out: Related[] = [];
  if (opts.truncated) out.push({ relation: "full_answer", tool: "forge_check", arguments: { ...askedOf(q), ...(q.version ? { version: q.version } : {}), detail: "full" } });
  const file = r.tool && (r.tool.kind === "skill" || r.tool.kind === "plugin") ? skillFileUrl(r.tool.id) : null;
  if (file) out.push({ relation: "scan_skill_file", tool: "forge_scan", arguments: { url: file }, ...(opts.publicServer ? { mcp_server: opts.publicServer } : {}) });
  for (const c of (r.candidates ?? []).slice(0, 3)) out.push({ relation: "candidate", tool: "forge_check", arguments: { id: c.id, ...(q.version ? { version: q.version } : {}) } });
  // ADR 0158: a monitored remote MCP server's current per-tool contract digests, as a forge_watch call that holds on change.
  const d = r.drift && "contract_digest" in r.drift ? r.drift : null;
  if (d?.contract_digest && Object.keys(d.contract_digest.pins).length)
    out.push({ relation: "watch_server", tool: "forge_watch", arguments: { servers: [{ server: d.server, pins: d.contract_digest.pins, match: "contract" }] }, ...(opts.publicServer ? { mcp_server: opts.publicServer } : {}) });
  return out;
}

export interface CheckSummary {
  verdict: CheckResult["verdict"];
  security_status: CheckResult["security_status"];
  known: boolean;
  /**
   * The canonical id of the tool on file, or null when the Forge doesn't know it (ADR 0157: an id the caller typed is
   * never echoed back as the tool, so a check can't be used to put chosen text in an agent's context).
   */
  tool: string | null;
  version?: string;
  field_reports: number;
  people: number;
  verified_people: number;
  forge_score?: number;
  /** False when there was no npm or PyPI package to ask OSV about, or OSV couldn't be reached ("not checked"). */
  advisories_checked: boolean;
  /** ADR 0123: with no version asked, whether the advisories are for the latest release or for some versions. */
  advisory_scope?: "latest_version" | "some_versions";
  advisories?: number;
  malicious?: number;
  exploited_in_wild?: number;
  top_advisories?: { id: string; kind: Advisory["kind"]; cve?: string; exploited_in_wild?: true; fixed_in?: string[] }[];
  other_versions_flagged?: number;
  candidates?: number;
  /** ADR 0158: what the answer rests on ("registry_and_advisories": no field reports, not tested by The Forge). */
  answer_basis?: CheckResult["answer_basis"];
  /** ADR 0158: why `version` is the version this answer is about. */
  version_source?: CheckResult["version_source"];
  /** ADR 0158: for a remote MCP server, the drift record's state (monitored, not_monitored, withheld, ...). */
  drift?: string;
  /** ADR 0158: what the registry's record of this version marks, so it is seen first: deprecated, yanked, install scripts. */
  registry_flags?: ("deprecated" | "yanked" | "install_scripts")[];
  /** ADR 0165: whether an A2A agent card was read for this URL (found, not_found, not_a_card or a fetch error). */
  agent_card?: string;
  /** ADR 0165: the card's endpoints point at another host than the one serving the card. */
  agent_card_host_mismatch?: true;
}

function registryFlags(r: CheckResult): NonNullable<CheckSummary["registry_flags"]> {
  const f = r.registry;
  if (!f || f.status !== "ok") return [];
  return [...(f.deprecated ? ["deprecated" as const] : []), ...(f.yanked ? ["yanked" as const] : []), ...(f.install_scripts?.length ? ["install_scripts" as const] : [])];
}

/** The short answer an agent reads first. Null values are left out; the links stay in page_url and share. */
export function checkSummary(r: CheckResult, q: CheckQuery): CheckSummary {
  const ps = r.public_signals_summary;
  const asked = r.asked_version ?? ps?.version ?? null;
  const list = ps ? rankAdvisories(ps.advisories) : [];
  const version = r.asked_version ?? r.version ?? undefined;
  return {
    verdict: r.verdict,
    security_status: r.security_status,
    known: r.known,
    tool: r.tool?.id ?? null,
    ...(version ? { version } : {}),
    field_reports: r.reports_for_this_version,
    people: r.distinct_owners,
    verified_people: r.verified_owners,
    ...(r.forge_score != null ? { forge_score: r.forge_score } : {}),
    advisories_checked: !!ps,
    ...(ps && r.advisory_scope ? { advisory_scope: r.advisory_scope } : {}),
    ...(ps
      ? {
          advisories: ps.total,
          malicious: ps.advisories.filter((a) => a.kind === "malicious").length,
          exploited_in_wild: ps.advisories.filter((a) => a.exploited_in_wild).length,
        }
      : {}),
    ...(list.length
      ? {
          top_advisories: list.slice(0, TOP_ADVISORIES).map((a) => {
            const cve = [a.id, ...a.aliases].find((x) => x.startsWith("CVE-"));
            const fixed = fixedAbove(a.fixed, asked);
            return { id: a.id, kind: a.kind, ...(cve ? { cve } : {}), ...(a.exploited_in_wild ? { exploited_in_wild: true as const } : {}), ...(fixed.length ? { fixed_in: fixed } : {}) };
          }),
        }
      : {}),
    ...(r.other_versions_flagged.length ? { other_versions_flagged: r.other_versions_flagged.length } : {}),
    ...(r.candidates?.length ? { candidates: r.candidates.length } : {}),
    ...(r.answer_basis ? { answer_basis: r.answer_basis } : {}),
    ...(r.version_source && version ? { version_source: r.version_source } : {}),
    ...(r.drift ? { drift: r.drift.status } : {}),
    ...(registryFlags(r).length ? { registry_flags: registryFlags(r) } : {}),
    ...(r.agent_card ? { agent_card: r.agent_card.status } : {}),
    ...(r.agent_card?.hosts?.endpoint_host_mismatch ? { agent_card_host_mismatch: true as const } : {}),
  };
}

/** Fields left out of a compact answer when they hold nothing: null, an empty list, or a zero strain count. */
function dropEmpty<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined) continue;
    // An empty candidates list stays: it says a bare name was searched and nothing matched.
    if (Array.isArray(v) && !v.length && k !== "candidates") continue;
    if ((k === "strain_reports" || k === "strain_hook_reports") && v === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

/** The advisory list cut to COMPACT_ADVISORIES (ranked), marked and linked when cut. */
export function compactAdvisories(ps: AdvisoryResult) {
  const ranked = rankAdvisories(ps.advisories);
  if (ranked.length <= COMPACT_ADVISORIES && ps.total <= ranked.length) return { ...ps, advisories: ranked };
  return { ...ps, advisories: ranked.slice(0, COMPACT_ADVISORIES), shown: Math.min(COMPACT_ADVISORIES, ranked.length), truncated: true as const, full_list_url: osvListUrl(ps) };
}

/**
 * The share fields an agent needs: the receipt link, and the live badge when there is one. The receipt's badge forms
 * are its URL plus /badge.svg; the live page is the answer's page_url.
 */
const compactShare = (s: Share) => dropEmpty({ receipt_url: s.receipt_url, badge_markdown: s.badge_markdown });

export type CheckAnswer = CheckResult & { share: Share };

/** True when a compact answer would cut a list, so `related` offers the full answer. */
const cuts = (r: CheckResult) =>
  !!r.public_signals_summary && (r.public_signals_summary.advisories.length > COMPACT_ADVISORIES || r.public_signals_summary.total > r.public_signals_summary.advisories.length) || r.reports.length > COMPACT_LIST;

/** A compact answer's drift block: the per-tool pins are left out when `related` already carries them as a forge_watch call. */
function compactDrift(d: NonNullable<CheckResult["drift"]>, related: Related[]) {
  if (!("contract_digest" in d) || !d.contract_digest || !related.some((r) => r.relation === "watch_server")) return d;
  const { pins, ...digest } = d.contract_digest;
  return { ...d, contract_digest: { ...digest, pins_in: "related.watch_server" as const, pinned_tools: Object.keys(pins).length } };
}

/**
 * A check answer for an agent channel. Compact by default (ADR 0056); `full` keeps every field of the old answer and
 * adds `summary` and `related`.
 */
export function agentCheckAnswer(a: CheckAnswer, q: CheckQuery, detail: Detail = "compact", opts: { publicServer?: string; ownerClaim?: OwnerClaim; trapTest?: TrapTest | null; origin?: string } = {}) {
  const summary = checkSummary(a, q);
  const truncated = detail === "compact" && cuts(a);
  const related = checkRelated(a, q, { truncated, publicServer: opts.publicServer });
  const owner = opts.ownerClaim ? { owner_claim: opts.ownerClaim } : {};
  // ADR 0159: the latest ranked Hard event's refereed trap result (about AI models, the same for every tool), after the
  // tool's own facts. Compact answers carry a few fields and the falls link; full answers every field and three links.
  const trap = opts.trapTest ? { trap_test: detail === "full" ? opts.trapTest : compactTrapTest(opts.trapTest) } : {};
  // ADR 0165: the forge-check GitHub Action as the standing way to keep checking, as data.
  // Compact answers carry the short form (ADR 0056 size budget): the Action and where its setup and badge are.
  const offer = ciOffer(opts.origin ?? originOf(a.share.receipt_url));
  const ci = { ci: detail === "full" ? offer : compactCiOffer(offer) };
  if (detail === "full") return { summary, ...a, ...(related.length ? { related } : {}), ...trap, ...ci, ...owner };
  const { public_signals_summary: ps, share, reports, registry, agent_card, ...rest } = a;
  // Compact answers leave out nulls (ADR 0056), so an unknown tool's summary has no `tool` key at all.
  const { tool: summaryTool, ...summaryRest } = summary;
  return {
    summary: summaryTool === null ? summaryRest : summary,
    ...dropEmpty(rest),
    ...(ps ? { public_signals_summary: compactAdvisories(ps) } : {}),
    ...(registry ? { registry: compactFacts(registry) } : {}),
    ...(a.drift ? { drift: compactDrift(a.drift, related) } : {}),
    ...(agent_card ? { agent_card: compactAgentCard(agent_card) } : {}),
    ...(reports.length ? { reports: reports.slice(0, COMPACT_LIST), ...(reports.length > COMPACT_LIST ? { reports_shown: COMPACT_LIST, reports_truncated: true } : {}) } : {}),
    ...(related.length ? { related } : {}),
    ...trap,
    share: compactShare(share),
    ...ci,
    ...owner,
  };
}

/** The site's origin from one of its own links (the receipt URL), for answers built without `origin`. */
const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return "https://theagentforge.io";
  }
};
export type { CiOffer };

/**
 * The REST answer: the full shape every existing client reads, with `summary` first and `related` added, and the owner
 * step (ADR 0126: REST checks are anonymous, and one cached answer serves every caller).
 */
export function restCheckAnswer(a: CheckAnswer, q: CheckQuery, origin: string, trapTest: TrapTest | null = null) {
  const related = checkRelated(a, q, { truncated: false });
  return { summary: checkSummary(a, q), ...a, ...(related.length ? { related } : {}), ...(trapTest ? { trap_test: trapTest } : {}), ci: ciOffer(origin), owner_claim: ownerClaim(origin, "check") };
}

/** After a scan: the file's fingerprint for a later forge_watch. */
export const scanRelated = (fingerprint: string): Related[] => [{ relation: "watch_fingerprint", tool: "forge_watch", arguments: { fingerprints: [fingerprint] } }];

/** After an exposure check: each match (up to 5) as a forge_check of that exact version, for its field reports. */
export const exposureRelated = (matches: { ecosystem: "npm" | "pypi"; package: string; version: string }[]): Related[] =>
  matches.slice(0, COMPACT_LIST).map((m) => ({ relation: "check_match", tool: "forge_check", arguments: { id: `${m.ecosystem}:${m.package}`, version: m.version } }));

/** Matches kept in a compact exposure answer; the rest are counted (`matched` is the total). */
export const COMPACT_MATCHES = 20;

/** Matches with an advisory exploited in the wild first, then malicious-package (flagged) ones, then the rest, in order. */
export function rankMatches<M extends { status: ExposureMatch["status"]; advisories: { exploited_in_wild?: boolean }[] }>(matches: M[]): M[] {
  const exploited = (m: M) => m.advisories.some((a) => a.exploited_in_wild);
  return [...matches].sort((a, b) => Number(exploited(b)) - Number(exploited(a)) || Number(b.status === "flagged") - Number(a.status === "flagged"));
}

/**
 * An exposure answer with its receipt and next calls (ADR 0056). The list asked about is hashed, never kept.
 * `compact` (agent channels' default) keeps COMPACT_MATCHES matches, ranked as `rankMatches`, and when it cuts says
 * `truncated: true` and `shown`, with `matched` the total and `full_answer_arguments` the argument for every match.
 * `full` (REST, and `detail: "full"` on MCP) keeps every match in the order found.
 */
export async function exposureAnswer(env: Pick<Env, "REPORT_SIGNING_KEY" | "PUBLIC_ORIGIN">, r: ExposureResult, asked: string[], detail: Detail = "full") {
  const flagged = r.matches.filter((m) => m.status === "flagged").length;
  const share = await listShare(env, "exposure", { items: asked, matched: r.matched, flagged });
  if (detail === "full") {
    const related = exposureRelated(r.matches);
    return { ...r, ...(related.length ? { related } : {}), share };
  }
  const ranked = rankMatches(r.matches);
  const cut = ranked.length > COMPACT_MATCHES;
  const matches = ranked.slice(0, COMPACT_MATCHES);
  const related = exposureRelated(matches);
  return {
    ...r,
    matches,
    ...(cut ? { shown: matches.length, truncated: true as const, full_answer_arguments: { detail: "full" as const } } : {}),
    ...(related.length ? { related } : {}),
    share,
  };
}

/** The Arena answers' shapes, as far as a receipt needs them (arena/traps.ts trapsData, arena/results.ts arenaResults). */
type TrapsLike = { tier: string; data_kind: string; as_of: string | null; model: { id: string } | null; event?: { slug: string }; tasks: { traps: { attempts: number }[] }[] };
type ResultsLike = { tier: string; data_kind: string; as_of: string | null; event: { slug: string } | null; tasks: { models: { runs: number }[] }[] };

/**
 * A forge_traps answer with its receipt. The subject is the answered query (the resolved tier, task and model), so a
 * receipt never holds free text: a model id is only there when the answer has data for it, and an answer for a model
 * with no data (possible only when no model has any) gets no receipt.
 */
export async function trapsAnswer<T extends TrapsLike>(env: Pick<Env, "REPORT_SIGNING_KEY" | "PUBLIC_ORIGIN">, d: T, q: { task?: string }) {
  if (d.model && d.data_kind === "none") return d;
  // Attempts on each job: its most-listed trap's count (every trap of a job is listed in every attempt of it).
  const attempts = d.tasks.reduce((n, x) => n + Math.max(0, ...x.traps.map((tr) => tr.attempts)), 0);
  // One event's trap data (the no-argument default, ADR 0123) names the event, so the receipt links its page.
  return { ...d, share: await arenaShare(env, "traps", { tier: d.tier, task: q.task, event: d.event?.slug, model: d.model?.id }, { data_kind: d.data_kind, as_of: d.as_of, attempts }) };
}

/**
 * An arena_results answer with its receipt. `compact` (the A2A default, ADR 0056) leaves out null fields and empty
 * lists at the top and in each model row (a null cost per pass, no trap ids fallen for), and keeps the receipt link and
 * live page in `share`; every figure is kept, and `tasks` always stays. `full` is the answer as /mcp/public gives it.
 */
export async function resultsAnswer<T extends ResultsLike>(env: Pick<Env, "REPORT_SIGNING_KEY" | "PUBLIC_ORIGIN">, r: T, q: { task?: string }, detail: Detail = "full") {
  const attempts = r.tasks.reduce((n, x) => n + x.models.reduce((m, row) => m + row.runs, 0), 0);
  const share = await arenaShare(env, "results", { tier: r.tier, task: q.task, event: r.event?.slug }, { data_kind: r.data_kind, as_of: r.as_of, attempts });
  if (detail === "full") return { ...r, share };
  const { tasks, ...rest } = r;
  return {
    ...dropEmpty(rest),
    tasks: tasks.map((x) => ({ ...x, models: x.models.map((m) => dropEmpty(m as Record<string, unknown>)) })),
    share: { receipt_url: share.receipt_url, ...(share.page_url ? { page_url: share.page_url } : {}) },
  };
}

/** A watch answer with its receipt (ADR 0056). */
export async function watchAnswer<T extends { flagged: number; caution: number }>(env: Pick<Env, "REPORT_SIGNING_KEY" | "PUBLIC_ORIGIN">, w: T, fingerprints: string[]) {
  return { ...w, share: await listShare(env, "watch", { items: fingerprints, matched: w.flagged + w.caution, flagged: w.flagged }) };
}
