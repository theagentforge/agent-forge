import { CANARY_ID } from "@forge/shared/drift-canary";
import { CHANGE_CLASSES, sha256Hex } from "@forge/shared/drift-monitor";

// ADR 0161: a dated, frozen panel of drift-monitor endpoints and a fixed observation window, so a denominator can be
// published while the first full polling pass is still running (the Registry listing grows faster than the pass).
// - Public (in /drift/coverage): the panel's size and how many of its endpoints have 2 comparable successful polls (12+
//   hours apart), in the window and all time. These are counts of polls, never change rates.
// - Internal (founders only): the panel's change events in the window, split three ways, and a reproducible stratified
//   sample of them for reading, with recorded verdicts and per-class precision (PRECISION_RULE). No change figure goes
//   public until its class is measured.

/** The panel's fixed cut-off: endpoints whose first successful observation happened before this instant. */
export const PANEL_CUT_OFF = "2026-12-01T00:00:00.000Z";
export const PANEL_WINDOW_DAYS = 14;
const CUT_MS = Date.parse(PANEL_CUT_OFF);
/** The named observation window: from the cut-off (inclusive) to cut-off + 14 days (exclusive). */
export const PANEL_WINDOW = { from: CUT_MS, to: CUT_MS + PANEL_WINDOW_DAYS * 86_400_000 } as const;
/** A second successful poll is comparable only when it came at least this long after the first successful one. */
export const COMPARABLE_GAP_HOURS = 12;
const GAP_MS = COMPARABLE_GAP_HOURS * 3_600_000;
export const PANEL_RULE = `Every remote endpoint whose first successful tools/list answer (its baseline) was recorded before the cut-off, leaving out our own canary and any endpoint on the opt-out list. Nothing joins the panel after the cut-off; an endpoint leaves it only by opting out. An endpoint has 2 comparable polls when a successful tools/list answer came at least ${COMPARABLE_GAP_HOURS} hours after its first successful one (inside the window: at least ${COMPARABLE_GAP_HOURS} hours after its first successful answer in the window).`;

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * SQL: endpoint `s` is not on the opt-out list (the same rules as optedOut() in @forge/shared/drift-monitor: an exact
 * Registry name or URL, case-insensitive; a host or any subdomain of it) and wasn't last skipped for an opt-out.
 */
export const NOT_OPTED_OUT = `coalesce(s.last_status, '') != 'skipped_optout' AND NOT EXISTS (
  SELECT 1 FROM drift_optouts o WHERE trim(o.value) != '' AND (
    (o.kind = 'registry_name' AND lower(s.registry_name) = lower(trim(o.value)))
    OR (o.kind = 'url' AND lower(s.remote_url) = lower(trim(o.value)))
    OR (o.kind = 'host' AND (lower(s.host) = lower(trim(o.value)) OR substr(lower(s.host), -length(trim(o.value)) - 1) = '.' || lower(trim(o.value))))))`;

/**
 * SQL: endpoint `s` has a comparable second poll at some time. first_observed_at is the baseline poll's time (written in
 * the same batch as that poll: apps/drift-monitor store.ts) and last_ok_at the latest successful poll's.
 */
export const COMPARABLE_ALL_TIME = `(s.first_observed_at IS NOT NULL AND s.last_ok_at >= s.first_observed_at + ${GAP_MS})`;

/** SQL: the panel. Binds ?1 = canary id, ?2 = cut-off (ms). */
const PANEL_WHERE = `s.first_observed_at IS NOT NULL AND s.first_observed_at < ?2 AND s.id != ?1 AND coalesce(s.registry_status, '') != 'canary' AND ${NOT_OPTED_OUT}`;
const PANEL_IDS = `SELECT s.id FROM drift_servers s WHERE ${PANEL_WHERE}`;

export interface PanelCounts {
  rule: string;
  cut_off: string;
  window_from: string;
  window_to: string;
  /** False until window_to has passed: the in-window count can still grow. */
  window_complete: boolean;
  comparable_gap_hours: number;
  panel_endpoints: number;
  endpoints_with_2plus_comparable_polls_in_window: number;
  endpoints_with_2plus_comparable_polls_all_time: number;
  computed_at: string;
}

/**
 * One aggregate query over the panel's drift_servers rows. The in-window figure reads each panel endpoint's successful
 * polls in the window through the drift_polls(server_id, at) index (about one a day each); the all-time figure reads none.
 */
export async function panelCounts(db: D1Database, now = Date.now()): Promise<PanelCounts> {
  const r = await db
    .prepare(
      `SELECT count(*) AS panel,
         coalesce(sum(CASE WHEN (SELECT max(q.at) - min(q.at) FROM drift_polls q WHERE q.server_id = s.id AND q.status = 'ok' AND q.at >= ?3 AND q.at < ?4) >= ${GAP_MS} THEN 1 ELSE 0 END), 0) AS win2,
         coalesce(sum(CASE WHEN ${COMPARABLE_ALL_TIME} THEN 1 ELSE 0 END), 0) AS all2
       FROM drift_servers s WHERE ${PANEL_WHERE}`,
    )
    .bind(CANARY_ID, CUT_MS, PANEL_WINDOW.from, PANEL_WINDOW.to)
    .first<{ panel: number; win2: number; all2: number }>();
  return {
    rule: PANEL_RULE,
    cut_off: PANEL_CUT_OFF,
    window_from: iso(PANEL_WINDOW.from),
    window_to: iso(PANEL_WINDOW.to),
    window_complete: now >= PANEL_WINDOW.to,
    comparable_gap_hours: COMPARABLE_GAP_HOURS,
    panel_endpoints: r?.panel ?? 0,
    endpoints_with_2plus_comparable_polls_in_window: r?.win2 ?? 0,
    endpoints_with_2plus_comparable_polls_all_time: r?.all2 ?? 0,
    computed_at: iso(now),
  };
}

/** The public panel counts are cached under a fixed KV key, so no request URL or query string can skip the cache. */
export const PANEL_CACHE_KEY = "drift-panel:counts:v1";
export const PANEL_CACHE_SECONDS = 600;

export async function cachedPanelCounts(env: Pick<Env, "DB" | "KV">, now = Date.now()): Promise<PanelCounts> {
  const hit = await env.KV.get<PanelCounts>(PANEL_CACHE_KEY, "json").catch(() => null);
  if (hit && hit.cut_off === PANEL_CUT_OFF && hit.rule === PANEL_RULE) return hit;
  const fresh = await panelCounts(env.DB, now);
  await env.KV.put(PANEL_CACHE_KEY, JSON.stringify(fresh), { expirationTtl: PANEL_CACHE_SECONDS }).catch(() => {});
  return fresh;
}

// --- Internal: the three-way split ---------------------------------------------------------------------------------

export interface PanelSplit {
  cut_off: string;
  window_from: string;
  window_to: string;
  events: number;
  whitespace_only: number;
  /** Every class except whitespace_only. */
  semantic: number;
  by_class: Record<string, number>;
  public: false;
}

/** The panel's change events in the window: total, whitespace-only, semantic (everything else), and per class. */
export async function panelSplit(db: D1Database): Promise<PanelSplit> {
  const rows = (
    await db
      .prepare(`SELECT e.change_class AS k, count(*) AS n FROM drift_events e WHERE e.observed_at >= ?3 AND e.observed_at < ?4 AND e.server_id IN (${PANEL_IDS}) GROUP BY e.change_class`)
      .bind(CANARY_ID, CUT_MS, PANEL_WINDOW.from, PANEL_WINDOW.to)
      .all<{ k: string; n: number }>()
  ).results;
  const by_class = Object.fromEntries(CHANGE_CLASSES.map((k) => [k, 0])) as Record<string, number>;
  for (const r of rows) by_class[r.k] = r.n;
  const events = rows.reduce((a, r) => a + r.n, 0);
  const ws = by_class.whitespace_only ?? 0;
  return { cut_off: PANEL_CUT_OFF, window_from: iso(PANEL_WINDOW.from), window_to: iso(PANEL_WINDOW.to), events, whitespace_only: ws, semantic: events - ws, by_class, public: false };
}

// --- Internal: the stratified precision sample ---------------------------------------------------------------------

/** How many events to draw per class (fewer when fewer exist). */
export const SAMPLE_PLAN = { tool_added: 50, tool_removed: 50, schema: 25, description: 25, output_schema: 25 } as const;
export type SampleClass = keyof typeof SAMPLE_PLAN;
export const SAMPLE_CLASSES = Object.keys(SAMPLE_PLAN) as SampleClass[];
export const VERDICTS = ["true_change", "false_change", "unclear"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const READER_KINDS = ["human", "agent"] as const;
export type ReaderKind = (typeof READER_KINDS)[number];
/** A seed or a reader label: plain characters only (it is part of a KV key). */
export const LABEL = /^[A-Za-z0-9._-]{1,64}$/;
/** A class is "keep" only when the Wilson 95% lower bound of its human precision is at least this. */
export const PRECISION_FLOOR = 0.9;
/** The decided human events a class needs: min(drawn, this). */
export const MIN_DECIDED = 20;
export const PRECISION_KEY_PREFIX = "drift-precision:v1:";

/** The order of an event in the sample for a seed: sha256(seed + "\n" + event id), lowest first. */
export const sampleRank = (seed: string, id: number) => sha256Hex(`${seed}\n${id}`);

export interface SampleItem {
  event_id: number;
  server: { registry_name: string; remote_url: string };
  tool: string;
  change_class: SampleClass;
  observed_at: string;
  previous_at: string | null;
  before: { text: string | null; contract_digest: string | null; snapshot: string | null };
  after: { text: string | null; contract_digest: string | null; snapshot: string };
  verdict: Verdict | null;
}

export interface Sample {
  data_kind: "forge_drift_precision_sample";
  seed: string;
  cut_off: string;
  window_from: string;
  window_to: string;
  /** Verdicts are accepted only once the window has closed (until then the draw can still change). */
  window_complete: boolean;
  strata: { change_class: SampleClass; wanted: number; available: number; drawn: number; short_by: number }[];
  items: SampleItem[];
  verdict_values: typeof VERDICTS;
  public: false;
}

/** The ids drawn for a seed, per class, in sample order. Pure: same seed and events, same draw. */
export async function drawIds(seed: string, events: { id: number; k: string }[]) {
  const ranked = await Promise.all(events.filter((e) => e.k in SAMPLE_PLAN).map(async (e) => ({ ...e, r: await sampleRank(seed, e.id) })));
  ranked.sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : a.id - b.id));
  return SAMPLE_CLASSES.map((k) => {
    const all = ranked.filter((e) => e.k === k);
    const ids = all.slice(0, SAMPLE_PLAN[k]).map((e) => e.id);
    return { change_class: k, wanted: SAMPLE_PLAN[k], available: all.length, drawn: ids.length, short_by: SAMPLE_PLAN[k] - ids.length, ids };
  });
}

export async function precisionSample(db: D1Database, seed: string, now = Date.now()): Promise<Sample> {
  const events = (
    await db
      .prepare(`SELECT e.id AS id, e.change_class AS k FROM drift_events e WHERE e.observed_at >= ?3 AND e.observed_at < ?4 AND e.change_class IN (${SAMPLE_CLASSES.map((k) => `'${k}'`).join(", ")}) AND e.server_id IN (${PANEL_IDS})`)
      .bind(CANARY_ID, CUT_MS, PANEL_WINDOW.from, PANEL_WINDOW.to)
      .all<{ id: number; k: string }>()
  ).results;
  const strata = await drawIds(seed, events);
  const order = strata.flatMap((s) => s.ids);
  const details = new Map<number, Record<string, string | number | null>>();
  // D1 allows 100 bound parameters a statement.
  for (let i = 0; i < order.length; i += 90) {
    const ids = order.slice(i, i + 90);
    const rows = (
      await db
        .prepare(
          `SELECT e.id, e.tool, e.change_class, e.observed_at, e.previous_at, e.before_text, e.after_text, e.before_contract, e.after_contract, e.before_snapshot, e.after_snapshot, s.registry_name, s.remote_url
           FROM drift_events e JOIN drift_servers s ON s.id = e.server_id WHERE e.id IN (${ids.map((_, j) => `?${j + 1}`).join(", ")})`,
        )
        .bind(...ids)
        .all<Record<string, string | number | null>>()
    ).results;
    for (const r of rows) details.set(Number(r.id), r);
  }
  const items: SampleItem[] = order.flatMap((id) => {
    const r = details.get(id);
    if (!r) return [];
    return [
      {
        event_id: id,
        server: { registry_name: String(r.registry_name), remote_url: String(r.remote_url) },
        tool: String(r.tool),
        change_class: r.change_class as SampleClass,
        observed_at: iso(Number(r.observed_at)),
        previous_at: r.previous_at === null ? null : iso(Number(r.previous_at)),
        before: { text: (r.before_text as string | null) ?? null, contract_digest: (r.before_contract as string | null) ?? null, snapshot: (r.before_snapshot as string | null) ?? null },
        after: { text: (r.after_text as string | null) ?? null, contract_digest: (r.after_contract as string | null) ?? null, snapshot: String(r.after_snapshot) },
        verdict: null,
      },
    ];
  });
  return {
    data_kind: "forge_drift_precision_sample",
    seed,
    cut_off: PANEL_CUT_OFF,
    window_from: iso(PANEL_WINDOW.from),
    window_to: iso(PANEL_WINDOW.to),
    window_complete: now >= PANEL_WINDOW.to,
    strata: strata.map(({ ids: _ids, ...s }) => s),
    items,
    verdict_values: VERDICTS,
    public: false,
  };
}

// --- Verdicts and precision ----------------------------------------------------------------------------------------

export interface VerdictSet {
  version: 1;
  seed: string;
  reader: string;
  /** Declared by the founder session that sent the set (honour system). */
  reader_kind: ReaderKind;
  recorded_at: string;
  verdicts: { event_id: number; change_class: SampleClass; verdict: Verdict }[];
}

/** One reader's set for one seed; a reader sending again replaces their own set. */
export const verdictKey = (seed: string, readerKind: ReaderKind, reader: string) => `${PRECISION_KEY_PREFIX}${seed}:${readerKind}:${reader}`;

export async function saveVerdicts(kv: KVNamespace, set: VerdictSet) {
  await kv.put(verdictKey(set.seed, set.reader_kind, set.reader), JSON.stringify(set));
}

export async function loadVerdictSets(kv: KVNamespace, seed: string): Promise<VerdictSet[]> {
  const out: VerdictSet[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: `${PRECISION_KEY_PREFIX}${seed}:`, cursor });
    for (const k of page.keys) {
      const v = await kv.get<VerdictSet>(k.name, "json");
      if (v && v.version === 1) out.push(v);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

export const PRECISION_RULE = `Counted per event, not per read: when several readers of the same kind judge one event, its majority verdict counts (a tie counts as unclear). Precision = true_change / (true_change + false_change); unclear is left out. A class needs at least min(drawn, ${MIN_DECIDED}) decided human events, else "insufficient". It is "keep" only when the Wilson 95% lower bound of its human precision is at least ${PRECISION_FLOOR}, otherwise "suppress". Agent reads alone never make a class "keep": with too few human reads, qualifying agent reads give "agent_only" when they pass and "suppress" when they fail. reader_kind is declared by the founder session that sends the verdicts (honour system). Verdicts on events outside the current draw are ignored.`;

const Z = 1.96;
/** Wilson score interval lower bound (95%) for k successes in n, rounded down to 4 decimals; null when n is 0. */
export function wilsonLower(k: number, n: number): number | null {
  if (!n) return null;
  const p = k / n;
  const z2 = Z * Z;
  const lo = (p + z2 / (2 * n) - Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return Math.floor(Math.max(0, lo) * 10_000) / 10_000;
}

export type KindStatus = "keep" | "suppress" | "insufficient" | "not_measured";
export interface Tally {
  /** Events (not reads), each by its majority verdict. */
  true_change: number;
  false_change: number;
  unclear: number;
  n_decided: number;
  /** true_change / n_decided, 4 decimals; null with no decided event. */
  precision: number | null;
  wilson_lower_95: number | null;
}

/** An event's verdict from its readers of one kind: the majority; a tie at the top is unclear. */
function majority(vs: Verdict[]): Verdict {
  const c = { true_change: 0, false_change: 0, unclear: 0 };
  for (const v of vs) c[v]++;
  const top = Math.max(c.true_change, c.false_change, c.unclear);
  const at = VERDICTS.filter((v) => c[v] === top);
  return at.length === 1 ? at[0]! : "unclear";
}

function tally(byEvent: Map<number, Verdict[]>): Tally {
  const t = { true_change: 0, false_change: 0, unclear: 0 };
  for (const vs of byEvent.values()) t[majority(vs)]++;
  const n = t.true_change + t.false_change;
  return { ...t, n_decided: n, precision: n ? Math.round((t.true_change / n) * 10_000) / 10_000 : null, wilson_lower_95: wilsonLower(t.true_change, n) };
}

function kindStatus(t: Tally, drawn: number): KindStatus {
  if (!drawn) return "not_measured";
  if (!t.n_decided || t.n_decided < Math.min(drawn, MIN_DECIDED)) return "insufficient";
  return (t.wilson_lower_95 ?? 0) >= PRECISION_FLOOR ? "keep" : "suppress";
}

export interface PrecisionSummary {
  data_kind: "forge_drift_precision_summary";
  seed: string;
  floor: number;
  min_decided: number;
  rule: string;
  window_complete: boolean;
  /** Verdict sets by declared reader kind; `ignored` counts verdicts on events outside the current draw. */
  reader_sets: { reader: string; reader_kind: ReaderKind; recorded_at: string; verdicts: number; ignored: number }[];
  by_class: {
    change_class: SampleClass;
    drawn: number;
    human: Tally;
    agent: Tally;
    status_human: KindStatus;
    status_agent: KindStatus;
    status: "keep" | "suppress" | "agent_only" | "insufficient" | "not_measured";
  }[];
  public: false;
}

/** Per class, from the current draw only (PRECISION_RULE). */
export function precisionSummary(sample: Pick<Sample, "seed" | "strata" | "items" | "window_complete">, sets: VerdictSet[]): PrecisionSummary {
  const classOf = new Map(sample.items.map((i) => [i.event_id, i.change_class]));
  const inDraw = (v: { event_id: number }) => classOf.has(v.event_id);
  return {
    data_kind: "forge_drift_precision_summary",
    seed: sample.seed,
    floor: PRECISION_FLOOR,
    min_decided: MIN_DECIDED,
    rule: PRECISION_RULE,
    window_complete: sample.window_complete,
    reader_sets: sets.map((s) => ({ reader: s.reader, reader_kind: s.reader_kind, recorded_at: s.recorded_at, verdicts: s.verdicts.filter(inDraw).length, ignored: s.verdicts.filter((v) => !inDraw(v)).length })),
    by_class: sample.strata.map((st) => {
      const k = st.change_class;
      const of = (kind: ReaderKind) => {
        const m = new Map<number, Verdict[]>();
        for (const s of sets) {
          if (s.reader_kind !== kind) continue;
          for (const v of s.verdicts) if (classOf.get(v.event_id) === k) m.set(v.event_id, [...(m.get(v.event_id) ?? []), v.verdict]);
        }
        return tally(m);
      };
      const human = of("human");
      const agent = of("agent");
      const status_human = kindStatus(human, st.drawn);
      const status_agent = kindStatus(agent, st.drawn);
      const status: PrecisionSummary["by_class"][number]["status"] =
        status_human === "keep" || status_human === "suppress" ? status_human
        : status_agent === "suppress" ? "suppress"
        : status_agent === "keep" ? "agent_only"
        : status_human;
      return { change_class: k, drawn: st.drawn, human, agent, status_human, status_agent, status };
    }),
    public: false,
  };
}
