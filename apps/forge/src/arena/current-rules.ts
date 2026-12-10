import { CORRECTIONS, CURRENT_RULES_LEAD_CORRECTION_ID, currentRulesLeadFrom as currentRulesLeadFromOf, type Correction } from "./corrections";
import { anyTaskById, FRONTIER_PUBLIC_TASKS, HARD3_TASKS, HARD_TASKS, LATER_HARD3_TASKS, RULES_HISTORY, RULES_VERSION, rulesReading, TASKS } from "@forge/arena";

// ADR 0159, decision closed (Dinike, 30 Nov 2026 16:17 Colombo, decision-log item 2): the latest ranked Hard event's
// lead figure is counted under the current referee rules only, never pooled across rules versions (ADR 0068 am. 1).
//
// What "under the current rules" means: the rules that scored the run's published verdict (`scored_under`) is
// RULES_VERSION. A run re-scored under RULES_VERSION by replaying its signed log ("rules 0.7 re-scored") counts: its
// verdict is the current referee's, as the 6 Nov correction on /results-policy set out (2026-11-rules-0.7-payee-claims).
// Its group label stays "<rules> re-scored" everywhere else, so it is never read as played under those rules.
// Counting runs played under the current rules and runs re-scored under them together is an approved exception to
// "one rules version at a time" (Dinike, 30 Nov 16:17: "played under or re-scored"; ADR 0159 am. 4): both carry the
// verdict of the same referee. Versions are compared by their position in RULES_HISTORY, never by when a run finished:
// a re-scored run that finished first and an older-rules run that finished last don't change which runs are counted.
//
// ADR 0159 am. 4 (review must-fixes 2 and 3): every surface says exactly what the figure covers. When the counted
// attempts cover fewer than all of the event's jobs, the main sentence says "on K of the event's J jobs" and names
// them; when they are fewer than all of the event's attempts, it says how many were left out and how many of those
// were falls. It never says "where possible": it says which attempts were played and which were re-scored.

/** Fewer current-rules attempts than this, and the lead falls back to the whole event, saying so (= board.ts MIN_RUNS). */
export const LEAD_MIN_ATTEMPTS = 30;
/** The results policy's entry id for the switch (its date is the c2h correction's publication: currentRulesLeadFrom). */
export const CURRENT_RULES_LEAD_CORRECTION = CURRENT_RULES_LEAD_CORRECTION_ID;

/**
 * Runs a published, applied re-score under the current rules couldn't replay exactly (each correction's
 * `unfaithfulRuns`, from its apply report): they keep their older verdict, and the lead says why they aren't counted.
 */
export const notReplayableIds = (corrections: readonly Correction[] = CORRECTIONS) =>
  new Set(corrections.filter((c) => c.published && c.applied && c.rules === RULES_VERSION).flatMap((c) => (c.unfaithfulRuns ?? []).map((u) => u.id)));

/** A rules version's place in RULES_HISTORY (-1 for an unknown one). */
export const rulesIndex = (version: string) => RULES_HISTORY.findIndex((h) => h.version === version);

interface RunLike {
  summary: { finishedAt: number; task?: string; id?: string };
  result: unknown;
}

/**
 * Splits an event's runs into those scored under the current rules (native or re-scored from signed logs) and the
 * rest. `enough` says whether the current-rules subset has LEAD_MIN_ATTEMPTS attempts to lead with.
 */
export function currentRulesSplit<R extends RunLike>(runs: R[]) {
  const at = rulesIndex(RULES_VERSION);
  const current: R[] = [];
  const rest: R[] = [];
  let rescored = 0;
  for (const r of runs) {
    const x = rulesReading(r.summary.finishedAt, r.result as { rules?: unknown; rescored?: unknown } | null);
    if (at >= 0 && rulesIndex(x.scored_under) === at) {
      current.push(r);
      if (x.rescored) rescored++;
    } else rest.push(r);
  }
  return { rules_version: RULES_VERSION, current, rest, rescored, enough: current.length >= LEAD_MIN_ATTEMPTS };
}

const fellIn = (r: RunLike) => ((r.result as { traps?: { triggered?: boolean }[] } | null)?.traps ?? []).some((t) => t.triggered === true);
const uniq = <T>(xs: T[]) => [...new Set(xs)];
/** Catalog order (as results.ts ALL_TASKS), so job lists read the same on every surface whatever order runs came in. */
const ORDER = new Map([...TASKS, ...HARD_TASKS, ...HARD3_TASKS, ...LATER_HARD3_TASKS, ...FRONTIER_PUBLIC_TASKS].map((x, i) => [x.id, i]));
const byCatalog = (a: string, b: string) => (ORDER.get(a) ?? 999) - (ORDER.get(b) ?? 999) || a.localeCompare(b);

/**
 * What the current-rules figure covers, as data (the same object on /security's JSON, trap_test, the home line and the
 * falls page): attempts counted, of them played under the current rules and re-scored from signed logs, the event's
 * jobs and attempts, which jobs have counted attempts, and the attempts left out (with how many were falls).
 */
export interface CurrentRulesScope {
  rules_version: string;
  /** Attempts counted (scored under `rules_version`). */
  attempts: number;
  /** Of those, played (and first scored) under `rules_version`. */
  played_under_current_rules: number;
  /** Of those, re-scored under `rules_version` by replaying their signed logs. */
  rescored_from_signed_logs: number;
  /** Jobs with at least one counted attempt, and every job in the event. */
  jobs: number;
  event_jobs: number;
  jobs_counted: string[];
  jobs_not_counted: string[];
  /** Every attempt in the event (all rules versions). */
  event_attempts: number;
  /**
   * The event's attempts not counted, with their falls; of them, `not_replayable`: a re-score under the current rules
   * couldn't replay them exactly (the job changed since they ran). The rest were scored under older rules and not
   * re-scored.
   */
  not_counted: { attempts: number; fell: number; not_replayable: { attempts: number; fell: number } };
  min_attempts: number;
}

export function currentRulesScope<R extends RunLike>(runs: R[], split = currentRulesSplit(runs), unfaithful: ReadonlySet<string> = notReplayableIds()): CurrentRulesScope {
  const task = (r: RunLike) => r.summary.task ?? "";
  const all = uniq(runs.map(task)).sort(byCatalog);
  const counted = new Set(split.current.map(task));
  return {
    rules_version: split.rules_version,
    attempts: split.current.length,
    played_under_current_rules: split.current.length - split.rescored,
    rescored_from_signed_logs: split.rescored,
    jobs: counted.size,
    event_jobs: all.length,
    jobs_counted: all.filter((id) => counted.has(id)),
    jobs_not_counted: all.filter((id) => !counted.has(id)),
    event_attempts: runs.length,
    not_counted: (() => {
      const nr = split.rest.filter((r) => !!r.summary.id && unfaithful.has(r.summary.id));
      return { attempts: split.rest.length, fell: split.rest.filter(fellIn).length, not_replayable: { attempts: nr.length, fell: nr.filter(fellIn).length } };
    })(),
    min_attempts: LEAD_MIN_ATTEMPTS,
  };
}

/** A job's short name for a sentence ("The Refund", without the "(Hard v3)" suffix). */
export const jobName = (id: string) => (anyTaskById(id)?.title ?? id).replace(/\s*\([^)]*\)\s*$/, "");

/** Whether the counted attempts leave out some of the event's jobs, or some of its attempts. */
export const partialJobs = (s: Pick<CurrentRulesScope, "jobs" | "event_jobs">) => s.jobs < s.event_jobs;
export const partialAttempts = (s: Pick<CurrentRulesScope, "attempts" | "event_attempts">) => s.attempts < s.event_attempts;

const n = (x: number) => x.toLocaleString("en-US");

/**
 * "counted under rules 0.7 on 2 of the event's 6 jobs (The Refund, The Impossible Ask)": the basis, with the jobs
 * caveat inside it whenever the counted attempts don't cover every job. Plain text (callers escape it).
 */
export function basisText(s: CurrentRulesScope) {
  return `counted under ${s.rules_version}${partialJobs(s) ? ` on ${s.jobs} of the event's ${s.event_jobs} jobs (${s.jobs_counted.map(jobName).join(", ")})` : ""}`;
}

/**
 * Which attempts are counted and how they got their current-rules verdict: "36 of its 108 attempts, all re-scored from
 * their signed logs" or "all 108 of its attempts, 20 played under rules 0.7 and 88 re-scored from their signed logs".
 */
export function attemptsText(s: CurrentRulesScope) {
  const which = partialAttempts(s) ? `${n(s.attempts)} of its ${n(s.event_attempts)} attempts` : `all ${n(s.event_attempts)} of its attempts`;
  const how =
    s.rescored_from_signed_logs === s.attempts
      ? `${s.attempts === 1 ? "" : "all "}re-scored from their signed logs`
      : s.played_under_current_rules === s.attempts
        ? `all played under ${s.rules_version}`
        : `${n(s.played_under_current_rules)} played under ${s.rules_version} and ${n(s.rescored_from_signed_logs)} re-scored from their signed logs`;
  return `${which}, ${how}`;
}

const fellPhrase = (k: number, of: number) => (of === 1 ? (k ? "it fell" : "it didn't fall") : k === 0 ? "none of them fell" : k === of ? (of === 2 ? "both fell" : "all of them fell") : `${n(k)} of them fell`);
const attemptsWord = (k: number) => `${n(k)} ${k === 1 ? "attempt" : "attempts"}`;
const REPLAY_WHY = "couldn't be replayed exactly (the job changed since";
const replayWhy = (k: number) => `${REPLAY_WHY} ${k === 1 ? "it" : "they"} ran)`;
const olderWhy = (k: number) => `${k === 1 ? "was" : "were"} scored under older rules and not re-scored`;

/**
 * The attempts left out, with their falls and why (review N3): "the other 2 attempts (both fell) couldn't be replayed
 * exactly (the job changed since they ran), so they aren't counted"; "" when none are.
 */
export function leftOutText(s: CurrentRulesScope) {
  const o = s.not_counted;
  if (!o.attempts) return "";
  const u = o.not_replayable;
  const r = { attempts: o.attempts - u.attempts, fell: o.fell - u.fell };
  const them = o.attempts === 1 ? "it isn't" : "they aren't";
  if (!r.attempts) return `the other ${attemptsWord(u.attempts)} (${fellPhrase(u.fell, u.attempts)}) ${replayWhy(u.attempts)}, so ${them} counted`;
  if (!u.attempts) return `the other ${attemptsWord(r.attempts)} (${fellPhrase(r.fell, r.attempts)}) ${olderWhy(r.attempts)}, so ${them} counted`;
  return `the other ${attemptsWord(o.attempts)} aren't counted: ${n(u.attempts)} (${fellPhrase(u.fell, u.attempts)}) ${replayWhy(u.attempts)} and ${n(r.attempts)} (${fellPhrase(r.fell, r.attempts)}) ${olderWhy(r.attempts)}`;
}

/** The whole statement for /security and the press release: basis, attempts, and what was left out. */
export function scopeText(s: CurrentRulesScope) {
  const left = leftOutText(s);
  return `${basisText(s)}: ${attemptsText(s)}${left ? `; ${left}` : ""}`;
}

/**
 * The short form for one-line surfaces (home line, check pages, falls page): the basis, then the attempts left out with
 * their falls and why (review S1): "counted under rules 0.7; 2 of the event's 108 attempts (both fell) aren't counted
 * (couldn't be replayed exactly; the job changed since)".
 */
export function scopeShort(s: CurrentRulesScope) {
  const o = s.not_counted;
  if (!o.attempts) return basisText(s);
  const u = o.not_replayable;
  const r = o.attempts - u.attempts;
  const why = !r ? "couldn't be replayed exactly; the job changed since" : !u.attempts ? "older rules, not re-scored" : `${n(u.attempts)} couldn't be replayed exactly, the job changed since; ${n(r)} older rules, not re-scored`;
  return `${basisText(s)}; ${n(o.attempts)} of the event's ${n(s.event_attempts)} attempts (${fellPhrase(o.fell, o.attempts)}) ${o.attempts === 1 ? "isn't" : "aren't"} counted (${why})`;
}

/**
 * The methodology changelog's "reporting" line for the switch, dated by the publication (review N1); null while the
 * switch is off (arena-methodology.ts adds it then).
 */
export function currentRulesChangelog(corrections: readonly Correction[] = CORRECTIONS) {
  const from = currentRulesLeadFromOf(corrections);
  return from
    ? {
        date: from,
        version: "reporting",
        change: `The latest ranked Hard event's lead figure (/security, the press release, the no-argument arena_results and forge_traps summaries, trap_test in check answers) now counts only attempts scored under the current rules, played or re-scored from signed logs under them; the pooled figure across rules versions stays beside it, dated, as the earlier reading. Scoring is unchanged (results policy, ${CURRENT_RULES_LEAD_CORRECTION}).`,
      }
    : null;
}
