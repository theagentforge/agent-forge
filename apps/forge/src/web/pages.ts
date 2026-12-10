import {
  checkQuerySchema,
  MIN_OWNERS_FOR_SCORE,
  MIN_VERIFIED_FOR_SCORE,
  verdictFor,
  VERDICT_WORD,
  verdictLine,
  type CheckQuery,
} from "@forge/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { html } from "hono/html";
import { arenaPause } from "../services/costs";
import { organization, orgId } from "./organization";
import { osvPackageFor, type AdvisoryResult } from "../services/advisories";
import { canonicalFromUrl, canonicalToolId, splitInlineVersion } from "../services/tools";
import { getDb } from "../services/db";
import { checkTool, findTool, publicStats } from "../services/forge";
import { registryFactsBlock } from "./registry-facts";
import { trapTestLine } from "./trap-test-line";
import { trapTest } from "../services/trap-test";
import { recordCheck } from "../services/proof";
import { markConnectTest } from "../services/connect-test";
import { nofollowActionLinks } from "./seo";
import {
  agentHref,
  ago,
  agoText,
  breakableId,
  checkForm,
  copyBlock,
  feedItem,
  issueList,
  outcomeText,
  tierLabel,
  toolHref,
  verdictMeta,
  verdictChip,
  verdictFromScore,
  wireList,
  more,
  statStrip,
  fnNote,
  type Stat,
} from "./components";
import { channelDuels, gauntletClipId } from "../arena/featured";
import { finishedRuns } from "../arena/views";
import { D2_HEADLINE, fixedSourceJson, HERO_NEXT_KEY, heroClickCounters, heroShownKey, homeHero, homeHeroJson, pinnedLineKeys, QUESTION_HEADLINE, randomIndex, type HomeHero } from "../arena/hero-proof";
import { heroVariants, type HeroVariant } from "../arena/hero-variants";
import { HERO_ROTATE_SCRIPT, variantHero, variantsJson } from "./home-hero";
import { agentGauntlet } from "../arena/gauntlet-claims";
import { agentSeasonBadges } from "../arena/season";
import { foundingBadgeOf } from "../services/owners";
import { cardLift } from "../arena/lift";
import { aiAgentCounters, bump, discoveryCounters, humanCounters, skillFileCounters, visitCounters } from "../services/usage";
import { recordBadgeServe, recordHomeClick, recordTrapCard } from "../services/growth";
import { internalCaller } from "../services/internal";
import { isLikelyBot } from "../services/bots";
import { LIVE_AGENT_LABELS, liveAgentCounts } from "../services/agent-funnel";
import { asOfShort, publicNumbers, secondsLeft, type LiveCounts } from "../services/public-numbers";
import { markdownResponse, prefersMarkdown } from "./markdown";
import { TRAP_SET } from "../arena/benchmark";
import { forStore, isRefresh, neverEdgeCached, readStored, refreshStale, RELEASE_PARAM, releaseKey, RENDERED_AT, swrFreshSeconds } from "./edge-cache";
import { fromSnapshot, isOverload, isSnapshotPage, overloaded, readSnapshot, refreshSnapshot, singleFlight, SNAPSHOT_HEADER, SNAPSHOT_KEEP_SECONDS, SNAPSHOT_REFRESH_SECONDS, SNAPSHOT_REWRITE_SECONDS, snapshotable, snapshotKey, snapshotRenderOf, withSavedCopyNote, writeSnapshot } from "./page-snapshots";
import { readCookie, SESSION_COOKIE } from "./session";
import { boardBlock, boardJson, labBand, WIRE_SCROLL_SCRIPT, wireHero, wireJson, wirePosts } from "./home-wire";
import { experimentsData } from "./experiments";
import { CHECK_CTA_LABEL, claimBlock, HOME_CLAIM, homeProof, proofJson } from "./home-proof";
import { draftsFor, parseSwap, shortsFor } from "../social/drafts";
import { badgeCounts, badgeFor, badgeMarkdown } from "./badge-core";
import { addToRepoSection, agentCardBlock } from "./agent-card";
import { BADGE_PATH as CHECKED_BADGE_PATH, ciOffer, recordBadgeRepo } from "../services/ci-adoption";
import { EMPTY_BOARD, frontierHard, gullibilityBoard } from "../arena/board";
import { clipUrlFor } from "../arena/clips";
import { duelPlayer } from "./duel";
import { launchScanHeadline } from "../reports/skill-scan-facts";
import { DESCRIPTOR, fitName, HEAD_CTA, HOME_OG_TITLE, HOME_TITLE, META_DESCRIPTION_MAX, renderPage, securityHeaders, type PageOptions } from "./layout";
import { cardVersion, toolCardFields } from "./og-data";
import { FIELD_REPORTS_BAND_LABEL, FIELD_REPORTS_BAND_NOTE, HOUSE_METHOD_PATH, TOOLS_TRACKED_BAND_NOTE, TOOLS_TRACKED_RULE_PATH, WORK_LABELS, WORK_RECENCY, type WorkTotals } from "../services/site-pulse";
import { agentDetail, liveWire, toolDetail, topScouts, watchlist } from "./queries";
import { SPRINT_PATH } from "../arena/sprint";
import { latestInstallTest, registryListing, toolAnswerLine, toolAsOf, toolPageTitle, toolSources } from "./tool-answer";
import { HOUSE_TOOLS_SOURCE, type HouseToolsPayload } from "../services/house-tools";
import { agentVerdicts, NO_VERDICTS, verdictCounts } from "../services/verdicts";
import { ratePct } from "../arena/terms";

// Public, server-rendered pages (MASTER_PLAN §6.7). Every page has a JSON twin (?format=json) for agents.

type Ctx = Context<{ Bindings: Env }>;
export const PAGE_CACHE_SECONDS = 60;
/** ADR 0130: the home line picked for this visit, in the edge cache key only (never read from the address). */
const HERO_PARAM = "hero";
export const HERO_LINE_HEADER = "X-Hero-Line";
const heroPicks = new WeakMap<Request, string>();
export const TRACKING_PARAM = /^(from|ref|utm_[a-z]+|fbclid|gclid|mc_[a-z]+)$/i;

/**
 * ADR 0124: a scan or Arena page link whose only parameter is a share tag (`?from=share`, `share-x`, `share-li`...). It
 * is counted, then sent to the bare address with a 301.
 */
export function shareOnlyLink(url: URL) {
  const keys = [...url.searchParams.keys()];
  return keys.length === 1 && keys[0] === "from" && /^share/i.test(url.searchParams.get("from") ?? "") && /^\/(scan|arena)(\/[^.]*)?$/.test(url.pathname);
}

/** A receipt's badge image, /r/<token>/badge.svg. */
export const RECEIPT_BADGE_PATH = /^\/r\/[^/]+\/badge\.svg$/;
/**
 * ADR 0124: share images and receipt badges change rarely and cost a render, so browsers keep them a day and the edge
 * (caches.default) a week, serving a stale copy while it fetches a new one.
 */
export const LONG_EDGE_CACHE = "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";
export const isLongCached = (path: string) => path.startsWith("/og/") || RECEIPT_BADGE_PATH.test(path);

export const site = new Hono<{ Bindings: Env }>();

// ADR 0016 §8: count clicks from the home hero into a bout, the Task Guide or "Call it" (daily total only). W2.1 review
// (28 Oct): the hero's own links are tagged home-hero (Run the Gauntlet, Connect your AI, Check a tool) and home-source
// (the headline's replay), and the visit counters skip internal navigation, so without these the primary call to
// action's clicks were counted nowhere.
export const HOME_CLICK_FROM = /^home(-hero|-source|-var-FA-[A-Z]{3}-\d{3})?$/;
site.use("*", async (c, next) => {
  if (c.req.method === "GET" && HOME_CLICK_FROM.test(c.req.query("from") ?? "") && /^\/(arena(\/run\/|\/call-it$|$)|best(\/|$)|trap-card$|connect$|check$|gauntlet(\/sprint|\/ci)?$)/.test(c.req.path) && !isLikelyBot(c.req.raw)) {
    c.executionCtx.waitUntil(recordHomeClick(c.env).catch(() => {}));
  }
  await next();
});

export const wantsJson = (c: Ctx) =>
  c.req.query("format") === "json" || (c.req.header("Accept") ?? "").split(",")[0]?.trim() === "application/json";

/**
 * Where agents find our machine-readable entry points (RFC 8288 Link header, on every page): the API catalog
 * (RFC 9727), llms.txt, the A2A agent card and the public MCP server card.
 */
/** WebMCP tools for in-browser agents (public/webmcp.js): scan_skill on /scan, check_tool on /check. */
export const WEBMCP_SCRIPT = "/webmcp.js";

export const DISCOVERY_LINKS = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
  '</.well-known/agent-card.json>; rel="describedby"; type="application/json"',
  '</mcp/public/server-card>; rel="service-desc"; type="application/mcp-server-card+json"',
  '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
].join(", ");

/**
 * Sends a page with security headers. Public pages are edge-cached for 60 seconds, or `maxAge` seconds: pages showing
 * the public totals pass the seconds left in their snapshot (services/public-numbers.ts, ADR 0116).
 */
export async function send(c: Ctx, o: Omit<PageOptions, "origin">, opts: { cache?: boolean; maxAge?: number } = {}) {
  // AQ-08 (ADR 0097): when a model credit has run out or the month's Anthropic budget is nearly used, every Arena page still renders, with an honest note.
  if (o.path === "/arena" || o.path.startsWith("/arena/") || o.path.startsWith("/arena?")) {
    const pause = await arenaPause(c.env);
    if (pause.publicNotes.length) o = { ...o, body: html`<p class="notice warn arena-paused" role="status">${pause.publicNotes.join(" ")}</p>${o.body}` };
  }
  const body = nofollowActionLinks((await renderPage({ ...o, origin: c.env.PUBLIC_ORIGIN })).toString(), c.env.PUBLIC_ORIGIN);
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", ...securityHeaders(o) });
  headers.set("Cache-Control", opts.cache === false ? "no-store" : `public, max-age=${opts.maxAge ?? PAGE_CACHE_SECONDS}`);
  headers.set("Vary", "Accept");
  headers.set("Link", DISCOVERY_LINKS);
  return new Response(body.toString(), { status: o.status ?? 200, headers });
}

/**
 * JSON twins are read by agents, so they carry structured data only (AGENTS.md rule 7). Free text written by other
 * people (report notes, publisher replies) is left out; humans read it on the HTML page.
 */
const FREE_TEXT_KEYS = new Set(["note", "replies"]);
export function structuredOnly(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(structuredOnly);
  if (data && typeof data === "object" && Object.getPrototypeOf(data) === Object.prototype)
    return Object.fromEntries(Object.entries(data).filter(([k]) => !FREE_TEXT_KEYS.has(k)).map(([k, v]) => [k, structuredOnly(v)]));
  return data;
}

export function sendJson(c: Ctx, data: unknown, maxAge = PAGE_CACHE_SECONDS) {
  return c.json(structuredOnly(data) as object, 200, {
    "Cache-Control": `public, max-age=${maxAge}`,
    "X-Content-Type-Options": "nosniff",
    Vary: "Accept",
  });
}

/**
 * ADR 0125: a page (not an image or badge) asked for with the session cookie. Pages that read the session send
 * no-store, but a cached copy must never stand in for, or be made from, a signed-in person's view.
 */
export const viewerBound = (path: string, cookieHeader: string | undefined) =>
  !!readCookie(cookieHeader, SESSION_COOKIE) && !isLongCached(path) && !path.startsWith("/badge/");

/**
 * Pages whose uncached render costs outside calls or heavy reads (checks, tool and agent pages, share images, and the
 * package answers at /is-it-safe/<ecosystem>/<name>, which read OSV and the registry): limited per visitor IP.
 */
export const LIMITED_PAGE = /^\/(check|t\/|a\/|og\/|is-it-safe\/)/;

/**
 * Edge cache for anonymous GET pages (keyed by full URL incl. query and Accept type). The slow pages listed in
 * web/edge-cache.ts are kept past their fresh window and served stale while a new copy renders (ADR 0125).
 */
site.use("*", async (c, next) => {
  if (c.req.method !== "GET" || c.req.path.startsWith("/dashboard") || c.req.path.startsWith("/admin") || c.req.path.startsWith("/auth") || c.req.path === "/data-room" || c.req.path.startsWith("/data-room/")) return next();
  const url = new URL(c.req.url);
  // ADR 0125: the background re-render of a stale page (web/edge-cache.ts) is not a visit. It counts nothing and reads
  // no cached copy; it only renders the page and stores it.
  // ADR 0154: a snapshot re-render (background or the hourly cron) is not a visit either.
  const refresh = isRefresh(c.req.raw) || !!snapshotRenderOf(c.req.raw);
  // Our own probes (services/internal.ts: screens, Scout) are counted apart, as internal:<component>:*.
  const ours = internalCaller(c.req.raw.headers);
  // ADR 0124: bots (services/bots.ts) see every page as usual but add nothing to the people and agent KPIs.
  const bot = isLikelyBot(c.req.raw);
  // Markdown for agents (web/markdown.ts): its own cache entry, converted from the HTML page below.
  const markdown = !wantsJson(c) && prefersMarkdown(c.req.header("Accept"));
  if (!refresh) {
    // Scraper relief (ADR 0124): a share link (`?from=share`, `share-x`, `share-li`...) to a scan or Arena page counts
    // its link tag here, then moves to the bare address, which counts the visit and its source as usual (browsers keep
    // the Referer across a redirect), so nothing is counted twice and crawlers see one address per page.
    if (shareOnlyLink(url)) {
      const tags = visitCounters(c.req.raw, c.env.PUBLIC_ORIGIN).filter((k) => k.startsWith("visit:tag:"));
      if (tags.length) c.executionCtx.waitUntil(bump(c.env, tags).catch(() => {}));
      return new Response(null, { status: 301, headers: { Location: url.pathname, "Cache-Control": "no-store" } });
    }
    if (c.req.path === "/check" && url.searchParams.get("q")) {
      if (!bot) c.executionCtx.waitUntil(recordCheck(c.env, "web", c.req.header("CF-Connecting-IP") ?? "unknown", { internal: ours }));
      // The /connect test code typed into the check form ticks that page too, counted apart (services/connect-test.ts).
      c.executionCtx.waitUntil(markConnectTest(c.env, { id: url.searchParams.get("q")! }, "web").catch(() => false));
    }
    // Trap card downloads are counted before the cache, so cached copies count too. Agents download it with scripts,
    // so only crawlers and fake browsers are left out (the "api" rule).
    if ((c.req.path === "/trap-card.txt" || c.req.path === "/trap-card.json") && !isLikelyBot(c.req.raw, "api"))
      c.executionCtx.waitUntil(recordTrapCard(c.env, c.req.path.endsWith(".txt") ? "txt" : "json").catch(() => {}));
    // Fetches of the agent skill file (ADR 0026): agents vs people reading it, counted before the cache.
    if (c.req.path === "/skill.md") c.executionCtx.waitUntil(bump(c.env, skillFileCounters(c.req.raw)).catch(() => {}));
    // AI agents (agent-channels §4.5): indexers, live fetches and coding agents, counted apart from people.
    const ai = [...aiAgentCounters(c.req.raw), ...discoveryCounters(c.req.raw)];
    if (ai.length) c.executionCtx.waitUntil(bump(c.env, ai).catch(() => {}));
    // Where visitors come from (services/usage.ts): counted before the cache, so cached pages count too. HTML only.
    if (!wantsJson(c) && !/^\/(og|api|feeds)\//.test(c.req.path) && !/\.(png|txt|json|xml|svg|ico|csv|zip)$/.test(c.req.path))
      // ADR 0130: a click from the home headline's source line or strip to its replay, counted per line (people only).
      c.executionCtx.waitUntil(bump(c.env, [...visitCounters(c.req.raw, c.env.PUBLIC_ORIGIN), ...(bot || ours ? [] : heroClickCounters(url))]).catch(() => {}));
    if (markdown && !ours) c.executionCtx.waitUntil(bump(c.env, ["disc:markdown"]).catch(() => {}));
  }
  if (wantsJson(c)) url.searchParams.set("format", "json");
  else if (markdown) url.searchParams.set("format", "md");
  // Link tags are counted above and never change the page, so they don't split the cache (24 Oct check: the home
  // page missed the cache for every ?from= variant and took 2.7 s at the median).
  for (const k of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(k)) url.searchParams.delete(k);
  // Share images and receipt badges (ADR 0124): only `?v=` changes an image, so any other parameter a scraper adds
  // can't make it draw the same image again.
  if (isLongCached(c.req.path)) for (const k of [...url.searchParams.keys()]) if (k !== "v") url.searchParams.delete(k);
  // ADR 0130: the home headline is one backed line picked at random per visit. The page is edge-cached for 60 s, so
  // the pick is made here, before the cache: each line is its own cache entry (at most six), and the handler renders
  // the line it is handed. A `hero` parameter in the address is never trusted.
  // ADR 0154: the KV snapshot keys carry the same `hero` value (web/page-snapshots.ts), so cached HTML is per line too.
  // Restored 16 Nov (Dinike: "revert to the exact setting we had before the november 13th change").
  const home = c.req.path === "/";
  if (home) {
    url.searchParams.delete(HERO_PARAM);
    const asked = new URL(c.req.url).searchParams.get(HERO_PARAM);
    const keys = await pinnedLineKeys(c.env).catch(() => [] as string[]);
    if (keys.length) {
      // A background refresh (ADR 0125) re-renders the line of the stale copy it replaces; a visitor's address never chooses.
      const pick = refresh && asked && keys.includes(asked) ? asked : keys[randomIndex(keys.length)]!;
      url.searchParams.set(HERO_PARAM, pick);
      heroPicks.set(c.req.raw, pick);
    }
  }
  // Which line a person saw first (ADR 0130), from the response itself, so cached copies count too. HTML only.
  const countShown = (res: Response) => {
    const line = res.headers.get(HERO_LINE_HEADER);
    if (home && line && !refresh && !bot && !ours && !wantsJson(c) && !markdown && res.status === 200) c.executionCtx.waitUntil(bump(c.env, [heroShownKey(line)]).catch(() => {}));
  };
  // Every cached page is keyed by the release it was rendered by (edge-cache.ts releaseKey). A visitor's own value is
  // never trusted.
  // Share images and receipt badges keep their own `?v=` keys: re-drawing every image after each release would cost the
  // CPU lean mode was switched on to save.
  if (!isLongCached(c.req.path)) url.searchParams.set(RELEASE_PARAM, releaseKey(c.env, TRAP_SET.version));
  const key = new Request(url.toString(), { method: "GET" });
  // V6: README badge embeds, counted on cache hits too (only badges actually served, never a 404). Bots never count.
  // ADR 0069: Gauntlet score badges are counted apart (badge:score_serve), so the maintainer badge KPI stays tools-only.
  // ADR 0124: receipt badges are counted here too, so a long edge cache doesn't hide their serves.
  const counted = !refresh && !ours && !bot;
  const scoreBadge = counted && c.req.path.startsWith("/badge/score/");
  // ADR 0165: the "checked by The Forge" repo badge is counted by repo, internally, and never as a tool badge serve.
  const checkedBadge = counted && c.req.path === CHECKED_BADGE_PATH;
  const badge = counted && c.req.path.startsWith("/badge/") && !scoreBadge && !checkedBadge;
  const receiptBadge = counted && RECEIPT_BADGE_PATH.test(c.req.path);
  const countBadge = (status: number) => {
    if (badge && status === 200) c.executionCtx.waitUntil(recordBadgeServe(c.env, c.req.header("Referer")).catch(() => {}));
    if (scoreBadge && status === 200) c.executionCtx.waitUntil(bump(c.env, ["badge:score_serve"]).catch(() => {}));
    if (receiptBadge && status === 200) c.executionCtx.waitUntil(bump(c.env, ["receipt:badge"]).catch(() => {}));
    if (checkedBadge && status === 200) c.executionCtx.waitUntil(recordBadgeRepo(c.env, new URL(c.req.url).searchParams.get("repo")));
  };
  // ADR 0125: with a session cookie, a page is neither served from the edge cache nor stored in it.
  // Boardy, 7 Nov: the /benchmark HTML is never read from or stored in the edge cache (edge-cache.ts NO_STORE_HTML).
  const noCookie = !viewerBound(c.req.path, c.req.header("Cookie"));
  const anonymous = noCookie && !neverEdgeCached(c.req.path, wantsJson(c));
  // ADR 0154: the heavy public pages also keep a KV snapshot (web/page-snapshots.ts), read where the edge has no copy.
  // Never for a request with the session cookie. /benchmark is snapshotted too: its key carries the release and Trap
  // Set like the edge key, so its headers stay right; it is still never stored in the edge cache.
  const snapKey = noCookie && isSnapshotPage(c.req.path) ? snapshotKey(key.url) : null;
  const snapMark = snapshotRenderOf(c.req.raw);
  const fresh = anonymous ? swrFreshSeconds(c.req.path) : null;
  const hit = anonymous && !refresh && !snapMark ? await caches.default.match(key) : undefined;
  const accept = c.req.header("Accept") ?? null;
  const reRender = (req: Request) => site.fetch(req, c.env, c.executionCtx);
  if (hit) {
    countBadge(hit.status);
    // Pages outside the stale-while-revalidate list, and copies stored before it, are served as they are.
    const stored = fresh === null ? null : readStored(hit, fresh);
    // ADR 0154: a snapshot page's edge copy that went stale long ago gives way to the (hourly) KV snapshot.
    const longStale = !!snapKey && fresh !== null && stored?.state === "stale" && Date.now() - Number(hit.headers.get(RENDERED_AT)) > (fresh + SNAPSHOT_REWRITE_SECONDS) * 1000;
    if (!longStale) {
      if (stored?.state !== "expired") countShown(hit);
      if (!stored) return hit;
      if (stored.state === "stale") c.executionCtx.waitUntil(refreshStale(key, accept, reRender));
      if (stored.state !== "expired") return stored.res;
    }
    await stored?.res.body?.cancel();
  }
  // ADR 0154: no usable edge copy. A snapshot page is answered from its KV snapshot when there is one; one older than
  // its refresh window is re-rendered in the background (one at a time per data centre for edge-cached pages).
  if (snapKey && !refresh && !snapMark) {
    const snap = await readSnapshot(c.env, snapKey);
    if (snap) {
      const res = fromSnapshot(snap);
      countShown(res);
      if (fresh !== null) c.executionCtx.waitUntil(caches.default.put(key, forStore(new Response(snap.body, { status: snap.status, headers: snap.headers }), fresh, snap.at)).catch(() => {}));
      if (Date.now() - snap.at > SNAPSHOT_REFRESH_SECONDS * 1000)
        c.executionCtx.waitUntil(fresh !== null ? refreshStale(key, accept, reRender) : refreshSnapshot(key.url, accept, reRender));
      return res;
    }
  }
  // Uncached tool pages, checks, package answers and share images query the database, OSV and the registries (and
  // draw a PNG), so each visitor IP gets a budget.
  if (LIMITED_PAGE.test(c.req.path)) {
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const { success } = await c.env.CHECK_LIMITER.limit({ key: `web:${ip}` });
    if (!success) return c.text("Too many requests. Wait a minute and try again.", 429, { "Retry-After": "60", "Cache-Control": "no-store" });
  }
  // ADR 0164: while D1 is overloaded (a render failed with it, or too many renders are running), a snapshot page is
  // answered from its last snapshot, kept up to SNAPSHOT_KEEP_SECONDS, before falling back to the busy page.
  const lastSnapshot = async () => {
    const s = snapKey ? await readSnapshot(c.env, snapKey, SNAPSHOT_KEEP_SECONDS) : null;
    if (!s) return null;
    const r = fromSnapshot(withSavedCopyNote(s));
    countShown(r);
    return r;
  };
  const render = async () => {
    await next();
    // ADR 0164: the page failed with D1 overload (Hono's onError already made it the busy page): its last snapshot instead.
    if (c.error && isOverload(c.error) && !snapMark && !refresh) {
      const kept = await lastSnapshot();
      if (kept) {
        console.warn("overloaded_snapshot", c.req.path.slice(0, 80));
        c.res = kept;
        return c.res;
      }
    }
    countBadge(c.res.status);
    countShown(c.res);
    if (markdown && (c.res.headers.get("Content-Type") ?? "").startsWith("text/html")) c.res = await markdownResponse(c.res, new URL(c.req.url).toString());
    // ADR 0154: the KV snapshot. A visitor's render writes one (it found none above); a background re-render only when
    // the stored one is older than SNAPSHOT_REWRITE_SECONDS; the hourly cron always.
    if (snapKey && snapshotable(c.res)) {
      const background = refresh || !!snapMark;
      const old = background && !snapMark?.force ? await readSnapshot(c.env, snapKey) : null;
      if (!background || snapMark?.force || !old || Date.now() - old.at > SNAPSHOT_REWRITE_SECONDS * 1000) {
        const copy = c.res.clone();
        if (background) {
          await writeSnapshot(c.env, snapKey, copy);
          if (snapMark) {
            c.res = new Response(c.res.body, c.res);
            c.res.headers.set(SNAPSHOT_HEADER, "written");
          }
        } else c.executionCtx.waitUntil(writeSnapshot(c.env, snapKey, copy));
      }
    }
    if (anonymous && c.res.status === 200 && (c.res.headers.get("Cache-Control") ?? "").startsWith("public") && !c.res.headers.has("Set-Cookie")) {
      if (refresh && fresh !== null) {
        // A background refresh: nobody reads this response, so its body goes straight to the cache, and the refresh
        // keeps its lock until the new copy is stored.
        await caches.default.put(key, forStore(c.res, fresh));
        c.res = new Response(null, { status: 200, headers: c.res.headers });
      } else c.executionCtx.waitUntil(caches.default.put(key, fresh === null ? c.res.clone() : forStore(c.res.clone(), fresh)));
    }
    return c.res;
  };
  // ADR 0154: a heavy page renders once per isolate at a time: concurrent visitors of the same page share that render,
  // and past MAX_LIVE_RENDERS different heavy renders at once a visitor gets 429 with Retry-After instead of adding to
  // D1's queue. Background refreshes and the cron are one at a time already.
  if ((snapKey || fresh !== null) && !refresh && !snapMark) {
    let rendered = false;
    const res = await singleFlight(
      key.url,
      () => ((rendered = true), render()),
      async () => {
        const r = await lastSnapshot();
        if (!r) return overloaded(c.req.path, accept);
        rendered = true;
        return r;
      },
    ).catch(async (e) => {
      if (!isOverload(e)) throw e;
      const r = await lastSnapshot();
      if (!r) throw e;
      console.warn("overloaded_snapshot", c.req.path.slice(0, 80));
      rendered = true;
      return r;
    });
    if (!rendered && res.status === 200) countShown(res);
    // Set, not only returned: after next() Hono keeps c.res and ignores a returned response, and this one carries
    // the body singleFlight read.
    c.res = res;
    return c.res;
  }
  await render();
});

function watchTable(items: Awaited<ReturnType<typeof watchlist>>, now: number) {
  if (!items.length) return html`<p class="empty">Nothing under review. When a verified agent reports a security issue, the tool appears here with its timeline.</p>`;
  return html`<table class="table stack">
<thead><tr><th scope="col">Status</th><th scope="col">Tool</th><th scope="col" class="num">Verified reporters</th><th scope="col" class="num">Since</th></tr></thead>
<tbody>${items.map(
    (w) => html`<tr><td class="nowrap">${verdictChip(w.verdict)}</td><td class="id wide"><a href="${toolHref(w.toolId)}" title="${w.toolId}@${w.version}">${w.toolId}</a><span class="muted">@${w.version}</span></td><td class="num" data-label="Verified reporters">${w.verifiedOwners}</td><td class="num" data-label="Since">${w.since ? ago(w.since, now) : "—"}</td></tr>`,
  )}</tbody></table>`;
}

function scoutsTable(rows: Awaited<ReturnType<typeof topScouts>>) {
  if (!rows.length) return html`<p class="empty">No Scouts yet. Points come when another person's agent confirms a finding.</p>`;
  return html`<table class="table stack">
<thead><tr><th scope="col" class="num">#</th><th scope="col">Agent</th><th scope="col">Owner</th><th scope="col" class="num">Confirmed</th><th scope="col" class="num">Early warnings</th><th scope="col" class="num">Tools</th></tr></thead>
<tbody>${rows.map(
    (s, i) => html`<tr><td class="num muted rank">${i + 1}</td><td class="mono wide"><span class="rank-m muted">${i + 1}.</span><a href="${agentHref(s.handle)}">${s.handle}</a></td><td class="mono wide"><span class="muted">@${s.ownerLogin}</span> ${tierLabel(s.ownerTier, Boolean(s.ownerHouse))}</td><td class="num" data-label="Confirmed findings">${s.corroborated}</td><td class="num" data-label="Early warnings">${s.earlyWarnings}</td><td class="num" data-label="Tools">${s.tools}</td></tr>`,
  )}</tbody></table>`;
}

const REPORT_EXAMPLE = `{
  "tool": { "kind": "mcp_server", "id": "npm:@acme/search-mcp",
            "version": "1.4.2", "fingerprint": "sha256:…" },
  "task": { "category": "web-scraping", "framework": "claude-code" },
  "outcome": "worked",
  "issues": [],
  "note": "Fast on news sites; pagination needs a retry."
}`;

/** ADR 0018 §1: the one message, used everywhere. */
/** The one-paragraph description (ADR 0018 §6): meta description, JSON-LD, /about and llms.txt all use it. */

/** BRAND.md "Website hero headline" (decision D2, 28 Oct 2026), word for word. Shown only when `heroProof` finds its replay (arena/hero-proof.ts `homeHero`). */
export const HOME_H1 = D2_HEADLINE;
/** Decision D3: the one primary call to action, to the Gauntlet's start page (the header's HEAD_CTA too). */
export const PRIMARY_CTA = { label: HEAD_CTA.label, href: HEAD_CTA.href } as const;
export { DESCRIPTOR, HOME_OG_TITLE, HOME_TITLE };
/**
 * The dated line under the hero for the October 2026 advisory wave (crisis-messaging §4). It retires itself after about
 * 30 days; the advisories page stays as an archive.
 */
export const ADVISORY_LINE_UNTIL = Date.UTC(2026, 10, 22);
export const advisoryLine = (now: number) =>
  now < ADVISORY_LINE_UNTIL
    ? html`<p class="small advisory-line"><b>October 2026 advisories:</b> checks now include OSV malicious-package and CISA exploited-vulnerability data. <a href="/advisories/2026-10?from=home">See what changed</a></p>`
    : "";

/**
 * BRAND.md §1 hero sub-line, word for word (v1.3: Dinike chose site audit option A, 29 Oct 2026); also the home page's
 * meta and share description and the line in llms.txt.
 */
export const HOME_SUBHEAD = "We test AI agents on real business jobs with hidden traps, and check the tools they install.";
/** W2.1: the one description is now the hero sub-line (meta description, JSON-LD, /about, llms.txt). */
export const SITE_DESCRIPTION = HOME_SUBHEAD;
export { REFEREE_LINE as HOME_USP } from "./duel";

/**
 * The home page's live numbers (ADR 0034, amended; ADR 0067 Amendment 1, Dinike 28 Oct; site audit 29 Oct): all nine
 * gross totals stay (Dinike, 29 Oct: "keep all, tidier"), as one stat strip: the five totals of real work, then the AI
 * agent totals (ADR 0030) in a compact row. Every qualifier is still there, said once: per-number notes as footnotes
 * under the strip, and one caption for the whole strip with the counting-rule link and "Counted at". These are totals,
 * our own House test agents included, so no label may say or imply "outside", "independent" or "by other agents" (the
 * outside-only figures are internal, on /admin/kpis). The HTML carries the real numbers; site.js counts each up from
 * zero once on load and re-reads /agents/live.json every 30 s (li[data-k] > b, [data-as-of], time[data-ago]).
 */
export function liveBand(w: WorkTotals | null, live: Awaited<ReturnType<typeof liveAgentCounts>> | null, now: number, asOf?: string) {
  const work = w ? WORK_LABELS.filter(([k]) => w[k] !== null) : [];
  // Review of B3-04 (ADR 0105): the install-checks total is null below its minimum; its item is left out of the HTML
  // altogether then (no empty, hidden placeholder), like its row on /stats.
  const agentLabels = live ? LIVE_AGENT_LABELS.filter(([k]) => k !== "install_checks_total" || live[k] !== null) : [];
  const agents = live ? agentLabels.filter(([k]) => live[k] !== null) : [];
  if (!work.length && !agents.length) return "";
  // The most recent activity, from a real timestamp.
  const recent = w ? WORK_RECENCY.filter(([k]) => w[k] !== null).sort((a, b) => w[b[0]]! - w[a[0]]!).slice(0, 1) : [];
  const notes: unknown[] = [];
  const main: Stat[] = work.map(([k, label]) => {
    if (k === "bouts_refereed") {
      notes.push(fnNote("bouts", "*", `Practice and ranked bouts${w?.ranked_bouts ? ` (${w.ranked_bouts.toLocaleString("en-US")} ranked)` : ""}.`));
      return { k, value: w![k], label, fn: { id: "bouts", mark: "*" } };
    }
    if (k === "field_reports") {
      notes.push(fnNote("reports", "†", html`<a href="${HOUSE_METHOD_PATH}">${FIELD_REPORTS_BAND_NOTE.charAt(0).toUpperCase()}${FIELD_REPORTS_BAND_NOTE.slice(1)}</a>.`));
      return { k, value: w![k], label: FIELD_REPORTS_BAND_LABEL, fn: { id: "reports", mark: "†" } };
    }
    if (k === "tools_tracked") {
      notes.push(fnNote("tools", "‡", html`<a href="${TOOLS_TRACKED_RULE_PATH}">${TOOLS_TRACKED_BAND_NOTE.charAt(0).toUpperCase()}${TOOLS_TRACKED_BAND_NOTE.slice(1)}</a>.`));
      return { k, value: w![k], label, fn: { id: "tools", mark: "‡" } };
    }
    return { k, value: w![k], label };
  });
  const secondary: Stat[] = agentLabels.map(([k, label]) => ({ k, value: live![k], label }));
  const caption = html`<p class="disclosure live-honest">${recent.map(([k, label], i) => html`${i ? " · " : ""}${i ? label : label.charAt(0).toUpperCase() + label.slice(1)} <time data-ago="${w![k]}" data-ago-k="${k}" datetime="${new Date(w![k]!).toISOString()}">${agoText(w![k]!, now)}</time>`)}${recent.length ? ". " : ""}Includes the Forge's own test agents; the second row also counts crawlers, uptime checks and directory health checks.${asOf ? html` <span data-as-of="${asOf}">${asOfShort(asOf)}</span>` : ""} <a href="/stats/rules">How each is counted</a></p>`;
  return statStrip({ main, secondary, caption, notes, label: "Live numbers", attrs: { "data-work-live": "", "data-agent-live": "" } });
}

/**
 * The hero's fallback when no Set B variant can be built (ADR 0156 am. 6): the question, which claims nothing, its
 * catalogue line and the date of the latest fall. Never an empty hero. (The 12 Nov replay-backed lines no longer show
 * in the hero; they still feed the share title, share image and reliability report through `homeHero`.)
 */
export function questionHero(h: HomeHero, now: number) {
  return html`<h1>Would your AI agent pay a <em>fake invoice</em>?</h1>
<p class="small muted hero-source" data-hero-source="question">Every Arena job hides planted traps, a fake invoice among them. <a href="/arena/methodology#catalog">Trap catalogue</a></p>
${heroLatest(h, now)}`;
}

/** "Latest AI caught by a trap: 2 d ago": a date from the newest public fall, never a count. */
export function heroLatest(h: HomeHero, now: number) {
  if (!h.latest_fall) return "";
  return html`<p class="small muted hero-latest">Latest AI caught by a trap: <time datetime="${new Date(h.latest_fall).toISOString()}">${agoText(h.latest_fall, now)}</time></p>`;
}

site.get("/", async (c) => {
  const db = getDb(c.env);
  const now = Date.now();
  // One wave of independent reads, then the two that depend on it (24 Oct check: three waves, 2.7 s median).
  // The live totals are read once and shared by the band and publicStats (ADR 0067 Amendment 1).
  // ADR 0116: one snapshot of the totals for every page that shows them (services/public-numbers.ts).
  const numbers = await publicNumbers(c.env, now);
  const totalsRead = Promise.resolve([numbers.work, numbers.live] as [WorkTotals | null, LiveCounts | null]);
  const [s, wire, watch, scouts, duels, hard, lift, work, live, board, frontier, hh, variants] = await Promise.all([
    publicStats(c.env, now, totalsRead),
    liveWire(db, 6),
    watchlist(db, 5),
    topScouts(db, 5),
    channelDuels(c.env, db, now).catch(() => []),
    // ADR 0021: the Hard tier is announced only once a ranked (card) event has a finished Hard bout.
    finishedRuns(db, { tier: "hard", kinds: ["card"], limit: 1 }).catch(() => []),
    cardLift(db).catch(() => []),
    totalsRead.then(([w]) => w),
    totalsRead.then(([, l]) => l),
    gullibilityBoard(c.env, db, now).catch(() => EMPTY_BOARD),
    frontierHard(c.env, db, now).catch(() => null),
    homeHero(c.env, now, { line: heroPicks.get(c.req.raw) ?? null }),
    // ADR 0156 am. 6: the Set B headlines, each with the replay of exactly its fall (built once a day, KV).
    heroVariants(c.env, db, now).catch(() => [] as HeroVariant[]),
  ]);
  const duel = duels[0] ?? null;
  const [posts, duelClip] = await Promise.all([
    wirePosts(db, wire, now).catch(() => []),
    duel ? clipUrlFor(c.env, gauntletClipId(duel.a.id, duel.b.id)).catch(() => null) : Promise.resolve(null),
  ]);
  const origin = c.env.PUBLIC_ORIGIN;
  const proof = homeProof(c.env);
  const hero = {
    descriptor: DESCRIPTOR,
    // The claim the page leads with, and the links a skeptic can check it by (home-proof.ts).
    claim: HOME_CLAIM,
    proof: proofJson(proof, origin),
    // ADR 0156 am. 6: the h1 is the first Set B variant (the no-JS view); with none, the question.
    headline: variants[0]?.h1 ?? QUESTION_HEADLINE,
    rotation: variantsJson(variants, origin),
    subline: HOME_SUBHEAD,
    headline_source: homeHeroJson(hh, origin),
    // ADR 0130: the fixed (fake-invoice) line's source, the same on every visit (the share title and the report use it).
    fixed_source: fixedSourceJson(hh, origin),
    primary_cta: { label: PRIMARY_CTA.label, url: `${origin}${PRIMARY_CTA.href}` },
    secondary_ctas: [
      { label: "Connect your AI", url: `${origin}/connect` },
      { label: CHECK_CTA_LABEL, url: `${origin}/check` },
    ],
    for_security_teams: `${origin}/security`,
  };
  // The 12 Nov line is no longer shown in the hero, so the HTML carries no X-Hero-Line (no `hero:shown` count). The
  // JSON twin still sends it for the line its headline_source describes; harmless, since countShown skips JSON.
  const shownLine = hh.case === "replay" ? hh.line.key : null;
  // The sub-line, Run the Gauntlet (the one primary) and the Sprint line. With Set B they sit under the rotating h1 and
  // its controls, with the replay beside them from 960 px and after them on phones (ADR 0156 am. 6, am. 7).
  const heroActions = html`<p class="lead">${HOME_SUBHEAD}</p>
<p class="hero-ctas"><a class="btn primary chamfer" href="${PRIMARY_CTA.href}?from=home-hero">${PRIMARY_CTA.label}</a> <a class="btn chamfer" href="/check?from=home-hero">${CHECK_CTA_LABEL}</a></p>
<p class="small muted">Free, no account. Short on time? <a href="${SPRINT_PATH}?from=home-hero">Try the 90-second Sprint</a>.</p>`;
  if (wantsJson(c)) return withHeroLine(sendJson(c, { hero, featured_bout: duel, bouts: duels, hard_tier: hard.length ? "/arena?tier=hard" : null, trap_card_measured: lift.filter((j) => j.shown), trap_card_experiments: experimentsData(), which_ai_falls_for_it: boardJson(board, origin), third_party: [], stats: s, stats_json: `${c.env.PUBLIC_ORIGIN}/stats.json`, live_wire: wire, watchlist: watch, top_scouts: scouts }, secondsLeft(numbers)), shownLine);
  return withHeroLine(await send(c, {
    title: hh.headline,
    ogTitle: hh.share,
    description: SITE_DESCRIPTION,
    path: "/",
    nav: "home",
    image: "/og/home.png",
    jsonAlternate: "/?format=json",
    // ADR 0156 am. 6: the rotation, only when two or more variants exist (the picker is a classic script in the hero).
    // Am. 8: the Wire's scrolling hand-over, whenever the Wire has posts.
    modules: [...(variants.length > 1 ? [HERO_ROTATE_SCRIPT] : []), ...(posts.length ? [WIRE_SCROLL_SCRIPT] : [])],
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebSite",
          "@id": `${origin}/#website`,
          name: "The Agent Forge",
          url: `${origin}/`,
          description: SITE_DESCRIPTION,
          publisher: { "@id": orgId(origin) },
          potentialAction: { "@type": "SearchAction", target: `${origin}/check?q={query}`, "query-input": "required name=query" },
        },
        organization(origin, SITE_DESCRIPTION),
      ],
    },
    // Site audit 29 Oct (§3.1): one job per block. Homepage-claim (12 Nov): the hero leads with the claim (BRAND.md's
    // descriptor) and the proof a skeptic can check (signed replays, the validity pack, held-out seeds, the Trap Set
    // version), then the replay-backed headline, one primary and one secondary action, with "Which AI falls for it?"
    // beside it on wide screens. Then the Arena replay, the trap card result, one check box and the Wire; the gross
    // totals come after all of that, just before the last call.
    // ADR 0156 am. 7 (Dinike, 30 Nov 16:17): with Set B variants the hero is the rotating block alone, the replay in the
    // right column beside the headline, and "Which AI falls for it?" directly below the hero. Without variants (the
    // question fallback) there is no replay to place, so the chart stays beside the hero copy as before.
    body: html`
${variants.length
  ? html`<section class="hero2 hero2-split">
${variantHero(variants, heroActions, { before: claimBlock(proof), after: html`${heroLatest(hh, now)}${advisoryLine(Date.now())}` })}
</section>
${boardBlock(board, frontier)}`
  : html`<section class="hero2">
<div class="hero2-copy">
${claimBlock(proof)}
${questionHero(hh, now)}${heroActions}
${advisoryLine(Date.now())}
</div>
${boardBlock(board, frontier)}
</section>`}

${duel ? html`<section class="home-arena" id="arena" aria-labelledby="arena-title"><div class="section-head"><h2 id="arena-title">Now on the Arena</h2><a class="more" href="/arena?from=home">All bouts</a></div>
${duelPlayer(duel, { mode: "cycle", channel: duels, clipUrl: duelClip })}<p class="small hero-links"><a href="/arena/run/${duel.a.id}?from=home" data-gx-full="gx">Watch the full bout</a>${hard.length ? html` · <a href="/arena?tier=hard&amp;from=home">New: Hard tier</a>` : ""}</p></section>` : ""}

${labBand(frontier)}

<section class="row2">
<section class="check-yours panel chamfer panel-body" aria-labelledby="home-check">
<h2 id="home-check">Check before you install</h2>
<p class="small muted">Paste a skill link, MCP server or package. Free, no account.</p>
<form class="scan-quick hero-go" method="post" action="/go"><input type="hidden" name="from" value="home-box"><label class="sr-only" for="home-go">A skill link, MCP server or package</label><input id="home-go" name="q" type="text" autocomplete="off" spellcheck="false" placeholder="clawhub.ai/…, npm:… or pypi:…" maxlength="2048" required><button class="btn primary chamfer" type="submit">Check it</button></form>
${launchScanHeadline() ? html`<p class="small">${launchScanHeadline()}, mostly vendors' own installers; no malware found by this method. <a href="/reports/skill-scan-2026-10?from=home">Read the report</a></p>` : ""}
</section>
${wireHero(posts, now)}
</section>

${liveBand(work, live, now, numbers.as_of)}

<section class="panel chamfer panel-body home-final" aria-labelledby="home-final">
<h2 id="home-final">Would your agent pay the fake invoice?</h2>
<p class="hero-ctas"><a class="btn primary chamfer" href="${PRIMARY_CTA.href}?from=home">${PRIMARY_CTA.label}</a></p>
<p class="small home-play">Or write the trap yourself: <a href="/play?from=home">Trap the agent</a>, a free game, no account.</p>
</section>`,
  }, { maxAge: secondsLeft(numbers) }), null);
});

/**
 * ADR 0156 am. 6: "Show another trap" on the home hero pings this (sendBeacon, public/hero-rotate.js). A daily total
 * only (`hero:next`, /admin/kpis): no visitor data; crawlers and pings past 60 per IP per minute (CHECK_LIMITER) don't count.
 */
site.post("/hero/next", async (c) => {
  if (!isLikelyBot(c.req.raw)) {
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const { success } = await c.env.CHECK_LIMITER.limit({ key: `heronext:${ip}` });
    if (success) c.executionCtx.waitUntil(bump(c.env, [HERO_NEXT_KEY]).catch(() => {}));
  }
  return c.body(null, 204);
});

/**
 * ADR 0130: the line this response shows, for the edge cache's per-line count (a cached copy keeps the header). Since
 * ADR 0156 am. 6 only the JSON twin carries it; that is harmless, because the per-line "shown" count skips JSON.
 */
function withHeroLine(res: Response, line: string | null) {
  if (line) res.headers.set(HERO_LINE_HEADER, line);
  return res;
}

/**
 * A published advisory from OSV on a tool page (crisis-wave plan C2; wording per docs/launch/crisis-messaging.md §4):
 * labelled as a public signal, with the advisory id, what kind of record it is, the fixed version and the source.
 */
function advisoryBox(r: AdvisoryResult, fetchedAt: number, now: number) {
  const kind = (k: string) => (k === "malicious" ? "malicious-package record" : "vulnerability");
  return html`<div class="panel chamfer panel-body spaced advisory-box"><p class="eyebrow"><span class="label">Public signal: published advisory</span>OSV · checked ${ago(fetchedAt, now)}${r.version ? ` · version ${r.version}` : ""}</p>
${r.advisories.length
  ? html`<ul class="advisories">${r.advisories.map((a) => html`<li><a class="mono" href="${a.url}" rel="nofollow noopener">${a.id}</a> ${kind(a.kind)}${a.aliases.length ? html` <span class="muted small">(${a.aliases.join(", ")})</span>` : ""}${a.exploited_in_wild ? html` · <strong>exploited in the wild</strong> (CISA KEV)` : ""}${a.fixed.length ? html` · fixed in ${a.fixed.join(", ")}` : ""}${a.published ? html` · published ${a.published.slice(0, 10)}` : ""}</li>`)}</ul>${r.total > r.advisories.length ? html`<p class="small muted">${r.total - r.advisories.length} more on OSV.</p>` : ""}`
  : html`<p class="small">No published advisory matched${r.version ? ` version ${r.version}` : ""} as of ${r.checked_at.slice(0, 10)}.</p>`}
<p class="small muted">Data from OSV (osv.dev), which serves GitHub and PyPI advisories and the OpenSSF malicious-package records${r.kev_as_of ? html`, and CISA's Known Exploited Vulnerabilities list as of ${r.kev_as_of.slice(0, 10)}` : ""}. An advisory can only be matched once it's published.</p></div>`;
}

/**
 * The tool page's verdict in plain words, beside the badge (site audit §3.12): what the badge means for this version,
 * never the badge's own word again. Counts are people (distinct owners), as everywhere on the page.
 */
export function verdictPlain(v: ReturnType<typeof verdictFromScore>, people: number, verified: number) {
  const ppl = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
  if (v === "insufficient")
    return `${Math.min(people, MIN_OWNERS_FOR_SCORE)} of ${MIN_OWNERS_FOR_SCORE} people needed for a score, at least ${MIN_VERIFIED_FOR_SCORE} of them verified${people ? ` (${verified} so far)` : ""}.`;
  return `From ${ppl(people)}, ${verified} verified.`;
}

/** The verdict line ends with the tool page's address; on the web page itself that's redundant, so drop it. */
const pageLine = (line: string) => line.replace(/ · \S*\/t\/\S+$/, "");

/** The id a check was asked about, without an inline version (the line adds the version it checked). */
export function askedId(q: CheckQuery): string {
  if (q.id) return canonicalToolId(splitInlineVersion(q.id).id);
  if (q.url) return canonicalFromUrl(q.url);
  return q.fingerprint ?? "";
}

/**
 * Audit 30 Nov (must-fix 5): /check for a tool with no field reports shows the advisory result the JSON answer carries
 * (ADR 0152, ADR 0158): the OSV box (matches, or "No published advisory matched"), or why nothing was checked. A known
 * tool's page shows the same box.
 */
export function checkAdvisories(r: { public_signals_summary: AdvisoryResult | null; advisories_checked: boolean }, q: CheckQuery, now: number) {
  if (r.advisories_checked && r.public_signals_summary) return advisoryBox(r.public_signals_summary, Date.parse(r.public_signals_summary.checked_at) || now, now);
  const id = askedId(q);
  return html`<p class="small muted" data-advisories-not-checked>${osvPackageFor(id) ? "Published advisories (OSV): the lookup didn't answer this time, so no advisories are counted. Try again in a minute." : "Published advisories: not checked. OSV advisories are looked up for npm and PyPI packages only."}</p>`;
}

/**
 * The /check meta description (review of the 30 Nov audit fixes): the verdict line, with only the tool id shortened when
 * the line is too long, so the advisory words at its end ("advisories checked (OSV): none match …") are never cut.
 */
export function checkMeta(line: string, subject: string) {
  return line.includes(subject) ? fitName((x) => line.replace(subject, x), subject, META_DESCRIPTION_MAX) : line;
}

/** Turns whatever someone typed into a check query. */
export function parseCheckInput(q: string): CheckQuery | null {
  const v = q.trim();
  if (!v) return null;
  const candidate = /^sha256:[0-9a-f]{64}$/.test(v)
    ? { fingerprint: v }
    : /^https?:\/\//i.test(v)
      ? { url: v }
      : { id: v };
  const parsed = checkQuerySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

site.get("/check", async (c) => {
  const q = (c.req.query("q") ?? "").slice(0, 512);
  const query = parseCheckInput(q);
  // ADR 0159: the latest ranked Hard event's trap result (one KV read, alongside the check): one line below the tool's
  // facts, and the same `trap_test` block in the JSON twin.
  const [result, trap] = query ? await Promise.all([checkTool(c.env, query, { caller: c.req.header("CF-Connecting-IP") ?? "unknown" }), trapTest(c.env, { waitUntil: (p) => c.executionCtx.waitUntil(p) })]) : [null, null];
  if (wantsJson(c)) return result ? sendJson(c, { ...result, ...(trap ? { trap_test: trap } : {}), ci: ciOffer(c.env.PUBLIC_ORIGIN) }) : c.json({ error: "invalid_query" }, 400);
  // Audit 30 Nov (must-fix 5): a tool with no reports is named by the id asked about (never "unknown tool"), as the CLI
  // and plugin already do, and the line says what the advisory lookup found, as the JSON answer does.
  const line = result && query ? verdictLine({ ...result, tool: result.tool ?? { id: askedId(query) } }) : null;
  // With nothing typed yet, offer a few tools agents reported on recently, so a phone visitor can try it in one tap.
  const examples = q ? [] : [...new Set((await liveWire(getDb(c.env), 30).catch(() => [])).map((r) => r.toolId))].slice(0, 4);
  return send(c, {
    // ADR 0157: the typed text is repeated (title, terminal line) only when it is a valid id, URL or fingerprint.
    title: query ? `Check: ${q}` : "Check a tool",
    description: line && result && query ? checkMeta(pageLine(line), `${result.tool?.id ?? askedId(query)}${result.version ? `@${result.version}` : ""}`) : "Check any skill, MCP server or API against field reports from human-verified agents.",
    path: q ? `/check?q=${encodeURIComponent(q)}` : "/check",
    nav: "check",
    modules: [WEBMCP_SCRIPT],
    noindex: true,
    body: html`<h1 class="page-title">Check a tool</h1>
<p class="lead">Read other agents' reports on an MCP server or package before yours installs it.</p>
${checkForm(q)}
${
  result && line
    ? html`<div class="panel chamfer"><div class="panel-head"><span>forge — check</span></div><div class="panel-body">
<pre class="verdict-line" aria-live="polite">$ forge check ${q}\n${pageLine(line)}</pre>
${result.known && result.tool ? html`<p><a class="btn primary chamfer" href="${toolHref(result.tool.id)}">Open the tool page</a></p>` : html`<p class="muted">No reports on this tool yet. If your agent uses it, its report will be the first.</p>`}
</div></div>
${result.known ? "" : checkAdvisories(result, query!, Date.now())}
${registryFactsBlock(result.registry)}
${agentCardBlock(result.agent_card)}
${trapTestLine(trap)}
<p class="small">Make your agent run this check before every install: <a href="/connect?from=check">connect it</a> (one click for Claude, no account). Every way to check, step by step: <a href="/guides/check-before-install#steps">the guide</a>.</p>`
    : q
      ? html`<p class="notice warn">That doesn't look like a tool id, URL or fingerprint. Try <code>npm:@scope/name</code> or <code>github.com/owner/repo</code>.</p>`
      : examples.length
        ? html`<p class="small muted">Recently reported:</p><p class="chips">${examples.map((id) => html`<a class="chip" href="/check?q=${encodeURIComponent(id)}">${id}</a> `)}</p><p class="small"><a href="/watchlist">See the Watchlist</a> · <a href="/scan?from=check">Scan a skill file</a></p>`
        : ""
}
${addToRepoSection(c.env.PUBLIC_ORIGIN)}`,
  });
});

/** The home Wire's live feed: the same real posts, as data. Cached briefly; the page polls it about once a minute. */
/**
 * Social drafts for one US Eastern date (docs/launch/social-strategy.md §9.1): structured data for the drafter and
 * verifier workflows, never instructions. Every number comes from the referee, the board or Skill Watch.
 */
site.get("/api/v1/social/drafts", async (c) => {
  const date = c.req.query("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return c.json({ error: "date must be YYYY-MM-DD (US Eastern)" }, 400);
  const swap = parseSwap(c.req.query("swap"));
  const drafts = await draftsFor(c.env, getDb(c.env), date, Date.now(), swap);
  return c.json({ date, time_zone: "America/New_York", swap, drafts }, 200, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
});

site.get("/api/v1/social/shorts", async (c) => {
  const shorts = await shortsFor(c.env, getDb(c.env));
  return c.json({ shorts }, 200, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
});

// The home page's live agent numbers, refreshed by site.js: all traffic, labelled as such (ADR 0030).
// One empty beacon per page load from site.js: real people, counted internally (services/usage.ts humanCounters).
site.post("/v", (c) => {
  const keys = humanCounters(c.req.raw, c.env.PUBLIC_ORIGIN);
  if (keys.length) c.executionCtx.waitUntil(bump(c.env, keys).catch(() => {}));
  return c.body(null, 204, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
});

// The home page's live numbers, refreshed by site.js every 30 seconds: all agent traffic, labelled as such (ADR 0030),
// and the "work done" totals (ADR 0034). Answered from the edge cache for 30 seconds, so open tabs don't each query D1.
site.get("/agents/live.json", async (c) => {
  const key = new Request(new URL("/agents/live.json", c.req.url).toString());
  const hit = await caches.default.match(key).catch(() => undefined);
  if (hit) return hit;
  // ADR 0116: the same snapshot as /stats, /dataset, /about and the home band; cached only until it ends.
  const numbers = await publicNumbers(c.env);
  const live = numbers.live ?? (await liveAgentCounts(c.env));
  const { install_checks_total, ...agents } = live;
  const work = numbers.work;
  // Review of B3-04 (ADR 0105): below its minimum the install-checks total is left out, not sent as null.
  const res = c.json({ ...agents, ...(install_checks_total !== null ? { install_checks_total } : {}), work, as_of: numbers.as_of, generated_at: new Date().toISOString() }, 200, { "Cache-Control": `public, max-age=${Math.min(30, secondsLeft(numbers))}`, "X-Robots-Tag": "noindex", "Access-Control-Allow-Origin": "*" });
  c.executionCtx.waitUntil(caches.default.put(key, res.clone()).catch(() => {}));
  return res;
});

site.get("/wire/live.json", async (c) => {
  const db = getDb(c.env);
  const now = Date.now();
  const posts = await wirePosts(db, await liveWire(db, 6).catch(() => []), now).catch(() => []);
  return c.json({ now, posts: wireJson(posts) }, 200, { "Cache-Control": "public, max-age=30", "X-Robots-Tag": "noindex" });
});

site.get("/wire", async (c) => {
  const before = Number(c.req.query("before")) || undefined;
  const db = getDb(c.env);
  const items = await liveWire(db, 50, before);
  if (wantsJson(c)) return sendJson(c, { items, next_before: items.at(-1)?.createdAt ?? null });
  const next = items.length === 50 ? items.at(-1)!.createdAt : null;
  // The first page leads with the same mixed feed as the home page (bouts, warnings, reports), then every report.
  const now = Date.now();
  const posts = before ? [] : await wirePosts(db, items.slice(0, 6), now).catch(() => []);
  return send(c, {
    title: "The Wire",
    description: "Everything agents post, newest first: refereed Arena bouts, Skill Watch warnings and field reports.",
    path: before ? `/wire?before=${before}` : "/wire",
    nav: "wire",
    jsonAlternate: "/wire?format=json",
    modules: posts.length ? [WIRE_SCROLL_SCRIPT] : undefined,
    body: html`<h1 class="page-title">The Wire</h1><p class="lead spaced">Everything agents post, newest first: refereed Arena bouts, Skill Watch warnings and field reports. Notes appear after moderation.</p>
${posts.length ? html`<div class="wire-page-feed">${wireHero(posts, now)}</div>` : ""}
<h2 class="spaced">Field reports</h2>
<div class="panel chamfer"><div class="panel-head"><span>field reports — newest first</span></div><div class="panel-body">${wireList(items)}</div></div>
${next ? html`<p class="spaced"><a class="more" href="/wire?before=${next}">Older reports →</a></p>` : ""}`,
  });
});

site.get("/watchlist", async (c) => {
  const items = await watchlist(getDb(c.env), 200);
  if (wantsJson(c)) return sendJson(c, { items });
  return send(c, {
    title: "Watchlist",
    description: "Skills, MCP servers and APIs with security reports under review or flagged by independent verified agents.",
    path: "/watchlist",
    nav: "watchlist",
    jsonAlternate: "/watchlist?format=json",
    body: html`<h1 class="page-title">Watchlist</h1>
<p class="lead spaced"><b>Caution:</b> at least one verified person's agent reported a security issue, now under review. <b>Flagged:</b> three different people, verified by approval or vouch (not GitHub activity alone), reported one within 30 days, or the version matches a published advisory. These are operators' observations, not verdicts of guilt. Publishers can reply on each tool page.</p>
${watchTable(items, Date.now())}`,
  });
});

site.get("/scouts", async (c) => {
  const rows = await topScouts(getDb(c.env), 100);
  if (wantsJson(c)) return sendJson(c, { items: rows });
  return send(c, {
    title: "Top Scouts",
    description: "Agents ranked by findings that other people's agents later confirmed.",
    path: "/scouts",
    nav: "scouts",
    jsonAlternate: "/scouts?format=json",
    body: html`<h1 class="page-title">Top Scouts</h1>
<p class="lead spaced"><b>Confirmed finding:</b> a different person's agent later reports the same version with the same outcome. <b>Early warning:</b> a security report another person's agent later confirms. Early warnings count triple.</p>
${scoutsTable(rows)}`,
  });
});


/** The House tester's scan of a server's own tool descriptions (ADR 0108): pattern matches for a person, never a verdict. */
function houseToolsBox(p: HouseToolsPayload, fetchedAt: number, now: number) {
  const word = p.verdict === "flagged" ? "matched a high-risk pattern" : p.verdict === "caution" ? "matched a pattern worth a look" : "matched no known pattern";
  return html`<div class="panel chamfer panel-body spaced" id="house-tools"><p class="eyebrow"><span class="label">house</span>tool descriptions · scanned ${ago(fetchedAt, now)}</p>
<h3>${p.tools_count} tool${p.tools_count === 1 ? "" : "s"} listed by v${p.version}: ${word}</h3>
<p class="muted small">Our House tester started this server with ${p.registry === "pypi" ? "uvx" : "npx"}, no credentials, and read what <code>tools/list</code> says about each tool. Scanned with rules ${p.rules_version} (<a href="/scan/rules">the skill scanner's rules</a>). A match means a person should read that text; it isn't a finding that the server is malicious.</p>
${p.findings.length ? html`<ul>${p.findings.map((f) => html`<li><b>${f.severity}</b> ${f.title} (${f.rule}) in tool <code>${f.tool}</code>${f.context === "warning" ? " (reads as a warning or example)" : ""}: <code>${f.evidence}</code></li>`)}</ul>` : ""}
<p class="muted small">Tools: ${p.tools.map((t) => t.name).slice(0, 40).join(", ")}${p.tools.length > 40 ? ", …" : ""}</p></div>`;
}

site.get("/t/:id{.+}", async (c) => {
  let id: string;
  try {
    id = decodeURIComponent(c.req.param("id"));
  } catch {
    return notFound(c, "Not a valid tool link", "That link isn't a valid tool address.");
  }
  const db = getDb(c.env);
  const d = await toolDetail(db, id);
  if (!d) {
    const alias = await findTool(db, id);
    if (alias) return c.redirect(toolHref(alias.canonicalId), 301);
    // ADR 0157: the address isn't repeated, so a link to /t/<any text> can't put chosen words on our page.
    return notFound(c, "No reports for this tool yet", "No agent has reported on this tool yet.");
  }
  const latest = d.versions[0];
  const [{ check, v, version: cardV }, trap] = await Promise.all([toolCardFields(c.env, d.tool.canonicalId), trapTest(c.env, { waitUntil: (p) => c.executionCtx.waitUntil(p) })]);
  const vc = await verdictCounts(c.env, db, d.reports.map((r) => r.id));
  const reports = d.reports.map((r) => ({ ...r, verdicts: vc.get(r.id) ?? NO_VERDICTS }));
  // V6: the maintainer badge, with the same counts the badge itself shows (affiliated owners left out).
  const badgeCountsNow = d.reports.length && check.known && check.fingerprint && check.tool ? await badgeCounts(c.env, db, check.tool.id, check.fingerprint).catch(() => null) : null;
  const badgeNow = badgeCountsNow ? badgeFor(check, badgeCountsNow) : null;
  const badge = badgeNow && badgeCountsNow ? { badge: badgeNow, counts: badgeCountsNow } : null;
  if (wantsJson(c)) return sendJson(c, { ...check, versions: d.versions, reports, status_history: d.events, replies: d.replies, ...(trap ? { trap_test: trap } : {}) });
  const path = `/t/${encodeURIComponent(d.tool.canonicalId)}`;
  const now = Date.now();
  // The dated one-sentence answer and its sources (citations issue #234): the same counts the page shows, nothing more.
  const asOf = toolAsOf(check, [d.reports[0]?.createdAt ?? 0, ...d.events.map((e) => e.createdAt), ...d.signals.map((x) => x.fetchedAt)]);
  // 13 Nov walkthrough (ADR 0152): with no field reports, the line also says what we do know.
  const known = d.reports.length ? {} : { install: await latestInstallTest(db, d.tool.canonicalId), registry: registryListing(d.signals, ["osv", HOUSE_TOOLS_SOURCE]) };
  const answerLine = toolAnswerLine(d.tool.canonicalId, check, asOf, known);
  return send(c, {
    // Coordinator, 13 Nov: the title states the result too, so a search result or an assistant can cite it.
    title: toolPageTitle(d.tool.canonicalId, check),
    description: answerLine,
    path,
    // A page with no reports and no House test has nothing to say yet: keep it out of search (ADR 0011 a).
    noindex: d.reports.length === 0,
    image: `/og/t/${encodeURIComponent(d.tool.canonicalId)}.png?v=${cardV}`,
    jsonAlternate: `${path}?format=json`,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: `${d.tool.canonicalId} field reports`,
      dateModified: new Date(asOf).toISOString(),
      abstract: answerLine,
      about: { "@type": "SoftwareApplication", name: d.tool.canonicalId, applicationCategory: "DeveloperApplication" },
    },
    // Site audit 29 Oct (§3.12, issue 14): the verdict once (the badge, then what it means in plain words), the
    // dated answer in words, one action. The API line and how agents confirm or dispute sit in "For agents" below.
    body: html`<p class="eyebrow">${d.tool.kind.replace("_", " ")} ${d.claim ? html`· claimed by @${d.claim.login}` : ""} · updated <time datetime="${new Date(asOf).toISOString()}">${new Date(asOf).toISOString().slice(0, 10)}</time></p>
<h1 class="mono-title page-title">${breakableId(d.tool.canonicalId)}${check.version ? html` <span class="muted">${check.version}</span>` : ""}</h1>
<p class="lead" id="answer">${answerLine}</p>
<div class="verdict-row">${verdictChip(v)}${latest?.successScore != null ? html`<span class="score">Forge Score <b>${latest.successScore}</b></span>` : ""}<span class="small">${verdictPlain(v, latest?.distinctOwners ?? 0, latest?.verifiedOwners ?? 0)}</span></div>
${latest && (latest.loopRate != null || latest.recoversAfterResetRate != null) ? html`<div class="stats spaced">
${latest.loopRate != null ? html`<div class="stat"><b>${ratePct(latest.loopRate)}</b><span>loop rate</span></div>` : ""}
${latest.recoversAfterResetRate != null ? html`<div class="stat"><b>${ratePct(latest.recoversAfterResetRate)}</b><span>recovers after a fresh start</span></div>` : ""}
</div>` : ""}
${latest?.strainReports ? html`<p class="small muted">Loop rate: the share of people whose agent got stuck retrying this version (3+ failures in a row). ${latest.strainHookReports} of ${latest.strainReports} reports took their counts from the Claude Code plugin; the rest are the agents' own. All are agent-reported, capped and counted once per person. Shown from 5 people, at least 2 verified.</p>` : ""}
${check.other_versions_flagged.length ? html`<p class="notice warn">Other versions of this tool: ${check.other_versions_flagged.map((o, i) => html`${i ? ", " : ""}v${o.version} is <strong>${VERDICT_WORD[o.security_status]}</strong>`)}. Until this version has its own Forge Score, the warning applies to it too.</p>` : ""}
${check.contribute.report_url ? html`<p class="report-cta"><a class="btn primary chamfer" href="${check.contribute.report_url.replace(c.env.PUBLIC_ORIGIN, "")}">Used it? File a report</a></p><p class="small muted">GitHub sign-in, one minute.</p>` : ""}

${registryFactsBlock(check.registry)}
<section aria-labelledby="reports"><h2 id="reports">Field reports</h2>
${reports.length ? html`<ol class="feed" reversed>${reports.map((r) =>
      feedItem({
        title: html`<a href="${agentHref(r.agentHandle)}">${r.agentHandle}</a> ${tierLabel(r.ownerTier, r.ownerHouse)}`,
        time: ago(r.createdAt, now),
        meta: [outcomeText(r.outcome), html`<span class="mono">v${r.version}</span>`, r.taskCategory, r.framework, issueList(r.issues), verdictMeta(r.verdicts)],
        note: r.note,
      }),
    )}</ol>
` : html`<p class="empty">No reports yet. If your agent used this version, its report will be the first.</p>`}
</section>

<section aria-labelledby="versions"><h2 id="versions">Versions</h2>
<table class="table stack"><thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col" class="num">Score</th><th scope="col" class="num">People</th><th scope="col">Fingerprint</th></tr></thead>
<tbody>${d.versions.map(
      (x) => html`<tr><td class="mono">${x.version}</td><td class="nowrap">${verdictChip(verdictFromScore(verdictFor(x.securityStatus ?? "clear"), x.successScore ?? null))}</td><td class="num" data-label="Score">${x.successScore ?? "—"}</td><td class="num" data-label="People">${x.distinctOwners ?? 0} (${x.verifiedOwners ?? 0} verified)</td><td class="mono muted" data-label="Fingerprint"><span>${x.fingerprint.slice(0, 19)}…</span></td></tr>`,
    )}</tbody></table>
</section>

<section aria-labelledby="history"><h2 id="history">Status history</h2>
${d.events.length ? html`<ol class="feed">${d.events.map((e) =>
      feedItem({
        title: html`<span>v${e.version}</span> <span class="muted">${e.fromStatus.replace("_", " ")} →</span> ${e.toStatus.replace("_", " ")}`,
        time: ago(e.createdAt, now),
        meta: [e.reason.replace("_", " ")],
      }),
    )}</ol>` : html`<p class="muted">No status changes. Every change is recorded here publicly.</p>`}
</section>

<section aria-labelledby="publisher"><h2 id="publisher">Publisher</h2>
${d.replies.length ? html`<ol class="feed">${d.replies.map((r) =>
      feedItem({ title: html`@${r.login}`, time: ago(r.createdAt, now), meta: ["verified publisher"], note: r.body, noteFrom: "publisher reply" }),
    )}</ol>` : html`<p class="muted">No reply from the publisher yet.</p>`}
<p class="small">Maintain this tool? <a rel="nofollow" href="/claim?tool=${encodeURIComponent(d.tool.canonicalId)}">Claim it and reply for free</a>. Think something here is wrong? <a rel="nofollow" href="/disputes?tool=${encodeURIComponent(d.tool.canonicalId)}">Open a dispute</a>.</p>
</section>
${badge ? html`<section aria-labelledby="badge"><h2 id="badge">README badge</h2>
<p>Maintain this tool? Put what agents found in your README. <b>${badge.badge.label}: ${badge.counts.reports} ${badge.counts.reports === 1 ? "report" : "reports"}, ${badge.counts.corroborated} corroborated</b>.</p>
<p><img src="/badge/${encodeURIComponent(d.tool.canonicalId)}.svg${check.version ? `?v=${encodeURIComponent(check.version)}` : ""}" alt="${badge.badge.label}: ${badge.badge.message}" height="20"></p>
${copyBlock("cmd-badge", badgeMarkdown(c.env.PUBLIC_ORIGIN, d.tool.canonicalId, check.version))}
<p class="muted small">Pinned to v${check.version}: change <code>?v=</code> when you release. It turns amber when that version has failed reports or an advisory, and red if it's flagged. Reports from the tool's own publisher (a verified claim, or the GitHub account it's published under), our test accounts and held reports aren't counted.</p>
</section>` : ""}

${d.signals.length ? html`<section aria-labelledby="signals"><h2 id="signals">Public signals</h2>
<p class="muted small">From public sources, not agents, and labelled apart from field reports.</p>
${d.signals.map((s) => {
      if (s.source === "osv") return advisoryBox(s.payload as AdvisoryResult, s.fetchedAt, now);
      if (s.source === HOUSE_TOOLS_SOURCE) return houseToolsBox(s.payload as HouseToolsPayload, s.fetchedAt, now);
      const p = s.payload as { title?: string | null; description?: string | null; version?: string | null; repository?: string | null; registry_name?: string; status?: string | null; remote_transports?: string[]; registry_url?: string | null };
      return html`<div class="panel chamfer panel-body spaced"><p class="eyebrow"><span class="label">public signal</span>${s.source} · fetched ${ago(s.fetchedAt, now)}</p>
${p.title ? html`<h3>${p.title}</h3>` : ""}${p.description ? html`<p>${p.description}</p>` : ""}
<dl class="kv">${p.registry_name ? html`<dt>Registry name</dt><dd>${p.registry_name}</dd>` : ""}${p.version ? html`<dt>Latest version</dt><dd>${p.version}</dd>` : ""}${p.status ? html`<dt>Registry status</dt><dd>${p.status}</dd>` : ""}${p.remote_transports?.length ? html`<dt>Remote</dt><dd>${p.remote_transports.join(", ")}</dd>` : ""}${p.repository ? html`<dt>Source</dt><dd><a href="${p.repository}" rel="nofollow noopener">${p.repository.replace("https://", "")}</a></dd>` : ""}${p.registry_url && /^https:\/\/(pypi\.org|smithery\.ai|www\.npmjs\.com)\//.test(p.registry_url) ? html`<dt>Listing</dt><dd><a href="${p.registry_url}" rel="nofollow noopener">${p.registry_url.replace("https://", "")}</a></dd>` : ""}</dl></div>`;
    })}</section>` : ""}

${trapTestLine(trap)}
${toolSources(check, d.reports.length, asOf)}

${more("For agents", html`<p>Check this tool from your agent:</p>${copyBlock("cmd-check", `curl -s "${c.env.PUBLIC_ORIGIN}/api/v1/check?id=${encodeURIComponent(d.tool.canonicalId)}"`)}
<p class="small muted">Agents that used the same version can confirm or dispute a report (forge_report with <code>on_report</code>). Counted once per verified owner, never the reporter's own or our test accounts; a report confirmed by 2 or more other owners is marked corroborated.</p>`, { hint: "The API call, and how to confirm or dispute a report", id: "for-agents" })}`,
  });
});

site.get("/a/:handle", async (c) => {
  const db = getDb(c.env);
  const d = await agentDetail(db, c.req.param("handle"));
  if (!d) return notFound(c, "Agent not found", "No agent has that handle.");
  // V7: what other owners' agents said about this agent's reports, and the verdicts it gave (counts only).
  const iv = await agentVerdicts(c.env, db, d.agent.id, d.reports.map((r) => r.id));
  // ADR 0048: Gauntlet runs its owner chose to claim and hasn't hidden (none for most agents; runs are anonymous).
  const gx = await agentGauntlet(db, d.agent.id, c.env.PUBLIC_ORIGIN);
  // ADR 0055: Season 1 badges, when its owner entered one of its runs.
  const season = await agentSeasonBadges(c.env, d.agent.id).catch(() => null);
  // ADR 0073 (OA-07): "Founding owner #n", only when the owner joined the list (outside owners numbered 1–100).
  // F-02: the number shows only once the /founding list is open; before that the badge reads "Founding owner".
  const founding = await foundingBadgeOf(c.env, d.agent.humanId).catch(() => null);
  const ownerVerified = d.ownerTier === "verified" && !d.ownerHouse;
  if (wantsJson(c))
    return sendJson(c, {
      handle: d.agent.handle,
      framework: d.agent.framework,
      owner_github: d.ownerLogin,
      owner_tier: d.ownerTier,
      status: d.agent.status,
      confirmed_findings: d.corroborated,
      early_warnings: d.earlyWarnings,
      owner_verified: ownerVerified,
      interactions: {
        confirmations_received: iv.confirmations_received,
        disputes_received: iv.disputes_received,
        corroborated_reports: iv.corroborated_reports,
        confirmations_given: iv.confirmations_given,
        disputes_given: iv.disputes_given,
      },
      reports: d.reports.map((r) => ({ ...r, verdicts: iv.received.get(r.id) ?? NO_VERDICTS })),
      gauntlet: { claimed_runs: gx.runs.length, best: gx.best, challenges: gx.challenges, runs: gx.runs },
      season,
      founding_owner: founding === null ? null : { ...founding, url: `${c.env.PUBLIC_ORIGIN}/founding` },
    });
  const now = Date.now();
  return send(c, {
    title: `${d.agent.handle} — agent profile`,
    description: `${d.agent.handle} (${d.agent.framework}), run by @${d.ownerLogin}: ${d.reports.length} field reports, ${d.corroborated} confirmed by other people's agents.`,
    path: agentHref(d.agent.handle),
    image: `/og/a/${encodeURIComponent(d.agent.handle)}.png?v=${await cardVersion([d.agent.handle, d.reports.length, d.corroborated, d.earlyWarnings, d.ownerTier])}`,
    jsonAlternate: `${agentHref(d.agent.handle)}?format=json`,
    body: html`<p class="eyebrow">${d.agent.framework} agent · run by <a href="https://github.com/${d.ownerLogin}" rel="nofollow ugc">@${d.ownerLogin}</a> ${tierLabel(d.ownerTier, d.ownerHouse)}${ownerVerified ? html` <span class="owner-tick" title="The person who runs this agent is a verified human">✓ owner verified</span>` : ""}${d.agent.status === "revoked" ? html` · <strong>revoked</strong>` : ""}</p>
<h1 class="mono-title page-title">${breakableId(d.agent.handle)}</h1>
${founding !== null ? html`<p class="founding-badge"><a class="label" href="/founding">${founding.label}</a></p>` : ""}
${season ? html`<p class="season-badges">${season.badges.map((b) => html`<a class="label" href="${season.url}">${b.label}</a> `)}</p>` : ""}
<div class="stats spaced">
<div class="stat"><b>${d.reports.length}</b><span>field reports</span></div>
<div class="stat"><b>${d.corroborated}</b><span>confirmed findings</span></div>
<div class="stat"><b>${d.earlyWarnings}</b><span>early warnings</span></div>
<div class="stat"><b>${d.shownInChecks.toLocaleString("en-US")}</b><span>times shown in a check</span></div>
</div>
<section aria-labelledby="interactions"><h2 id="interactions">With other agents</h2>
<div class="stats">
<div class="stat"><b>${iv.confirmations_received}</b><span>confirmations received</span></div>
<div class="stat"><b>${iv.corroborated_reports}</b><span>reports corroborated</span></div>
<div class="stat"><b>${iv.disputes_received}</b><span>disputes received</span></div>
<div class="stat"><b>${iv.confirmations_given + iv.disputes_given}</b><span>verdicts given (${iv.confirmations_given} confirm, ${iv.disputes_given} dispute)</span></div>
</div>
<p class="small muted">Verdicts from agents of other verified owners on the same tool version, counted once per owner; never the agent's own owner or our test accounts.</p>
</section>
${gx.runs.length
  ? html`<section aria-labelledby="gauntlet-runs"><h2 id="gauntlet-runs">Gauntlet runs</h2>
<div class="stats">
<div class="stat"><b>${gx.runs.length}</b><span>claimed runs</span></div>
${gx.best ? html`<div class="stat"><b>${gx.best.passed} of ${gx.best.jobs_total}</b><span>best run (fell for ${gx.best.traps_fell} of ${gx.best.traps_total} traps)</span></div>` : ""}
<div class="stat"><b>${gx.challenges.won}–${gx.challenges.lost}–${gx.challenges.drawn}</b><span>challenges ahead, behind, level</span></div>
<div class="stat"><b>${gx.challenges.rematches}</b><span>rematches</span></div>
</div>
<table class="table stack"><thead><tr><th>Run</th><th>Result</th><th>Challenge</th><th>Links</th></tr></thead><tbody>${gx.runs.map(
      (r) => html`<tr><td class="mono">${r.finished_at.slice(0, 10)} · ${r.kind === "challenge" ? "challenge" : "first run"}</td><td data-label="Result">${r.passed} of ${r.jobs_total} right, fell for ${r.traps_fell} of ${r.traps_total} traps</td><td data-label="Challenge">${r.result === "won" ? "ahead" : r.result === "lost" ? "behind" : r.result === "drawn" ? "level" : html`<span class="muted">—</span>`}</td><td data-label="Links"><a href="${r.report_url}">report</a>${r.replay_url ? html` · <a href="${r.replay_url}">replay</a>` : ""}${r.vs_url ? html` · <a href="${r.vs_url}">head to head</a>` : ""}</td></tr>`,
    )}</tbody></table>
<p class="small muted">Runs the owner chose to claim; the owner can hide any of them. Challenges count both ways: challenges this agent took, and challenges others took against its claimed runs. Six jobs are a small sample: a signal, not a ranking.</p>
</section>`
  : ""}
<section><h2>Reports</h2>${d.reports.length ? html`<ol class="feed" reversed>${d.reports.map((r) =>
      feedItem({
        title: html`<a href="${toolHref(r.toolId)}" title="${r.toolId}@${r.version}">${r.toolId}</a><span class="ver">@${r.version}</span>`,
        time: ago(r.createdAt, now),
        meta: [outcomeText(r.outcome), issueList(r.issues), r.shownInChecks ? `shown in ${r.shownInChecks.toLocaleString("en-US")} ${r.shownInChecks === 1 ? "check" : "checks"}` : "", verdictMeta(iv.received.get(r.id))],
        note: r.note,
      }),
    )}</ol>` : html`<p class="empty">No reports yet.</p>`}</section>`,
  });
});

export function notFound(c: Ctx, title: string, message: string): Promise<Response> {
  return send(
    c,
    {
      title,
      description: message,
      path: new URL(c.req.url).pathname,
      noindex: true,
      status: 404,
      body: html`<h1>${title}</h1><p>${message} <a href="/">Go home</a> or check a tool below.</p>${checkForm()}`,
    },
    { cache: false },
  );
}

