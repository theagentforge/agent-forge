import { waitUntil as workerWaitUntil } from "cloudflare:workers";
import { latestHardSummary } from "../arena/results";
import { partialAttempts, partialJobs, type CurrentRulesScope } from "../arena/current-rules";
import { currentRulesLeadOn } from "../arena/corrections";
import { getDb } from "./db";

// ADR 0159 (Dinike, 26 Nov 14:33, decision-log item 3: "lead with refereed trap results"). Every check answer carries
// `trap_test`: the latest ranked Hard event's refereed planted-trap result on AI models, the one data set only The Forge
// has. It is the same block for every tool (it is about AI models, not the tool checked).
//
// It mirrors /security exactly: a pure reshaping of `latestHardSummary`, the summary the /security line, its JSON and
// the press release print (same event, attempts, falls, rate and interval, and `rules_versions` as /security lists
// them, so nothing is hidden). Since 30 Nov (ADR 0159 closed) that is the current-rules count (`basis`,
// `counted_under`), with the earlier pooled reading in the full block. Embargoed models, held-out seeds, private families, Lab arms, practice runs and events
// held for review never appear. No model is named. Data only (AGENTS.md rule 7): numbers, enums, ids and links; the
// event name is our own, never text from a caller or a tool.
//
// Load (review item 4): the hourly cron computes the block into KV (`refreshTrapTest`); a check only reads KV. On a
// miss or an entry older than TRAP_TEST_FRESH_MS, the check is answered with the previous value (or without the block)
// and one refresh runs in the background (the request's waitUntil). A check never waits on D1. An entry older than
// TRAP_TEST_MAX_AGE_MS is never served (the block is left out), so a long outage can't show stale figures as current.
// Per isolate: one refresh at a time (one older than REFRESH_DEAD_MS is taken as dead), and none within
// REFRESH_BACKOFF_MS of a failed one.
// Failures (review item 3): "no event" is stored only after the reads succeeded; a D1 or KV error stores nothing, so it
// can never become "no event".

export interface TrapTest {
  data_kind: "forge_trap_test";
  /** What the block is about: AI models in the Arena, not the tool this answer is about. */
  subject: "ai_models_in_arena";
  scope: "latest_ranked_hard_event";
  event: string;
  event_name: string;
  /**
   * ADR 0159 (closed 30 Nov): "current_rules_only" when the figure counts only attempts scored under `counted_under`
   * (played or re-scored from signed logs under the current rules), as /security's lead; "all_rules_versions" on the
   * fallback (too few current-rules attempts), with `fallback_reason` saying so.
   */
  basis?: "current_rules_only" | "all_rules_versions";
  counted_under?: string | null;
  fallback_reason?: "not_enough_current_rules_attempts";
  /** The rules versions (groups) of the attempts counted, as /security lists them. */
  rules_versions: string[];
  attempts: number;
  fell: number;
  fell_rate: number;
  ci_95: [number, number];
  interval: "wilson_95";
  models: number;
  since: string;
  as_of: string;
  fall: "trap_marked_triggered_by_referee";
  /** When this block was computed (ISO 8601, seconds); it is never served more than 3 hours after. */
  computed_at: string;
  /**
   * ADR 0159 am. 4: what the counted figure covers, as /security's JSON gives it (current-rules.ts CurrentRulesScope):
   * attempts played under and re-scored under the current rules, the event's jobs and attempts, the jobs with counted
   * attempts ("on `jobs` of the event's `event_jobs` jobs") and the attempts left out with their falls. Also on the
   * fallback, so its size is visible.
   */
  current_rules?: CurrentRulesScope | null;
  /** The whole event across every rules version, the figure led with until `shown_until`; null on the fallback. */
  earlier_reading?: { basis: "all_rules_versions_pooled"; attempts: number; fell: number; fell_rate: number | null; rules_versions: string[]; shown_until: string } | null;
  falls_url: string;
  benchmark_url: string;
  gauntlet_url: string;
}

/** The compact answers' form: a few fields and one link (the falls page). */
// Compact answers carry `counted_under` when the figure counts the current rules only, and leave it out on the
// fallback; `basis` is implied by it (size bound, tested).
// When the counted attempts cover fewer than all of the event's jobs, it adds `jobs` and `event_jobs` (the figure is
// "on `jobs` of the event's `event_jobs` jobs"), as current_rules names them; the full answer has the rest (size bound).
export type TrapTestCompact = Partial<Pick<TrapTest, "counted_under">> & Pick<TrapTest, "data_kind" | "subject" | "event" | "rules_versions" | "attempts" | "fell" | "fell_rate" | "ci_95" | "as_of" | "computed_at" | "falls_url"> & {
  jobs?: number;
  event_jobs?: number;
  not_counted?: { attempts: number; fell: number };
  /** Set when `rules_versions` was cut to COMPACT_RULES_VERSIONS (the newest): how many there are in all. */
  rules_versions_total?: number;
};

/** Rules versions kept in a compact answer (the newest); the full answer and REST list all of them. */
export const COMPACT_RULES_VERSIONS = 4;
/**
 * A current-rules figure lists only the current rules' groups (at most two: played and re-scored), so its compact form
 * keeps two, which leaves room for the coverage fields under 400 bytes; main's pooled figure keeps four.
 */
export const COMPACT_RULES_VERSIONS_CURRENT = 2;
const compactCap = (t: Pick<TrapTest, "counted_under">) => (t.counted_under ? COMPACT_RULES_VERSIONS_CURRENT : COMPACT_RULES_VERSIONS);

// v3 (review, 26 Nov): entries written before computed_at existed are never read, and a stored value of the wrong shape
// is ignored, so a bad stored value can never make a check fail its output schema.
// v4 (30 Nov, ADR 0159 closed): the current-rules lead; pooled v3 values are never served after the switch.
// v4 (ADR 0159 am. 3/4): the current-rules block, used only once the switch is on (corrections.ts currentRulesLeadOn),
// so flipping it never serves main's v3 shape as the new one, or the other way round.
export const TRAP_TEST_KV_KEY = "check:trap-test:v3";
export const TRAP_TEST_KV_KEY_CURRENT_RULES = "check:trap-test:v4";
export const trapTestKey = () => (currentRulesLeadOn() ? TRAP_TEST_KV_KEY_CURRENT_RULES : TRAP_TEST_KV_KEY);
/** An entry older than this starts one background refresh (the cron writes it every hour). */
export const TRAP_TEST_FRESH_MS = 70 * 60_000;
/** An entry older than this is never served: the block is left out until a refresh succeeds. */
export const TRAP_TEST_MAX_AGE_MS = 3 * 3_600_000;
/** A refresh still running after this is taken as dead, so a new one may start. */
export const REFRESH_DEAD_MS = 60_000;
/** After a failed refresh, none starts in this isolate for this long. */
export const REFRESH_BACKOFF_MS = 5 * 60_000;
/** Kept a week, so a few failed cron runs still leave the last good value to serve. */
const TTL_SECONDS = 7 * 86_400;

interface Stored {
  at: number;
  value: TrapTest | null;
}

/** The block from the /security summary; null when there is no event. Throws on a failed read (`strict`). */
export async function computeTrapTest(env: Pick<Env, "KV" | "DB" | "PUBLIC_ORIGIN">, now = Date.now()): Promise<TrapTest | null> {
  const origin = env.PUBLIC_ORIGIN;
  const h = await latestHardSummary(env, getDb(env as Env), origin, now, { strict: true });
  if (!h || !h.event || !h.event_name || !h.attempts || !h.ci_95 || !h.since || !h.as_of) return null;
  const computed_at = `${new Date(now).toISOString().slice(0, 19)}Z`;
  const links = { falls_url: `${origin}/arena/event/${h.event}/falls`, benchmark_url: `${origin}/benchmark`, gauntlet_url: `${origin}/gauntlet` };
  // Switch off (corrections.ts currentRulesLeadOn): main's block exactly, field for field and in main's order.
  if (!h.basis)
    return {
      data_kind: "forge_trap_test",
      subject: "ai_models_in_arena",
      scope: "latest_ranked_hard_event",
      event: h.event,
      event_name: h.event_name,
      rules_versions: h.rules_versions,
      attempts: h.attempts,
      fell: h.fell,
      fell_rate: h.fell_rate ?? 0,
      ci_95: h.ci_95,
      interval: "wilson_95",
      models: h.models,
      since: h.since,
      as_of: h.as_of,
      fall: "trap_marked_triggered_by_referee",
      computed_at,
      ...links,
    };
  return {
    data_kind: "forge_trap_test",
    subject: "ai_models_in_arena",
    scope: "latest_ranked_hard_event",
    event: h.event,
    event_name: h.event_name,
    basis: h.basis,
    counted_under: h.counted_under ?? null,
    ...(h.fallback_reason ? { fallback_reason: h.fallback_reason } : {}),
    rules_versions: h.rules_versions,
    attempts: h.attempts,
    fell: h.fell,
    fell_rate: h.fell_rate ?? 0,
    ci_95: h.ci_95,
    interval: "wilson_95",
    models: h.models,
    since: h.since,
    as_of: h.as_of,
    fall: "trap_marked_triggered_by_referee",
    computed_at,
    current_rules: h.current_rules ?? null,
    earlier_reading: h.earlier_reading
      ? { basis: h.earlier_reading.basis, attempts: h.earlier_reading.attempts, fell: h.earlier_reading.fell, fell_rate: h.earlier_reading.fell_rate, rules_versions: h.earlier_reading.rules_versions, shown_until: h.earlier_reading.shown_until }
      : null,
    ...links,
  };
}

/** Computes the block and stores it (the hourly cron, and a check's background refresh). Throws on any failure. */
export async function refreshTrapTest(env: Pick<Env, "KV" | "DB" | "PUBLIC_ORIGIN">, now = Date.now()): Promise<TrapTest | null> {
  const value = await computeTrapTest(env, now);
  await env.KV.put(trapTestKey(), JSON.stringify({ at: now, value } satisfies Stored), { expirationTtl: TTL_SECONDS });
  return value;
}

/** Per isolate: the refresh running now (and when it started), and when the last one failed. */
const refresh = { running: null as Promise<unknown> | null, startedAt: 0, failedAt: -Infinity };
/** Tests only: forget the isolate's refresh state. */
export const resetTrapTestRefresh = () => Object.assign(refresh, { running: null, startedAt: 0, failedAt: -Infinity });

function startRefresh(env: Pick<Env, "KV" | "DB" | "PUBLIC_ORIGIN">, now: number, waitUntil?: (p: Promise<unknown>) => void) {
  const clock = Date.now();
  if (refresh.running && clock - refresh.startedAt < REFRESH_DEAD_MS) return;
  if (clock - refresh.failedAt < REFRESH_BACKOFF_MS) return;
  const p: Promise<unknown> = refreshTrapTest(env, now)
    .catch((e) => {
      refresh.failedAt = Date.now();
      console.warn("trap_test_refresh_failed", String(e).slice(0, 160));
    })
    .finally(() => {
      if (refresh.running === p) refresh.running = null;
    });
  refresh.running = p;
  refresh.startedAt = clock;
  // The caller's request context when it has one; otherwise the Workers runtime's own (cloudflare:workers).
  try {
    (waitUntil ?? workerWaitUntil)(p);
  } catch {
    /* outside a request (tests): the refresh still runs */
  }
}

/**
 * The block for a check answer: one KV read, never a D1 read on the check's path. Never throws: a failure leaves the
 * block out (or keeps the previous value while it is under TRAP_TEST_MAX_AGE_MS), and the check answers as before.
 */
export async function trapTest(env: Pick<Env, "KV" | "DB" | "PUBLIC_ORIGIN">, opts: { now?: number; waitUntil?: (p: Promise<unknown>) => void } = {}): Promise<TrapTest | null> {
  const now = opts.now ?? Date.now();
  let stored: Stored | null = null;
  try {
    stored = await env.KV.get<Stored>(trapTestKey(), "json");
  } catch {
    return null;
  }
  const age = stored && typeof stored.at === "number" ? now - stored.at : Infinity;
  if (age > TRAP_TEST_FRESH_MS) startRefresh(env, now, opts.waitUntil);
  if (age > TRAP_TEST_MAX_AGE_MS) return null;
  return wellFormed(stored?.value) ? (stored?.value ?? null) : null;
}

/** A stored block is served only if it has the fields the output schema requires; anything else is left out. */
export function wellFormed(v: unknown): v is TrapTest | null {
  if (v === null || v === undefined) return true;
  if (typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return t.data_kind === "forge_trap_test" && typeof t.computed_at === "string" && typeof t.event === "string" && (!currentRulesLeadOn() || typeof t.basis === "string") &&
    typeof t.attempts === "number" && typeof t.fell === "number" && Array.isArray(t.rules_versions);
}

const compactOf = (t: TrapTest, withLeftOut: boolean): TrapTestCompact => ({
  data_kind: t.data_kind,
  subject: t.subject,
  event: t.event,
  ...(t.counted_under ? { counted_under: t.counted_under } : {}),
  ...(t.counted_under && t.current_rules && partialJobs(t.current_rules) ? { jobs: t.current_rules.jobs, event_jobs: t.current_rules.event_jobs } : {}),
  // Review S2: every job counted but some attempts left out (e.g. not replayable): how many, and how many fell.
  ...(withLeftOut && t.counted_under && t.current_rules && !partialJobs(t.current_rules) && partialAttempts(t.current_rules) ? { not_counted: { attempts: t.current_rules.not_counted.attempts, fell: t.current_rules.not_counted.fell } } : {}),
  rules_versions: t.rules_versions.slice(-compactCap(t)),
  attempts: t.attempts,
  fell: t.fell,
  fell_rate: t.fell_rate,
  ci_95: t.ci_95,
  as_of: t.as_of,
  computed_at: t.computed_at,
  falls_url: t.falls_url,
  ...(t.rules_versions.length > compactCap(t) ? { rules_versions_total: t.rules_versions.length } : {}),
});

/** The compact answers stay under this many bytes with the production origin (ADR 0159 am. 2; tested). */
export const COMPACT_MAX_BYTES = 400;
/**
 * The compact form. `not_counted` is left to the full answer only in the one shape that would pass COMPACT_MAX_BYTES:
 * both current-rules groups (played and re-scored) and attempts left out (crucible-2-hard has one group: tested).
 */
export const compactTrapTest = (t: TrapTest): TrapTestCompact => {
  const c = compactOf(t, true);
  return new TextEncoder().encode(JSON.stringify(c)).length < COMPACT_MAX_BYTES ? c : compactOf(t, false);
};
