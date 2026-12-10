import { pingIndexNow } from "./services/indexnow";
import { refreshTrapTest } from "./services/trap-test";
import { refreshKev } from "./services/kev";
import { registerAgentverse } from "./agentverse";
import { OAuthProvider, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { API_VERSION } from "@forge/shared";
import { Hono } from "hono";
import { protectedApi, publicApi } from "./api";
import { auth } from "./auth";
import { addressTags } from "./services/channel-tags";
import { GAUNTLET_MCP_ROUTE, gauntletMcpHandler, PUBLIC_MCP_ROUTE, publicMcpHandler } from "./mcp-public";
import { REQUESTS_MCP_ROUTE, requestsMcpHandler } from "./mcp-requests";
import "./test-requests-api";
import "./tool-history-api";
import "./server-history-api";
import "./live-drift-api";
import { acceptingBoth, asPlainJson, wantsJsonOnly } from "./mcp-json";
import { type McpEndpoint, recordMcp } from "./services/usage";
import { type InternalComponent, internalOf } from "./services/internal";
import { identifyKey } from "./services/api-keys";
import { seedRun } from "./seed/mcp-registry";
import { seedPypiMcp } from "./seed/pypi-mcp";
import { seedSmithery } from "./seed/smithery";
import { seedReferenceServers } from "./seed/reference-servers";
import { seedAiStack } from "./seed/ai-stack";
import { refreshCatalog } from "./arena/catalog";
import { arenaTick } from "./arena/runner";
import { queueFreeLane } from "./arena/free-lane-queue";
import { rescoreTick } from "./arena/rescore-job";
import { refreshClipIndex } from "./arena/clips";
import { sweepGauntletLogs } from "./arena/gauntlet";
import { sweepInstallIds } from "./services/install-ids";
import { houseSprint } from "./arena/sprint-house";
import { writeSeasonSnapshot } from "./arena/season";
import { importSkillSeed } from "./services/skill-seed";
import { weeklyExport } from "./services/bulk-export";
import { bulkScanTick } from "./services/bulk-scan-cron";
import { censusTick } from "./services/census";
import { weeklyR2Backup } from "./services/backup";
import { sweepPendingNotes } from "./services/moderation-sweep";
import { writeSnapshot } from "./services/proof";
import { getDb } from "./services/db";
import { writeLadderSnapshot } from "./services/digest";
import { runMoltbookReplies } from "./social/moltbook-replies";
import { notFound, site } from "./web/pages";
import { onWorkerError, writePageSnapshots } from "./web/page-snapshots";
import { syncOwners } from "./services/owners";
import "./web/static-pages";
import "./web/about";
import "./web/teams";
import "./web/legal";
import "./web/publications";
import "./web/press-release";
import "./web/admin-moltbook";
import "./web/admin-kpis";
import "./web/admin-channels";
import "./web/admin-data-room";
import "./web/admin-backup";
import "./web/admin-review";
import "./web/admin-arena-panel";
import "./web/admin-arena-rescore";
import "./web/admin-arena-held";
import "./web/admin-frontier-calibration";
import "./web/arena";
import "./web/arena-fans";
import "./web/arena-proving";
import "./web/gauntlet";
import "./web/gauntlet-ci";
import "./web/guides";
import "./web/sprint";
import "./web/play";
import "./web/gauntlet-season";
import { openAsset } from "./web/scan";
import "./web/arena-agent";
import "./web/agent-index";
import "./web/arena-methodology";
import "./web/benchmark";
import "./web/benchmark-versions";
import "./web/validity";
import "./web/research-validity";
import "./web/reliability-report";
import "./web/findings-report";
import "./web/croissant";
import "./web/dataset-sample";
import "./web/dataset-spec";
import "./web/dataset-census";
import "./web/admin-tool-history";
import "./web/dataset-drift";
import "./web/live-drift";
import "./web/admin-drift-precision";
import "./web/dataset-datasheet";
import "./web/results-policy";
import "./web/history-api";
import "./web/security";
import "./web/security-thanks";
import "./web/arena-history";
import "./web/arena-clip";
import "./web/arena-failures";
import "./web/arena-fotw";
import "./web/arena-business";
import "./web/arena-answers";
import "./web/badge";
import "./web/registry";
import "./web/house-report";
import "./web/trap-card";
import "./web/connect";
import "./web/stats";
import "./web/contribute";
import "./web/dashboard";
import "./web/founding";
import "./web/welcome";
import "./web/admin-owners";
import "./web/digest-feed";
import "./web/publishers";
import "./web/request-a-test";
import "./web/og";
import "./a2a";
import "./agentverse";
import "./web/answers";
import "./web/is-it-safe";
import "./web/skills-index";
import "./web/receipt";
import "./web/openapi";
import "./web/osv-feed";
import "./web/admin-costs";
import "./web/pricing";
import "./web/admin-usage";
import "./web/admin-note-review";
import "./web/admin-claims";
import { CLAIMS_NIGHTLY_HOUR, registerClaimsInProcess, runClaimChecks } from "./services/claims";
import { CARD_PATHS } from "./web/discovery";
import { LLMS_FULL_PATH, serveLlmsFull } from "./web/llms-full";
import { forwardBusinessMail } from "./services/mail-forward";
import { CRON_POOL_DEADLINE_MS, type CronJob, runPooled } from "./services/cron-pool";
import { voidStuckPlays } from "./arena/trap-play";

// One Worker: OAuth authorization server, MCP server, REST API (MASTER_PLAN §10.2).

const app = new Hono<{ Bindings: Env }>();

// Health check: confirms the Worker is running and can reach its database.
app.get(`/api/${API_VERSION}/health`, async (c) => {
  let db: "ok" | "error" = "ok";
  try {
    await c.env.DB.prepare("SELECT 1").first();
  } catch {
    db = "error";
  }
  const ok = db === "ok";
  return c.json(
    { status: ok ? "ok" : "degraded", service: "forge", environment: c.env.ENVIRONMENT, db },
    ok ? 200 : 503,
  );
});

// ADR 0120: the claim verifier reads pages on this site in-process (no subrequest, no network).
registerClaimsInProcess((req, env, ctx) => Promise.resolve(app.fetch(req, env, ctx)));

// Build list 4 Nov, item 10: llms.txt plus the Markdown of the core pages, rendered in-process (web/llms-full.ts).
app.on(["GET", "HEAD"], LLMS_FULL_PATH, (c) => serveLlmsFull(c.env, c.executionCtx, c.req.raw, (req) => Promise.resolve(app.fetch(req, c.env, c.executionCtx as ExecutionContext))));

// Audit 30 Nov (must-fix 7): robots.txt goes through the Worker (wrangler.jsonc run_worker_first) only to add its
// charset. Answered here, before the site's middleware, so crawlers reading it add nothing to any visit or agent count.
app.get("/robots.txt", (c) => openAsset(c, "/robots.txt"));

app.route("/", publicApi);
app.route("/", auth);
app.route("/", site);
// ADR 0154: overload (D1 "overloaded" in the 13 Nov burst) answers 429 with Retry-After, never Hono's default 500.
app.onError(onWorkerError);
app.notFound((c) =>
  c.req.path.startsWith("/api/") ? c.json({ error: "not_found" }, 404) : notFound(c, "Page not found", "That page doesn't exist."),
);

export const PROTECTED_ROUTES = [
  "/mcp",
  `/api/${API_VERSION}/report`,
  `/api/${API_VERSION}/me`,
];

export function providerOptions(origin: string): OAuthProviderOptions<Env> {
  return {
    apiRoute: PROTECTED_ROUTES,
    apiHandler: protectedApi,
    defaultHandler: app,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register", // DCR, the fallback for clients without CIMD
    clientIdMetadataDocumentEnabled: true,
    // One resource covers /mcp and the REST routes, so one token works for both.
    resourceMetadata: { resource: origin, authorization_servers: [origin] },
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86_400,
  };
}

/**
 * Jobs the hourly cron (every cron but the 5-minute tick; production runs it at "17 * * * *") starts with waitUntil,
 * every hour. Exported so a test can check what runs. Each `run` logs its outcome and never rejects.
 */
export function hourlyJobs(cron: string, scheduledTime: number): { name: string; run: (env: Env) => Promise<void> }[] {
  if (cron === "*/5 * * * *") return [];
  return [
    // ADR 0159: the check answers' trap_test block, computed here so a check only reads KV. A failure keeps the last value.
    {
      name: "trap_test",
      run: (env) =>
        refreshTrapTest(env, scheduledTime).then(
          (t) => console.log("trap_test", t ? `${t.event} ${t.fell}/${t.attempts}` : "none"),
          (e) => console.error("trap_test_failed", String(e).slice(0, 200)),
        ),
    },
  ];
}

/**
 * ADR 0164: every job the hourly cron runs through its pool (services/cron-pool.ts), in order. Before 0164 each was
 * started at once with ctx.waitUntil. Exported so a test can check what runs. Each `run` logs its outcome and never
 * rejects.
 */
export function hourlyPoolJobs(env: Env, cron: string, scheduledTime: number): CronJob[] {
  if (cron === "*/5 * * * *") return [];
  const job = <T,>(name: string, start: () => Promise<T>, ok: (r: T) => unknown, logName = name): CronJob => ({
    name,
    run: () =>
      start().then(ok, (e) => {
        console.error(`${logName}_failed`, String(e).slice(0, 200));
      }),
  });
  const midnight = new Date(scheduledTime).getUTCHours() === 0;
  const jobs: CronJob[] = [
    job("arena_catalog", () => refreshCatalog(env), (n) => console.log("arena_catalog", n)),
    ...hourlyJobs(cron, scheduledTime).map((j) => ({ name: j.name, run: () => j.run(env) })),
  ];
  if (midnight) {
    jobs.push(job("proof_snapshot", () => writeSnapshot(env, scheduledTime), (r) => console.log("proof_snapshot", JSON.stringify(r))));
    // B3-09 (ADR 0103): anonymous install IDs are deleted 400 days after they were last seen.
    jobs.push(job("install_id_sweep", () => sweepInstallIds(env, scheduledTime), (r) => console.log("install_id_sweep", JSON.stringify(r))));
  }
  jobs.push(job("kev", () => refreshKev(env, scheduledTime), (r) => console.log("kev", JSON.stringify(r))));
  // ADR 0061: refresh the Agentverse listing (production, and only once the AGENTVERSE_CONNECTION secret is set).
  if (env.ENVIRONMENT === "production" && env.AGENTVERSE_CONNECTION)
    jobs.push(job("agentverse", () => registerAgentverse(env, scheduledTime), (r) => console.log("agentverse", JSON.stringify(r))));
  jobs.push(
    job("indexnow", () => pingIndexNow(env, scheduledTime), (r) => console.log("indexnow", JSON.stringify(r))),
    job("seed_reference", () => seedReferenceServers(env), (n) => n && console.log("seed_reference", n)),
    job("seed_ai_stack", () => seedAiStack(env), (n) => n && console.log("seed_ai_stack", n)),
    job("seed_run", () => seedRun(env), (r) => console.log("seed_run", JSON.stringify(r)), "seed"),
    // B3-14 (ADR 0108): the rest of the tools-tracked census. PyPI's sitemap (a few buckets an hour, only changed ones,
    // once a week) and Smithery's registry API (off until the SMITHERY_API_KEY secret is set). New names only are written.
    job("seed_pypi_mcp", () => seedPypiMcp(env, scheduledTime), (r) => "buckets" in r && console.log("seed_pypi_mcp", JSON.stringify(r))),
    job("seed_smithery", () => seedSmithery(env, scheduledTime), (r) => "pages" in r && console.log("seed_smithery", JSON.stringify(r))),
    job("clip_index", () => refreshClipIndex(env), (r) => console.log("clip_index", JSON.stringify(r))),
    job("skill_seed", () => importSkillSeed(env), (r) => console.log("skill_seed", JSON.stringify(r))),
    job("gauntlet_sweep", () => sweepGauntletLogs(env, scheduledTime), (r) => console.log("gauntlet_sweep", JSON.stringify(r))),
    // AQ-03 (ADR 0095): the week's pseudonymised bulk export for the private data room, once per ISO week.
    job("bulk_export", () => weeklyExport(env, scheduledTime), (r) => r.written && console.log("bulk_export", JSON.stringify(r))),
    // ADR 0055: Gauntlet Season 1's weekly snapshot, frozen once at the end of each season week.
    job("season_snapshot", () => writeSeasonSnapshot(env, scheduledTime), (r) => r.written && console.log("season_snapshot", JSON.stringify(r))),
    // ADR 0073: pending claims of people verified since, new owners and owner numbers (also done on each sign-in).
    job("sync_owners", () => syncOwners(env, scheduledTime), (r) => (r.promoted || r.new_owners || r.numbered) && console.log("sync_owners", JSON.stringify(r))),
    // V5: one Ranked Ladder snapshot a day (written once), so the weekly digest can show rank moves.
    job("ladder_snapshot", () => writeLadderSnapshot(env, getDb(env), scheduledTime), (r) => r.written && console.log("ladder_snapshot", JSON.stringify(r))),
    job("note_sweep", () => sweepPendingNotes(env), (r) => console.log("note_sweep", JSON.stringify(r))),
    // ADR 0166: plays stuck "running" (the request died mid-bout) become void, reason "interrupted".
    job("play_sweep", () => voidStuckPlays(env, scheduledTime), (n) => n && console.log("play_sweep", n)),
  );
  return jobs;
}

/**
 * The end of the hourly handler, in this order: the nightly claim check and the census (their promises never reject),
 * the Moltbook replies, then the bulk scan's slice and last the pool. The slice and the pool are awaited even if the
 * replies throw: a handler that ends early would cut the slice off before it saves its place, and the next hour would
 * redo the same files (ADR 0115); the pool comes after it so a long pool never does that either (ADR 0164).
 */
export async function finishHour(p: { claims: PromiseLike<unknown> | null; census: PromiseLike<unknown>; replies: () => Promise<void>; bulkScan: PromiseLike<unknown>; pooled: PromiseLike<unknown> }) {
  await p.claims;
  await p.census;
  try {
    await p.replies();
  } finally {
    await p.bulkScan;
    await p.pooled;
  }
}

/** The pool's outcome: jobs that needed more than their slot, and jobs left for the next hour (ADR 0164). */
export function logPool(r: { ran: number; slow: string[]; deferred: string[] }) {
  if (r.slow.length) console.warn("cron_pool_slow", JSON.stringify({ ran: r.ran, slow: r.slow }));
  if (r.deferred.length) console.warn("cron_pool_deferred", JSON.stringify(r.deferred));
}

// The provider's options depend on this environment's public origin, so it is built once per origin.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  /** Hourly: seed from the official MCP Registry; in the first run after midnight UTC, write the proof snapshot. */
  async scheduled(controller, env, ctx) {
    const handlerStart = Date.now();
    if (controller.cron === "*/5 * * * *") {
      // Awaited, not waitUntil: work left to waitUntil after the handler returns gets about 30 seconds, which cut each
      // tick to ~3 bouts. A Cron Trigger itself may run for 15 minutes; arenaTick stops after 10, and its lock prevents
      // overlap with the next tick.
      // B3-13 (ADR 0109): the free-model lane's practice bouts, queued before the tick plays the queue.
      try {
        const q = await queueFreeLane(env, controller.scheduledTime);
        if (q.or || q.wai) console.log("arena_free_lane_queued", JSON.stringify(q));
      } catch (e) {
        console.error("arena_free_lane_not_queued", String(e));
      }
      try {
        console.log("arena_tick", JSON.stringify(await arenaTick(env)));
      } catch (e) {
        console.error("arena_tick_failed", String(e));
      }
      // Re-scoring stored runs under the current referee, when a job is set in KV (arena/rescore-job.ts).
      try {
        const r = await rescoreTick(env);
        if (r) console.log("arena_rescore", JSON.stringify({ mode: r.mode, checked: r.checked, changed: r.changed.length, unfaithful: r.unfaithful.length, errors: r.errors.length, done: r.done }));
      } catch (e) {
        console.error("arena_rescore_failed", String(e));
      }
      return;
    }
    // ADR 0164: the heavy public pages' KV snapshots first, on a quiet database, before this hour's other work starts
    // (ADR 0154: rendered in-process one at a time). They used to render in the middle of ~20 jobs started together,
    // failed with D1 "overloaded" at :17, and visitors without a fresh snapshot got the busy page. Awaited, not
    // waitUntil: the renders together can outlast waitUntil's ~30 s.
    try {
      console.log("page_snapshots", JSON.stringify(await writePageSnapshots(env, (req) => Promise.resolve(app.fetch(req, env, ctx)))));
    } catch (e) {
      console.error("page_snapshots_failed", String(e).slice(0, 200));
    }
    // B3-11 (ADR 0112): the bulk skill scan's hourly slice (a few minutes, at most 600 files), started first and awaited
    // at the end, so it runs alongside the rest of this hour's work. Awaited, not waitUntil: it outlasts waitUntil's ~30 s.
    const bulkScan = bulkScanTick(env).then(
      (r) => r.ran && console.log("bulk_scan", JSON.stringify(r)),
      (e) => console.error("bulk_scan_failed", String(e).slice(0, 200)),
    );
    // ADR 0129: the census (House nights kept in D1, yesterday's metrics snapshot after 00:00 UTC, the day's files).
    // Awaited at the end, like the bulk scan; its promise never rejects.
    const censusRun = censusTick(env, controller.scheduledTime).then(
      (r) => console.log("census", JSON.stringify(r)),
      (e) => console.error("census_failed", String(e).slice(0, 200)),
    );
    // ADR 0120: the nightly claim check, in the first hourly run after 01:00 UTC. Awaited at the end, like the bulk scan.
    const claimsRun =
      new Date(controller.scheduledTime).getUTCHours() === CLAIMS_NIGHTLY_HOUR
        ? runClaimChecks(env, ctx, { trigger: "nightly", now: controller.scheduledTime }).then(
            (r) => console.log("claims_nightly", JSON.stringify({ run_id: r.run_id, claims: r.claims, needs_attention: r.needs_attention, refresh: r.refresh, counts: r.counts })),
            (e) => console.error("claims_nightly_failed", String(e).slice(0, 200)),
          )
        : null;
    // ADR 0164: the hourly jobs below ran all at once (each with ctx.waitUntil); now CRON_POOL_SIZE at a time, in this
    // order, and awaited at the end. Each logs its own outcome as before.
    // No new pooled job starts CRON_POOL_DEADLINE_MS after the handler began; the rest wait for the next hour.
    const pooled = runPooled(hourlyPoolJobs(env, controller.cron, controller.scheduledTime), {
      keep: (p) => ctx.waitUntil(p),
      deadline: handlerStart + CRON_POOL_DEADLINE_MS,
    }).then(logPool, (e) => console.error("cron_pool_failed", String(e).slice(0, 200)));
    ctx.waitUntil(pooled);
    // ADR 0083: the house agent's one Sprint a day (labelled house), after 09:00 UTC. Awaited, not waitUntil: a bout
    // can outlast the ~30 seconds waitUntil gets after the handler returns.
    if (new Date(controller.scheduledTime).getUTCHours() >= 9) {
      try {
        console.log("house_sprint", JSON.stringify(await houseSprint(env, controller.scheduledTime)));
      } catch (e) {
        console.error("house_sprint_failed", String(e));
      }
    }
    // B3-08 (ADR 0102): the weekly off-site copy to R2. Off (returns at once) until the BACKUPS binding is added.
    // Awaited, not waitUntil: the dump can take longer than the ~30 s waitUntil gets after the handler returns.
    if (env.BACKUPS) {
      try {
        const r = await weeklyR2Backup(env, controller.scheduledTime);
        if ("written" in r && r.written) console.log("backup_r2", JSON.stringify(r));
      } catch (e) {
        console.error("backup_r2_failed", String(e));
      }
    }
    // Answers to questions on our own Moltbook posts (ADR 0044). Awaited, not waitUntil: replies are 25 s apart, longer
    // than waitUntil allows after the handler returns. Pages are read from this Worker itself, as JSON.
    const readPage = async (path: string) => {
      const sep = path.includes("?") ? "&" : "?";
      const r = await app.fetch(new Request(`${env.PUBLIC_ORIGIN}${path}${sep}format=json`), env, ctx);
      return r.ok ? r.text() : null;
    };
    // Production only: staging shares no comments with it, and two Workers answering the same thread would double up.
    await finishHour({
      claims: claimsRun,
      census: censusRun,
      replies: async () => {
        if (env.ENVIRONMENT === "production") console.log("moltbook_replies", JSON.stringify(await runMoltbookReplies(env, readPage)));
      },
      bulkScan,
      pooled,
    });
  },
  /** Inbound mail to the five business addresses: one copy per MAIL_FORWARD_TO destination (ADR 0122). */
  async email(message, env) {
    await forwardBusinessMail(message, env);
  },
  fetch(request, env, ctx) {
    // The anonymous, read-only MCP endpoint (ADR 0017 §3) is answered before the OAuth provider, which would
    // otherwise treat it as part of the protected /mcp route.
    const url = new URL(request.url);
    // Clients that append /mcp to every MCP address: /mcp/public/mcp is the same endpoint.
    if (url.pathname === `${PUBLIC_MCP_ROUTE}/mcp`) {
      url.pathname = PUBLIC_MCP_ROUTE;
      request = new Request(url, request);
    }
    // Clients that send no Accept, or */*, on an MCP POST were refused with 406 (24 Oct check); the answer is the same
    // JSON-RPC either way, so they get the pair the MCP handler expects.
    // ADR 0123: a client that accepts JSON but not event streams gets one plain JSON body (`plainJson` below).
    let jsonOnly = false;
    if (request.method === "POST" && (url.pathname === PUBLIC_MCP_ROUTE || url.pathname === GAUNTLET_MCP_ROUTE || url.pathname === REQUESTS_MCP_ROUTE)) {
      const accept = request.headers.get("accept") ?? "";
      jsonOnly = wantsJsonOnly(accept);
      if (!accept.trim() || accept.trim() === "*/*" || jsonOnly) request = acceptingBoth(request);
    }
    const plainJson = (res: Promise<Response>) => (jsonOnly ? res.then(asPlainJson) : res);
    const path = url.pathname;
    // Usage counts (services/usage.ts): read from a copy of the body, counted only when the endpoint accepted it.
    const counted = (endpoint: McpEndpoint, res: Response | Promise<Response>, copy: Request | null, internal: InternalComponent | null = null) =>
      Promise.resolve(res).then((r) => {
        if (copy && r.status < 400) ctx.waitUntil(recordMcp(env, endpoint, copy, Date.now(), internal));
        // Refusals are logged with the JSON-RPC method and protocol version (no arguments), so they can be traced.
        else if (copy && r.status === 400)
          ctx.waitUntil(copy.json().then((b) => console.warn("mcp_400", endpoint, String((b as { method?: unknown })?.method ?? "").slice(0, 60), (request.headers.get("mcp-protocol-version") ?? "").slice(0, 20)), () => console.warn("mcp_400", endpoint, "unparsable")));
        return r;
      });
    const copyIfPost = () => (request.method === "POST" ? request.clone() : null);
    // MCP Server Cards (SEP-2127) live under each endpoint's path but are static pages, answered by the site.
    if (request.method === "GET" && CARD_PATHS.includes(path)) return app.fetch(request, env, ctx);
    // Wrong doors (Worker logs, 23 Oct: 117 GETs refused with 405 in a day). A plain GET of an MCP endpoint from a
    // browser goes to /connect, and from anything else gets the endpoint's server card; a GET asking for an event
    // stream is still the MCP handler's to answer.
    for (const route of [PUBLIC_MCP_ROUTE, GAUNTLET_MCP_ROUTE, REQUESTS_MCP_ROUTE]) {
      if (path !== route || request.method !== "GET") continue;
      const accept = request.headers.get("accept") ?? "";
      if (accept.includes("text/event-stream")) break;
      if (accept.includes("text/html")) return Response.redirect(`${env.PUBLIC_ORIGIN}${route === PUBLIC_MCP_ROUTE ? "/connect" : route === REQUESTS_MCP_ROUTE ? "/request-a-test" : "/gauntlet"}`, 302);
      return app.fetch(new Request(new URL(`${route}/server-card`, request.url), request), env, ctx);
    }
    // Our own probes (services/internal.ts), by header, User-Agent or MCP client name: counted apart, served the same.
    if (path === PUBLIC_MCP_ROUTE || path.startsWith(`${PUBLIC_MCP_ROUTE}/`)) {
      const copy = copyIfPost();
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      // ADR 0110: an API key (Authorization: Bearer forge_sk_…) is checked once per request; each check, scan, watch or
      // exposure call in it is then metered per key. A bad key is refused here; without one nothing changes.
      return identifyKey(env, request.headers).then((id) => {
        if (id.kind === "refused") return new Response(JSON.stringify(id.body), { status: id.status, headers: { "Content-Type": "application/json", ...id.headers } });
        const keyed = id.kind === "key" ? { key: id.key, ctx } : null;
        return internalOf(request).then((internal) => plainJson(counted("public", publicMcpHandler(env, ip, internal, keyed, ctx)(request, env, ctx), copy, internal)));
      });
    }
    if (path === GAUNTLET_MCP_ROUTE || path.startsWith(`${GAUNTLET_MCP_ROUTE}/`)) {
      const copy = copyIfPost();
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      // ADR 0133: the address's own tags (?client=, ?from=sprint-result) are read for the run-start counters.
      return internalOf(request).then((internal) => plainJson(counted("gauntlet", gauntletMcpHandler(env, ip, internal, addressTags(request.url))(request, env, ctx), copy, internal)));
    }
    // ADR 0131: anonymous test requests. Not counted as MCP usage: requests have their own admin-only family.
    if (path === REQUESTS_MCP_ROUTE || path.startsWith(`${REQUESTS_MCP_ROUTE}/`)) {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      return plainJson(requestsMcpHandler(env, ip)(request, env, ctx));
    }
    let provider = providers.get(env.PUBLIC_ORIGIN);
    if (!provider) {
      provider = new OAuthProvider<Env>(providerOptions(env.PUBLIC_ORIGIN));
      providers.set(env.PUBLIC_ORIGIN, provider);
    }
    // Signed-in /mcp is counted in api.ts, where the agent is known, so House sessions are kept apart (ADR 0023 §3).
    if (path !== "/mcp") return provider.fetch(request, env, ctx);
    // 433 refusals in a day from clients without a sign-in: the 401 also names the endpoint that needs none.
    return provider.fetch(request, env, ctx).then((res) => {
      if (res.status !== 401) return res;
      const headers = new Headers(res.headers);
      headers.append("Link", `<${env.PUBLIC_ORIGIN}${PUBLIC_MCP_ROUTE}>; rel="alternate"; title="no sign-in, read only"`);
      return res.text().then((text) => {
        let body: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(text);
          body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { error: "unauthorized" };
        } catch {
          body = { error: "unauthorized" };
        }
        headers.set("Content-Type", "application/json");
        headers.delete("Content-Length");
        // ADR 0056: and where a person connects an agent, the one step that filing reports needs (data, not a prompt).
        return new Response(JSON.stringify({ ...body, public_endpoint: `${env.PUBLIC_ORIGIN}${PUBLIC_MCP_ROUTE}`, connect_url: `${env.PUBLIC_ORIGIN}/connect` }), { status: 401, headers });
      });
    });
  },
} satisfies ExportedHandler<Env>;
