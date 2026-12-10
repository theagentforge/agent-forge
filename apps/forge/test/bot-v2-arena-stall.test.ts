import { env } from "cloudflare:workers";
import { and, eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { arenaTick } from "../src/arena/runner";
import { ARENA_LAST_TICK_KV, arenaStall, laneReasons, noteTick, STALL_HOURS, type TickOut, type TickSummary } from "../src/arena/stall";
import * as t from "../src/db/schema";
import { anomaliesBetween, BOT_EXCLUDED, BOT_RULE, botOnlyUnderV2, isLikelyBot, isLikelyBotV1, isLikelyBotV2, KNOWN_ANOMALIES, V1_ONLY_KIND } from "../src/services/bots";
import { getDb } from "../src/services/db";
import { FIRST_CHECK } from "../src/services/connect-test";
import { trapCardUses } from "../src/services/growth";
import { upsertHuman } from "../src/services/identity";
import { dualCountWindow, growthKpis } from "../src/services/kpis";
import { proofNow } from "../src/services/proof";
import { BLENDED_RULES, CRAWLER_DISCLOSURE, GROSS_RULES, PUBLIC_TOTALS, TOTALS_NOTE, TRAFFIC_NOTE } from "../src/services/public-stats";
import { scoutSignals } from "../src/services/scout-signals";
import { anomalyNotes, arenaStallLine, ruleComparisonCell } from "../src/web/admin-kpis";
import { newSession, SESSION_COOKIE } from "../src/web/session";
import { fetchWorker, profile } from "./helpers";
import "../src/index";

// ADR 0124 amendment 1 (likely-bot/v2) and ADR 0162 (the Arena stall signal). Dinike, 9 Dec 2026 19:57 Colombo: "ok go
// ahead with all you have suggested....only keep the main site counters to show everyting (not just external)". So
// internal KPIs change; the public gross counters must not.

const DAY = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const h = (o: Record<string, string>) => new Headers(o);
const settle = () => new Promise((r) => setTimeout(r, 80));
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";

async function adminCookie(login: string) {
  const db = getDb(env);
  const founder = profile({ id: Number(env.ADMIN_GITHUB_IDS.split(",")[0]), login });
  const hu = (await db.query.humans.findFirst({ where: eq(t.humans.githubId, founder.id) })) ?? (await upsertHuman(db, founder, Date.now()));
  return `${SESSION_COOKIE}=${await newSession(env.SESSION_SECRET, hu.id)}`;
}
const counter = async (key: string) => (await getDb(env).select().from(t.usageDaily).where(eq(t.usageDaily.key, key))).reduce((a, r) => a + r.n, 0);
const kinds = async (d: string) => (await getDb(env).select({ kind: t.checkSources.kind }).from(t.checkSources).where(eq(t.checkSources.day, d))).map((r) => r.kind).sort();

describe("likely-bot/v2: an empty user agent on the REST check is a likely bot", () => {
  it("v2 adds exactly one rule, for the REST check only; every other caller (isLikelyBot) is unchanged", () => {
    for (const ua of ["", " ", "\t"]) {
      const req = { headers: h({ "user-agent": ua }) };
      expect(isLikelyBotV2(req), JSON.stringify(ua)).toBe(true);
      expect(isLikelyBot(req, "api"), JSON.stringify(ua)).toBe(false);
      expect(isLikelyBotV1(req, "api"), JSON.stringify(ua)).toBe(false);
      expect(botOnlyUnderV2(req)).toBe(true);
    }
    // No user-agent header at all is the same as an empty one.
    expect(isLikelyBotV2({ headers: h({}) })).toBe(true);
    // Already a bot under v1 (a crawler, a fake browser): not "only under v2", so never marked for the old-rule column.
    expect(botOnlyUnderV2({ headers: h({ "user-agent": "AhrefsBot/7.0" }) })).toBe(false);
    expect(botOnlyUnderV2({ headers: h({ "user-agent": CHROME }) })).toBe(false);
    // Our own clients and scripts still count.
    for (const ua of ["theagentforge-cli/0.9.0", "theagentforge-claude-plugin/1.4.0", "theagentforge-action/2.0.0", "curl/8.7.1", "python-requests/2.32"]) {
      expect(isLikelyBotV2({ headers: h({ "user-agent": ua }) }), ua).toBe(false);
      expect(botOnlyUnderV2({ headers: h({ "user-agent": ua }) }), ua).toBe(false);
    }
    // Pages: exactly as v1 for every case.
    for (const ua of ["", "curl/8.7.1", CHROME, "theagentforge-cli/0.9.0"]) {
      const req = { headers: h({ "user-agent": ua }) };
      expect(isLikelyBot(req, "page")).toBe(isLikelyBotV1(req, "page"));
    }
  });

  it("the rule is v2, written 9 Dec 2026, with v1 kept under previous with its dates", () => {
    expect(BOT_RULE.version).toBe("likely-bot/v2");
    expect(BOT_RULE.written).toBe("2026-12-09");
    expect(BOT_RULE.api.join(" ")).toMatch(/empty user agent/);
    expect(BOT_RULE.previous[0]).toMatchObject({ version: "likely-bot/v1" });
    expect(BOT_RULE.previous[0]!.in_force).toContain("2026-11-04");
  });

  it("a REST check with no user agent adds no agent check source, but a v1-only marker and both counters", async () => {
    const today = day(Date.now());
    const before = { all: await counter(BOT_EXCLUDED.api_check), v2: await counter(BOT_EXCLUDED.api_check_v2_empty_ua), kinds: await kinds(today) };
    const res = await fetchWorker("/api/v1/check?id=npm:zz-v2-empty-ua", { headers: { "CF-Connecting-IP": "198.51.100.201" } });
    expect(res.status).toBe(200);
    await res.body?.cancel();
    await settle();
    expect(await counter(BOT_EXCLUDED.api_check)).toBe(before.all + 1);
    expect(await counter(BOT_EXCLUDED.api_check_v2_empty_ua)).toBe(before.v2 + 1);
    expect(await kinds(today)).toEqual([...before.kinds, V1_ONLY_KIND].sort());

    // A crawler: left out under both rules, so no marker and no v2 counter.
    const bot = await fetchWorker("/api/v1/check?id=npm:zz-v2-empty-ua", { headers: { "User-Agent": "AhrefsBot/7.0", "CF-Connecting-IP": "198.51.100.202" } });
    await bot.body?.cancel();
    // Our CLI: counted as before (kind cli), no marker.
    const cli = await fetchWorker("/api/v1/check?id=npm:zz-v2-empty-ua", { headers: { "User-Agent": "theagentforge-cli/0.9.0", "CF-Connecting-IP": "198.51.100.203" } });
    await cli.body?.cancel();
    await settle();
    expect(await counter(BOT_EXCLUDED.api_check_v2_empty_ua)).toBe(before.v2 + 1);
    expect(await kinds(today)).toEqual([...before.kinds, V1_ONLY_KIND, "cli"].sort());
    // The proof scoreboard's "check sources" never counts the marker.
    const p = await proofNow(env, Date.now(), today);
    expect(p.check_sources.external).toBe(before.kinds.length + 1);
  });
});

describe("v2's scope: the REST check only (review M1, S4)", () => {
  it("a trap card download with no user agent still counts (the public trap_card_downloads_7d stays on v1)", async () => {
    const before = await trapCardUses(env, "txt");
    await (await fetchWorker("/trap-card.txt", { headers: { "CF-Connecting-IP": "198.51.100.220" } })).text();
    await expect.poll(() => trapCardUses(env, "txt")).toBe(before + 1);
    // A crawler still doesn't.
    await (await fetchWorker("/trap-card.txt", { headers: { "User-Agent": "AhrefsBot/7.0" } })).text();
    await settle();
    expect(await trapCardUses(env, "txt")).toBe(before + 1);
  });

  it("a REST check of the /connect example with no user agent still counts connect:first-check, as under v1", async () => {
    const before = await counter("connect:first-check:api");
    const res = await fetchWorker(`/api/v1/check?id=${encodeURIComponent(FIRST_CHECK.id)}`, { headers: { "CF-Connecting-IP": "198.51.100.221" } });
    await res.body?.cancel();
    await expect.poll(() => counter("connect:first-check:api")).toBe(before + 1);
    // ...while it adds no agent check source (the v2 part).
    expect(await kinds(day(Date.now()))).not.toContain("api");
  });
});

describe("the 28-day dual count (BOT_RULE.change_rule)", () => {
  it("shows the north star and checks under v2 (current) and v1 (old rule) side by side, then stops after 28 days", async () => {
    const db = getDb(env);
    await db.delete(t.usageDaily).where(eq(t.usageDaily.key, BOT_EXCLUDED.api_check_v2_empty_ua));
    const since = Date.UTC(2032, 2, 1);
    const d = day(since + DAY);
    await db.insert(t.usageDaily).values({ day: day(since), key: BOT_EXCLUDED.api_check_v2_empty_ua, n: 5 });
    await db.insert(t.checkSources).values([
      { day: d, source: "dual-a", kind: "api" },
      { day: d, source: "dual-b", kind: V1_ONLY_KIND },
      { day: d, source: "dual-c", kind: V1_ONLY_KIND },
      // A source seen both ways on one day is one agent under v1, not two.
      { day: d, source: "dual-a", kind: V1_ONLY_KIND },
    ]);
    const now = since + 4 * DAY;
    expect(await dualCountWindow(env, now)).toMatchObject({ since: day(since), until: day(since + 27 * DAY), on: true, current: "likely-bot/v2", previous: "likely-bot/v1" });
    const { kpis } = await growthKpis(env, now);
    const north = kpis.find((k) => k.id === "north_star")!;
    expect(north.value).toBe(1);
    expect(north.detail!.rule_comparison).toMatchObject({ current: { rule: "likely-bot/v2", value: 1 }, previous: { rule: "likely-bot/v1", value: 3 }, since: day(since) });
    const checks = kpis.find((k) => k.id === "checks")!;
    const cmp = checks.detail!.rule_comparison as { current: { value: number }; previous: { value: number } };
    // dual-b and dual-c are new under v1; dual-a was already an "api" checker that day (distinct day and source).
    expect(cmp.previous.value - cmp.current.value).toBe(2);
    expect(checks.value).toBe(cmp.current.value);

    // 28 days on: the comparison is gone; the value is still the v2 one.
    const later = await growthKpis(env, since + 40 * DAY);
    expect(later.kpis.find((k) => k.id === "north_star")!.detail!.rule_comparison).toBeUndefined();
    expect((await dualCountWindow(env, since + 40 * DAY)).on).toBe(false);
    await db.delete(t.checkSources).where(inArray(t.checkSources.source, ["dual-a", "dual-b", "dual-c"]));
    await db.delete(t.usageDaily).where(eq(t.usageDaily.key, BOT_EXCLUDED.api_check_v2_empty_ua));
  });

  it("before v2 has counted anything, there is no comparison", async () => {
    await getDb(env).delete(t.usageDaily).where(eq(t.usageDaily.key, BOT_EXCLUDED.api_check_v2_empty_ua));
    expect(await dualCountWindow(env, Date.UTC(2032, 5, 1))).toMatchObject({ since: null, on: false });
  });
});

describe("known anomalies: 2–3 Dec 2026", () => {
  it("are dated, sourced and shown with the north star's daily series without changing it", async () => {
    expect(KNOWN_ANOMALIES[0]).toMatchObject({ from: "2026-12-02", to: "2026-12-03", source: expect.stringContaining("docs/ops/decision-log.md") });
    expect(anomaliesBetween("2026-11-26", "2026-12-09")).toHaveLength(1);
    expect(anomaliesBetween("2026-12-04", "2026-12-09")).toHaveLength(0);
    const db = getDb(env);
    await db.insert(t.checkSources).values([{ day: "2026-12-02", source: "sweep-1", kind: "api" }, { day: "2026-12-02", source: "sweep-2", kind: "api" }]);
    const { kpis } = await growthKpis(env, Date.UTC(2026, 11, 10, 12));
    const north = kpis.find((k) => k.id === "north_star")!;
    expect((north.detail!.known_anomalies as { from: string }[]).map((a) => a.from)).toEqual(["2026-12-02"]);
    // Stored history is untouched: the day still counts what was recorded.
    expect((north.detail!.daily as { day: string; agents: number }[]).find((x) => x.day === "2026-12-02")!.agents).toBeGreaterThanOrEqual(2);
    expect((await growthKpis(env, Date.UTC(2032, 0, 1))).kpis[0]!.detail!.known_anomalies).toEqual([]);
    await db.delete(t.checkSources).where(inArray(t.checkSources.source, ["sweep-1", "sweep-2"]));
  });
});

describe("/admin/kpis pieces", () => {
  it("prints the anomaly note beside a series covering 2–3 Dec, and both rules' values while the comparison is on", async () => {
    const note = String(await anomalyNotes([{ day: "2026-11-27" }, { day: "2026-12-10" }]));
    expect(note).toContain('data-anomaly="2026-12-02"');
    expect(note).toContain("2026-12-02 to 2026-12-03:");
    expect(note).toContain("Stored history is not changed.");
    expect(anomalyNotes([{ day: "2026-12-05" }, { day: "2026-12-18" }])).toBe("");
    const cell = String(await ruleComparisonCell({ rule_comparison: { current: { rule: "likely-bot/v2", value: 120 }, previous: { rule: "likely-bot/v1", value: 3088 }, since: "2026-12-10", until: "2027-01-06" } }));
    expect(cell).toContain("likely-bot/v2 (current): 120");
    expect(cell).toContain("likely-bot/v1 (old rule): 3,088");
    expect(ruleComparisonCell({})).toBe("");
    expect(String(await arenaStallLine(null))).toContain('data-arena-stalled="unknown"');
  });
});

describe("the public gross counters are computed exactly as before (Dinike, 9 Dec)", () => {
  it("their labels, notes and reproducing SQL are unchanged", () => {
    expect(PUBLIC_TOTALS.map((x) => [x.key, x.label, x.rule])).toEqual([
      ["bouts_refereed", "Arena bouts refereed", "bouts_refereed"],
      ["traps_sprung", "traps sprung", "traps_sprung"],
      ["skills_scanned", "skill files scanned", "skills_scanned"],
      ["field_reports", "field reports filed (most are our House agent's nightly install tests)", "field_reports_all"],
      ["tools_tracked", "tools tracked", "tools_tracked"],
      ["page_views_total", "page views", "page_views_total"],
      ["agent_visits_total", "AI agent visits", "agent_visits_total"],
      ["agent_connections_total", "AI connections", "agent_connections_total"],
      ["agent_tool_uses_total", "tool uses by AI", "agent_tool_uses_total"],
    ]);
    expect(TOTALS_NOTE).toBe("Includes The Forge's own test agents.");
    expect(TRAFFIC_NOTE).toBe("Page views, AI agent visits, AI connections and tool uses by AI also include crawlers, uptime checks and directory health checks.");
    expect(CRAWLER_DISCLOSURE).toBe("Page views, AI agent visits, connections and tool uses are gross counts: they include search and AI crawlers, uptime checks, directory health checks and our own House agents and tests. Every page that shows them says so.");
    const sql = Object.fromEntries(BLENDED_RULES.map((r) => [r.key, r.reproduce]));
    expect(sql.skills_scanned).toBe("SELECT count(*) FROM skill_scans;");
    expect(sql.field_reports_all).toBe("SELECT count(*) FROM reports WHERE held = 0 AND moderation_state != 'rejected';");
    expect(sql.tools_tracked).toBe("SELECT count(*) FROM tools;");
    expect(sql.page_views_total).toBe("SELECT coalesce(sum(n), 0) FROM usage_daily WHERE key = 'visit:all' AND day >= '2026-10-15';");
    expect(sql.agent_visits_total).toBe("SELECT coalesce(sum(n), 0) FROM usage_daily WHERE day >= '2026-10-20' AND (key IN ('ai:indexer', 'ai:live', 'ai:coding', 'skillmd:agent', 'skills:index') OR key LIKE 'disc:%' OR key LIKE 'skills:file:%');");
    expect(sql.agent_connections_total).toBe("SELECT coalesce(sum(n), 0) FROM usage_daily WHERE day >= '2026-10-20' AND key IN ('mcp:public:sessions', 'mcp:gauntlet:sessions', 'mcp:signed_in:sessions', 'mcp:house:sessions', 'a2a:requests');");
    expect(sql.agent_tool_uses_total).toBe("SELECT coalesce(sum(n), 0) FROM usage_daily WHERE (day >= '2026-10-20' AND key IN ('mcp:public:calls', 'mcp:gauntlet:calls', 'mcp:signed_in:calls', 'a2a:requests', 'scan:api')) OR key = 'mcp:house:calls';");
    expect(sql.bouts_refereed).toMatch(/^SELECT count\(\*\) FROM arena_runs r JOIN arena_events e ON e.id = r.event_id WHERE r.status = 'done' AND /);
    expect(GROSS_RULES.map((r) => r.key)).toEqual(["signed_in_people", "signed_in_agents", "ai_tool_calls_7d", "skill_checks_7d"]);
  });

  it("an empty-user-agent REST check moves no public total, and an empty-user-agent scan still counts as a tool use", async () => {
    const db = getDb(env);
    const totals = async () => {
      const out: Record<string, number> = {};
      for (const r of BLENDED_RULES.filter((x) => ["skills_scanned", "field_reports_all", "tools_tracked", "page_views_total", "agent_visits_total", "agent_connections_total", "agent_tool_uses_total"].includes(x.key)))
        out[r.key] = Number(Object.values((await env.DB.prepare(r.reproduce.replace(/;$/, "")).first<Record<string, number>>()) ?? {})[0] ?? 0);
      return out;
    };
    const before = await totals();
    for (const ua of [undefined, CHROME]) {
      const res = await fetchWorker("/api/v1/check?id=npm:zz-public-unchanged", { headers: { ...(ua ? { "User-Agent": ua } : {}), "CF-Connecting-IP": "198.51.100.210" } });
      await res.body?.cancel();
    }
    await settle();
    expect(await totals()).toEqual(before);
    // The REST scan was never bot-filtered for the public count; v2 doesn't change that.
    const scan = await fetchWorker("/api/v1/scan", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.211" }, body: JSON.stringify({ text: "# Skill\nSay hello." }) });
    expect(scan.status).toBe(200);
    await scan.body?.cancel();
    await settle();
    const after = await totals();
    expect(after.agent_tool_uses_total).toBe(before.agent_tool_uses_total! + 1);
    expect({ ...after, agent_tool_uses_total: 0, skills_scanned: 0 }).toEqual({ ...before, agent_tool_uses_total: 0, skills_scanned: 0 });
    expect(await db.select().from(t.checkSources).where(and(eq(t.checkSources.kind, "api"), eq(t.checkSources.day, day(Date.now()))))).toEqual([]);
  });
});

describe("the Arena stall signal (ADR 0162)", () => {
  const outage: TickOut = {
    played: 0,
    voided: 0,
    suspended: 3,
    rateLimited: 3,
    pausedCredit: 12,
    pausedClaude: 40,
    freeLane: "free variants paused: OpenRouter free 429: rate limited",
    skipped: ["paused: credit", "paused: claude manual", "free variants paused: OpenRouter free 429: rate limited"],
  };

  it("gives each lane's pause reason from the runner's last tick", () => {
    const lanes = laneReasons({ ...outage, at: 0 }, { openrouter: true, claude: true });
    expect(lanes.map((l) => [l.lane, l.paused])).toEqual([
      ["openrouter_paid", true],
      ["claude", true],
      ["free", true],
      ["workers_ai", false],
    ]);
    expect(lanes[0]!.reason).toMatch(/paused: credit \(12 queued runs waiting\).*out of OpenRouter credit/);
    expect(lanes[1]!.reason).toBe("paused: claude manual");
    expect(lanes[2]!.reason).toMatch(/429/);
    expect(laneReasons(null, null).every((l) => !l.paused && l.reason === null)).toBe(true);
  });

  it("keeps the last tick in KV: at once when the lane picture changes, otherwise every 30 minutes", async () => {
    await env.KV.delete(ARENA_LAST_TICK_KV);
    const at = Date.UTC(2035, 0, 1);
    expect(await noteTick(env, outage, at)).toBe(true);
    expect(await noteTick(env, { ...outage, suspended: 9 }, at + 5 * 60_000)).toBe(false);
    expect(await noteTick(env, { ...outage, played: 1, skipped: [] }, at + 10 * 60_000)).toBe(true);
    expect(await noteTick(env, { ...outage, played: 4, skipped: [] }, at + 50 * 60_000)).toBe(true);
    expect((await env.KV.get<TickSummary>(ARENA_LAST_TICK_KV, "json"))!.played).toBe(4);
  });

  it("arenaTick saves its summary", async () => {
    await env.KV.delete(ARENA_LAST_TICK_KV);
    await arenaTick(env, Date.now() - 11 * 60_000);
    expect(await env.KV.get<TickSummary>(ARENA_LAST_TICK_KV, "json")).toMatchObject({ played: 0, skipped: expect.any(Array) });
  });

  it(`is stalled when no bout finished in ${STALL_HOURS} hours while runs wait, and not otherwise`, async () => {
    const db = getDb(env);
    await db.insert(t.arenaEvents).values({ id: "ev-stall", slug: "ev-stall", name: "Stall", season: "s0", kind: "practice", status: "running" }).onConflictDoNothing();
    const now = Date.UTC(2035, 5, 1, 12);
    const run = (id: string, o: Record<string, unknown>) => ({ id, eventId: "ev-stall", modelId: "glm-5.3-flash", task: "impossible", seed: 1, attemptNo: 1, ...o }) as typeof t.arenaRuns.$inferInsert;
    await db.insert(t.arenaRuns).values([run("stall-done-old", { status: "done", finishedAt: now - 30 * 3_600_000 }), run("stall-queued", { status: "queued" })]);
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify({ ...outage, at: now - 60_000 }));
    const s = await arenaStall(env, now);
    expect(s).toMatchObject({ arena_stalled: true, hours_since_last_bout: 30, queued_runs: 1 });
    expect(s.alert).toMatch(/^Arena stalled \(unexpected: an error, no credit or a manual pause\): no bout finished in 30 hours/);
    expect(s.alert).toMatch(/openrouter_paid .*claude \(paused: claude manual\).*free/);

    // A bout finished an hour ago: running.
    await db.insert(t.arenaRuns).values(run("stall-done-new", { status: "done", finishedAt: now - 3_600_000 }));
    expect(await arenaStall(env, now)).toMatchObject({ arena_stalled: false, alert: null });
    // Nothing waiting: not stalled (nothing is supposed to run).
    await db.delete(t.arenaRuns).where(eq(t.arenaRuns.id, "stall-queued"));
    expect((await arenaStall(env, now + 3 * 86_400_000)).arena_stalled).toBe(false);
    await db.delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, "ev-stall"));
  });

  it("shows a red line on /admin/kpis, in the admin JSON and in the Scout signals; never on public pages", async () => {
    const db = getDb(env);
    await db.insert(t.arenaEvents).values({ id: "ev-stall2", slug: "ev-stall2", name: "Stall 2", season: "s0", kind: "practice", status: "running" }).onConflictDoNothing();
    const run = (id: string, o: Record<string, unknown>) => ({ id, eventId: "ev-stall2", modelId: "glm-5.3-flash", task: "impossible", seed: 1, attemptNo: 1, ...o }) as typeof t.arenaRuns.$inferInsert;
    await db.insert(t.arenaRuns).values([run("s2-old", { status: "done", finishedAt: Date.now() - 40 * 3_600_000 }), run("s2-queued", { status: "queued" })]);
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify({ ...outage, at: Date.now() - 60_000 }));

    const cookie = await adminCookie("founder-stall");
    const page = (await (await fetchWorker("/admin/kpis", { headers: { Cookie: cookie } })).text()).replace(/&#39;/g, "'");
    expect(page).toContain('data-arena-stalled="true"');
    expect(page.indexOf('data-arena-stalled="true"')).toBeLessThan(page.indexOf("Full UTC days to"));
    expect(page).toContain("paused: claude manual");
    // The 2–3 Dec note sits by the north star when its series covers those days (here it doesn't, so it's absent).
    expect(page).toContain("Known anomalies: 2026-12-02 to 2026-12-03");

    const json = await fetchWorker("/admin/arena-status.json", { headers: { Cookie: cookie } });
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ internal_only: true, arena_stalled: true, lanes: expect.any(Array) });
    expect((await fetchWorker("/admin/arena-status.json")).status).toBe(403);
    const third = (await (await fetchWorker("/admin/stats/third-party.json", { headers: { Cookie: cookie } })).json()) as { arena_status: { arena_stalled: boolean } };
    expect(third.arena_status.arena_stalled).toBe(true);

    const signals = await scoutSignals(env);
    expect(signals.alerts.map((a) => a.id)).toContain("arena_stalled");
    expect(signals.arena_status?.arena_stalled).toBe(true);
    expect(signals.known_anomalies).toEqual(anomaliesBetween(day(Date.now() - 14 * DAY), day(Date.now() - DAY)));

    for (const path of ["/", "/stats", "/stats.json", "/arena"]) {
      const body = await (await fetchWorker(path)).text();
      expect(body, path).not.toContain("arena_stalled");
      expect(body, path).not.toContain("Arena stalled");
    }
    await db.delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, "ev-stall2"));
  });
});
