// ADR 0124: bots out of the KPIs. One test for "is this request a bot?", used by every counter a crawler or scraper
// could inflate: page visits and arrivals, badge and receipt-badge serves, report-page views, web checks (check
// sources) and the REST check's check-source and tool-check rows. Pages still render normally for bots; only the
// counting changes. Seen 1–3 Nov 2026: a residential-proxy scraper rotating "Firefox/153–157" and "Chrome/153" user
// agents across home ISPs, plus PerplexityBot, Ahrefs, ElevenLabs and ClaudeBot, inflated agent-days, arrivals,
// receipt badges, tool checks and report-page views.
//
// Two surfaces:
// - "page": web pages, badges and images, which only people's browsers should count for. Every rule below applies,
//   plus the script and crawler user agents of BOT_UA (curl, python, an empty user agent...).
// - "api": agent calls (the REST check). Scripts and agent clients are the point here, so curl and python still count.
//   Named crawlers, Cloudflare-verified crawlers and fake browsers are left out. On the REST check only (likely-bot/v2,
//   9 Dec 2026, isLikelyBotV2), an empty or blank user agent is left out too: every client of ours sends one (CLI,
//   plugin, Action, seeders); the 2-3 Dec 2026 sweep (11,257 of ~17,000 REST checks with no user agent) did not.
// MCP and A2A calls are never tested: they are not browsers.

/**
 * Crawlers and scripts that never count as a person on a page. Crawlers that don't say "bot" are listed by name (seen
 * in our Cloudflare logs, 18–22 Oct 2026: GoogleOther, meta-externalagent, Ziwei-Seat; 1–3 Nov: Ahrefs, ElevenLabs).
 * AI fetches made while a person waits (ChatGPT-User, Claude-User, Perplexity-User) are counted apart as ai:live.
 */
export const BOT_UA =
  /bot|crawl|spider|slurp|preview|facebookexternalhit|externalagent|externalfetcher|googleother|google-extended|google-inspectiontool|embedly|curl|wget|python|go-http|headless|lighthouse|monitor|scrap|fetcher|httpclient|axios|node-fetch|okhttp|java\/|libwww|-seat\/|ahrefs|semrush|elevenlabs|chatgpt-user|claude-user|perplexity-user|^$/i;

/**
 * Named crawlers, for agent calls too: indexers and SEO tools, never an agent doing a check. Narrower than BOT_UA, so
 * curl, python and the agent clients still count.
 */
export const CRAWLER_UA = /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit|externalagent|googleother|google-extended|google-inspectiontool|ahrefs|semrush|elevenlabs|-seat\//i;

const DAY = 86_400_000;
/**
 * Stable majors on a known day, for the "impossible version" rule. Both browsers ship a new major every 4 weeks, so the
 * ceiling moves by itself; bump an anchor only if a schedule slips. Chrome 154: 3 Nov 2026. Firefox 157: 20 Oct 2026.
 */
export const BROWSER_ANCHORS = {
  chrome: { major: 154, at: Date.UTC(2026, 10, 3) },
  firefox: { major: 157, at: Date.UTC(2026, 9, 20) },
} as const;
/** How far beyond stable a real browser can be: beta, dev, Canary and Nightly run up to about 3 majors ahead. */
export const BROWSER_HEADROOM = 3;

/** The highest Chrome or Firefox major a real browser can report on a day. */
export function maxBrowserMajor(browser: keyof typeof BROWSER_ANCHORS, now = Date.now()) {
  const a = BROWSER_ANCHORS[browser];
  return a.major + Math.max(0, Math.floor((now - a.at) / (28 * DAY))) + BROWSER_HEADROOM;
}

/** A user agent naming a Chrome or Firefox major that hasn't shipped yet (even as a nightly): made up. */
export function impossibleBrowser(ua: string, now = Date.now()) {
  const chrome = /\bChrome\/(\d{1,4})\./.exec(ua);
  if (chrome && Number(chrome[1]) > maxBrowserMajor("chrome", now)) return true;
  const firefox = /\bFirefox\/(\d{1,4})\b/.exec(ua);
  return !!firefox && Number(firefox[1]) > maxBrowserMajor("firefox", now);
}

/** Every browser in use sends `Mozilla/…` first. */
export const claimsBrowser = (ua: string) => /^Mozilla\/\d/.test(ua);

/**
 * True when a request names a browser but lacks the Sec-Fetch-* headers every current browser sends (Chrome 76+,
 * Firefox 90+, Safari 16.4+, over HTTPS). Scripts copying a browser's user agent rarely copy these.
 */
export function fakeBrowser(headers: Pick<Headers, "get">) {
  if (!claimsBrowser(headers.get("user-agent") ?? "")) return false;
  return !headers.get("sec-fetch-mode") && !headers.get("sec-fetch-dest") && !headers.get("sec-fetch-site");
}

/** Cloudflare's own view, when the request carries it: a verified bot's category and, on Bot Management plans, a score. */
function cloudflareSays(cf: unknown, surface: "page" | "api") {
  if (!cf || typeof cf !== "object") return false;
  const c = cf as { verifiedBotCategory?: unknown; botManagement?: { verifiedBot?: unknown; score?: unknown } };
  const category = typeof c.verifiedBotCategory === "string" ? c.verifiedBotCategory : "";
  const verified = !!category || c.botManagement?.verifiedBot === true;
  // An AI assistant fetching for a person who is waiting (ChatGPT-User, Claude-User) is an agent at work on the API,
  // but never a visit.
  if (verified && (surface === "page" || category !== "AI Assistant")) return true;
  // Bot Management scores 1–29 as automated. Pages only: every agent call is automated by design.
  const score = c.botManagement?.score;
  return surface === "page" && typeof score === "number" && score >= 1 && score < 30;
}

export type BotSurface = "page" | "api";

type BotRequest = { headers: Pick<Headers, "get">; cf?: unknown };

/**
 * The rule as it stood under likely-bot/v1 (4 Nov to the v2 release). Kept only so the 28-day dual count
 * (BOT_RULE.change_rule) can tell which REST checks v2 newly leaves out; counters call isLikelyBot.
 */
export function isLikelyBotV1(req: BotRequest, surface: BotSurface = "page", now = Date.now()) {
  const ua = req.headers.get("user-agent") ?? "";
  if ((surface === "page" ? BOT_UA : CRAWLER_UA).test(ua)) return true;
  if (cloudflareSays(req.cf, surface)) return true;
  return impossibleBrowser(ua, now) || fakeBrowser(req.headers);
}

/** likely-bot/v2: an agent call with no user agent, or one of only spaces, names no client at all. */
export const emptyUserAgent = (headers: Pick<Headers, "get">) => !(headers.get("user-agent") ?? "").trim();

/**
 * True when a request is most likely a bot, for the counters only (ADR 0124). `page` (the default) for web pages,
 * badges and images; `api` for agent calls, where scripts and agent clients still count. Every caller except the REST
 * check uses this (likely-bot/v1 as written 7 Nov); the REST check uses isLikelyBotV2.
 */
export const isLikelyBot = isLikelyBotV1;

/**
 * likely-bot/v2 (ADR 0124 am. 1): the REST check (/api/v1/check) only. As v1's "api" rule, plus an empty or blank user
 * agent. Scoped to the check because that is where the 2-3 Dec 2026 sweep inflated the KPIs; trap card downloads,
 * receipt JSON, history and drift API counts and the scan and Gauntlet-start tags stay on v1.
 */
export function isLikelyBotV2(req: BotRequest, now = Date.now()) {
  return emptyUserAgent(req.headers) || isLikelyBotV1(req, "api", now);
}

/**
 * A REST check that likely-bot/v2 leaves out but v1 counted (an empty user agent, nothing else bot-like). It still
 * writes a marker check source (kind V1_ONLY_KIND), so the KPIs can be shown under both rules.
 */
export const botOnlyUnderV2 = (req: BotRequest, now = Date.now()) => isLikelyBotV2(req, now) && !isLikelyBotV1(req, "api", now);

// --- The rule as written for the data room and /admin/kpis (diligence review, 7 Nov 2026) ---------------------------

/**
 * Counters of what the filter left out, per UTC day (usage_daily), from the release after 7 Nov 2026. Before that the
 * excluded requests were not counted (except `visit:crawler`, every bot page view since 23 Oct), so earlier days are
 * "not measured", never 0.
 */
export const BOT_EXCLUDED = {
  /** A REST check (/api/v1/check) by a likely bot ("api" surface): no check source, no tool check. */
  api_check: "bot:excluded:api_check",
  /**
   * likely-bot/v2: the part of api_check that only v2 leaves out (an empty user agent); also counted in api_check. Its
   * first row is the day v2 went live in that environment.
   */
  api_check_v2_empty_ua: "bot:excluded:api_check:v2_empty_ua",
  /** A page view by a likely bot ("page" surface) that came from outside with a ?from=/ref=/utm_source= tag. */
  tagged_arrival: "bot:excluded:tagged_arrival",
} as const;

/**
 * The check_sources kind of a REST check that only likely-bot/v2 leaves out (an empty user agent). Not an agent kind:
 * every KPI query names the kinds it counts, so these rows count only in the "v1 (old rule)" column (ADR 0124 am. 1).
 */
export const V1_ONLY_KIND = "api_empty_ua" as const;

/** How long a rule change is shown under both the old and the new rule (BOT_RULE.change_rule). */
export const DUAL_COUNT_DAYS = 28;

/** One dated, versioned definition of "likely bot", as isLikelyBot applies it now. Change both together. */
export const BOT_RULE = {
  version: "likely-bot/v2",
  /** Each environment's exact first day is the first row of BOT_EXCLUDED.api_check_v2_empty_ua (shown on /admin/kpis). */
  in_force_since: "the first release after 2026-12-09",
  written: "2026-12-09",
  source: "apps/forge/src/services/bots.ts (isLikelyBot), ADR 0124 and its amendment 1",
  page: [
    "The user agent matches BOT_UA: crawler and script names (bot, crawl, spider, slurp, preview, curl, wget, python, go-http, headless, lighthouse, monitor, axios, node-fetch, okhttp, java/, libwww and similar), named crawlers that don't say bot (GoogleOther, Google-Extended, meta-externalagent, Ahrefs, Semrush, ElevenLabs, *-Seat/), AI fetches made while a person waits (ChatGPT-User, Claude-User, Perplexity-User), or an empty user agent.",
    "Cloudflare marks the request as a verified bot (any verified-bot category), or Bot Management scores it 1 to 29.",
    `The user agent names a Chrome or Firefox major that hasn't shipped even as a nightly (stable major on the anchor day, plus one every 28 days, plus ${BROWSER_HEADROOM}; anchors Chrome ${BROWSER_ANCHORS.chrome.major} on 3 Nov 2026, Firefox ${BROWSER_ANCHORS.firefox.major} on 20 Oct 2026).`,
    "The user agent starts with Mozilla/ but the request has none of the Sec-Fetch-Mode, Sec-Fetch-Dest and Sec-Fetch-Site headers every current browser sends.",
  ],
  api: [
    "Agent calls (the REST check): scripts and agent clients still count, so only CRAWLER_UA (named crawlers and SEO tools), Cloudflare-verified bots other than the AI Assistant category, and the two fake-browser rules above apply. No Bot Management score is used.",
    "New in v2, on the REST check (/api/v1/check) only: an empty user agent, or one of only spaces, is a likely bot. Every other agent-call counter (trap card downloads, receipt JSON, history and drift API, scan and Gauntlet-start tags) keeps the rule above. Every client of ours sends a user agent (CLI, plugin, Action, seeders); 11,257 of the ~17,000 REST checks in the 2-3 Dec 2026 sweep sent none.",
    "MCP and A2A calls are never tested.",
  ],
  change_rule:
    "When this rule changes, its version goes up and, for 28 days from the change, each filtered KPI is shown under both the old and the new rule (both counts, each labelled with its rule version), so a jump can be read as a definition change rather than a change in use. The old rule's definition stays listed here with its dates.",
  previous: [
    {
      version: "likely-bot/v1",
      in_force: "2026-11-04 to the v2 release (written 2026-11-07)",
      definition:
        "Pages: the same four rules as v2. Agent calls (the REST check): only CRAWLER_UA, Cloudflare-verified bots other than the AI Assistant category, and the two fake-browser rules; curl, python and an empty user agent still counted.",
    },
  ] as { version: string; in_force: string; definition: string }[],
};

/**
 * Dated notes on days whose stored numbers are known to hold something odd. Shown beside the north star's daily series
 * (/admin/kpis) and in the Scout signals. Stored history is never changed.
 */
export const KNOWN_ANOMALIES: { from: string; to: string; note: string; source: string }[] = [
  {
    from: "2026-12-02",
    to: "2026-12-03",
    note: "Known sweep: a scripted run through a rotating proxy pool made ~17,000 REST checks (2 Dec 14:00 UTC to 3 Dec ~01:00 UTC; 11,257 with no user agent, the rest copying browser user agents). Each salted IP counted as an agent (2,692 + 276), so these days' agent-days are inflated. Cause identified 9 Dec 2026; likely-bot/v2 leaves the empty-user-agent part out from its release.",
    source: "docs/ops/decision-log.md (9 Dec 2026, 09:07 Colombo)",
  },
];

/** The known anomalies that overlap the days from `first` to `last` (YYYY-MM-DD, both included). */
export const anomaliesBetween = (first: string, last: string) => KNOWN_ANOMALIES.filter((a) => a.from <= last && a.to >= first);
