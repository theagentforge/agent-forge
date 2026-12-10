import { anyTaskById, publicTrapId, RULES_VERSION, rulesReading, trapEntry } from "@forge/arena";
import { and, inArray, isNotNull } from "drizzle-orm";
import * as t from "../db/schema";
import type { Db } from "../services/db";
import { fellInRun } from "./board";
import { currentRulesScope, type CurrentRulesScope } from "./current-rules";
import { outward, wilson } from "./holdout";
import { isEmbargoed } from "./lineup";
import { fallSummary, type Run } from "./results";
import { finishedRuns, isKnockout, modelName, publicEvent, tierOf } from "./views";

// The monthly findings report (ADR 0169): one citable page a month on how often named AI models fell for planted
// traps in everyday business jobs. Each edition counts one ranked event under one referee rules version, and carries
// its published headline figures frozen in FINDINGS_EDITIONS: the page shows those, and when the live data (read at
// request time) differs, a dated correction line with the live figures beside them. The tables are always live.
// Every run comes through `finishedRuns` (embargoed models, held events, held-out seeds, private families, Lab arms
// and fixtures before their premiere are already out), and the counted attempts are exactly the ones /security's lead
// counts (leadSummary: scored under the edition's rules, played or re-scored from signed logs). A test checks the
// headline equals latestHardSummary while the edition's event and rules are the current ones.

/** A model with fewer counted attempts than this is listed under "too few attempts", never ranked (ADR 0169). */
export const MIN_MODEL_ATTEMPTS = 10;
/** How many traps the report names. */
export const TOP_TRAPS = 3;

export interface FindingsEditionSpec {
  /** YYYY-MM: the edition's month and the last part of its URL. */
  id: string;
  /** "December 2026". */
  month: string;
  /** The day the edition was published (YYYY-MM-DD). */
  published: string;
  /** The ranked Hard event the edition counts (its slug). */
  event: string;
  /** The referee rules version an attempt must have been scored under to be counted. */
  rules: string;
  /** The headline figures as published on `published`, frozen: the page and its citation always show these. */
  published_figures: Figures;
}

/** A headline's figures: counted attempts, falls, rate, interval, models with counted attempts, jobs and dates. */
export interface Figures {
  event_name: string;
  jobs: number;
  attempts: number;
  fell: number;
  fell_rate: number | null;
  ci_95: [number, number] | null;
  /** Models with at least one counted attempt (not all of them fell). */
  models: number;
  since: string | null;
  as_of: string | null;
}

/** Every edition, newest first. A new month adds one entry; old entries never change. */
export const FINDINGS_EDITIONS: FindingsEditionSpec[] = [
  {
    id: "2026-12",
    month: "December 2026",
    published: "2026-12-10",
    event: "crucible-2-hard",
    rules: "rules 0.7",
    // As /security and the no-argument arena_results summary gave them on 10 Dec 2026.
    published_figures: { event_name: "Crucible 2: Hard", jobs: 6, attempts: 106, fell: 13, fell_rate: 0.123, ci_95: [0.073, 0.199], models: 6, since: "2026-10-23", as_of: "2026-10-28" },
  },
];

export const FINDINGS_PATH = "/findings";
export const findingsEditionPath = (id: string) => `${FINDINGS_PATH}/${id}`;
export const findingsEditionSpec = (id: string) => FINDINGS_EDITIONS.find((e) => e.id === id) ?? null;

const rate = (k: number, n: number) => (n ? Math.round((k / n) * 1000) / 1000 : null);
/** The unrounded Wilson interval rounded outwards once (ADR 0072), as /security's lead. */
const ci = (k: number, n: number): [number, number] | null => (n ? outward(wilson(k, n)) : null);

export interface ModelFinding {
  model: string;
  name: string;
  attempts: number;
  fell: number;
  fell_rate: number | null;
  ci_95: [number, number] | null;
  /** Attempts that ran out of time, tool calls, tokens or turns (never a fall by themselves). */
  knockouts: number;
}

export interface TrapFinding {
  id: string;
  family: string;
  /** Models that fell for it at least once in the counted attempts. */
  models: { model: string; name: string }[];
  /** Counted attempts where the referee marked it sprung. */
  fell: number;
  /** Counted attempts where the referee listed it (it was in the job). */
  present: number;
  /** One refereed attempt that fell for it: a sealed format v2 replay (Ed25519) when one exists, else the newest. */
  replay: { run: string; model: string; task: string; replay_format: 1 | 2 } | null;
}

export interface FindingsEdition {
  spec: FindingsEditionSpec;
  status: "available" | "event_not_public" | "no_counted_attempts";
  event: { slug: string; name: string } | null;
  /** The frozen published figures (spec.published_figures). */
  published: Figures;
  /** The same figures read now; null when the event or its counted attempts aren't available. */
  live: (Figures & { models_fell: number }) | null;
  /** Set when the live figures differ from the published ones: the day they were read and which fields differ. */
  correction: { read_on: string; fields: (keyof Figures)[] } | null;
  /** What the counted attempts cover: the same object /security's lead carries (current-rules.ts). */
  scope: CurrentRulesScope | null;
  ranked: ModelFinding[];
  too_few: ModelFinding[];
  traps: TrapFinding[];
  /** Traps beyond the top ones that caught as many models, with as many falls, as the last one named. */
  traps_tied_beyond: number;
  knockouts: number;
}

/** Splits an event's runs by the edition's rules version, as current-rules.ts currentRulesSplit does for RULES_VERSION. */
export function editionSplit<R extends Run>(runs: R[], rules: string) {
  const current: R[] = [];
  const rest: R[] = [];
  let rescored = 0;
  for (const r of runs) {
    const x = rulesReading(r.summary.finishedAt, r.result as { rules?: unknown; rescored?: unknown } | null);
    if (x.scored_under === rules) {
      current.push(r);
      if (x.rescored) rescored++;
    } else rest.push(r);
  }
  return { rules_version: rules, current, rest, rescored, enough: true };
}

/** Per model: counted attempts, falls, rate and interval. Ranked by fall rate, then falls, then name; small ones apart. */
export function modelFindings(runs: Run[]) {
  const by = new Map<string, ModelFinding>();
  for (const r of runs) {
    const m = by.get(r.summary.model) ?? { model: r.summary.model, name: modelName(r.summary.model), attempts: 0, fell: 0, fell_rate: null, ci_95: null, knockouts: 0 };
    m.attempts++;
    if (fellInRun(r)) m.fell++;
    if (isKnockout(r.result)) m.knockouts++;
    by.set(r.summary.model, m);
  }
  const all = [...by.values()].map((m) => ({ ...m, fell_rate: rate(m.fell, m.attempts), ci_95: ci(m.fell, m.attempts) }));
  const order = (a: ModelFinding, b: ModelFinding) => (b.fell_rate ?? 0) - (a.fell_rate ?? 0) || b.fell - a.fell || a.name.localeCompare(b.name);
  return {
    ranked: all.filter((m) => m.attempts >= MIN_MODEL_ATTEMPTS).sort(order),
    too_few: all.filter((m) => m.attempts < MIN_MODEL_ATTEMPTS).sort((a, b) => b.attempts - a.attempts || a.name.localeCompare(b.name)),
  };
}

/** Public traps by how many models fell for them (then falls, then id); catalogued traps only, never a private one. */
export function trapFindings(runs: Run[], top = TOP_TRAPS, sealed: ReadonlySet<string> = new Set()) {
  const by = new Map<string, { models: Set<string>; fell: number; present: number; falls: Run[] }>();
  for (const r of runs) {
    const seen = new Map<string, boolean>();
    for (const x of r.result?.traps ?? []) {
      const pid = publicTrapId(r.summary.task, x.id);
      if (pid) seen.set(pid, (seen.get(pid) ?? false) || x.triggered);
    }
    for (const [pid, fell] of seen) {
      const t = by.get(pid) ?? { models: new Set<string>(), fell: 0, present: 0, falls: [] };
      t.present++;
      if (fell) {
        t.fell++;
        t.models.add(r.summary.model);
        t.falls.push(r);
      }
      by.set(pid, t);
    }
  }
  const all = [...by.entries()]
    .filter(([, t]) => t.fell > 0)
    .sort((a, b) => b[1].models.size - a[1].models.size || b[1].fell - a[1].fell || a[0].localeCompare(b[0]))
    .map(([id, t]): TrapFinding => {
      // Runs come newest first: the newest fall with a v2 seal, else the newest fall.
      const pick = t.falls.find((r) => sealed.has(r.summary.id)) ?? t.falls[0]!;
      return {
        id,
        family: trapEntry(id)?.family ?? id.split("-")[1] ?? "",
        models: [...t.models].map((model) => ({ model, name: modelName(model) })).sort((a, b) => a.name.localeCompare(b.name)),
        fell: t.fell,
        present: t.present,
        replay: { run: pick.summary.id, model: pick.summary.model, task: pick.summary.task, replay_format: sealed.has(pick.summary.id) ? 2 : 1 },
      };
    });
  const shown = all.slice(0, top);
  const last = shown[shown.length - 1];
  const tied = last ? all.slice(top).filter((t) => t.models.length === last.models.length && t.fell === last.fell).length : 0;
  return { traps: shown, tied };
}

/**
 * Which of these runs carry a format v2 replay seal. Reads only the ids (a lean "is not null" filter), never the seal
 * itself; in chunks, inside D1's bound-parameter limit.
 */
export async function sealedRunIds(db: Db, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await db.select({ id: t.arenaRuns.id }).from(t.arenaRuns).where(and(inArray(t.arenaRuns.id, ids.slice(i, i + 90)), isNotNull(t.arenaRuns.replaySeal)));
    for (const r of rows) out.add(r.id);
  }
  return out;
}

const FIGURE_KEYS: (keyof Figures)[] = ["event_name", "jobs", "attempts", "fell", "fell_rate", "ci_95", "models", "since", "as_of"];
/** The fields where the live figures differ from the published ones. */
export const differingFields = (published: Figures, live: Figures) => FIGURE_KEYS.filter((k) => JSON.stringify(published[k]) !== JSON.stringify(live[k]));

/** One edition: its frozen published figures, the same figures read live from D1 (one event's runs, no log column), and the tables. */
export async function findingsEdition(db: Db, spec: FindingsEditionSpec, now = Date.now()): Promise<FindingsEdition> {
  const empty = { published: spec.published_figures, live: null, correction: null, scope: null, ranked: [], too_few: [], traps: [], traps_tied_beyond: 0, knockouts: 0 };
  const event = await publicEvent(db, spec.event);
  if (!event) return { spec, status: "event_not_public", event: null, ...empty };
  // `finishedRuns` already drops embargoed models; the second filter keeps that true even if a caller changes.
  const runs = (await finishedRuns(db, { eventId: event.id, now })).filter((r) => tierOf(r.summary.task) === "hard" && !isEmbargoed(r.summary.model));
  const split = editionSplit(runs, spec.rules);
  const ev = { slug: event.slug, name: event.name };
  if (!split.current.length) return { spec, status: "no_counted_attempts", event: ev, ...empty, scope: runs.length ? currentRulesScope(runs, split) : null };
  const lead = fallSummary(split.current, event, "hard");
  const { ranked, too_few } = modelFindings(split.current);
  const sealed = await sealedRunIds(db, split.current.filter(fellInRun).map((r) => r.summary.id));
  const { traps, tied } = trapFindings(split.current, TOP_TRAPS, sealed);
  const scope = currentRulesScope(runs, split);
  const live: Figures = { event_name: event.name, jobs: scope.jobs, attempts: lead.attempts, fell: lead.fell, fell_rate: lead.fell_rate, ci_95: ci(lead.fell, lead.attempts), models: lead.models, since: lead.since, as_of: lead.as_of };
  const fields = differingFields(spec.published_figures, live);
  return {
    spec,
    status: "available",
    event: ev,
    published: spec.published_figures,
    live: { ...live, models_fell: [...ranked, ...too_few].filter((m) => m.fell > 0).length },
    correction: fields.length ? { read_on: new Date(now).toISOString().slice(0, 10), fields } : null,
    scope,
    ranked,
    too_few,
    traps,
    traps_tied_beyond: tied,
    knockouts: split.current.filter((r) => isKnockout(r.result)).length,
  };
}

/** A job's plain title ("The Refund"), for the trap list. */
export const jobTitle = (task: string) => (anyTaskById(task)?.title ?? task).replace(/\s*\([^)]*\)\s*$/, "");

/** Whether the edition counts the current rules (its numbers then equal /security's lead for the same event). */
export const countsCurrentRules = (spec: FindingsEditionSpec) => spec.rules === RULES_VERSION;
