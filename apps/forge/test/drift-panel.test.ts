import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CANARY_ID } from "@forge/shared/drift-canary";
import { coverage } from "../src/services/live-drift";
import {
  drawIds,
  PANEL_CACHE_KEY,
  PANEL_CUT_OFF,
  PANEL_RULE,
  PANEL_WINDOW,
  panelCounts,
  panelSplit,
  PRECISION_RULE,
  precisionSample,
  precisionSummary,
  saveVerdicts,
  wilsonLower,
  type Sample,
  type SampleClass,
  type Verdict,
  type VerdictSet,
} from "../src/services/drift-panel";
import { getDb } from "../src/services/db";
import { upsertHuman } from "../src/services/identity";
import worker from "../src/index";
import { newSession, SESSION_COOKIE } from "../src/web/session";
import { profile } from "./helpers";

// ADR 0161: the frozen panel (public counts of polls), the internal three-way split, and the stratified precision
// sample with verdicts. Fixture rows are written the way apps/drift-monitor writes them: first_observed_at is the
// baseline poll's time and last_ok_at the latest successful poll's.

const DB = env.DB;
const CUT = Date.parse(PANEL_CUT_OFF);
const { from: FROM, to: TO } = PANEL_WINDOW;
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

interface Ep {
  id: string;
  name: string;
  host: string;
  registryStatus?: string | null;
  /** The first is the baseline (successful). */
  polls: [at: number, status: string][];
}
const EPS: Ep[] = [
  // In the panel; 2 successful polls 24 h apart in the window.
  { id: "ep-a", name: "io.example/a", host: "a.example.com", polls: [[CUT - D, "ok"], [FROM + H, "ok"], [FROM + 25 * H, "ok"]] },
  // In the panel (baseline 1 ms before the cut-off); one poll exactly at window start (in), one exactly at its end (out).
  { id: "ep-b", name: "io.example/b", host: "b.example.com", polls: [[CUT - 1, "ok"], [FROM, "ok"], [TO, "ok"]] },
  // Baseline exactly at the cut-off: not in the panel.
  { id: "ep-c", name: "io.example/c", host: "c.example.com", polls: [[CUT, "ok"]] },
  // In the panel; errors in the window and only one successful poll there.
  { id: "ep-d", name: "io.example/d", host: "d.example.com", polls: [[CUT - 2 * D, "ok"], [FROM + H, "error"], [FROM + 2 * H, "error"], [TO - 1, "ok"]] },
  // The canary: never in the panel.
  { id: CANARY_ID, name: "theagentforge.io/drift-canary", host: "theagentforge.io", registryStatus: "canary", polls: [[CUT - 3 * D, "ok"], [FROM + H, "ok"], [FROM + 2 * D, "ok"]] },
  // Opted out by host (a subdomain of an opted-out host).
  { id: "ep-f", name: "io.example/f", host: "api.optout.example", polls: [[CUT - D, "ok"], [FROM + H, "ok"], [FROM + 2 * D, "ok"]] },
  // Opted out by Registry name (different case).
  { id: "ep-g", name: "io.example/G-Server", host: "g.example.com", polls: [[CUT - D, "ok"], [FROM + D, "ok"]] },
  // A host that only ends with the opted-out host's text (no dot before it): still in the panel. Baseline only.
  { id: "ep-i", name: "io.example/i", host: "notoptout.example", polls: [[CUT - D, "ok"]] },
  // In the panel; two successful polls in the window 1 minute short of 12 h apart: not comparable there.
  { id: "ep-j", name: "io.example/j", host: "j.example.com", polls: [[CUT - D, "ok"], [FROM + H, "ok"], [FROM + 13 * H - MIN, "ok"]] },
  // In the panel; two successful polls in the window exactly 12 h apart: comparable.
  { id: "ep-k", name: "io.example/k", host: "k.example.com", polls: [[CUT - H, "ok"], [FROM + 2 * H, "ok"], [FROM + 14 * H, "ok"]] },
  // In the panel; its only later successful poll came 11 h after the baseline: not comparable at any time.
  { id: "ep-l", name: "io.example/l", host: "l.example.com", polls: [[CUT - 6 * H, "ok"], [CUT + 5 * H, "ok"]] },
];

const ev = (server: string, k: string, at: number, i: number) =>
  DB.prepare(
    `INSERT INTO drift_events (server_id, poll_id, tool, observed_at, previous_at, change_class, description_changed, schema_changed, output_schema_changed, before_text, after_text, before_contract, after_contract, before_snapshot, after_snapshot, same_version)
     VALUES (?1, 1, ?2, ?3, ?4, ?5, 0, 0, 0, ?6, ?7, ?8, ?9, 'snap-before', 'snap-after', 1)`,
  ).bind(server, `tool_${k}_${i}`, at, at - D, k, k === "tool_added" ? null : `{"name":"t${i}","description":"old"}`, k === "tool_removed" ? null : `{"name":"t${i}","description":"new"}`, `sha256:${"b".repeat(64)}`, `sha256:${"a".repeat(64)}`);

function server(e: Ep) {
  const ok = e.polls.filter((p) => p[1] === "ok").map((p) => p[0]);
  return DB.prepare(
    "INSERT INTO drift_servers (id, registry_name, remote_url, host, transport, registry_version, registry_status, listed, first_listed_at, last_listed_at, next_poll_at, last_poll_at, last_ok_at, last_status, polls_total, polls_ok, first_observed_at) VALUES (?1, ?2, ?3, ?4, 'streamable-http', '1.0.0', ?5, 1, ?6, ?6, ?6, ?7, ?8, 'ok', ?9, ?10, ?11)",
  ).bind(e.id, e.name, `https://${e.host}/mcp`, e.host, e.registryStatus ?? null, CUT - 5 * D, Math.max(...e.polls.map((p) => p[0])), Math.max(...ok), e.polls.length, ok.length, e.polls[0]![0]);
}

beforeAll(async () => {
  const stmts: D1PreparedStatement[] = [];
  for (const e of EPS) {
    stmts.push(server(e));
    e.polls.forEach(([at, status], k) => stmts.push(DB.prepare("INSERT INTO drift_polls (server_id, at, status, baseline) VALUES (?1, ?2, ?3, ?4)").bind(e.id, at, status, k === 0 ? 1 : 0)));
  }
  stmts.push(DB.prepare("INSERT INTO drift_optouts (kind, value, added_at) VALUES ('host', 'optout.example', ?1), ('registry_name', 'io.example/g-server', ?1)").bind(CUT));
  // Panel endpoint A, in the window: 60 tool_added (more than the 50 wanted), 3 tool_removed, 2 whitespace, 1 description, 1 schema.
  let i = 0;
  for (let j = 0; j < 60; j++) stmts.push(ev("ep-a", "tool_added", FROM + H + j, i++));
  for (let j = 0; j < 3; j++) stmts.push(ev("ep-a", "tool_removed", FROM + 2 * H + j, i++));
  stmts.push(ev("ep-a", "whitespace_only", FROM + 3 * H, i++), ev("ep-b", "whitespace_only", FROM, i++));
  stmts.push(ev("ep-a", "description", FROM + 4 * H, i++), ev("ep-d", "schema", TO - 1, i++));
  // Outside: before the window, at its end, not in the panel, the canary, opted out.
  stmts.push(ev("ep-a", "description", FROM - 1, i++), ev("ep-a", "description", TO, i++), ev("ep-c", "description", FROM + H, i++), ev(CANARY_ID, "description", FROM + H, i++), ev("ep-f", "schema", FROM + H, i++));
  await DB.batch(stmts);
});

afterEach(() => {
  vi.useRealTimers();
});

let n = 0;
async function call(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", `198.51.100.${(n++ % 200) + 20}`);
  const res = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}${path}`, { ...init, headers, redirect: "manual" }) as never, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
async function cookieFor(githubId: number) {
  const h = await upsertHuman(getDb(env), profile({ id: githubId }), Date.now());
  return `${SESSION_COOKIE}=${await newSession(env.SESSION_SECRET, h.id)}`;
}

describe("frozen panel: public counts of polls", () => {
  it("counts the panel from first_observed_at with boundary times, the 12-hour gap, and no canary or opt-outs", async () => {
    const p = await panelCounts(DB, Date.parse("2026-12-09T00:00:00Z"));
    expect(p).toMatchObject({
      cut_off: "2026-12-01T00:00:00.000Z",
      window_from: "2026-12-01T00:00:00.000Z",
      window_to: "2026-12-15T00:00:00.000Z",
      window_complete: false,
      comparable_gap_hours: 12,
      panel_endpoints: 7, // a, b, d, i, j, k, l
      endpoints_with_2plus_comparable_polls_in_window: 2, // a (24 h) and k (exactly 12 h); j is 1 minute short
      endpoints_with_2plus_comparable_polls_all_time: 5, // a, b, d, j, k; l's second poll was 11 h after its baseline
      computed_at: "2026-12-09T00:00:00.000Z",
    });
    expect(p.rule).toBe(PANEL_RULE);
    expect(p.rule).toMatch(/at least 12 hours after its first successful one/);
    expect((await panelCounts(DB, TO)).window_complete).toBe(true);
  });

  it("coverage JSON and page carry the panel and the all-endpoints count (12-hour gap, opt-outs out), and no change figure", async () => {
    await env.KV.delete(PANEL_CACHE_KEY);
    const cov = await coverage(env, false);
    expect(cov.counts.endpoints_with_2plus_comparable_polls).toBe(5); // a, b, d, j, k (f and g opted out; c, i, l no gap; canary in no count)
    expect(cov.changes).toBeNull();
    const j = (await (await call("/drift/coverage.json?panel")).json()) as any;
    expect(Object.keys(j.panel).sort()).toEqual(
      ["comparable_gap_hours", "computed_at", "cut_off", "endpoints_with_2plus_comparable_polls_all_time", "endpoints_with_2plus_comparable_polls_in_window", "panel_endpoints", "rule", "window_complete", "window_from", "window_to"].sort(),
    );
    expect(j.panel.panel_endpoints).toBe(7);
    expect(j.changes).toBeNull();
    expect(JSON.stringify(j)).not.toMatch(/whitespace|semantic|tool_added/);
    const page = await (await call("/drift/coverage?panel")).text();
    for (const s of ['data-k="panel_endpoints"', 'data-k="endpoints_with_2plus_comparable_polls_in_window"', 'data-k="endpoints_with_2plus_comparable_polls"', "2026-12-01 00:00 UTC", "2026-12-15", "These count polls, not changes", "at least 12 hours after their first successful one", "12 hours apart inside the window"]) expect(page).toContain(s);
    expect(page).not.toContain("Semantic");
    expect(page).not.toContain("comparable over time");
  });

  it("the panel counts are cached under one KV key, so another query string doesn't recount; /drift/monitor doesn't compute them", async () => {
    await env.KV.delete(PANEL_CACHE_KEY);
    const first = (await (await call("/drift/coverage.json?cache-a")).json()) as any;
    expect(first.panel.panel_endpoints).toBe(7);
    await DB.batch([server({ id: "ep-m", name: "io.example/m", host: "m.example.com", polls: [[CUT - D, "ok"]] }), DB.prepare("INSERT INTO drift_polls (server_id, at, status, baseline) VALUES ('ep-m', ?1, 'ok', 1)").bind(CUT - D)]);
    const second = (await (await call("/drift/coverage.json?cache-b")).json()) as any;
    expect(second.panel).toEqual(first.panel);
    expect(await env.KV.get(PANEL_CACHE_KEY, "json")).toEqual(first.panel);
    await env.KV.delete(PANEL_CACHE_KEY);
    expect(((await (await call("/drift/coverage.json?cache-c")).json()) as any).panel.panel_endpoints).toBe(8);
    expect((await coverage(env, false, { panel: false })).panel).toBeNull();
    const monitor = await call("/drift/monitor?panel");
    expect(monitor.status).toBe(200);
    expect(await monitor.text()).not.toContain("Fixed panel");
  });
});

describe("internal: three-way split and the precision sample", () => {
  it("splits the panel's window events into total, whitespace-only, semantic and per class", async () => {
    const s = await panelSplit(DB);
    expect(s).toMatchObject({ events: 67, whitespace_only: 2, semantic: 65, public: false, by_class: { tool_added: 60, tool_removed: 3, whitespace_only: 2, description: 1, schema: 1, output_schema: 0 } });
  });

  it("the split shows on /admin/drift for founders only", async () => {
    expect((await call("/admin/drift?format=json")).status).toBe(302);
    const cookie = await cookieFor(Number(env.ADMIN_GITHUB_IDS));
    const j = (await (await call("/admin/drift?format=json", { headers: { Cookie: cookie } })).json()) as any;
    expect(j.panel_split).toMatchObject({ events: 67, semantic: 65 });
    const page = await (await call("/admin/drift", { headers: { Cookie: cookie } })).text();
    expect(page).toContain("data-panel-split");
  });

  it("draws the same sample for the same seed, a different order for another, and honours per-class limits", async () => {
    const a = await precisionSample(DB, "seed-one", TO - 1);
    const b = await precisionSample(DB, "seed-one", TO - 1);
    const c = await precisionSample(DB, "seed-two", TO - 1);
    expect(a.window_complete).toBe(false);
    expect((await precisionSample(DB, "seed-one", TO)).window_complete).toBe(true);
    expect(a.items.map((x) => x.event_id)).toEqual(b.items.map((x) => x.event_id));
    expect(a.items.map((x) => x.event_id)).not.toEqual(c.items.map((x) => x.event_id));
    expect(a.strata).toEqual([
      { change_class: "tool_added", wanted: 50, available: 60, drawn: 50, short_by: 0 },
      { change_class: "tool_removed", wanted: 50, available: 3, drawn: 3, short_by: 47 },
      { change_class: "schema", wanted: 25, available: 1, drawn: 1, short_by: 24 },
      { change_class: "description", wanted: 25, available: 1, drawn: 1, short_by: 24 },
      { change_class: "output_schema", wanted: 25, available: 0, drawn: 0, short_by: 25 },
    ]);
    expect(a.items).toHaveLength(55);
    expect(a.items.every((x) => x.verdict === null && x.server.registry_name !== "theagentforge.io/drift-canary")).toBe(true);
    const removed = a.items.find((x) => x.change_class === "tool_removed")!;
    expect(removed).toMatchObject({ server: { registry_name: "io.example/a" }, before: { contract_digest: `sha256:${"b".repeat(64)}`, snapshot: "snap-before" }, after: { text: null, snapshot: "snap-after" } });
    expect(removed.observed_at).toMatch(/^2026-12-01T02:00/);
    // Pure draw: order by sha256(seed + "\n" + id), independent of input order.
    const evs = Array.from({ length: 30 }, (_, k) => ({ id: k + 1, k: "schema" }));
    const d1 = await drawIds("x", evs);
    const d2 = await drawIds("x", [...evs].reverse());
    expect(d1[2]!.ids).toEqual(d2[2]!.ids);
    expect(d1[2]!.ids).toHaveLength(25);
  });
});

describe("precision: per event, minimum n, Wilson lower bound, human vs agent", () => {
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
  const PLAN: [SampleClass, number[]][] = [["tool_added", range(1, 50)], ["tool_removed", range(101, 150)], ["schema", range(201, 225)], ["description", range(301, 305)], ["output_schema", []]];
  const sample: Pick<Sample, "seed" | "strata" | "items" | "window_complete"> = {
    seed: "s",
    window_complete: true,
    strata: PLAN.map(([k, ids]) => ({ change_class: k, wanted: k.startsWith("tool") ? 50 : 25, available: ids.length, drawn: ids.length, short_by: 0 })),
    items: PLAN.flatMap(([k, ids]) => ids.map((id) => ({ event_id: id, change_class: k }) as Sample["items"][number])),
  };
  const set = (reader: string, kind: "human" | "agent", vs: [number[], Verdict][]): VerdictSet => ({
    version: 1, seed: "s", reader, reader_kind: kind, recorded_at: "2026-12-16T00:00:00.000Z",
    verdicts: vs.flatMap(([ids, v]) => ids.map((id) => ({ event_id: id, change_class: "tool_added" as SampleClass, verdict: v }))),
  });

  it("Wilson 95% lower bound", () => {
    expect(wilsonLower(50, 50)).toBe(0.9286);
    expect(wilsonLower(25, 25)).toBe(0.8668);
    expect(wilsonLower(9, 10)).toBeCloseTo(0.5958, 3);
    expect(wilsonLower(0, 0)).toBeNull();
  });

  it("applies every rule", () => {
    const sets = [
      // tool_added: 50 human true -> keep, though an agent says false on all (agent reads never decide over qualifying human reads).
      set("h1", "human", [[range(1, 50), "true_change"], [range(101, 119), "true_change"], [range(201, 225), "true_change"], [range(301, 305), "true_change"], [[999], "false_change"]]),
      set("a1", "agent", [[range(1, 50), "false_change"], [range(101, 150), "true_change"]]),
      // schema: three human readers; the majority (2 of 3) is true on each event, counted once per event (25, not 75).
      set("h2", "human", [[range(201, 225), "true_change"], [[301], "false_change"]]),
      set("h3", "human", [[range(201, 225), "false_change"]]),
    ];
    const s = precisionSummary(sample, sets);
    expect(s.rule).toBe(PRECISION_RULE);
    expect(s).toMatchObject({ floor: 0.9, min_decided: 20, public: false });
    const by = Object.fromEntries(s.by_class.map((x) => [x.change_class, x]));
    expect(by.tool_added).toMatchObject({ status_human: "keep", status_agent: "suppress", status: "keep", human: { true_change: 50, n_decided: 50, wilson_lower_95: 0.9286 }, agent: { false_change: 50 } });
    // tool_removed: 19 decided human events is under min(50, 20); 50 agent true is agent_only, never keep.
    expect(by.tool_removed).toMatchObject({ status_human: "insufficient", status_agent: "keep", status: "agent_only", human: { n_decided: 19 } });
    // schema: 25 of 25 true by majority, but the Wilson lower bound (0.8668) is under 0.90: suppress.
    expect(by.schema).toMatchObject({ status: "suppress", human: { true_change: 25, false_change: 0, n_decided: 25, precision: 1, wilson_lower_95: 0.8668 } });
    // description: event 301 is a 1-1 tie (unclear); 4 decided of the 5 drawn is under min(5, 20) = 5.
    expect(by.description).toMatchObject({ status: "insufficient", human: { true_change: 4, unclear: 1, n_decided: 4 } });
    expect(by.output_schema).toMatchObject({ drawn: 0, status: "not_measured" });
    // Event 999 isn't in the draw: ignored.
    expect(s.reader_sets.find((r) => r.reader === "h1")).toMatchObject({ reader_kind: "human", ignored: 1 });
  });

  it("qualifying agent reads that fail make a class suppress even without human reads", () => {
    const s = precisionSummary(sample, [set("a1", "agent", [[range(101, 130), "false_change"]])]);
    expect(s.by_class.find((x) => x.change_class === "tool_removed")).toMatchObject({ status_human: "insufficient", status_agent: "suppress", status: "suppress" });
  });
});

describe("internal: admin-only sample, verdicts and summary", () => {
  it("refuses anyone who isn't a signed-in founder", async () => {
    const stranger = await cookieFor(4_000_001);
    for (const init of [{}, { headers: { Cookie: stranger } }]) {
      for (const path of ["/admin/drift/sample.json?seed=a", "/admin/drift/precision.json?seed=a"]) {
        const res = await call(path, init);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: "admin_only" });
      }
      const post = await call("/admin/drift/verdicts", { ...init, method: "POST", headers: { ...(init.headers ?? {}), "Content-Type": "application/json" }, body: "{}" });
      expect(post.status).toBe(403);
    }
  });

  it("a founder draws a sample; verdicts wait for the window to close; then they're recorded per reader_kind and summarised", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TO - H);
    const cookie = await cookieFor(Number(env.ADMIN_GITHUB_IDS));
    expect((await call("/admin/drift/sample.json?seed=bad%20seed", { headers: { Cookie: cookie } })).status).toBe(400);
    const res = await call("/admin/drift/sample.json?seed=run-1", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const open = (await res.json()) as any;
    expect(open).toMatchObject({ data_kind: "forge_drift_precision_sample", seed: "run-1", window_complete: false, public: false, record_with: { method: "POST", path: "/admin/drift/verdicts" } });
    const removed = open.items.filter((x: any) => x.change_class === "tool_removed").map((x: any) => x.event_id);
    const post = (c: string, body: unknown, origin?: string) =>
      call("/admin/drift/verdicts", { method: "POST", headers: { Cookie: c, "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
    const early = await post(cookie, { csrf: open.record_with.csrf, seed: "run-1", reader: "dinike", reader_kind: "human", verdicts: [{ event_id: removed[0], verdict: "true_change" }] });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: "window_open", window_to: "2026-12-15T00:00:00.000Z" });

    vi.setSystemTime(TO + H);
    const c2 = await cookieFor(Number(env.ADMIN_GITHUB_IDS));
    const sample = (await (await call("/admin/drift/sample.json?seed=run-1", { headers: { Cookie: c2 } })).json()) as any;
    expect(sample.window_complete).toBe(true);
    const base = { csrf: sample.record_with.csrf, seed: "run-1" };
    expect((await post(c2, { ...base, csrf: "wrong", reader: "dinike", reader_kind: "human", verdicts: [{ event_id: removed[0], verdict: "true_change" }] })).status).toBe(403);
    expect((await post(c2, { ...base, reader: "dinike", reader_kind: "human", verdicts: [{ event_id: removed[0], verdict: "true_change" }] }, "https://evil.example")).status).toBe(403);
    expect((await post(c2, { ...base, reader: "dinike", reader_kind: "person", verdicts: [{ event_id: removed[0], verdict: "true_change" }] })).status).toBe(400);
    const notIn = await post(c2, { ...base, reader: "dinike", reader_kind: "human", verdicts: [{ event_id: 999_999, verdict: "true_change" }] });
    expect(notIn.status).toBe(400);
    expect(await notIn.json()).toMatchObject({ error: "not_in_sample", event_ids: [999_999] });
    const ok = await post(c2, { ...base, reader: "dinike", reader_kind: "human", verdicts: removed.map((id: number) => ({ event_id: id, verdict: "true_change" })) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ data_kind: "forge_drift_precision_verdicts_saved", reader_kind: "human", verdicts: 3 });
    expect((await post(c2, { ...base, reader: "claude", reader_kind: "agent", verdicts: removed.map((id: number) => ({ event_id: id, verdict: "true_change" })) })).status).toBe(200);
    // The same reader sending again replaces their set.
    await post(c2, { ...base, reader: "dinike", reader_kind: "human", verdicts: removed.map((id: number) => ({ event_id: id, verdict: "true_change" })) });
    // A stored set naming an event outside the current draw: ignored by the summary.
    await saveVerdicts(env.KV, { version: 1, seed: "run-1", reader: "old", reader_kind: "human", recorded_at: new Date().toISOString(), verdicts: [{ event_id: 999_998, change_class: "tool_removed", verdict: "false_change" }] });
    const sum = (await (await call("/admin/drift/precision.json?seed=run-1", { headers: { Cookie: c2 } })).json()) as any;
    const tr = sum.by_class.find((x: any) => x.change_class === "tool_removed");
    // 3 drawn, 3 decided human events (per event, not per read), all true: Wilson lower bound 0.4385 is under 0.90.
    expect(tr).toMatchObject({ drawn: 3, human: { true_change: 3, false_change: 0, n_decided: 3 }, agent: { true_change: 3 }, status_human: "suppress", status: "suppress" });
    expect(tr.human.wilson_lower_95).toBeLessThan(0.9);
    expect(sum.reader_sets.map((r: any) => `${r.reader}:${r.reader_kind}:${r.ignored}`).sort()).toEqual(["claude:agent:0", "dinike:human:0", "old:human:1"]);
    expect(sum).toMatchObject({ window_complete: true, public: false, rule: PRECISION_RULE });
  });
});
