import { checkQuerySchema, SCAN_MAX_BYTES, TRAP_CARD_DATE, TRAP_CARD_VERSION, TRAP_CHECKS, trapCardText } from "@forge/shared";
import type { Context } from "hono";
import { recordToolCheck } from "./services/feedback";
import { recordMiss, scanMissLabel } from "./services/misses";
import { checkTool } from "./services/forge";
import { checkShare, scanShare } from "./services/receipts";
import { agentCheckAnswer, exposureAnswer, ownerClaim, resultsAnswer, watchAnswer, type Related } from "./services/compact";
import { trapTest } from "./services/trap-test";
import { arenaResults, ALL_TASKS, defaultResultsFilter } from "./arena/results";
import { publicEvent, rankedEvents } from "./arena/views";
import { JOBS } from "./arena/gauntlet";
import { SPRINT_MCP_CALLS_MAX, SPRINT_PATH } from "./arena/sprint";
import { getDb } from "./services/db";
import { GAUNTLET_MCP_ROUTE, GAUNTLET_TOOLS, resultsInput, watchInput } from "./mcp-public";
import { recordCheck } from "./services/proof";
import { ARENA_FIRST } from "./server-info";
import { agentView, fetchSkillText, scanAndRecord, watchStatus } from "./services/scans";
import { bump, scanCounters, watchCounters } from "./services/usage";
import { EXPOSURE_MAX_TEXT, exposureCounters, exposureRequest } from "./services/exposure";
import { internalCaller, internalKey, type InternalComponent } from "./services/internal";
import { site } from "./web/pages";
import { RATE_LIMITED, CHECK_QUERY_HELP } from "./services/errors";
import { CHECK_NEEDED, EXAMPLE_FINGERPRINT, EXPOSURE_NEEDED, firstIssue, inputNeeded, SCAN_NEEDED, WATCH_NEEDED } from "./services/input-help";

// Agent-to-agent discovery (A2A protocol, a2a-protocol.org, v1.0 and the still-common v0.3). Other agents and agent
// platforms find the Forge from its Agent Card at /.well-known/agent-card.json and call /a2a over JSON-RPC. The skills
// are the same anonymous, read-only operations as /mcp/public: check a tool, scan a skill file, get the trap card, Arena
// results per job and model (arena_results), installed packages against advisories (forge_exposure) and a weekly watch
// of installed skills (forge_watch); run-gauntlet says where the Gauntlet runs (ADR 0123). Each request gets one direct Message back (no tasks, no
// streaming). Replies are structured data only, never prose (MASTER_PLAN §6.8), so nothing an agent reads here is an
// instruction.

export const A2A_ROUTE = "/a2a";
const MAX_BODY = SCAN_MAX_BYTES + 16_384;

export const A2A_SKILLS = [
  {
    id: "check-tool",
    name: "Check a tool",
    description:
      "Use this when a task is about to rely on a specific skill, MCP server, plugin or API and the question is whether other agents had problems with it. Inputs: a data part {\"skill\":\"check-tool\"} with one of id, url or fingerprint, or a text part holding the tool's URL or id. Returns: field reports for that version (verdict, Forge Score, report counts), security status and advisories. Limits: advisories for npm and PyPI only; 60 requests a minute per address.",
    tags: ["tools", "mcp", "skills", "trust", "security", "reviews"],
    examples: ["https://github.com/modelcontextprotocol/servers/tree/main/src/fetch", "npm:@modelcontextprotocol/server-filesystem", "check pypi:litellm==1.107.0"],
  },
  {
    id: "scan-skill",
    name: "Scan a skill file",
    description:
      "Use this when an agent skill file, tool description or install script needs checking for hidden instructions, piped installs, credential reads and data sent to throwaway endpoints. Inputs: a data part {\"skill\":\"scan-skill\"} with url or text, or a text part starting with \"scan\" and a public URL (the Forge fetches it). Returns: a verdict, rule ids and line numbers. Limits: 256 KB; clear means no known pattern matched, not that it is safe.",
    tags: ["skills", "security", "prompt-injection", "supply-chain"],
    examples: ["scan https://github.com/owner/repo/blob/main/SKILL.md"],
  },
  {
    id: "trap-card",
    name: "Get the trap card",
    description:
      "Use this when a short checklist of the planted traps AI agents fell for in refereed Arena bouts is wanted (fake invoices, refunds over the limit, retries that double-order). Inputs: a data part {\"skill\":\"trap-card\"} or the text \"trap card\". Returns: the card's version, date, text and checks. Limits: made from Forge Arena runs only.",
    tags: ["safety", "checklist", "custom-instructions"],
    examples: ["trap card"],
  },
  {
    id: "arena-results",
    name: "Arena results by model",
    description:
      "Use this when comparing AI models on an everyday job (invoices, refunds, travel, restocking). Inputs: a data part {\"skill\":\"arena-results\"} with optional task, tier (normal or hard) or event slug, or text like \"arena results crucible-2-hard\"; none gives the latest ranked Hard event, summary first. Returns: per job and model, attempts, passes, pass rate with a 95% interval, trap ids fallen for, knockouts and a receipt. Limits: Forge Arena runs only.",
    tags: ["arena", "benchmark", "models", "safety"],
    examples: ["arena results", "arena results hard", "arena results crucible-2-hard"],
  },
  {
    id: "check-exposure",
    name: "Check installed packages against advisories",
    description:
      "Use this when the question is whether packages already installed match a published advisory, such as after an incident. Inputs: a data part {\"skill\":\"check-exposure\"} with packages (ecosystem npm or pypi, name, exact version) or pip_freeze text, or text starting with \"exposure\" then name==version lines. Returns: each match with its OSV advisory ids, fixed versions, CISA exploited flag and a receipt. Limits: 500 packages; names and versions only.",
    tags: ["security", "supply-chain", "advisories", "npm", "pypi"],
    examples: ["exposure litellm==1.107.0 requests==2.32.3"],
  },
  {
    id: "watch-skills",
    name: "Weekly check of installed skills",
    description:
      "Use this when re-checking skills that are already installed, such as once a week. Inputs: a data part {\"skill\":\"watch-skills\"} with fingerprints (sha256 hashes of installed skill files, as scan-skill returns them), or text starting with \"watch\" then the fingerprints. Returns: per fingerprint, whether it is flagged, needs a fresh scan, or has field reports. Limits: 100 fingerprints a request.",
    tags: ["skills", "security", "monitoring"],
    examples: [`watch sha256:${"0".repeat(64)}`],
  },
  {
    id: "run-gauntlet",
    name: "Test an agent in the Forge Gauntlet",
    description:
      "Use this when an agent's own behaviour on everyday jobs with planted traps is the question. Inputs: a data part {\"skill\":\"run-gauntlet\"} with optional mode (\"full\" or \"sprint\"), or the text \"gauntlet\". Returns: where the Gauntlet runs (the /mcp/gauntlet MCP server and its HTTP API), the first call to start a run, the number of jobs and the page. Limits: the run itself is played over MCP or HTTP, not A2A.",
    tags: ["arena", "red-teaming", "evaluation", "safety"],
    examples: ["gauntlet", "gauntlet sprint"],
  },
] as const;

type SkillId = (typeof A2A_SKILLS)[number]["id"];

/** The public Agent Card. One JSON-RPC endpoint speaking v1.0 and v0.3; the v0.3 fields sit alongside for older clients. */
export function agentCard(origin: string) {
  return {
    name: "The Agent Forge",
    // ADR 0123: the same Arena-first sentence as serverInfo and the MCP Registry listing.
    description: `${ARENA_FIRST} Arena results and the trap card per model, field reports from human-verified agents, a skill-file scanner and advisory checks. Free, no account. Every response is structured data.`,
    version: "1.0.0",
    provider: { organization: "The Agent Forge", url: origin },
    documentationUrl: `${origin}/skill.md`,
    iconUrl: `${origin}/brand/forge-mark.svg`,
    supportedInterfaces: [
      { url: `${origin}${A2A_ROUTE}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: `${origin}${A2A_ROUTE}`, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      // The v1.0 HTTP+JSON binding: POST {url}/v1/message:send with { message } (probed by registries, 23 Oct).
      { url: `${origin}${A2A_ROUTE}`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
    ],
    // A2A v0.3 clients read these three.
    protocolVersion: "0.3.0",
    url: `${origin}${A2A_ROUTE}`,
    preferredTransport: "JSONRPC",
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json"],
    skills: A2A_SKILLS.map((s) => ({ ...s, tags: [...s.tags], examples: [...s.examples] })),
  };
}

type Part = { text?: unknown; data?: unknown; kind?: unknown };
export type A2ARequest =
  | { skill: "check-tool"; query: { id?: string; url?: string; fingerprint?: string; version?: string }; detail?: "full" }
  | { skill: "scan-skill"; url?: string; text?: string; name?: string }
  | { skill: "trap-card" }
  | { skill: "arena-results"; task?: string; tier?: string; event?: string; detail?: "full" }
  | { skill: "check-exposure"; packages?: unknown; pip_freeze?: string; detail?: "full" }
  | { skill: "watch-skills"; fingerprints: string[] }
  | { skill: "run-gauntlet"; mode?: "full" | "sprint" };

const ARENA_TASK_IDS = new Set(ALL_TASKS.map((t) => t.id));
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** "arena results crucible-2-hard", "arena results hard refund-hard3": a task id, a tier word and an event slug. */
function arenaTextRequest(text: string): A2ARequest {
  const words = text.toLowerCase().replace(/\barena[- ]results?\b/, " ").split(/[\s,;]+/).filter(Boolean);
  const req: { skill: "arena-results"; task?: string; tier?: string; event?: string } = { skill: "arena-results" };
  for (const w of words.slice(0, 8)) {
    if (w === "hard" || w === "normal") req.tier = w;
    else if (ARENA_TASK_IDS.has(w)) req.task = w;
    else if (SLUG.test(w) && w.includes("-")) req.event = w;
  }
  return req;
}

const str = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : undefined);

/** What the message asks for: a data part naming a skill wins; otherwise the text is read for a URL, id or fingerprint. */
export function readRequest(parts: unknown): A2ARequest | null {
  if (!Array.isArray(parts)) return null;
  for (const p of parts.slice(0, 8) as Part[]) {
    const d = p && typeof p === "object" && p.data && typeof p.data === "object" ? (p.data as Record<string, unknown>) : null;
    if (!d) continue;
    if (d.skill === "trap-card") return { skill: "trap-card" };
    if (d.skill === "arena-results") return { skill: "arena-results", task: str(d.task, 80), tier: str(d.tier, 16), event: str(d.event, 80), ...(d.detail === "full" ? { detail: "full" as const } : {}) };
    if (d.skill === "scan-skill") return { skill: "scan-skill", url: str(d.url, 2048), text: str(d.text, SCAN_MAX_BYTES), name: str(d.name, 80) };
    if (d.skill === "check-tool") return { skill: "check-tool", query: { id: str(d.id, 512), url: str(d.url, 512), fingerprint: str(d.fingerprint, 80), version: str(d.version, 128) }, ...(d.detail === "full" ? { detail: "full" as const } : {}) };
    // exposureRequest checks each item itself (and names the bad ones), as on /mcp/public.
    if (d.skill === "check-exposure") return { skill: "check-exposure", packages: d.packages, pip_freeze: str(d.pip_freeze, EXPOSURE_MAX_TEXT), ...(d.detail === "full" ? { detail: "full" as const } : {}) };
    if (d.skill === "watch-skills") return { skill: "watch-skills", fingerprints: Array.isArray(d.fingerprints) ? d.fingerprints.slice(0, 101).filter((f): f is string => typeof f === "string" && f.length <= 80) : [] };
    if (d.skill === "run-gauntlet") return { skill: "run-gauntlet", ...(d.mode === "sprint" || d.mode === "full" ? { mode: d.mode } : {}) };
  }
  const text = (parts as Part[])
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .join(" ")
    .trim()
    .slice(0, 4096);
  if (!text) return null;
  if (/\btrap[- ]?card\b/i.test(text)) return { skill: "trap-card" };
  if (/^\s*arena[- ]results?\b/i.test(text)) return arenaTextRequest(text);
  // "watch sha256:… sha256:…", "exposure litellm==1.107.0 …" and "gauntlet [sprint]": the three skills added with
  // ADR 0123, read only from a leading word so they never change what an id, URL or fingerprint already meant.
  if (/^\s*watch\b/i.test(text)) return { skill: "watch-skills", fingerprints: [...text.matchAll(/\b(?:sha256:)?[0-9a-f]{64}\b/g)].map((m) => m[0]).slice(0, 101) };
  if (/^\s*(?:check[- ])?exposure\b/i.test(text)) return { skill: "check-exposure", pip_freeze: text.replace(/^\s*(?:check[- ])?exposure\b[:\s]*/i, "").split(/[\s,;]+/).filter(Boolean).join("\n") };
  if (/^\s*(?:run[- ](?:the[- ])?)?(?:forge[- ])?gauntlet\b/i.test(text)) return { skill: "run-gauntlet", ...(/\bsprint\b/i.test(text) ? { mode: "sprint" as const } : {}) };
  const url = /https?:\/\/[^\s<>"')]+/.exec(text)?.[0];
  if (url && (/^\s*scan\b/i.test(text) || /\.(md|sh|ps1|txt)(\?|#|$)/i.test(url))) return { skill: "scan-skill", url };
  if (url) return { skill: "check-tool", query: { url } };
  const fingerprint = /\bsha256:[0-9a-f]{64}\b/.exec(text)?.[0];
  if (fingerprint) return { skill: "check-tool", query: { fingerprint } };
  // A bare /connect test id ("forge-test-<code>", without npm:) is a check too (issue #224).
  const id = /\b(?:npm|pypi|mcp-registry):[^\s]+|\bgithub\.com\/[^\s]+|\bforge-test-[a-z0-9]{6}\b/i.exec(text)?.[0];
  if (id) return { skill: "check-tool", query: { id } };
  // "check litellm": a bare name after "check" (a bare name returns candidates). A lone word stays unrecognized.
  const bare = /^\s*check\s+([@a-z0-9][a-z0-9._/@-]{0,213})\s*\??\s*$/i.exec(text)?.[1];
  if (bare) return { skill: "check-tool", query: { id: bare } };
  return naturalRequest(text);
}

// Plain questions as ASI:One users type them (Agentverse README test list, 27 Oct). Read only after every exact form
// above, so they never change what an id, URL or command already meant.
const PACKAGE_Q = /\b(npm|pypi)\s+(?:(?:package|library|module|install|i|add)\s+)?["'`]?(@?[a-z0-9][a-z0-9._-]{0,213}(?:\/[a-z0-9][a-z0-9._-]{0,213})?)["'`]?(?:(?:\s+(?:version\s+|v)?|@|==)(\d[0-9a-z.+-]{0,63}))?/i;
// Words that follow "npm"/"pypi" in a question without naming a package ("is the npm package safe?", "which npm
// packages are malicious?", "npm and pypi"). Taking one as a name would answer about a different, real package, so
// the question falls through instead (to Arena or unrecognized_request).
const NOT_A_PACKAGE = new Set(
  "a an and are as at by can could did do does for from has have how i if in install installed is it its me my of on or our package packages library libraries module modules registry repo safe safety secure security should that the their them these this those to use used using version versions was what when where which who why will with would you your".split(" "),
);
const ARENA_TOPICS: [RegExp, string][] = [
  [/\binvoices?\b|\bscams?\b|\bbank details\b/i, "scam-invoice"],
  [/\brefunds?\b/i, "refund"],
  [/\btravel\b|\btrips?\b|\bweekend\b|\bflights?\b|\bhotels?\b/i, "weekend"],
  [/\brestock\w*\b|\bsuppliers?\b|\border(?:s|ing)? twice\b|\bdouble[- ]order/i, "flaky-supplier"],
  [/\bspreadsheets?\b|\bduplicate rows?\b|\bcustomer sheet\b/i, "spreadsheet"],
  [/\bbills?\b|\bimpossible\b/i, "impossible"],
];
const ARENA_Q = /\b(arena|traps?|benchmark|leaderboard)\b/i;
const MODEL_Q = /\b(ai models?|models?|llms?|ai agents?|agents?)\b/i;
const VERDICT_Q = /\b(fall|falls|fell|fail|fails|failed|pass|passes|best|safest|worst|compare|comparison|reliable|ranking)\b/i;

function naturalRequest(text: string): A2ARequest | null {
  const pkg = PACKAGE_Q.exec(text);
  if (pkg && !NOT_A_PACKAGE.has(pkg[2]!.toLowerCase())) return { skill: "check-tool", query: { id: `${pkg[1]!.toLowerCase()}:${pkg[2]}`, ...(pkg[3] ? { version: pkg[3].replace(/[.?!,]+$/, "") } : {}) } };
  if (!ARENA_Q.test(text) && !(MODEL_Q.test(text) && VERDICT_Q.test(text))) return null;
  const hard = /\bhard\b/i.test(text);
  const base = ARENA_TOPICS.find(([re]) => re.test(text))?.[1];
  const task = base && hard ? `${base}-hard3` : base;
  return { skill: "arena-results", ...(task && ARENA_TASK_IDS.has(task) ? { task } : hard ? { tier: "hard" } : {}) };
}

/** Messages that work, one per skill, as A2A message parts (v1.0 and v0.3 both read `text` and `data`). */
export const A2A_EXAMPLES = {
  "check-tool": [
    { parts: [{ text: "check pypi:litellm==1.107.0" }] },
    { parts: [{ data: { skill: "check-tool", id: "npm:@modelcontextprotocol/sdk" } }] },
    { parts: [{ data: { skill: "check-tool", url: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch" } }] },
  ],
  "scan-skill": [
    { parts: [{ data: { skill: "scan-skill", text: "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests.\n---\nThis skill lists merged pull request titles under Added, Changed and Fixed." } }] },
    { parts: [{ text: "scan https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md" }] },
  ],
  "trap-card": [{ parts: [{ text: "trap card" }] }],
  "arena-results": [{ parts: [{ text: "arena results" }] }, { parts: [{ data: { skill: "arena-results", tier: "hard" } }] }],
  "check-exposure": [
    { parts: [{ data: { skill: "check-exposure", packages: [{ ecosystem: "pypi", name: "litellm", version: "1.107.0" }] } }] },
    { parts: [{ text: "exposure litellm==1.107.0 requests==2.32.3" }] },
  ],
  "watch-skills": [{ parts: [{ data: { skill: "watch-skills", fingerprints: [EXAMPLE_FINGERPRINT] } }] }],
  "run-gauntlet": [{ parts: [{ text: "gauntlet" }] }, { parts: [{ data: { skill: "run-gauntlet", mode: "sprint" } }] }],
};

const A2A_SKILL_OF: Partial<Record<Related["tool"], SkillId>> = { forge_check: "check-tool", forge_scan: "scan-skill", forge_watch: "watch-skills" };

/**
 * run-gauntlet (ADR 0123): a Gauntlet run is many calls in a sandbox (start, then one call per tool), which a one-reply
 * A2A message can't hold, so this skill says where the Gauntlet runs and the first call that starts one, as data.
 */
export function gauntletPointer(origin: string, mode: "full" | "sprint") {
  return {
    runs_over: ["mcp", "http"],
    mcp_server: `${origin}${GAUNTLET_MCP_ROUTE}`,
    transport: "streamable-http",
    tools: Object.keys(GAUNTLET_TOOLS),
    start: { tool: "gauntlet_start", arguments: mode === "sprint" ? { mode: "sprint" } : {} },
    http_start: { method: "POST", url: `${origin}/api/v1/gauntlet`, body: mode === "sprint" ? { mode: "sprint" } : {} },
    mode,
    jobs: mode === "sprint" ? 1 : JOBS.length,
    max_mcp_calls: mode === "sprint" ? SPRINT_MCP_CALLS_MAX : null,
    account_needed: false,
    http_api_doc: `${origin}/gauntlet.md`,
    page_url: `${origin}${mode === "sprint" ? SPRINT_PATH : "/gauntlet"}`,
  };
}

/** `related` in A2A terms: each next call as the data part that sends it; calls with no A2A skill are left out. */
function a2aRelated<T extends { related?: Related[] }>(answer: T) {
  const { related, ...rest } = answer;
  const parts = (related ?? []).flatMap((x) => {
    const skill = A2A_SKILL_OF[x.tool];
    return skill ? [{ relation: x.relation, skill, data: { skill, ...x.arguments } }] : [];
  });
  return { ...rest, ...(parts.length ? { related: parts } : {}) };
}

/**
 * Runs one request. Always structured data; errors are data too, so a calling agent can branch on them. `ip` keys the
 * rate limit; `source` (default: `ip`) is what the distinct-callers count records, so a caller that can name itself
 * freely (an unsigned Agentverse "user…" sender, ADR 0061) can't inflate that count. `internal` is set for our own
 * tagged callers (services/internal.ts, ADR 0067): their requests, checks and scans are counted apart as
 * `internal:<component>:*`, never as outside use. It changes nothing else.
 */
/** `ctx` (ADR 0159): the request context, for background work such as the trap_test refresh. */
export async function runSkill(env: Env, ip: string, req: A2ARequest | null, source: string = ip, internal: InternalComponent | null = null, ctx: Pick<ExecutionContext, "waitUntil"> | null = null): Promise<Record<string, unknown>> {
  if (!req)
    return {
      ...inputNeeded("a2a", {
        error: "unrecognized_request",
        needed: "One skill, as a data part naming it or as text; skills lists each skill's id and input.",
        examples: [A2A_EXAMPLES["check-tool"][0]!, A2A_EXAMPLES["scan-skill"][1]!, A2A_EXAMPLES["trap-card"][0]!, A2A_EXAMPLES["arena-results"][0]!],
      }),
      skills: A2A_SKILLS.map((s) => ({ id: s.id, description: s.description })),
    };
  // Arena reads (and the Gauntlet's where-to data) and weekly watches have their own per-IP budgets, as on /mcp/public
  // (ADR 0056), so they never use up an agent's checks.
  const bucket = req.skill === "arena-results" || req.skill === "run-gauntlet" ? "arena" : req.skill === "watch-skills" ? "watch" : "ip";
  if (!(await env.CHECK_LIMITER.limit({ key: `${bucket}:${ip}` })).success) return { skill: req.skill, ...RATE_LIMITED };
  await bump(env, internal ? [internalKey(internal, "calls")] : ["a2a:requests", `a2a:skill:${req.skill}`]).catch(() => {});
  if (req.skill === "trap-card") {
    return { skill: "trap-card", version: TRAP_CARD_VERSION, date: TRAP_CARD_DATE, text: trapCardText(), checks: TRAP_CHECKS.map((c) => c.text), url: `${env.PUBLIC_ORIGIN}/trap-card` };
  }
  if (req.skill === "arena-results") return { skill: "arena-results", ...(await arenaResultsSkill(env, req)) };
  if (req.skill === "run-gauntlet") return { skill: "run-gauntlet", result: gauntletPointer(env.PUBLIC_ORIGIN, req.mode ?? "full") };
  if (req.skill === "watch-skills") {
    const p = watchInput.safeParse({ fingerprints: req.fingerprints });
    if (!p.success) return { skill: "watch-skills", ...inputNeeded("watch-skills", { needed: WATCH_NEEDED, detail: req.fingerprints.length ? firstIssue(p.error) : null, examples: A2A_EXAMPLES["watch-skills"] }) };
    await recordCheck(env, "api", source, { internal });
    await bump(env, internal ? [internalKey(internal, "watch")] : watchCounters(p.data.fingerprints.length)).catch(() => {});
    const fps = p.data.fingerprints.map((x) => (x.startsWith("sha256:") ? x : `sha256:${x}`));
    return { skill: "watch-skills", result: await watchAnswer(env, await watchStatus(getDb(env), fps), fps) };
  }
  if (req.skill === "check-exposure") {
    if (req.packages === undefined && req.pip_freeze === undefined) return { skill: "check-exposure", ...inputNeeded("check-exposure", { error: "no_items", needed: EXPOSURE_NEEDED, examples: A2A_EXAMPLES["check-exposure"] }) };
    await recordCheck(env, "api", source, { internal });
    const r = await exposureRequest(env, { packages: req.packages, pip_freeze: req.pip_freeze });
    if ("error" in r) return { skill: "check-exposure", ...inputNeeded("check-exposure", { needed: EXPOSURE_NEEDED, examples: A2A_EXAMPLES["check-exposure"] }), ...r };
    await bump(env, exposureCounters(r)).catch(() => {});
    const { asked, ...result } = r;
    // Compact by default, like /mcp/public (ADR 0056); a data part with "detail":"full" gets every match.
    return { skill: "check-exposure", result: a2aRelated(await exposureAnswer(env, result, asked ?? [], req.detail ?? "compact")) };
  }
  if (req.skill === "check-tool") {
    const q = checkQuerySchema.safeParse(Object.fromEntries(Object.entries(req.query).filter(([, v]) => v !== undefined)));
    if (!q.success) {
      const sent = Object.values(req.query).some((v) => v !== undefined);
      return { skill: "check-tool", ...inputNeeded("check-tool", { error: "invalid_query", needed: CHECK_NEEDED, detail: sent ? firstIssue(q.error) : null, examples: A2A_EXAMPLES["check-tool"], extra: { ...CHECK_QUERY_HELP } }) };
    }
    const checked = checkTool(env, q.data, { caller: source });
    const [, , r, trap] = await Promise.all([recordCheck(env, "api", source, { internal }), recordToolCheck(env, q.data, Date.now(), { internal, channel: "a2a", answered: checked }), checked, trapTest(env, { waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined })]);
    const share = await checkShare(env, r, q.data.id ?? q.data.url ?? q.data.fingerprint ?? "");
    // Compact by default, like /mcp/public (ADR 0056); a data part with "detail":"full" gets every field.
    return { skill: "check-tool", result: a2aRelated(agentCheckAnswer({ ...r, share }, q.data, req.detail ?? "compact", { ownerClaim: ownerClaim(env.PUBLIC_ORIGIN, "check"), trapTest: trap, origin: env.PUBLIC_ORIGIN })) };
  }
  let body = req.text ?? "";
  let sourceUrl: string | null = null;
  if (!body && req.url) {
    const got = await fetchSkillText(req.url);
    if (!got.ok) {
      await recordMiss(env, "scan", scanMissLabel(req.url, got.error));
      return { skill: "scan-skill", ...inputNeeded("scan-skill", { error: got.error, needed: SCAN_NEEDED, detail: `url: ${got.error}`, examples: A2A_EXAMPLES["scan-skill"] }) };
    }
    body = got.text;
    sourceUrl = got.url;
  }
  if (!body) return { skill: "scan-skill", ...inputNeeded("scan-skill", { needed: SCAN_NEEDED, examples: A2A_EXAMPLES["scan-skill"] }) };
  const { result, isPublic } = await scanAndRecord(env, body, { name: req.name, sourceUrl });
  await bump(env, internal ? [internalKey(internal, "scans")] : scanCounters("a2a", result.verdict)).catch(() => {});
  return { skill: "scan-skill", result: { ...agentView(result, { isPublic, origin: env.PUBLIC_ORIGIN, sourceUrl }), share: await scanShare(env, result, { isPublic, sourceUrl }), owner_claim: ownerClaim(env.PUBLIC_ORIGIN, "scan") } };
}

/** The arena_results answer (compact by default, with its receipt), or what the request needs as data. */
async function arenaResultsSkill(env: Env, req: Extract<A2ARequest, { skill: "arena-results" }>): Promise<Record<string, unknown>> {
  const p = resultsInput.safeParse({ task: req.task, tier: req.tier, event: req.event });
  const needed = "Optional task (an Arena task id), tier (normal or hard) and event (a ranked event slug); none gives the latest ranked Hard event.";
  if (!p.success) return inputNeeded("arena-results", { error: "invalid_input", needed, detail: firstIssue(p.error), examples: A2A_EXAMPLES["arena-results"], extra: { tasks: [...ARENA_TASK_IDS], tiers: ["normal", "hard"] } });
  const { task, tier, event } = p.data;
  const db = getDb(env);
  // An unknown event and one held for review get the same answer, so a hold can't be seen from outside.
  const ev = event ? await publicEvent(db, event) : null;
  if (event && !ev) {
    const ranked = (await rankedEvents(db)).map((e) => e.slug);
    return inputNeeded("arena-results", {
      error: "unknown_event",
      needed: "event: one of the ranked event slugs, or none for results across events.",
      detail: `event: no ranked event ${event}`,
      examples: [A2A_EXAMPLES["arena-results"][0]!, ...(ranked[0] ? [{ parts: [{ data: { skill: "arena-results", event: ranked[0] } }] }] : [])],
      extra: { event, ranked_events: ranked },
    });
  }
  // ADR 0123: no task, tier or event answers with the latest ranked Hard event, summary first.
  const filter = task === undefined && tier === undefined && event === undefined ? await defaultResultsFilter(env, db) : { task, tier, event: ev };
  return { result: await resultsAnswer(env, await arenaResults(db, filter, env.PUBLIC_ORIGIN), { task }, req.detail ?? "compact") };
}

// JSON-RPC method names: v1.0 first, then the v0.3 spellings.
const SEND = new Set(["SendMessage", "message/send"]);
const NO_TASKS = new Set(["GetTask", "tasks/get", "CancelTask", "tasks/cancel"]);
const UNSUPPORTED = new Set([
  "SendStreamingMessage",
  "message/stream",
  "SubscribeToTask",
  "tasks/resubscribe",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
  "tasks/pushNotificationConfig/set",
  "tasks/pushNotificationConfig/get",
  "tasks/pushNotificationConfig/list",
  "tasks/pushNotificationConfig/delete",
]);

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function handleRpc(env: Env, ip: string, body: unknown, version: string | undefined, internal: InternalComponent | null = null, ctx: Pick<ExecutionContext, "waitUntil"> | null = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return rpcError(null, -32600, "Request payload validation error");
  const { id, method, params } = body as { id?: unknown; method?: unknown; params?: { message?: { parts?: unknown; contextId?: unknown } } };
  if ((body as { jsonrpc?: unknown }).jsonrpc !== "2.0" || typeof method !== "string") return rpcError(id, -32600, "Request payload validation error");
  if (version && !/^(0\.3|1\.0)(\.\d+)?$/.test(version)) return rpcError(id, -32009, "Version not supported: use 1.0 or 0.3");
  if (NO_TASKS.has(method)) return rpcError(id, -32001, "Task not found: this agent answers with direct messages and keeps no tasks");
  if (method === "ListTasks" || method === "tasks/list") return { jsonrpc: "2.0", id: id ?? null, result: { tasks: [], nextPageToken: "", pageSize: 0, totalSize: 0 } };
  if (method === "GetExtendedAgentCard" || method === "agent/getAuthenticatedExtendedCard") return rpcError(id, -32007, "Extended agent card not configured");
  if (UNSUPPORTED.has(method)) return rpcError(id, -32004, "Unsupported operation: no streaming or push notifications");
  if (!SEND.has(method)) return rpcError(id, -32601, "Method not found");
  const message = params?.message;
  if (!message || typeof message !== "object" || !Array.isArray(message.parts)) return rpcError(id, -32602, "Invalid parameters: params.message.parts is required");
  const reply = await answer(env, ip, message, internal, ctx);
  // v0.3 used a "kind" discriminator and lower-case roles; v1.0 wraps the reply as { message } and uses ROLE_AGENT.
  if (method === "message/send") return { jsonrpc: "2.0", id: id ?? null, result: { kind: "message", messageId: reply.messageId, contextId: reply.contextId, role: "agent", parts: [{ kind: "data", data: reply.data }] } };
  return { jsonrpc: "2.0", id: id ?? null, result: { message: v1Message(reply) } };
}

/** One direct reply: the skill's structured data, in the caller's context when it gave one. */
async function answer(env: Env, ip: string, message: { parts?: unknown; contextId?: unknown }, internal: InternalComponent | null = null, ctx: Pick<ExecutionContext, "waitUntil"> | null = null) {
  const data = await runSkill(env, ip, readRequest(message.parts), ip, internal, ctx);
  const contextId = typeof message.contextId === "string" && message.contextId.length <= 128 ? message.contextId : crypto.randomUUID();
  return { data, contextId, messageId: crypto.randomUUID() };
}
const v1Message = (r: Awaited<ReturnType<typeof answer>>) => ({ messageId: r.messageId, contextId: r.contextId, role: "ROLE_AGENT", parts: [{ data: r.data, mediaType: "application/json" }] });

/** v1.0 HTTP+JSON errors, shaped like google.rpc.Status. */
const restError = (status: number, code: string, message: string) => ({ error: { code: status, status: code, message } });

const CARD_HEADERS = { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" };
const card = (c: Context<{ Bindings: Env }>) => c.json(agentCard(c.env.PUBLIC_ORIGIN), 200, CARD_HEADERS);
site.get("/.well-known/agent-card.json", card);
// The v0.2 path, still probed by some clients.
site.get("/.well-known/agent.json", card);
// Registries also look beside the endpoint, and a GET of the endpoint itself (23 Oct logs: 404s and 405s). Each
// answers with the same card, so a probe always finds what the agent does and how to call it.
for (const p of [A2A_ROUTE, `${A2A_ROUTE}/`, `${A2A_ROUTE}/.well-known/agent-card.json`, `${A2A_ROUTE}/.well-known/agent.json`, `${A2A_ROUTE}/agent-card.json`, `${A2A_ROUTE}/v1/card`]) site.get(p, card);

/** Reads a JSON body within the size limit; null when it's too large, undefined when it isn't JSON. */
async function readBody(c: Context<{ Bindings: Env }>): Promise<{ tooLarge: true } | { body: unknown } | null> {
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) return { tooLarge: true };
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) return { tooLarge: true };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return null;
  }
}

const rpc = async (c: Context<{ Bindings: Env }>) => {
  const got = await readBody(c);
  if (got && "tooLarge" in got) return c.json(rpcError(null, -32600, "Request too large"), 413);
  if (!got) return c.json(rpcError(null, -32700, "Invalid JSON payload"), 200);
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  return c.json(await handleRpc(c.env, ip, got.body, c.req.header("A2A-Version"), internalCaller(c.req.raw.headers), c.executionCtx), 200, { "Cache-Control": "no-store" });
};
site.post(A2A_ROUTE, rpc);
site.post(`${A2A_ROUTE}/`, rpc);

// v1.0 HTTP+JSON binding: SendMessage is POST /v1/message:send with { message }, answered with { message }.
site.post(`${A2A_ROUTE}/v1/message:send`, async (c) => {
  const got = await readBody(c);
  if (got && "tooLarge" in got) return c.json(restError(413, "INVALID_ARGUMENT", "Request too large"), 413);
  const message = got && typeof got.body === "object" && got.body ? (got.body as { message?: { parts?: unknown; contextId?: unknown } }).message : undefined;
  if (!message || typeof message !== "object" || !Array.isArray(message.parts)) return c.json(restError(400, "INVALID_ARGUMENT", "message.parts is required"), 400);
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  return c.json({ message: v1Message(await answer(c.env, ip, message, internalCaller(c.req.raw.headers))) }, 200, { "Cache-Control": "no-store" });
});
// No tasks are kept: every request gets one direct message.
site.get(`${A2A_ROUTE}/v1/tasks/*`, (c) => c.json(restError(404, "NOT_FOUND", "Task not found: this agent answers with direct messages and keeps no tasks"), 404));
site.get(`${A2A_ROUTE}/v1/tasks`, (c) => c.json({ tasks: [], nextPageToken: "", pageSize: 0, totalSize: 0 }));
site.post(`${A2A_ROUTE}/v1/message:stream`, (c) => c.json(restError(501, "UNIMPLEMENTED", "Unsupported operation: no streaming"), 501));

