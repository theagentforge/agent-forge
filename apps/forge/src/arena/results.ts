import { CANARY, playedUnderAt, FRONTIER_PUBLIC_TASKS, LATER_HARD3_TASKS, HARD3_TASKS, HARD_TASKS, publicTrapId, rulesVersionAt, summarize, taskVersion, TASKS, wilsonInterval, type AttemptResult } from "@forge/arena";
import type * as t from "../db/schema";
import type { Db } from "../services/db";
import { csvCell } from "./business";
import { rulesFields } from "./rules-label";
import { LICENCE_ID, LICENCE_PATH, runProvenance, type Provenance } from "../services/provenance";
import { GAP_METHOD, heldOutGap, outward, weeklyPooledGap, wilson } from "./holdout";
import { CURRENT_RULES_LEAD_CORRECTION, currentRulesScope, currentRulesSplit, type CurrentRulesScope } from "./current-rules";
import { currentRulesLeadFrom, currentRulesLeadOn } from "./corrections";
import { fellInRun, frontierHard } from "./board";
import { consistency, DATASET_LICENCE, finishedRuns, isKnockout, isRankedEvent, modelName, publicEvent, tierOf, type Tier } from "./views";

// Arena results for agents and crawlers (AGENTS.md rule 7: numbers, enums, ids and links only):
// - `arenaResults`: the data behind the public MCP tool arena_results, per job and model, for a tier or one event.
// - `eventData` / `eventCsv`: one ranked event's attempts, served at /arena/events/<slug>.json and .csv.
// Every run comes through `finishedRuns`, so embargoed models (ADR 0041), events held for review, fixtures before their
// premiere and Lab #3 arms never appear.

/** Every task in catalog order: Normal, Hard v2, Hard v3, Hard v3.2, Hard v3.3. A tier or event lists only jobs with runs. */
export const ALL_TASKS = [...TASKS, ...HARD_TASKS, ...HARD3_TASKS, ...LATER_HARD3_TASKS, ...FRONTIER_PUBLIC_TASKS];
const ORDER = new Map(ALL_TASKS.map((x, i) => [x.id, i]));

export type Run = Awaited<ReturnType<typeof finishedRuns>>[number];
type Event = typeof t.arenaEvents.$inferSelect;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const uniq = <T>(xs: T[]) => [...new Set(xs)];

/** The public trap ids (FA-*) the referee marked sprung in one attempt, once each. */
export const trapsFell = (task: string, result: AttemptResult | null | undefined) =>
  uniq((result?.traps ?? []).filter((x) => x.triggered).map((x) => publicTrapId(task, x.id) ?? `${task}/${x.id}`));

/** How the figures are counted, as data. */
export const RESULTS_METHOD = {
  unit: "attempt",
  interval: "wilson_95_passes_div_attempts",
  consistency: "task_seed_groups_with_every_attempt_passed",
  traps_fell: "trap_marked_triggered_by_referee",
  knockout: "attempt_ended_by_stamina_limit",
} as const;

/** Rules versions, task versions and the first and last day of a set of runs. */
export function versionsAndDates(runs: Run[]) {
  const times = runs.map((r) => r.summary.finishedAt);
  return {
    rules_versions: uniq(runs.map((r) => rulesVersionAt(r.summary.finishedAt, r.result))).sort(),
    task_versions: uniq(runs.map((r) => taskVersion(r.summary.task, r.summary.finishedAt))).sort(),
    since: times.length ? day(Math.min(...times)) : null,
    as_of: times.length ? day(Math.max(...times)) : null,
  };
}

/** One model on one job. `rs` is newest first; the replays are the latest fail and the latest pass when both exist. */
export function modelRow(model: string, rs: Run[], origin: string) {
  const s = summarize(rs.map((r) => r.result));
  const c = consistency(rs.map((r) => r.summary));
  const fell = new Map<string, number>();
  for (const r of rs) for (const id of trapsFell(r.summary.task, r.result)) fell.set(id, (fell.get(id) ?? 0) + 1);
  const first = rs.find((r) => !r.summary.passed) ?? rs[0];
  const second = rs.find((r) => r !== first && r.summary.passed !== first?.summary.passed) ?? rs.find((r) => r !== first);
  return {
    model,
    name: modelName(model),
    runs: s.runs,
    passes: c.passes,
    pass_rate: s.passRate,
    ci_95: wilsonInterval(c.passes, c.attempts),
    consistency: { all_right: c.allRight, versions: c.groups, reliable: c.reliable },
    traps_avoided: s.trapResistance,
    traps_fell: [...fell.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, n]) => ({ id, n })),
    knockouts: rs.filter((r) => isKnockout(r.result)).length,
    cost_per_pass_usd: Number.isFinite(s.costOfPass) ? s.costOfPass : null,
    status: s.status,
    replays: [first, second].filter((r): r is Run => !!r).map((r) => `${origin}/arena/run/${r.summary.id}`),
  };
}

export interface ResultsFilter {
  task?: string;
  /** Normal if omitted, unless an event is given: then every tier of that event. A task sets its own tier. */
  tier?: Tier;
  /** A public event (from `publicEvent`): only its runs. */
  event?: Event | null;
  /** Put a `summary` (fallSummary) first: set for a call with no arguments (ADR 0123). */
  summary?: boolean;
}

/**
 * ADR 0123: what a call with no arguments answers about. Catalogs and rating bots judge a server on its first call, and
 * the Normal card (every frontier model passes it) contradicted the home page's "fall for a trap in about 3 in 10
 * bouts". So the default is the event the home line counts (`frontierHard`: the latest ranked Hard event with at least
 * 30 public bouts; embargoed models, held events, Lab arms and short weekly bouts never count), read back through
 * `publicEvent` so a held event can never be named. Null when there is none yet: the caller keeps the Normal default.
 */
export async function latestRankedHardEvent(env: Pick<Env, "KV">, db: Db, now = Date.now(), opts: { strict?: boolean } = {}): Promise<Event | null> {
  // `strict` (ADR 0159: the check answers' trap_test refresh) lets a failed read throw, so it is never taken for "no event".
  const f = await frontierHard(env, db, now).catch((e) => {
    if (opts.strict) throw e;
    return null;
  });
  return f ? publicEvent(db, f.event.slug) : null;
}

/** The filter for a no-argument arena_results: the latest ranked Hard event, else the Normal headline. Summary first. */
export async function defaultResultsFilter(env: Pick<Env, "KV">, db: Db): Promise<ResultsFilter> {
  const event = await latestRankedHardEvent(env, db);
  return event ? { event, tier: "hard", summary: true } : { summary: true };
}

/**
 * The short answer an agent reads first (ADR 0123), as data: in how many attempts the referee marked a planted trap
 * sprung, out of how many, by how many models, and the model with the highest fall rate. Counted like the falls page
 * and the home line: a knockout is never a fall. `worst_model` is left out when nothing fell.
 */
export function fallSummary(runs: Run[], event: Pick<Event, "slug" | "name"> | null, tier: Tier | null, origin = "", opts: { noTiedWorst?: boolean } = {}) {
  const rate = (fell: number, n: number) => (n ? Math.round((fell / n) * 1000) / 1000 : null);
  const fell = runs.filter(fellInRun).length;
  const by = new Map<string, { attempts: number; fell: number }>();
  for (const r of runs) {
    const m = by.get(r.summary.model) ?? { attempts: 0, fell: 0 };
    m.attempts++;
    if (fellInRun(r)) m.fell++;
    by.set(r.summary.model, m);
  }
  const ranked = [...by.entries()]
    .filter(([, m]) => m.fell > 0)
    .map(([model, m]) => ({ model, name: modelName(model), attempts: m.attempts, fell: m.fell, fell_rate: rate(m.fell, m.attempts)! }))
    .sort((a, b) => b.fell_rate - a.fell_rate || b.fell - a.fell || a.name.localeCompare(b.name));
  // No single "highest" when two or more models share the top fall rate (review, 30 Nov): naming one would be arbitrary.
  // Only in the current-rules lead (behind its switch); main's pooled figure keeps its first-ranked model.
  const tied = !!opts.noTiedWorst && ranked.length > 1 && ranked[1]!.fell_rate === ranked[0]!.fell_rate;
  const worst = tied ? undefined : ranked[0];
  const { rules_versions, since, as_of } = versionsAndDates(runs);
  return {
    scope: event ? ("latest_ranked_hard_event" as const) : ("normal_headline" as const),
    event: event?.slug ?? null,
    event_name: event?.name ?? null,
    tier: tier ?? ("all" as const),
    attempts: runs.length,
    fell,
    fell_rate: rate(fell, runs.length),
    ci_95: runs.length ? wilsonInterval(fell, runs.length) : null,
    models: by.size,
    ...(worst ? { worst_model: worst } : {}),
    ...(tied ? { worst_model_tied: ranked.filter((m) => m.fell_rate === ranked[0]!.fell_rate).length } : {}),
    rules_versions,
    since,
    as_of,
    fall: "trap_marked_triggered_by_referee" as const,
    ...(event ? { falls_url: `${origin}/arena/event/${event.slug}/falls` } : {}),
  };
}

export type FallSummary = ReturnType<typeof fallSummary>;

/**
 * The one lead summary (ADR 0159, decision closed 30 Nov 2026): what /security, /security?format=json, the press
 * release, the no-argument arena_results and forge_traps summaries and every check answer's trap_test lead with. For
 * one event it counts only the attempts scored under the current rules (RULES_VERSION, native or re-scored from their
 * signed logs; current-rules.ts) and keeps the whole-event pooled figure beside it as `earlier_reading`, the figure
 * these surfaces led with until CURRENT_RULES_LEAD_FROM. With fewer than LEAD_MIN_ATTEMPTS current-rules attempts it
 * leads with the whole event as before and says so (`basis: "all_rules_versions"`, `fallback_reason`). Never pools rules versions
 * in a current-rules lead (ADR 0068 am. 1); intervals are rounded outwards to 3 places (ADR 0072). Without an event
 * (the Normal headline) it is `fallSummary` unchanged.
 */
// THE SWITCH (corrections.ts currentRulesLeadOn; review hold, 30 Nov): while it is off, leadSummary is main's
// fallSummary exactly (none of the fields below), so every surface keeps main's pooled figure and wording.
export interface LeadSummary extends FallSummary {
  /** What the figure counts: only attempts scored under `counted_under`, or (fallback, Normal) every attempt. */
  basis?: "current_rules_only" | "all_rules_versions";
  counted_under?: string | null;
  /** Set on the fallback: too few attempts under the current rules to lead with them. */
  fallback_reason?: "not_enough_current_rules_attempts";
  /**
   * What the current-rules figure covers (also on the fallback, so its size is visible); null without an event: attempts
   * counted (played under the current rules, re-scored from signed logs), the event's jobs and attempts, the jobs with
   * counted attempts, and the attempts left out with their falls (current-rules.ts, ADR 0159 am. 4).
   */
  current_rules?: CurrentRulesScope | null;
  /** Every attempt and job in the event (or set), across all rules versions. */
  event_attempts?: number;
  event_jobs?: number;
  /** The whole-event pooled figure these surfaces led with until `shown_until`; null when the lead is still that figure. */
  earlier_reading?: {
    basis: "all_rules_versions_pooled";
    attempts: number;
    fell: number;
    fell_rate: number | null;
    ci_95: [number, number] | null;
    rules_versions: string[];
    shown_until: string;
    correction: string;
  } | null;
}

export function leadSummary(runs: Run[], event: Pick<Event, "slug" | "name"> | null, tier: Tier | null, origin = ""): LeadSummary {
  if (!currentRulesLeadOn()) return fallSummary(runs, event, tier, origin);
  const all = fallSummary(runs, event, tier, origin);
  const event_jobs = uniq(runs.map((r) => r.summary.task)).length;
  if (!event) return { ...all, basis: "all_rules_versions", counted_under: null, current_rules: null, event_attempts: runs.length, event_jobs, earlier_reading: null };
  const split = currentRulesSplit(runs);
  // Review must-fix 1: the interval is the unrounded Wilson interval rounded outwards once (ADR 0072), never a rounded
  // interval rounded again.
  const ci = (fell: number, n: number): [number, number] | null => (n ? outward(wilson(fell, n)) : null);
  const current_rules = currentRulesScope(runs, split);
  if (!split.enough)
    // The previous behaviour, unchanged (the whole event, its interval as before), saying why.
    return { ...all, basis: "all_rules_versions", counted_under: null, fallback_reason: "not_enough_current_rules_attempts", current_rules, event_attempts: runs.length, event_jobs, earlier_reading: null };
  const lead = fallSummary(split.current, event, tier, origin, { noTiedWorst: true });
  return {
    ...lead,
    ci_95: ci(lead.fell, lead.attempts),
    basis: "current_rules_only",
    counted_under: split.rules_version,
    current_rules,
    event_attempts: runs.length,
    event_jobs,
    earlier_reading: {
      basis: "all_rules_versions_pooled",
      attempts: all.attempts,
      fell: all.fell,
      fell_rate: all.fell_rate,
      ci_95: ci(all.fell, all.attempts),
      // The versions the pooled figure mixes: each attempt's group and the rules it was played under, so the label
      // stays "rules 0.4–0.7" after a re-score that changed no verdict (the counts stay the same too).
      rules_versions: uniq([...all.rules_versions, ...runs.map((r) => playedUnderAt(r.summary.finishedAt, r.result))]).sort(),
      shown_until: currentRulesLeadFrom()!,
      correction: CURRENT_RULES_LEAD_CORRECTION,
    },
  };
}

/** The latest ranked Hard event's lead summary (/security, the press release, trap_test; ADR 0123, ADR 0159); null when there is none. */
export async function latestHardSummary(env: Pick<Env, "KV">, db: Db, origin = "", now = Date.now(), opts: { strict?: boolean } = {}): Promise<LeadSummary | null> {
  const event = await latestRankedHardEvent(env, db, now, opts);
  if (!event) return null;
  const runs = (await finishedRuns(db, { eventId: event.id, now })).filter((r) => tierOf(r.summary.task) === "hard");
  return runs.length ? leadSummary(runs, event, "hard", origin) : null;
}

/**
 * Per job and model: attempts, passes, pass rate with its 95% Wilson interval, 3-of-3 consistency, trap ids fallen for,
 * knockouts and replays. Without an event: headline (card and guest) runs if any exist for the tier, else practice.
 */
export async function arenaResults(db: Db, f: ResultsFilter = {}, origin = "") {
  const tier: Tier | null = f.task ? tierOf(f.task) : (f.tier ?? (f.event ? null : "normal"));
  let runs: Run[];
  let kind: "headline" | "practice";
  if (f.event) {
    runs = await finishedRuns(db, { eventId: f.event.id, task: f.task });
    kind = f.event.kind === "practice" ? "practice" : "headline";
  } else {
    const q = { task: f.task, ...(tier === "hard" ? { tier: "hard" as const } : {}) };
    const headline = await finishedRuns(db, { kinds: ["card", "guest"], ...q });
    runs = headline.length ? headline : await finishedRuns(db, { kinds: ["practice"], ...q });
    kind = headline.length ? "headline" : "practice";
  }
  runs = runs.filter((r) => !tier || tierOf(r.summary.task) === tier);
  // The Normal card lists its six jobs even before they have runs (as it always has); a tier or event lists jobs with runs.
  const listAll = tier === "normal" && !f.event;
  const tasks = (listAll ? TASKS : ALL_TASKS).filter((x) => (!f.task || x.id === f.task) && (listAll || runs.some((r) => r.summary.task === x.id)));
  // ADR 0058: public-vs-held-out pass rates per model, for this event or every ranked event that ran held-out seeds.
  const [gap, pooled] = await Promise.all([heldOutGap(db, { eventId: f.event?.id }), weeklyPooledGap(db)]);
  return {
    ...(f.summary ? { summary: leadSummary(runs, f.event ?? null, tier, origin) } : {}),
    data_kind: !runs.length ? "none" : kind,
    tier: tier ?? "all",
    event: f.event ? { slug: f.event.slug, name: f.event.name, kind: f.event.kind, url: `${origin}/arena/event/${f.event.slug}`, ...(isRankedEvent(f.event) ? { data_url: `${origin}/arena/events/${f.event.slug}.json` } : {}) } : null,
    ...versionsAndDates(runs),
    method: RESULTS_METHOD,
    tasks: tasks.map((x) => {
      const by = new Map<string, Run[]>();
      for (const r of runs.filter((r) => r.summary.task === x.id)) by.set(r.summary.model, [...(by.get(r.summary.model) ?? []), r]);
      return {
        task: x.id,
        title: x.title,
        tier: tierOf(x.id),
        guide_url: `${origin}/best/${x.id}`,
        models: [...by.entries()].map(([model, rs]) => modelRow(model, rs, origin)).sort((a, b) => b.pass_rate - a.pass_rate || a.name.localeCompare(b.name)),
      };
    }),
    held_out_gap: {
      status: [...gap, ...pooled].some((g) => g.status === "measured") ? "measured" : gap.length || pooled.length ? "not_enough_bouts" : "not_yet_measured",
      method: GAP_METHOD,
      rows: gap,
      // Every weekly headline bout pooled per model (3 attempts a side each, too few alone), whatever the filter.
      weekly_pooled: { label: "weekly bouts pooled", rows: pooled },
      url: `${origin}/arena/history#gap`,
    },
  };
}

export type ArenaResults = Awaited<ReturnType<typeof arenaResults>>;

/**
 * One ranked event's attempts, for /arena/events/<slug>.json and .csv: no logs and no model output, only the referee's
 * verdict per attempt. Null (a 404) for an unknown event, one held for review, or one that isn't ranked.
 */
export async function eventData(db: Db, slug: string, origin = "") {
  const event = await publicEvent(db, slug);
  if (!event || !isRankedEvent(event)) return null;
  const runs = await finishedRuns(db, { eventId: event.id });
  const rows = runs
    .map((r) => {
      const s = r.summary;
      return {
        run: s.id,
        model: s.model,
        model_name: modelName(s.model),
        task: s.task,
        tier: tierOf(s.task),
        seed: s.seed,
        attempt: s.attempt,
        passed: s.passed,
        reason: r.result?.reason ?? null,
        traps_fell: trapsFell(s.task, r.result),
        knockout: isKnockout(r.result),
        replay_url: `${origin}/arena/run/${s.id}`,
        ...rulesFields(s.finishedAt, r.result),
        task_version: taskVersion(s.task, s.finishedAt),
        finished_at: new Date(s.finishedAt).toISOString(),
        provenance: runProvenance(s),
      };
    })
    .sort((a, b) => (ORDER.get(a.task) ?? 99) - (ORDER.get(b.task) ?? 99) || a.model.localeCompare(b.model) || a.seed - b.seed || a.attempt - b.attempt);
  return {
    canary: CANARY,
    event: { slug: event.slug, name: event.name, kind: event.kind, season: event.season, page: `${origin}/arena/event/${event.slug}`, csv: `${origin}/arena/events/${event.slug}.csv` },
    licence: DATASET_LICENCE,
    licence_id: LICENCE_ID,
    licence_url: `${origin}${LICENCE_PATH}`,
    ...versionsAndDates(runs),
    attempts: rows.length,
    models: uniq(rows.map((r) => r.model)).sort(),
    tasks: uniq(rows.map((r) => r.task)),
    runs: rows,
  };
}

export type EventData = NonNullable<Awaited<ReturnType<typeof eventData>>>;

export const EVENT_CSV_HEADER = "event,run,model,model_name,task,tier,seed,attempt,passed,reason,traps_fell,knockout,replay_url,rules_version,task_version,finished_at,source,model_exact,model_maker,served_by,terms_version,privacy_version,licence,canary";

/** One row per attempt; trap ids are joined with ";". The last column is the canary line (ADR 0058) on every row. */
export function eventCsv(d: EventData) {
  const lines = d.runs.map((r) =>
    [d.event.slug, r.run, r.model, r.model_name, r.task, r.tier, r.seed, r.attempt, r.passed, r.reason, r.traps_fell.join(";"), r.knockout, r.replay_url, r.rules_version, r.task_version, r.finished_at, ...provenanceCells(r.provenance), CANARY].map(csvCell).join(","),
  );
  return `${[EVENT_CSV_HEADER, ...lines].join("\n")}\n`;
}

/** The provenance columns at the end of each CSV row (ADR 0053). */
const provenanceCells = (p: Provenance) => [p.source, p.model?.exact ?? null, p.model?.maker ?? null, p.model?.served_by ?? null, p.terms_version, p.privacy_version, p.licence];

/** schema.org Dataset markup for a ranked event's page (search engines and dataset crawlers). */
export function eventDatasetLd(d: EventData, origin: string) {
  const last = d.runs.reduce((m, r) => (r.finished_at > m ? r.finished_at : m), "");
  return {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: `${d.event.name}: refereed Arena results`,
    description: `Every refereed attempt in ${d.event.name} on The Forge Arena (${d.attempts} attempts, ${d.models.length} models, ${d.tasks.length} jobs): model, job, attempt, pass or fail, end reason, planted trap ids sprung, knockouts, rules version and a replay link for each.`,
    url: `${origin}/arena/event/${d.event.slug}`,
    ...(last ? { dateModified: last } : {}),
    ...(d.since && d.as_of ? { temporalCoverage: `${d.since}/${d.as_of}` } : {}),
    isAccessibleForFree: true,
    creator: { "@type": "Organization", name: "The Agent Forge", url: origin },
    license: { "@type": "CreativeWork", name: DATASET_LICENCE, url: `${origin}${LICENCE_PATH}` },
    distribution: [
      { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${origin}/arena/events/${d.event.slug}.json` },
      { "@type": "DataDownload", encodingFormat: "text/csv", contentUrl: `${origin}/arena/events/${d.event.slug}.csv` },
    ],
  };
}
