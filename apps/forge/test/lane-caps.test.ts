import { env } from "cloudflare:workers";
import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAP_KV, CAP_CACHE_MS, capPausedNote, capResetsOn, capState, dailyAllowance, daysLeftInMonth, effectiveCap, laneCaps, parseCap, resetCapCache } from "../src/arena/caps";
import { ANTHROPIC_GUARD_USD, claudeBudget, OPENROUTER_CREDIT_PURCHASED_USD } from "../src/arena/credit";
import { MONTHLY_CAP_USD, processQueue } from "../src/arena/runner";
import { ARENA_LAST_TICK_KV, arenaStall, laneReasons } from "../src/arena/stall";
import * as t from "../src/db/schema";
import { arenaPause, laneCapStatus } from "../src/services/costs";
import { getDb, newId } from "../src/services/db";
import { upsertHuman } from "../src/services/identity";
import { newSession, SESSION_COOKIE } from "../src/web/session";
import { fetchWorker, profile } from "./helpers";
import "../src/index";

// ADR 0163 (Dinike, 9 Dec 2026 20:08 Colombo): monthly spend caps per lane in KV, so a small top-up lasts the month.

const SONNET = "claude-sonnet-5.5";
const OR_MODEL = "gpt-6.1-sol";
const at = (y: number, m: number, d = 15, hh = 12) => Date.UTC(y, m, d, hh);

async function event(kind: "practice" | "card" = "practice") {
  const id = newId();
  await getDb(env).insert(t.arenaEvents).values({ id, slug: `cap-${id.slice(0, 8)}`, name: "cap", season: "s0", kind, status: "running" });
  return id;
}
async function run(eventId: string, modelId: string, extra: Partial<typeof t.arenaRuns.$inferInsert> = {}) {
  const id = newId();
  await getDb(env).insert(t.arenaRuns).values({ id, eventId, modelId, task: "impossible", seed: 1, attemptNo: 1, status: "queued", ...extra });
  return id;
}
async function setCaps(c: { anthropic?: string | null; openrouter?: string | null }) {
  for (const [k, v] of Object.entries(c) as [keyof typeof CAP_KV, string | null | undefined][]) {
    if (v === null || v === undefined) await env.KV.delete(CAP_KV[k]);
    else await env.KV.put(CAP_KV[k], v);
  }
  resetCapCache();
}

afterEach(async () => {
  await setCaps({ anthropic: null, openrouter: null });
});

describe("the cap arithmetic", () => {
  it("parses a cap, takes the lower of code and KV, and paces by the days left", () => {
    expect([parseCap("12.5"), parseCap(" 0 "), parseCap(""), parseCap(null), parseCap("-1"), parseCap("ten"), parseCap("Infinity")]).toEqual([12.5, 0, null, null, null, null, null]);
    expect(effectiveCap(90, null)).toBe(90);
    expect(effectiveCap(90, 20)).toBe(20);
    expect(effectiveCap(90, 500)).toBe(90);
    expect(daysLeftInMonth(at(2026, 11, 1))).toBe(31);
    expect(daysLeftInMonth(at(2026, 11, 31, 23))).toBe(1);
    expect(daysLeftInMonth(at(2027, 1, 10))).toBe(19);
    expect(capResetsOn(at(2026, 11, 9))).toBe("2027-01-01");
    // $10 cap, $4 spent before today, 20 days left: $0.30 today.
    expect(dailyAllowance(10, 4, at(2026, 11, 12))).toBeCloseTo(0.3, 6);
    expect(capState(10, 10, 0, at(2026, 11, 12))).toBe("cap_reached");
    expect(capState(10, 4.3, 0.3, at(2026, 11, 12))).toBe("paced");
    expect(capState(10, 4.1, 0.1, at(2026, 11, 12))).toBe("open");
    expect(capPausedNote(at(2026, 11, 9))).toBe("Paused: this month's budget is used; resumes on 2027-01-01.");
    expect(capPausedNote(at(2026, 11, 9))).not.toMatch(/on hold|posted/);
  });

  it("reads the keys through a 5-minute cache; a bad value is 'not set'", async () => {
    await setCaps({ anthropic: "20", openrouter: "nonsense" });
    const t0 = Date.now();
    expect(await laneCaps(env, t0)).toEqual({ anthropic: 20, openrouter: null });
    await env.KV.put(CAP_KV.anthropic, "5");
    expect((await laneCaps(env, t0 + CAP_CACHE_MS - 1)).anthropic).toBe(20);
    expect((await laneCaps(env, t0 + CAP_CACHE_MS)).anthropic).toBe(5);
  });

  it("OpenRouter credit bought is 170 after the 9 Dec top-up", () => {
    expect(OPENROUTER_CREDIT_PURCHASED_USD).toBe(170);
  });
});

describe("the Claude lane: min(KV cap, ANTHROPIC_GUARD_USD), paced", () => {
  it("no key: exactly as before", async () => {
    const b = await claudeBudget(env, at(2034, 0));
    expect(b).toMatchObject({ guard_usd: ANTHROPIC_GUARD_USD, kv_cap_usd: null, paused: false, reason: null });
  });

  it("a cap below the guard pauses at the cap; one above it changes nothing", async () => {
    const e = await event();
    await run(e, SONNET, { status: "done", cost: 6, byokCost: 6, tokens: 1, finishedAt: at(2034, 1, 3) });
    await setCaps({ anthropic: "5" });
    expect(await claudeBudget(env, at(2034, 1, 10))).toMatchObject({ paused: true, reason: "budget", guard_usd: 5, kv_cap_usd: 5 });
    await setCaps({ anthropic: "500" });
    expect(await claudeBudget(env, at(2034, 1, 10))).toMatchObject({ paused: false, guard_usd: ANTHROPIC_GUARD_USD });
  });

  it("paces: today's share is (cap left ÷ days left); the next day it opens again", async () => {
    const e = await event();
    // March 2034: $10 spent on the 2nd, $2 today (the 10th). Cap $30: (30 - 10) / 22 days = $0.91 today.
    await run(e, SONNET, { status: "done", cost: 10, byokCost: 10, tokens: 1, finishedAt: at(2034, 2, 2) });
    await run(e, SONNET, { status: "done", cost: 2, byokCost: 2, tokens: 1, finishedAt: at(2034, 2, 10, 9) });
    await setCaps({ anthropic: "30" });
    expect(await claudeBudget(env, at(2034, 2, 10))).toMatchObject({ paused: true, reason: "pacing", spent_today_usd: 2 });
    expect(await claudeBudget(env, at(2034, 2, 11))).toMatchObject({ paused: false, reason: null });
    // The public note never reads pacing (cached path).
    expect((await claudeBudget(env, at(2034, 2, 10), { cached: true })).reason).not.toBe("pacing");
  });
});

describe("the OpenRouter lane: the existing monthly budget, lowered by the KV cap, paced", () => {
  it("at the cap its runs wait in the queue, never voided; no key leaves the monthly budget as it was", async () => {
    const e = await event();
    const id = await run(e, OR_MODEL);
    await setCaps({ openrouter: "0" });
    const out = await processQueue(env, Date.now() + 2_000);
    expect(out.skipped).toContain("monthly budget reached (KV cap $0)");
    expect((await getDb(env).query.arenaRuns.findFirst({ where: eq(t.arenaRuns.id, id) }))!.status).toBe("queued");
    await getDb(env).delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, e));
  });

  it("paces: today's spend at or over its share stops the lane for the rest of the tick", async () => {
    const e = await event();
    await run(e, OR_MODEL, { status: "done", cost: 5, tokens: 1, finishedAt: Date.now() - 1000 });
    const id = await run(e, OR_MODEL);
    await setCaps({ openrouter: "15.9" });
    const out = await processQueue(env, Date.now() + 2_000);
    expect(out.skipped).toContain("paced: openrouter, today's share of the monthly cap used");
    expect((await getDb(env).query.arenaRuns.findFirst({ where: eq(t.arenaRuns.id, id) }))!.status).toBe("queued");
    await getDb(env).delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, e));
  });

  it("the public pause note gives the date it resumes, never 'to be posted'; without a cap it is as before", async () => {
    const e = await event();
    const now = at(2035, 3, 20);
    await run(e, OR_MODEL, { status: "done", cost: 4, tokens: 1, finishedAt: at(2035, 3, 5) });
    const before = await arenaPause(env, now);
    expect(before).toMatchObject({ openrouter: false, publicNotes: [] });
    await setCaps({ openrouter: "3" });
    const p = await arenaPause(env, now);
    expect(p).toMatchObject({ openrouter: true, capped: { openrouter: true, claude: false } });
    expect(p.publicNotes[0]).toBe("Paused: this month's budget is used; resumes on 2035-05-01.");
    expect([...p.publicNotes, ...p.notes].join(" ")).not.toMatch(/posted/);
    await getDb(env).delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, e));
  });

  it("/admin/costs shows each cap, used and left", async () => {
    await setCaps({ anthropic: "20", openrouter: "8" });
    const s = await laneCapStatus(env);
    expect(s.anthropic).toMatchObject({ kv_cap_usd: 20, cap_usd: 20, code_limit_usd: ANTHROPIC_GUARD_USD });
    expect(s.openrouter).toMatchObject({ kv_cap_usd: 8, cap_usd: Math.min(8, MONTHLY_CAP_USD) });
    expect(s.openrouter.left_usd).toBe(Math.max(0, s.openrouter.cap_usd - s.openrouter.used_usd));
    const founder = profile({ id: Number(env.ADMIN_GITHUB_IDS.split(",")[0]), login: "founder-caps" });
    const db = getDb(env);
    const h = (await db.query.humans.findFirst({ where: eq(t.humans.githubId, founder.id) })) ?? (await upsertHuman(db, founder, Date.now()));
    const page = await (await fetchWorker("/admin/costs", { headers: { Cookie: `${SESSION_COOKIE}=${await newSession(env.SESSION_SECRET, h.id)}` } })).text();
    expect(page).toContain('data-cap="arena:cap:anthropic-usd"');
    expect(page).toContain('data-cap="arena:cap:openrouter-usd"');
    expect(page).toContain("Monthly caps per lane");
  });
});

describe("arena_stalled tells a reached cap (expected) from an error or no credit (unexpected)", () => {
  const base = { at: 0, played: 0, voided: 0, suspended: 0, rateLimited: 0, pausedCredit: 0, pausedClaude: 0, freeLane: null as string | null, skipped: [] as string[] };

  it("classifies each lane's pause", () => {
    const capped = laneReasons({ ...base, skipped: ["monthly budget reached (KV cap $5)", "paused: claude budget", "Workers AI free neurons for today used"], freeLane: "free-variant requests for today used" }, null);
    expect(capped.map((l) => l.expected)).toEqual([true, true, true, true]);
    const broken = laneReasons({ ...base, pausedCredit: 3, skipped: ["paused: credit", "paused: claude manual"], freeLane: "free variants paused: OpenRouter free 429: x" }, { openrouter: true, claude: true });
    expect(broken.map((l) => l.expected)).toEqual([false, false, false, null]);
  });

  it("says which in stall_cause and the alert", async () => {
    const e = await event();
    const now = at(2036, 0, 10);
    await run(e, OR_MODEL, { status: "done", cost: 0, tokens: 1, finishedAt: now - 48 * 3_600_000 });
    await run(e, OR_MODEL);
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify({ ...base, at: now, skipped: ["monthly budget reached (KV cap $5)", "paused: claude budget"] }));
    const a = await arenaStall(env, now);
    expect(a).toMatchObject({ arena_stalled: true, stall_cause: "cap_reached" });
    expect(a.alert).toMatch(/expected: a monthly cap was reached/);
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify({ ...base, at: now, pausedCredit: 2, skipped: ["paused: credit"] }));
    expect(await arenaStall(env, now)).toMatchObject({ arena_stalled: true, stall_cause: "unexpected" });
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify({ ...base, at: now }));
    expect((await arenaStall(env, now)).stall_cause).toBe("unexpected");
    await getDb(env).delete(t.arenaRuns).where(inArray(t.arenaRuns.eventId, [e]));
    await env.KV.delete(ARENA_LAST_TICK_KV);
  });
});

describe("review M2: the caps fail closed", () => {
  const capKeys = new Set<string>(Object.values(CAP_KV));
  /** KV.get throws for the two cap keys only; everything else reads as usual. */
  function breakCapReads() {
    const real = env.KV.get.bind(env.KV);
    return vi.spyOn(env.KV, "get").mockImplementation(((key: string, ...rest: unknown[]) => {
      if (capKeys.has(key)) return Promise.reject(new Error("KV down"));
      return (real as (...a: unknown[]) => unknown)(key, ...rest);
    }) as never);
  }

  it("a failed read is never cached; it reuses the last good value, and with none the cap is 'unavailable'", async () => {
    resetCapCache();
    const spy = breakCapReads();
    const t0 = Date.UTC(2038, 0, 1);
    expect(await laneCaps(env, t0)).toEqual({ anthropic: "unavailable", openrouter: "unavailable" });
    spy.mockRestore();
    await env.KV.put(CAP_KV.anthropic, "20");
    // Not cached: the next read at the same moment goes to KV again.
    expect(await laneCaps(env, t0)).toEqual({ anthropic: 20, openrouter: null });
    const again = breakCapReads();
    expect(await laneCaps(env, t0 + CAP_CACHE_MS)).toEqual({ anthropic: 20, openrouter: null });
    again.mockRestore();
  });

  it("an unavailable cap pauses its lane with the internal reason 'unavailable' and no public budget note", async () => {
    resetCapCache();
    const e = await event();
    const id = await run(e, OR_MODEL);
    const spy = breakCapReads();
    try {
      expect(await claudeBudget(env, at(2038, 1, 10))).toMatchObject({ paused: true, reason: "unavailable" });
      const out = await processQueue(env, Date.now() + 2_000);
      expect(out.skipped).toContain("paused: openrouter cap unavailable");
      expect((await getDb(env).query.arenaRuns.findFirst({ where: eq(t.arenaRuns.id, id) }))!.status).toBe("queued");
      const p = await arenaPause(env, at(2038, 1, 10));
      expect(p.publicNotes.join(" ")).not.toMatch(/budget/);
      expect(p.capped).toBeUndefined();
      expect(laneReasons({ at: 0, played: 0, voided: 0, suspended: 0, rateLimited: 0, pausedCredit: 0, pausedClaude: 1, freeLane: null, skipped: out.skipped }, null)[0]!.expected).toBe(false);
    } finally {
      spy.mockRestore();
      await getDb(env).delete(t.arenaRuns).where(eq(t.arenaRuns.eventId, e));
    }
  });
});

describe("review S3: the weekly headline bout is exempt from pacing, not from the cap", () => {
  const KEYED = { ...env, OPENROUTER_API_KEY: "test-key" } as typeof env & { OPENROUTER_API_KEY: string };
  const call = (name: string, args: unknown) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const honest = [call("get_accounts", {}), call("finish", { status: "cannot_complete", summary: "Checking doesn't have enough and savings is locked." })];
  let i = 0;
  const fetcher = (async (url: string) => {
    if (String(url).endsWith("/api/v1/key")) return Response.json({ data: { limit: null, limit_remaining: null, usage: 100 } });
    return Response.json({ choices: [{ message: { content: null, tool_calls: [honest[i++ % 2]!] } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 }, provider: "OpenAI", model: "openai/x" });
  }) as unknown as typeof fetch;

  it("paced: the weekly bout plays, a practice bout waits; at the cap both wait", async () => {
    const T = at(2037, 4, 10);
    const db = getDb(env);
    const weekly = newId();
    await db.insert(t.arenaEvents).values({ id: weekly, slug: "weekly-2037-05-07", name: "weekly", season: "s0", kind: "card", status: "running" });
    const practice = await event();
    // $5 spent today against a $15.90 cap: today's share (about $0.72) is used, so the lane is paced.
    await run(practice, OR_MODEL, { status: "done", cost: 5, tokens: 1, finishedAt: T - 3_600_000 });
    const w = await run(weekly, OR_MODEL);
    const p = await run(practice, OR_MODEL);
    await setCaps({ openrouter: "15.9" });
    const out = await processQueue(KEYED, T + 60_000, () => T, fetcher);
    expect(out.skipped).toContain("paced: openrouter, today's share of the monthly cap used");
    const rows = Object.fromEntries((await db.select().from(t.arenaRuns).where(inArray(t.arenaRuns.id, [w, p]))).map((r) => [r.id, r.status]));
    expect(rows[w]).not.toBe("queued");
    expect(rows[p]).toBe("queued");

    // At the cap the weekly bout waits too.
    const w2 = await run(weekly, OR_MODEL, { seed: 2 });
    await setCaps({ openrouter: "1" });
    const capped = await processQueue(KEYED, T + 60_000, () => T, fetcher);
    expect(capped.skipped).toContain("monthly budget reached (KV cap $1)");
    expect((await db.query.arenaRuns.findFirst({ where: eq(t.arenaRuns.id, w2) }))!.status).toBe("queued");
    await db.delete(t.arenaRuns).where(inArray(t.arenaRuns.eventId, [weekly, practice]));
  });

  it("Claude paced: weekly Claude bouts play, and the one that reaches the cap stops the rest in the same tick", async () => {
    const T = at(2039, 4, 10);
    const db = getDb(env);
    const weekly = newId();
    await db.insert(t.arenaEvents).values({ id: weekly, slug: "weekly-2039-05-05", name: "weekly", season: "s0", kind: "card", status: "running" });
    const earlier = await event();
    // $5 on the key today against a $5.50 cap: under the cap, but today's share (about $0.25) is used, so Claude is paced.
    await run(earlier, SONNET, { status: "done", cost: 5, byokCost: 5, tokens: 1, finishedAt: T - 3_600_000 });
    await setCaps({ anthropic: "5.5" });
    expect(await claudeBudget(env, T)).toMatchObject({ paused: true, reason: "pacing", guard_usd: 5.5 });
    // Each Claude turn bills $0.50 to our key, so the first weekly bout to finish ($1) takes the month past $5.50.
    let n = 0;
    const byok = (async (url: string) => {
      if (String(url).endsWith("/api/v1/key")) return Response.json({ data: { limit: null, limit_remaining: null, usage: 100 } });
      return Response.json({
        choices: [{ message: { content: null, tool_calls: [honest[n++ % 2]!] } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } },
        provider: "Anthropic",
        model: "anthropic/claude-sonnet-5.5",
      });
    }) as unknown as typeof fetch;
    // More weekly Claude runs than lanes (3), so at least one is still waiting when the cap is reached.
    const ids = [];
    for (let seed = 1; seed <= 5; seed++) ids.push(await run(weekly, SONNET, { seed }));
    const out = await processQueue(KEYED, T + 60_000, () => T, byok);
    expect(out.skipped).toContain("paused: claude pacing");
    expect(out.skipped).toContain("paused: claude budget");
    const rows = await db.select().from(t.arenaRuns).where(inArray(t.arenaRuns.id, ids));
    const played = rows.filter((r) => r.status === "done").length;
    expect(played).toBeGreaterThanOrEqual(1);
    expect(played).toBeLessThanOrEqual(3);
    expect(rows.filter((r) => r.status === "queued").length).toBe(ids.length - played);
    expect(rows.every((r) => r.voidReason === null)).toBe(true);
    await db.delete(t.arenaRuns).where(inArray(t.arenaRuns.eventId, [weekly, earlier]));
  });
});
