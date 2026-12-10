import { and, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import { freeVariantIds, NEURONS_PER_USD } from "../arena/free-lane";
import * as t from "../db/schema";
import { ANTHROPIC_GUARD_USD, ANTHROPIC_MONTHLY_LIMIT_USD, anthropicNextReset, anthropicSpendSince, anthropicSpendThisMonth, BYOK_FROM, claudeBudget, claudeByokIds, CLAUDE_PAUSED_KV, CREDIT_KV, OPENROUTER_CREDIT_PURCHASED_USD, type CreditSnapshot } from "../arena/credit";
import { getDb } from "./db";
import { readLedger } from "./llm-ledger";
import { opsMode } from "./ops-mode";
import { CAP_KV, type CapValue, capPausedNote, capResetsOn, dailyAllowance, effectiveCap, laneCaps } from "../arena/caps";
import { creditSpentSince, monthlyCap } from "../arena/runner";

// AQ-08 (ADR 0097): the cost runway guard. What the Forge costs to run each month, by source, for /admin/costs and the
// data room; and the "paused" state public Arena pages show when a model credit runs out or the month's Anthropic budget
// is nearly used. Reads only what is
// already stored (D1 and KV): it never calls a provider, so a page that shows it can't fail because a provider does.

/** ADR 0147: the Anthropic key's monthly spend limit in the Claude Console (resets on the 1st), re-exported here. */
export { ANTHROPIC_GUARD_USD, ANTHROPIC_MONTHLY_LIMIT_USD };
/** Cloudflare Workers Paid plan (MASTER_PLAN §10): the fixed monthly fee; usage above the included amounts is extra. */
export const CLOUDFLARE_PLAN_USD = 5;
/** Set by the runner when OpenRouter answers 402 (out of credit) or 403 (key limit); clears itself. */
export const OUT_OF_CREDIT_KV = "arena:out-of-credit";
export const OUT_OF_CREDIT_SECONDS = 6 * 3_600;
/** A credit reading older than this is stale and never pauses anything (the runner reads hourly while it runs). */
export const READING_FRESH_MS = 3 * 3_600_000;
export const GITHUB_BILLING_URL = "https://github.com/organizations/theagentforge/settings/billing";
export const CLOUDFLARE_BILLING_URL = "https://dash.cloudflare.com/?to=/:account/billing";

export async function noteOutOfCredit(env: Pick<Env, "KV">, status: number, now = Date.now()) {
  await env.KV.put(OUT_OF_CREDIT_KV, JSON.stringify({ at: new Date(now).toISOString(), status }), { expirationTtl: OUT_OF_CREDIT_SECONDS });
}

export interface ArenaPause {
  /** Non-Claude OpenRouter bouts: the prepaid credit is used up (OpenRouter's last reading, or a 402 in the last hours). */
  openrouter: boolean;
  /** Claude bouts: the month's Anthropic spend has reached ANTHROPIC_GUARD_USD, or Claude is paused by hand (ADR 0147). */
  claude: boolean;
  /** The admin wording (/admin/costs): which models are on hold and why it is safe. */
  notes: string[];
  /**
   * Audit 30 Nov (must-fix 6): the visitor wording on public Arena pages. Neutral: no hold, budget or credit talk, and
   * while headline bouts are paused the pages also stop promising the next one (arena.ts, arena-fotw.ts).
   */
  publicNotes: string[];
  /** ADR 0163: the lane is paused because its monthly KV cap is reached (not out of credit or by hand). */
  capped?: { openrouter: boolean; claude: boolean };
}

/** The banner every public Arena page shows while headline bouts are paused. */
export const HEADLINE_PAUSED_NOTE = "New headline bouts are paused. Published results, replays and the dataset are unaffected.";

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The pause state public Arena pages show. Never throws: if KV or D1 can't be read, it reports no pause it can't prove
 * (the runner itself fails closed on Claude).
 */
export async function arenaPause(env: Env, now = Date.now()): Promise<ArenaPause> {
  const [snap, flagRaw] = await Promise.all([
    env.KV.get<CreditSnapshot>(CREDIT_KV, "json").catch(() => null),
    env.KV.get(OUT_OF_CREDIT_KV).catch(() => null),
  ]);
  // Only a recent, successful reading counts: a stale one (the runner stopped reading) or a failed one proves nothing.
  const fresh = !!snap?.ok && snap.good_at !== null && now - snap.good_at <= READING_FRESH_MS;
  const readsEmpty = fresh && snap!.remaining !== null && snap!.remaining <= 0;
  const flagAt = (() => {
    try {
      const at = Date.parse((JSON.parse(flagRaw ?? "null") as { at?: string } | null)?.at ?? "");
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  })();
  // A 402/403 is superseded by a later fresh reading that shows credit: the pause lifts as soon as credit is back.
  const flagged = flagRaw !== null && !(fresh && snap!.remaining !== null && snap!.remaining > 0 && flagAt !== null && snap!.good_at! > flagAt);
  const outOfCredit = flagged || readsEmpty;
  // ADR 0163: a monthly cap set in KV and reached. Read only when a cap is set, so with no cap nothing changes.
  const kv = await laneCaps(env, now).catch(() => ({ anthropic: null, openrouter: null }));
  // An unreadable cap pauses the lane in the runner (review M2) but never shows a public budget note.
  const orCapReached =
    typeof kv.openrouter === "number" && (await creditSpentSince(env, Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).catch(() => 0)) >= effectiveCap(monthlyCap(now), kv.openrouter);
  const openrouter = outOfCredit || orCapReached;
  const budget = await claudeBudget(env, now, { cached: true }).catch(() => null);
  const claude = !!budget && (budget.reason === "budget" || budget.reason === "manual");
  const claudeCapReached = !!budget && budget.reason === "budget" && budget.kv_cap_usd !== null && budget.kv_cap_usd < ANTHROPIC_GUARD_USD;
  const capped = { openrouter: orCapReached && !outOfCredit, claude: claudeCapReached };
  const capNote = capPausedNote(now);
  const notes: string[] = [];
  // 13 Nov walkthrough: neutral schedule wording on public pages, no budget talk (the reasons are on /admin/costs).
  if (claude) notes.push(claudeCapReached ? `Claude bouts: ${capNote}` : `Next Claude bouts: ${day(anthropicNextReset(now))}.`);
  if (openrouter) notes.push(capped.openrouter ? `Non-Claude models: ${capNote}` : "New bouts on non-Claude models are on hold; the next date will be posted here.");
  if (notes.length) notes.push("Published results, replays and the dataset are unaffected.");
  // Headline bouts need every lab's model, so an OpenRouter pause pauses them; a Claude-only pause keeps its date line.
  // ADR 0163 (Dinike, 9 Dec): a reached monthly cap says so, with the date it resumes; never "date to be posted".
  const publicNotes = openrouter
    ? capped.openrouter
      ? [capNote, "Published results, replays and the dataset are unaffected."]
      : [HEADLINE_PAUSED_NOTE]
    : claude
      ? [claudeCapReached ? capNote : `Next Claude bouts: ${day(anthropicNextReset(now))}.`, "Published results, replays and the dataset are unaffected."]
      : [];
  // `capped` only when a cap is reached: with no cap set the object is exactly as before.
  return { openrouter, claude, notes, publicNotes, ...(capped.openrouter || capped.claude ? { capped } : {}) };
}

/** ADR 0163: each lane's KV cap for /admin/costs: the cap in force, used, left, and today's paced allowance. */
export async function laneCapStatus(env: Env, now = Date.now()) {
  const kv = await laneCaps(env, now);
  const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
  const lane = (key: string, read: CapValue, codeLimit: number, used: number, today: number) => {
    const kvCap = read === "unavailable" ? null : read;
    const cap = effectiveCap(codeLimit, kvCap);
    return {
      kv_key: key,
      kv_cap_usd: kvCap,
      /** Review M2: KV couldn't be read and there is no earlier good value, so the runner pauses this lane. */
      kv_unavailable: read === "unavailable",
      code_limit_usd: codeLimit,
      cap_usd: cap,
      used_usd: r4(used),
      left_usd: r4(Math.max(0, cap - used)),
      today_usd: r4(today),
      /** Pacing applies only while a KV cap is set. */
      today_allowance_usd: kvCap === null ? null : r4(dailyAllowance(cap, used - today, now)),
      resets_on: capResetsOn(now),
    };
  };
  const anth = await anthropicSpendThisMonth(env, now);
  return {
    anthropic: lane(CAP_KV.anthropic, kv.anthropic, ANTHROPIC_GUARD_USD, anth.usd, await anthropicSpendSince(env, dayStart, now)),
    openrouter: lane(CAP_KV.openrouter, kv.openrouter, monthlyCap(now), await creditSpentSince(env, monthStart), await creditSpentSince(env, dayStart)),
  };
}

const monthStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Monthly cost by source (USD). null means "not yet measured" here, never a guess. */
export async function monthlyCosts(env: Env, now = Date.now()) {
  const db = getDb(env);
  const since = monthStart(now);
  const [or] = await db
    .select({ c: sql<number>`coalesce(sum(${t.arenaRuns.cost} - coalesce(${t.arenaRuns.byokCost}, 0)), 0)`, n: sql<number>`count(*)` })
    .from(t.arenaRuns)
    // Free-variant bouts (ADR 0109) cost nothing and are counted in their own row on /admin/costs.
    .where(and(eq(t.arenaRuns.costEstimated, false), gte(t.arenaRuns.finishedAt, since), notInArray(t.arenaRuns.modelId, freeVariantIds().length ? freeVariantIds() : ["-"])));
  const [wai] = await db
    .select({ c: sql<number>`coalesce(sum(${t.arenaRuns.cost}), 0)`, n: sql<number>`count(*)` })
    .from(t.arenaRuns)
    .where(and(eq(t.arenaRuns.costEstimated, true), gte(t.arenaRuns.finishedAt, since)));
  const ids = claudeByokIds();
  const byokSum = async (from: number) =>
    Number(
      (
        await db
          .select({ c: sql<number>`coalesce(sum(${t.arenaRuns.byokCost}), 0)` })
          .from(t.arenaRuns)
          .where(and(inArray(t.arenaRuns.modelId, ids.length ? ids : ["-"]), gte(t.arenaRuns.finishedAt, from)))
      )[0]?.c ?? 0,
    );
  // ADR 0113: Moltbook replies on Claude spend the same Anthropic key; their spend is in the ledger (KV, 40 days).
  const ledgerMonth = await readLedger(env.KV, since, now);
  const ledgerSinceStart = await readLedger(env.KV, Math.max(BYOK_FROM, now - 39 * 86_400_000), now);
  const ledgerAnthropic = (l: Awaited<ReturnType<typeof readLedger>>) => Object.values(l.total).reduce((a, x) => a + (x?.anthropic_usd ?? 0), 0);
  // ADR 0147: the month's figure is the one the guard reads (bouts, Moltbook replies and the house Sprint).
  const anth = await anthropicSpendThisMonth(env, now);
  const byokMonth = anth.usd;
  const byokAll = (await byokSum(BYOK_FROM)) + ledgerAnthropic(ledgerSinceStart);
  // Burn rate: the last 7 days' Anthropic spend (bouts and ledger), per day.
  const weekAgo = now - 7 * 86_400_000;
  const byokWeek = (await byokSum(Math.max(weekAgo, BYOK_FROM))) + ledgerAnthropic(await readLedger(env.KV, Math.max(weekAgo, BYOK_FROM), now));
  const burnPerDay = byokWeek / Math.max(1, Math.min(7, (now - BYOK_FROM) / 86_400_000));
  const reset = anthropicNextReset(now);
  /** Left before the guard stops Claude calls (ANTHROPIC_GUARD_USD), and before the Console limit itself. */
  const leftToGuard = Math.max(0, ANTHROPIC_GUARD_USD - byokMonth);
  const left = Math.max(0, ANTHROPIC_MONTHLY_LIMIT_USD - byokMonth);
  const daysAtBurn = burnPerDay > 0 ? leftToGuard / burnPerDay : null;
  const budget = await claudeBudget(env, now);
  const manualFlag = (await env.KV.get(CLAUDE_PAUSED_KV).catch(() => null)) !== null;
  const snap = await env.KV.get<CreditSnapshot>(CREDIT_KV, "json").catch(() => null);
  const mode = await opsMode(env, now).catch(() => "normal" as const);
  return {
    month: new Date(since).toISOString().slice(0, 7),
    as_of: new Date(now).toISOString(),
    cloudflare: { plan_usd: CLOUDFLARE_PLAN_USD, usage_usd: null as number | null, ops_mode: mode, billing_url: CLOUDFLARE_BILLING_URL },
    openrouter: {
      spent_month_usd: r4(Number(or?.c ?? 0)),
      bouts_month: Number(or?.n ?? 0),
      purchased_usd: OPENROUTER_CREDIT_PURCHASED_USD,
      remaining_usd: snap?.remaining ?? null,
      reading_at: snap?.good_at ? new Date(snap.good_at).toISOString() : null,
      reading_ok: snap?.ok ?? null,
    },
    workers_ai: { estimated_month_usd: r4(Number(wai?.c ?? 0)), bouts_month: Number(wai?.n ?? 0) },
    anthropic_byok: {
      /** This month's spend on the key (estimate; the Console has the exact figure). */
      spent_month_usd: r4(byokMonth),
      spent_month_parts: { arena_usd: anth.arena_usd, moltbook_usd: anth.moltbook_usd, house_sprint_usd: anth.house_sprint_usd },
      spent_since_start_usd: r4(byokAll),
      /** ADR 0147: the Console's monthly spend limit (Anthropic pauses the key there) and where our guard stops Claude. */
      monthly_limit_usd: ANTHROPIC_MONTHLY_LIMIT_USD,
      guard_usd: ANTHROPIC_GUARD_USD,
      left_usd: r4(left),
      left_before_guard_usd: r4(leftToGuard),
      started: day(BYOK_FROM),
      /** The limit resets at 00:00 UTC on the 1st of each month. */
      resets_on: day(reset),
      days_to_reset: Math.max(0, Math.ceil((reset - now) / 86_400_000)),
      paused: budget.paused,
      paused_reason: budget.reason,
      manual_flag: manualFlag,
      /** ADR 0113: the last 7 days' spend per day, and how many days until the guard at that rate (null: no spend). */
      burn_per_day_usd: r4(burnPerDay),
      days_left_at_burn: daysAtBurn === null ? null : Math.round(daysAtBurn * 10) / 10,
      /** The day the guard is reached at the current burn, or null if the reset comes first (or there's no spend). */
      guard_reached_on: daysAtBurn === null || now + daysAtBurn * 86_400_000 >= reset ? null : day(now + daysAtBurn * 86_400_000),
    },
    by_task: await spendByTask(env, since, now, ledgerMonth.total),
    github_actions: { billing_url: GITHUB_BILLING_URL },
    pause: await arenaPause(env, now),
    /** ADR 0163: each lane's monthly cap (KV), used and left, and today's paced allowance. Null if it couldn't be read. */
    lane_caps: await laneCapStatus(env, now).catch((e) => (console.error("costs: lane caps unavailable", String(e)), null)),
  };
}

/**
 * ADR 0113: this month's model spend by task. The Arena by lane, from stored runs: Claude on the Anthropic key, other
 * OpenRouter models on credit, free variants, and Workers AI practice and ranked (estimated neurons at list price).
 * Moltbook replies, the Moltbook challenge solver and note moderation, from the ledger (llm-ledger.ts).
 */
export async function spendByTask(env: Env, since: number, now: number, ledger: Awaited<ReturnType<typeof readLedger>>["total"]) {
  const db = getDb(env);
  const claude = claudeByokIds();
  const free = freeVariantIds();
  const done = [eq(t.arenaRuns.status, "done"), gte(t.arenaRuns.finishedAt, since), lt(t.arenaRuns.finishedAt, now + 1)];
  const sum = async (where: ReturnType<typeof and>[], usd = sql<number>`coalesce(sum(${t.arenaRuns.cost}), 0)`) => {
    const [r] = await db
      .select({ usd, byok: sql<number>`coalesce(sum(${t.arenaRuns.byokCost}), 0)`, n: sql<number>`count(*)` })
      .from(t.arenaRuns)
      .innerJoin(t.arenaEvents, eq(t.arenaEvents.id, t.arenaRuns.eventId))
      .where(and(...done, ...where));
    return { usd: Number(r?.usd ?? 0), byok: Number(r?.byok ?? 0), bouts: Number(r?.n ?? 0) };
  };
  const credit = sql<number>`coalesce(sum(${t.arenaRuns.cost} - coalesce(${t.arenaRuns.byokCost}, 0)), 0)`;
  const ids = (x: string[]) => (x.length ? x : ["-"]);
  const c = await sum([inArray(t.arenaRuns.modelId, ids(claude)), eq(t.arenaRuns.costEstimated, false)], credit);
  const or = await sum([notInArray(t.arenaRuns.modelId, ids([...claude, ...free])), eq(t.arenaRuns.costEstimated, false)], credit);
  const fv = await sum([inArray(t.arenaRuns.modelId, ids(free))]);
  const wp = await sum([eq(t.arenaRuns.costEstimated, true), eq(t.arenaEvents.kind, "practice")]);
  const wr = await sum([eq(t.arenaRuns.costEstimated, true), sql`${t.arenaEvents.kind} != 'practice'`]);
  const line = (k: keyof typeof ledger) => {
    const l = ledger[k];
    return {
      calls: l?.calls ?? 0,
      anthropic_usd: r4(l?.anthropic_usd ?? 0),
      credit_usd: r4(l?.credit_usd ?? 0),
      neurons: Math.round(l?.neurons ?? 0),
      cached_tokens: l?.cached_tokens ?? 0,
      cache_write_tokens: l?.cache_write_tokens ?? 0,
    };
  };
  return {
    arena: {
      claude_byok: { bouts: c.bouts, anthropic_usd: r4(c.byok), credit_usd: r4(c.usd) },
      openrouter_credit: { bouts: or.bouts, credit_usd: r4(or.usd) },
      free_variants: { bouts: fv.bouts },
      workers_ai_practice: { bouts: wp.bouts, estimated_usd: r4(wp.usd), neurons: Math.round(wp.usd * NEURONS_PER_USD) },
      workers_ai_ranked: { bouts: wr.bouts, estimated_usd: r4(wr.usd), neurons: Math.round(wr.usd * NEURONS_PER_USD) },
    },
    moltbook_replies: line("moltbook_replies"),
    moltbook_challenge: line("moltbook_challenge"),
    moderation: line("moderation"),
    /** The ledger keeps 40 days and is read per day; a call that failed to record is missing (an estimate). */
    ledger_note: "Moltbook and moderation figures come from a per-day KV ledger written after each call; Arena figures from stored bouts.",
  };
}

/**
 * Diligence review (7 Nov 2026): the full model cost of one refereed bout, Anthropic-billed Claude bouts included.
 * From stored runs only (arena_runs, status "done"): `cost` is each bout's whole model cost, OpenRouter credit plus the
 * part billed to our Anthropic key through BYOK (`byok_cost`, ADR 0064), or a Workers AI list-price estimate
 * (`cost_estimated`). Free variants cost $0 and count as bouts. Claude bouts with no Anthropic cost reported are counted
 * apart: for them the figure is a lower bound. Excludes Cloudflare's plan fee, Moltbook replies and the build.
 */
export const COST_PER_BOUT_METHOD =
  "Refereed bouts = arena_runs with status done (voided attempts left out), finished in the window. Full cost = sum of each bout's stored cost: OpenRouter credit (cost - byok_cost) + Anthropic billed through BYOK (byok_cost) + Workers AI list-price estimates (cost_estimated); free variants count as bouts at $0. Per bout = full cost / bouts. Paid per bout leaves out the Workers AI estimate (billed inside Cloudflare's plan up to its free allowance). Claude bouts since BYOK began (26 Oct 2026) with no Anthropic cost reported are listed: where they exist the figure is a lower bound. Not included: Cloudflare's plan fee, Moltbook replies, the build.";

export interface CostPerBout {
  window: { from: string; to: string };
  bouts: number;
  full_usd: number;
  per_bout_usd: number | null;
  paid_per_bout_usd: number | null;
  split: { openrouter_credit_usd: number; anthropic_byok_usd: number; workers_ai_estimate_usd: number };
  claude_bouts: number;
  claude_bouts_without_anthropic_cost: number;
  bouts_without_cost: number;
}

export async function costPerBout(env: Env, from: number, now = Date.now()): Promise<CostPerBout> {
  const ids = claudeByokIds();
  const claude = ids.length ? inArray(t.arenaRuns.modelId, ids) : sql`0`;
  const [r] = await getDb(env)
    .select({
      bouts: sql<number>`count(*)`,
      full: sql<number>`coalesce(sum(${t.arenaRuns.cost}), 0)`,
      wai: sql<number>`coalesce(sum(case when ${t.arenaRuns.costEstimated} then ${t.arenaRuns.cost} else 0 end), 0)`,
      byok: sql<number>`coalesce(sum(case when ${t.arenaRuns.costEstimated} then 0 else coalesce(${t.arenaRuns.byokCost}, 0) end), 0)`,
      claude: sql<number>`coalesce(sum(case when ${claude} then 1 else 0 end), 0)`,
      // Before BYOK began (26 Oct) Claude ran on OpenRouter credit, so only later bouts can lack their Anthropic cost.
      claudeNoByok: sql<number>`coalesce(sum(case when ${claude} and ${t.arenaRuns.finishedAt} >= ${BYOK_FROM} and coalesce(${t.arenaRuns.byokCost}, 0) = 0 then 1 else 0 end), 0)`,
      noCost: sql<number>`coalesce(sum(case when ${t.arenaRuns.cost} is null then 1 else 0 end), 0)`,
    })
    .from(t.arenaRuns)
    .where(and(eq(t.arenaRuns.status, "done"), gte(t.arenaRuns.finishedAt, from), lt(t.arenaRuns.finishedAt, now + 1)));
  const bouts = Number(r?.bouts ?? 0);
  const full = Number(r?.full ?? 0);
  const wai = Number(r?.wai ?? 0);
  const byok = Number(r?.byok ?? 0);
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  return {
    window: { from: day(from), to: day(now) },
    bouts,
    full_usd: r4(full),
    per_bout_usd: bouts ? r6(full / bouts) : null,
    paid_per_bout_usd: bouts ? r6((full - wai) / bouts) : null,
    split: { openrouter_credit_usd: r4(full - wai - byok), anthropic_byok_usd: r4(byok), workers_ai_estimate_usd: r4(wai) },
    claude_bouts: Number(r?.claude ?? 0),
    claude_bouts_without_anthropic_cost: Number(r?.claudeNoByok ?? 0),
    bouts_without_cost: Number(r?.noCost ?? 0),
  };
}

/** This month's and all-time cost per refereed bout, dated, with the method. */
export async function costPerBoutSheet(env: Env, now = Date.now()) {
  const [month, all] = await Promise.all([costPerBout(env, monthStart(now), now), costPerBout(env, 0, now)]);
  return { as_of: new Date(now).toISOString(), method: COST_PER_BOUT_METHOD, month, all_time: all };
}
