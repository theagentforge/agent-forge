import { and, eq, sql } from "drizzle-orm";
import * as t from "../db/schema";
import { getDb } from "../services/db";
import { arenaPause } from "../services/costs";

// ADR 0162: the Arena stall signal. From about 30 Nov to 9 Dec 2026 every lane was paused at once (OpenRouter 402 out
// of credit, Claude paused by hand, the free lane's 429s), the Arena finished no bout, and nobody was told. This works
// out, on read, whether the Arena has stalled and why, for /admin/kpis, the admin JSON and the Scout signals. Internal
// only: never on a public page or a public JSON twin.

/** KV key of the last Arena tick's summary (what `arena_tick` logs), written by arenaTick. */
export const ARENA_LAST_TICK_KV = "arena:last-tick";
/** Hours without a finished bout, while runs wait in the queue, before the Arena counts as stalled. */
export const STALL_HOURS = 24;
/** An unchanged tick summary is rewritten at most this often (it is written at once when it changes). */
const TICK_REWRITE_MS = 30 * 60_000;

/** The parts of processQueue's result (runner.ts) the stall signal reads. */
export interface TickOut {
  played: number;
  voided: number;
  suspended: number;
  rateLimited: number;
  pausedCredit: number;
  pausedClaude: number;
  freeLane: string | null;
  skipped: string[];
}

export interface TickSummary extends TickOut {
  /** When the tick finished (ms). */
  at: number;
}

/** What changes the lane picture: counts of bouts played are left out, so a busy Arena doesn't write every tick. */
const signature = (o: TickOut) => JSON.stringify([o.played > 0, o.pausedCredit > 0, o.pausedClaude > 0, o.rateLimited > 0, o.freeLane, [...o.skipped].sort()]);

/**
 * Keeps the last tick's summary in KV (7 days). Written when the lane picture changes, otherwise at most every 30
 * minutes, so a 5-minute cron adds at most about 50 writes a day. Never throws.
 */
export async function noteTick(env: Pick<Env, "KV">, out: TickOut, at = Date.now()) {
  try {
    const last = await env.KV.get<TickSummary>(ARENA_LAST_TICK_KV, "json").catch(() => null);
    if (last && signature(last) === signature(out) && at - last.at < TICK_REWRITE_MS) return false;
    const s: TickSummary = { at, played: out.played, voided: out.voided, suspended: out.suspended, rateLimited: out.rateLimited, pausedCredit: out.pausedCredit, pausedClaude: out.pausedClaude, freeLane: out.freeLane, skipped: out.skipped.slice(0, 20) };
    await env.KV.put(ARENA_LAST_TICK_KV, JSON.stringify(s), { expirationTtl: 7 * 86_400 });
    return true;
  } catch (e) {
    console.error("arena_last_tick_not_saved", String(e));
    return false;
  }
}

export interface LaneStatus {
  lane: "openrouter_paid" | "claude" | "free" | "workers_ai";
  paused: boolean;
  /** Why, in the runner's own words (its `skipped` line, or the pause flag), or null when the lane isn't paused. */
  reason: string | null;
  /** ADR 0163: true when the pause is a budget or cap doing its job, false for an error, no credit or a manual pause. */
  expected: boolean | null;
}

/**
 * Each lane's pause reason from the last tick's summary and the pause flags the public Arena pages also read. ADR 0163:
 * `expected` is true when every reason is a budget doing its job (a monthly cap or budget reached, today's paced share or
 * daily allowance used), false when any is an error, no credit or a manual pause, null when the lane isn't paused.
 */
export function laneReasons(tick: TickSummary | null, pause: { openrouter: boolean; claude: boolean; capped?: { openrouter: boolean; claude: boolean } } | null): LaneStatus[] {
  const skipped = tick?.skipped ?? [];
  const find = (re: RegExp) => skipped.find((s) => re.test(s)) ?? null;
  type R = { text: string; expected: boolean };
  const r = (text: string | null, expected: boolean): R | null => (text ? { text, expected } : null);
  const orReasons = [
    r(tick?.pausedCredit ? `paused: credit (${tick.pausedCredit} queued runs waiting)` : null, false),
    r(find(/monthly budget reached/), true),
    r(find(/^paced: openrouter/), true),
    r(find(/^paused: openrouter cap unavailable/), false),
    r(pause?.openrouter && !pause.capped?.openrouter ? "out of OpenRouter credit (a 402/403 in the last 6 hours, or the last credit reading shows none left)" : null, false),
    r(pause?.capped?.openrouter && !find(/monthly budget reached/) ? "this month's OpenRouter cap is used" : null, true),
  ].filter((x): x is R => !!x);
  const claudeTick = find(/^paused: claude/);
  const claudeReasons = [
    r(claudeTick, !!claudeTick && /^paused: claude (budget|pacing)$/.test(claudeTick)),
    r(pause?.claude && !claudeTick ? (pause.capped?.claude ? "this month's Claude cap is used" : "paused: claude (monthly budget or manual flag)") : null, !!pause?.capped?.claude),
  ].filter((x): x is R => !!x);
  // The free lane: a daily quota used up is expected; a refusal (402/403/404/429) is not.
  const freeReasons = [r(tick?.freeLane ?? null, tick?.freeLane === "free-variant requests for today used")].filter((x): x is R => !!x);
  const waiReasons = skipped.filter((s) => /Workers AI/i.test(s)).map((s) => ({ text: s, expected: true }));
  const status = (lane: LaneStatus["lane"], rs: R[]): LaneStatus => ({ lane, paused: rs.length > 0, reason: rs.map((x) => x.text).join("; ") || null, expected: rs.length ? rs.every((x) => x.expected) : null });
  return [status("openrouter_paid", orReasons), status("claude", claudeReasons), status("free", freeReasons), status("workers_ai", waiReasons)];
}

export interface ArenaStall {
  /** True when no bout finished in the last STALL_HOURS while runs wait in the queue. */
  arena_stalled: boolean;
  /**
   * ADR 0163: why, when stalled. "cap_reached" (expected): every paused lane is held by a monthly cap, budget or paced
   * share. "unexpected": any lane is out of credit, refused, failing or paused by hand, or no lane reports a pause.
   */
  stall_cause: "cap_reached" | "unexpected" | null;
  last_bout_finished_at: string | null;
  hours_since_last_bout: number | null;
  /** Runs waiting to be played: the Arena is supposed to be running while this is above 0. */
  queued_runs: number;
  lanes: LaneStatus[];
  /** When the runner last saved its tick summary (null: none in the last 7 days, or never). */
  last_tick_at: string | null;
  last_tick: TickSummary | null;
  /** One line for an alert, or null when not stalled. */
  alert: string | null;
  definition: string;
}

export const STALL_DEFINITION = `Stalled: no Arena bout (any kind, practice included) finished in the last ${STALL_HOURS} hours while runs wait in the queue. Pause reasons per lane come from the runner's last tick (what arena_tick logs: pausedCredit, pausedClaude, freeLane, skipped) and the pause flags the Arena pages read. Internal only (ADR 0162).`;

/** The Arena stall signal now. Never throws: a part that can't be read is reported as unknown (null), never as fine. */
export async function arenaStall(env: Env, now = Date.now()): Promise<ArenaStall> {
  const db = getDb(env);
  const [last] = await db.select({ at: sql<number | null>`max(${t.arenaRuns.finishedAt})` }).from(t.arenaRuns).where(eq(t.arenaRuns.status, "done"));
  const [queued] = await db.select({ n: sql<number>`count(*)` }).from(t.arenaRuns).where(and(eq(t.arenaRuns.status, "queued")));
  const tick = await env.KV.get<TickSummary>(ARENA_LAST_TICK_KV, "json").catch(() => null);
  const pause = await arenaPause(env, now).catch(() => null);
  const lastAt = last?.at ? Number(last.at) : null;
  const queuedRuns = Number(queued?.n ?? 0);
  const hours = lastAt === null ? null : Math.floor(((now - lastAt) / 3_600_000) * 10) / 10;
  const stalled = queuedRuns > 0 && (lastAt === null || now - lastAt >= STALL_HOURS * 3_600_000);
  const lanes = laneReasons(tick, pause);
  const paused = lanes.filter((l) => l.paused);
  const cause = !stalled ? null : paused.length && paused.every((l) => l.expected) ? "cap_reached" : "unexpected";
  return {
    arena_stalled: stalled,
    stall_cause: cause,
    last_bout_finished_at: lastAt === null ? null : new Date(lastAt).toISOString(),
    hours_since_last_bout: hours,
    queued_runs: queuedRuns,
    lanes,
    last_tick_at: tick ? new Date(tick.at).toISOString() : null,
    last_tick: tick,
    alert: stalled
      ? `Arena stalled (${cause === "cap_reached" ? "expected: a monthly cap was reached" : "unexpected: an error, no credit or a manual pause"}): no bout finished ${lastAt === null ? "ever" : `in ${hours} hours (last ${new Date(lastAt).toISOString().slice(0, 16)}Z)`}, ${queuedRuns} runs waiting. ${paused.length ? `Paused: ${paused.map((l) => `${l.lane} (${l.reason})`).join("; ")}.` : "No lane reports a pause: check the arena_tick log."}`
      : null,
    definition: STALL_DEFINITION,
  };
}
