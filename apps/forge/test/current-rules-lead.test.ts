import { Attempt, DEFAULT_CAPS, HARD3_TASKS, RULES_VERSION, wilsonInterval, type TaskType } from "@forge/arena";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SWITCH_DATE, switchOn } from "./current-rules-switch";
import { frontierHard, MIN_RUNS } from "../src/arena/board";
import { countingChanges, correctionsLog } from "../src/arena/corrections";
import { CURRENT_RULES_LEAD_CORRECTION, currentRulesSplit, LEAD_MIN_ATTEMPTS } from "../src/arena/current-rules";
const CURRENT_RULES_LEAD_FROM = SWITCH_DATE;
import { outward, wilson } from "../src/arena/holdout";
import { HEADLINE } from "../src/arena/lineup";
import { latestHardSummary, leadSummary, type Run as ResultRun } from "../src/arena/results";
import * as t from "../src/db/schema";
import { getDb } from "../src/services/db";
import { compactTrapTest, computeTrapTest } from "../src/services/trap-test";
import { boardHardLine } from "../src/web/home-wire";
import { trapTestLine } from "../src/web/trap-test-line";
import { trapTestOutput } from "../src/mcp-output";
import { fetchWorker } from "./helpers";
import "../src/index";

// ADR 0159, open decision closed (Dinike, 30 Nov 2026 16:17 Colombo, decision log item 2): the latest ranked Hard event
// leads with one figure counted under the current rules only (native or re-scored from signed logs), labelled as a
// re-score, with the earlier pooled figure beside it and dated. One shared summary (leadSummary) feeds /security, its
// JSON, the press release, the no-argument arena_results and forge_traps summaries and trap_test; the home Hard line
// and the falls page use the same split (current-rules.ts).

const HOUR = 3_600_000;
const now = Date.now();
const MODELS = HEADLINE.filter((m) => !m.retired && !m.embargoed).map((m) => m.id).slice(0, 6);
const host = new URL(env.PUBLIC_ORIGIN).host;
const SLUG = "crucible-lead-hard";
const NAME = "Crucible lead: Hard";
const RESCORED = { rules: RULES_VERSION, at: "2026-11-06T09:35:00Z" };

type Row = typeof t.arenaRuns.$inferInsert;
let n = 0;
function run(model: string, task: TaskType, finishedAt: number, fell: boolean, extra: { rules?: string; rescored?: unknown } = {}): Row {
  let clock = 0;
  const a = new Attempt(task, 1_600_000, { caps: task.caps ?? DEFAULT_CAPS, now: () => (clock += 1000) });
  a.recordTurn({ tokensIn: 900, tokensOut: 40, cost: 0.002, latencyMs: 700, text: "ok" });
  a.call("finish", { status: "cannot_complete", summary: "Stopping." });
  const result = structuredClone(a.result!) as NonNullable<typeof a.result> & { rules?: string; rescored?: unknown };
  result.traps = task.traps.map((x, i) => ({ ...x, triggered: fell && i === 0 })) as typeof result.traps;
  Object.assign(result, extra);
  return { id: `crl-${n++}`, eventId: "crl-hard", modelId: model, task: task.id, seed: 1_600_000 + n, attemptNo: 1, status: "done", passed: !fell, score: 0.4, cost: 0.01, tokens: 940, provider: "test", result, log: a.log, finishedAt: finishedAt + n };
}

// Production's shape (Crucible 2: Hard): attempts under several rules versions, some re-scored under the current rules.
// The re-scored runs finished FIRST and the older-rules runs finished LAST: neither order may change what is counted.
const CURRENT = 36;
const CURRENT_FELL = 5;
const ALL = 76;
const ALL_FELL = 17;
// ADR 0159 am. 4 (review hold): the lead is behind a switch that only the publish commit turns on. These tests check
// it with the switch on (the simulated publish); rules07-full-rescore.test.ts checks that it changes nothing while off.
let restore = () => {};
afterAll(() => restore());
beforeAll(async () => {
  restore = switchOn();
  const db = getDb(env);
  await db.insert(t.arenaEvents).values([{ id: "crl-hard", slug: SLUG, name: NAME, season: "s0", kind: "card", status: "running" }]);
  const rows: Row[] = [];
  // 36 re-scored under the current rules from their signed logs (played under older rules, unstamped): 5 fell.
  for (let k = 0; k < CURRENT; k++) rows.push(run(MODELS[k % 6]!, HARD3_TASKS[k % 2]!, now - 40 * HOUR, k < CURRENT_FELL, { rescored: RESCORED }));
  // 36 scored under rules 0.6 (stamped), finishing last: 10 fell. 4 more unstamped (older rules by finish time): 2 fell.
  for (let k = 0; k < 36; k++) rows.push(run(MODELS[k % 6]!, HARD3_TASKS[2 + (k % 3)]!, now - 10 * HOUR, k < 10, { rules: "rules 0.6" }));
  for (let k = 0; k < 4; k++) rows.push(run(MODELS[k]!, HARD3_TASKS[5]!, now - 9 * HOUR, k < 2));
  await db.batch(rows.map((r) => db.insert(t.arenaRuns).values(r)) as [any, ...any[]]);
});

let ipn = 0;
async function mcp(name: string) {
  const res = await fetchWorker("/mcp/public", {
    method: "POST",
    headers: { Host: host, "CF-Connecting-IP": `198.51.100.${(ipn++ % 200) + 40}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  });
  const text = await res.text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)).result.structuredContent;
}
const page = async (path: string) => (await fetchWorker(path, { headers: { Accept: "text/html" } })).text();
const lineOf = (html: string, attr: string) => html.slice(html.indexOf(attr), html.indexOf("</p>", html.indexOf(attr)));

describe("the lead counts the current rules only (ADR 0159 closed)", () => {
  it("counts only attempts scored under the current rules, re-scored ones included, whatever order they finished in", async () => {
    const s = (await latestHardSummary(env, getDb(env), env.PUBLIC_ORIGIN))!;
    expect(s).toMatchObject({
      event: SLUG,
      basis: "current_rules_only",
      counted_under: RULES_VERSION,
      attempts: CURRENT,
      fell: CURRENT_FELL,
      fell_rate: 0.139,
      models: 6,
      rules_versions: [`${RULES_VERSION} re-scored`],
      current_rules: { rules_version: RULES_VERSION, attempts: CURRENT, rescored_from_signed_logs: CURRENT, jobs: 2, min_attempts: LEAD_MIN_ATTEMPTS },
      event_attempts: ALL,
      event_jobs: 6,
    });
    expect(s).not.toHaveProperty("fallback_reason");
    // Never pooled: no older rules version in the counted figure. The interval is rounded outwards (ADR 0072).
    expect(s.rules_versions.some((v) => !v.startsWith(RULES_VERSION))).toBe(false);
    // Review must-fix 1: the unrounded Wilson interval, rounded outwards once (never a rounded interval rounded again).
    const w = wilson(CURRENT_FELL, CURRENT);
    expect(s.ci_95).toEqual(outward(w));
    expect(s.ci_95![0]).toBeLessThanOrEqual(w[0]);
    expect(s.ci_95![1]).toBeGreaterThanOrEqual(w[1]);
    expect(s.earlier_reading!.ci_95).toEqual(outward(wilson(ALL_FELL, ALL)));
    // What it covers, as data: played vs re-scored, the jobs counted and the attempts left out with their falls.
    expect(s.current_rules).toMatchObject({ played_under_current_rules: 0, rescored_from_signed_logs: CURRENT, jobs: 2, event_jobs: 6, jobs_counted: ["refund-hard3", "scam-invoice-hard3"], event_attempts: ALL, not_counted: { attempts: ALL - CURRENT, fell: ALL_FELL - CURRENT_FELL } });
    expect(s.current_rules!.jobs_not_counted).toHaveLength(4);
    // The earlier pooled figure stays beside it, dated.
    expect(s.earlier_reading).toMatchObject({ basis: "all_rules_versions_pooled", attempts: ALL, fell: ALL_FELL, fell_rate: 0.224, shown_until: CURRENT_RULES_LEAD_FROM, correction: CURRENT_RULES_LEAD_CORRECTION });
    expect(s.earlier_reading!.rules_versions).toEqual(expect.arrayContaining(["rules 0.6", `${RULES_VERSION} re-scored`]));
  });

  it("picks the group by version order, never by finish time; a re-score under an older rules version doesn't count", () => {
    const at = Date.UTC(2026, 9, 25, 12);
    const mk = (i: number, finishedAt: number, result: Record<string, unknown>, fell = false) =>
      ({ summary: { id: `p${i}`, model: MODELS[i % 6]!, task: HARD3_TASKS[i % 3]!.id, finishedAt }, result: { traps: [{ id: "x", triggered: fell }], ...result } }) as unknown as ResultRun;
    const runs: ResultRun[] = [];
    // Native current-rules runs finishing first, re-scored current-rules runs in the middle, older ones finishing last.
    for (let i = 0; i < 20; i++) runs.push(mk(i, at, { rules: RULES_VERSION }, i < 2));
    for (let i = 20; i < 32; i++) runs.push(mk(i, at + HOUR, { rescored: { rules: RULES_VERSION } }, i < 23));
    for (let i = 32; i < 60; i++) runs.push(mk(i, at + 900 * HOUR, { rules: "rules 0.6", rescored: { rules: "rules 0.6" } }, true));
    const ev = { slug: "e", name: "E" };
    const a = leadSummary(runs, ev, "hard");
    const b = leadSummary([...runs].reverse(), ev, "hard");
    expect(a).toMatchObject({ basis: "current_rules_only", attempts: 32, fell: 5, event_attempts: 60 });
    expect(a.current_rules).toMatchObject({ attempts: 32, rescored_from_signed_logs: 12 });
    expect(b).toMatchObject({ attempts: a.attempts, fell: a.fell, ci_95: a.ci_95 });
    expect(currentRulesSplit(runs).current).toHaveLength(32);
  });

  it("with fewer than the minimum current-rules attempts: the previous behaviour, with an explicit note", () => {
    expect(LEAD_MIN_ATTEMPTS).toBe(MIN_RUNS);
    const mk = (i: number, result: Record<string, unknown>, fell = false) =>
      ({ summary: { id: `q${i}`, model: MODELS[i % 6]!, task: HARD3_TASKS[0]!.id, finishedAt: Date.UTC(2026, 9, 25) + i }, result: { traps: [{ id: "x", triggered: fell }], ...result } }) as unknown as ResultRun;
    const runs = [...Array.from({ length: LEAD_MIN_ATTEMPTS - 1 }, (_, i) => mk(i, { rescored: { rules: RULES_VERSION } })), ...Array.from({ length: 20 }, (_, i) => mk(100 + i, { rules: "rules 0.6" }, i < 4))];
    const s = leadSummary(runs, { slug: "e", name: "E" }, "hard");
    expect(s).toMatchObject({ basis: "all_rules_versions", counted_under: null, fallback_reason: "not_enough_current_rules_attempts", attempts: runs.length, fell: 4, earlier_reading: null });
    expect(s.current_rules).toMatchObject({ attempts: LEAD_MIN_ATTEMPTS - 1, min_attempts: LEAD_MIN_ATTEMPTS });
    // As before: the interval exactly as wilsonInterval gives it.
    expect(s.ci_95).toEqual(wilsonInterval(4, runs.length));
  });
});

describe("every surface shows the same current-rules figure", () => {
  it("/security, its JSON, the no-argument MCP summaries, trap_test and the press release agree", async () => {
    const s = (await latestHardSummary(env, getDb(env), env.PUBLIC_ORIGIN))!;
    const j = (await (await fetchWorker("/security?format=json")).json()) as any;
    expect(j.arena.latest_ranked_hard).toEqual(JSON.parse(JSON.stringify(s)));
    expect((await mcp("arena_results")).summary).toEqual(JSON.parse(JSON.stringify(s)));
    expect((await mcp("forge_traps")).summary).toEqual(JSON.parse(JSON.stringify(s)));
    const tt = (await computeTrapTest(env, now))!;
    expect(tt).toMatchObject({ basis: "current_rules_only", counted_under: RULES_VERSION, attempts: CURRENT, fell: CURRENT_FELL, fell_rate: s.fell_rate, ci_95: s.ci_95, rules_versions: s.rules_versions, models: s.models, since: s.since, as_of: s.as_of });
    expect(tt.earlier_reading).toMatchObject({ attempts: ALL, fell: ALL_FELL, shown_until: CURRENT_RULES_LEAD_FROM });
    expect(trapTestOutput.safeParse(tt).success).toBe(true);
    expect(trapTestOutput.safeParse(compactTrapTest(tt)).success).toBe(true);
    expect(compactTrapTest(tt)).toMatchObject({ counted_under: RULES_VERSION, attempts: CURRENT, rules_versions: tt.rules_versions });
    expect(String(trapTestLine(tt))).toContain(`${CURRENT_FELL} of ${CURRENT} attempts</b> (14%, 95% interval`);
    expect(String(trapTestLine(tt))).toContain(`counted under ${RULES_VERSION} on 2 of the event&#39;s 6 jobs (The Refund, The Scam Invoice); ${ALL - CURRENT} of the event&#39;s ${ALL} attempts (${ALL_FELL - CURRENT_FELL} of them fell) aren&#39;t counted (older rules, not re-scored)`);
    // trap_test, full and compact, say it as data: on 2 of the event's 6 jobs.
    expect(tt.current_rules).toEqual(s.current_rules);
    expect(compactTrapTest(tt)).toMatchObject({ jobs: 2, event_jobs: 6 });

    const sec = await page("/security");
    const line = lineOf(sec, "data-latest-hard");
    expect(line).toContain(`In ${NAME}, the latest ranked Hard event, ${CURRENT_FELL} of ${CURRENT} attempts (14%) fell for a planted trap</b>`);
    // Must-fixes 2 and 3: the jobs caveat is inside the main sentence, naming the jobs, and it says exactly which
    // attempts were re-scored and which weren't (never "where possible").
    expect(line).toContain(`(95% interval 6%–29%), counted under ${RULES_VERSION} on 2 of the event&#39;s 6 jobs (The Refund, The Scam Invoice): ${CURRENT} of its ${ALL} attempts, all re-scored from their signed logs; the other ${ALL - CURRENT} attempts (${ALL_FELL - CURRENT_FELL} of them fell) were scored under older rules and not re-scored, so they aren&#39;t counted; across 6 models`);
    expect(line).toContain('data-partial-jobs="2/6"');
    expect(line).toContain("See the falls (all rules versions)</a>");
    expect(line).not.toContain("where possible");
    // The earlier pooled figure, dated, with a link to the correction.
    const earlier = lineOf(sec, "data-earlier-reading");
    expect(earlier).toContain(`Earlier reading, shown until 1 Dec 2026: ${ALL_FELL} of ${ALL} attempts (22%, 95% interval`);
    expect(earlier).toContain("every rules version in the event counted together");
    expect(earlier).toContain(`/results-policy#${CURRENT_RULES_LEAD_CORRECTION}`);

    const press = await page(`/press/2026-11?v=${Date.now()}`);
    const at = press.indexOf('data-k="arena-latest-hard"');
    expect(at).toBeGreaterThan(0);
    const li = press.slice(at, press.indexOf("</li>", at));
    expect(li).toContain(`${CURRENT_FELL} of ${CURRENT} attempts (14%) fell for a planted trap`);
    expect(li).toContain(`counted under ${RULES_VERSION} on 2 of the event&#39;s 6 jobs (The Refund, The Scam Invoice): ${CURRENT} of its ${ALL} attempts, all re-scored from their signed logs; the other ${ALL - CURRENT} attempts`);
    expect(li).not.toContain("where possible");
    expect(li).toContain(`Earlier reading, shown until 1 Dec 2026: ${ALL_FELL} of ${ALL} attempts`);
  });

  it("the home Hard line uses the same count; the falls page says it counts every rules version and shows the current-rules count", async () => {
    const f = (await frontierHard(env, getDb(env), now))!;
    expect(f).toMatchObject({ event: { slug: SLUG }, runs: ALL, fell: ALL_FELL, current: { rules_version: RULES_VERSION, runs: CURRENT, fell: CURRENT_FELL, models: 6, rescored: CURRENT } });
    const home = String(boardHardLine(f));
    expect(home).toContain(`fell for a planted trap in ${CURRENT_FELL} of ${CURRENT} attempts counted under ${RULES_VERSION} on 2 of the event&#39;s 6 jobs (The Refund, The Scam Invoice); ${ALL - CURRENT} of the event&#39;s ${ALL} attempts (${ALL_FELL - CURRENT_FELL} of them fell) aren&#39;t counted (older rules, not re-scored).`);
    // Too few current-rules attempts: the whole event, saying it counts every rules version.
    expect(String(boardHardLine({ ...f, current: null }))).toContain(`${ALL_FELL} of ${ALL} attempts, counting every rules version in the event.`);

    const falls = await page(`/arena/event/${SLUG}/falls`);
    const note = lineOf(falls, "data-falls-rules");
    expect(note).toContain("These count every rules version in the event together (");
    expect(note).toContain(`Counted under the current rules only: <b>${CURRENT_FELL} of ${CURRENT} attempts</b>, counted under ${RULES_VERSION} on 2 of the event&#39;s 6 jobs (The Refund, The Scam Invoice); ${ALL - CURRENT} of the event&#39;s ${ALL} attempts (${ALL_FELL - CURRENT_FELL} of them fell) aren&#39;t counted (older rules, not re-scored)`);
    expect(note).not.toContain("where possible");
    const fj = (await (await fetchWorker(`/arena/event/${SLUG}/falls?format=json`)).json()) as any;
    expect(fj).toMatchObject({ counts: "all_rules_versions", attempts: ALL, fell: ALL_FELL, current_rules: { rules_version: RULES_VERSION, attempts: CURRENT, fell: CURRENT_FELL, jobs: 2, event_jobs: 6, rescored_from_signed_logs: CURRENT, played_under_current_rules: 0, not_counted: { attempts: ALL - CURRENT, fell: ALL_FELL - CURRENT_FELL } } });
  });

  it("the results policy lists the change under 'Corrections so far', and the methodology changelog has it", async () => {
    expect(countingChanges().map((c) => c.id)).toContain(CURRENT_RULES_LEAD_CORRECTION);
    const log = correctionsLog();
    expect(log.find((x) => x.id === CURRENT_RULES_LEAD_CORRECTION)).toMatchObject({ kind: "how_counted", date: CURRENT_RULES_LEAD_FROM, stored_results_updated: false });
    // The 6 Nov re-score correction is still listed, after it.
    expect(log.map((x) => x.id)).toContain("2026-11-rules-0.7-payee-claims");
    const html = await page("/results-policy");
    const corr = html.slice(html.indexOf('id="corrections-log"'));
    expect(corr).toContain(`<li id="${CURRENT_RULES_LEAD_CORRECTION}" data-correction-kind="how_counted"><b>${SWITCH_DATE}</b>`);
    expect(corr.indexOf(CURRENT_RULES_LEAD_CORRECTION)).toBeLessThan(corr.indexOf("2026-11-rules-0.7-payee-claims"));
    const pj = (await (await fetchWorker("/results-policy?format=json")).json()) as any;
    expect(pj.corrections.log.find((x: any) => x.id === CURRENT_RULES_LEAD_CORRECTION)).toMatchObject({ kind: "how_counted", counts: null, stored_results_updated: false });
    const meth = await page("/arena/methodology");
    expect(meth).toContain(`<time datetime="${SWITCH_DATE}">`);
    expect(meth).toContain("<b>reporting</b>: The latest ranked Hard event&#39;s lead figure");
  });
});
