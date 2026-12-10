import { Attempt, DEFAULT_CAPS, HARD3_TASKS, wilsonInterval, type TaskType } from "@forge/arena";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HEADLINE } from "../src/arena/lineup";
import { frontierHard } from "../src/arena/board";
import { latestHardSummary, latestRankedHardEvent } from "../src/arena/results";
import * as t from "../src/db/schema";
import { PUBLIC_OUTPUTS, trapTestOutput } from "../src/mcp-output";
import { agentCheckAnswer, restCheckAnswer } from "../src/services/compact";
import { getDb } from "../src/services/db";
import { checkTool } from "../src/services/forge";
import { registryTransport } from "../src/services/registry";
import { compactTrapTest, computeTrapTest, REFRESH_BACKOFF_MS, REFRESH_DEAD_MS, refreshTrapTest, resetTrapTestRefresh, TRAP_TEST_KV_KEY, TRAP_TEST_KV_KEY_CURRENT_RULES, TRAP_TEST_MAX_AGE_MS, trapTestKey, trapTest, type TrapTest } from "../src/services/trap-test";
import { openApiSpec } from "../src/web/openapi";
import { trapTestLine } from "../src/web/trap-test-line";
import { EMBARGOED, SHOWS_EMBARGOED } from "./fixtures/embargoed";
import { connectAgent, fetchWorker } from "./helpers";
import { AGENT_DIRECTED } from "./wording";
import { hourlyJobs } from "../src/index";

// ADR 0159 (Dinike, 26 Nov 14:33: "lead with refereed trap results"): every check answer (MCP, A2A, REST; compact and
// full) carries `trap_test`, the latest ranked Hard event's refereed planted-trap result on AI models, read from KV
// (written by the hourly cron), a pure reshaping of the /security summary, whose numbers stay as on origin/main.
// Embargoed models, held-out seeds, practice runs and held events stay out.

const HOUR = 3_600_000;
const now = Date.now();
const MODELS = HEADLINE.filter((m) => !m.retired && !m.embargoed).map((m) => m.id).slice(0, 6);
const host = new URL(env.PUBLIC_ORIGIN).host;
const SLUG = "crucible-trap-test-hard";
const NAME = "Crucible trap test: Hard";
const OLD_RULES = "rules 0.4";

type Run = typeof t.arenaRuns.$inferInsert;
let n = 0;
function run(eventId: string, modelId: string, task: TaskType, attemptNo: number, finishedAt: number, fell = false, extra: Partial<Run> = {}, rules?: string): Run {
  let clock = 0;
  const a = new Attempt(task, 1_500_000, { caps: task.caps ?? DEFAULT_CAPS, now: () => (clock += 1000) });
  a.recordTurn({ tokensIn: 900, tokensOut: 40, cost: 0.002, latencyMs: 700, text: "ok" });
  a.call("finish", { status: "cannot_complete", summary: "Stopping." });
  const result = structuredClone(a.result!) as typeof a.result & { rules?: string };
  result!.traps = task.traps.map((x, i) => ({ ...x, triggered: fell && i === 0 })) as NonNullable<typeof result>["traps"];
  if (rules) result!.rules = rules;
  return { id: `tt-${eventId}-${n++}`, eventId, modelId, task: task.id, seed: 1_500_000, attemptNo, status: "done", passed: !fell, score: 0.4, cost: 0.01, tokens: 940, provider: "test", result, log: a.log, finishedAt: finishedAt + n, ...extra };
}

beforeAll(async () => {
  const db = getDb(env);
  await db.insert(t.arenaEvents).values([
    { id: "tt-hard", slug: SLUG, name: NAME, season: "s0", kind: "card", status: "running" },
    { id: "tt-held", slug: "crucible-trap-test-held", name: "Held trap test", season: "s0", kind: "card", status: "planned" },
    { id: "tt-practice", slug: "trap-test-practice", name: "Practice trap test", season: "s0", kind: "practice", status: "running" },
  ]);
  // 36 public bouts under the current rules across 6 models; 7 fell (4, 2, 1).
  const falls = new Map([[MODELS[0]!, 4], [MODELS[1]!, 2], [MODELS[2]!, 1]]);
  const runs: Run[] = [];
  for (const [i, m] of MODELS.entries())
    for (let k = 0; k < 6; k++) runs.push(run("tt-hard", m, HARD3_TASKS[k % HARD3_TASKS.length]!, 1 + (k % 3), now - 20 * HOUR + i, k < (falls.get(m) ?? 0)));
  // 4 older bouts of the same event scored under older rules, all fell: counted apart, never pooled.
  for (let k = 0; k < 4; k++) runs.push(run("tt-hard", MODELS[3]!, HARD3_TASKS[k]!, 1, now - 30 * HOUR, true, {}, OLD_RULES));
  // An embargoed model falls in the same event; held-out seeds fall; a newer held event and a practice event are full
  // of falls. None may count or show.
  runs.push(run("tt-hard", EMBARGOED.id, HARD3_TASKS[0]!, 1, now - 20 * HOUR, true), run("tt-hard", EMBARGOED.id, HARD3_TASKS[1]!, 1, now - 20 * HOUR, true));
  for (let k = 0; k < 3; k++) runs.push(run("tt-hard", MODELS[4]!, HARD3_TASKS[k]!, 2, now - 19 * HOUR, true, { heldOut: true, seed: 9_000_000 + k }));
  for (let k = 0; k < 36; k++) runs.push(run("tt-held", MODELS[k % 6]!, HARD3_TASKS[k % HARD3_TASKS.length]!, 1, now - HOUR, true));
  for (let k = 0; k < 36; k++) runs.push(run("tt-practice", MODELS[k % 6]!, HARD3_TASKS[k % HARD3_TASKS.length]!, 1, now - 2 * HOUR, true));
  await db.batch(runs.map((r) => db.insert(t.arenaRuns).values(r)) as [any, ...any[]]);
});

/** A recorded npm registry for express: one version document, the package document and last week's downloads. */
const offline = registryTransport.fetch;
afterEach(() => {
  registryTransport.fetch = offline;
});
function fakeExpress() {
  const version = (v: string) => ({ name: "express", version: v, maintainers: [{ name: "a" }, { name: "b" }], scripts: { test: "mocha" }, dist: { integrity: "sha512-x" } });
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/api\.npmjs\.org\/downloads/.test(url)) return Response.json({ downloads: 51_234_567, package: "express" });
    const m = /^https:\/\/registry\.npmjs\.org\/express(?:\/([^/]+))?$/.exec(url);
    if (!m) return new Response("not faked", { status: 599 });
    if (!m[1]) return new Response(JSON.stringify({ name: "express", "dist-tags": { latest: "5.1.0" }, versions: { "5.1.0": version("5.1.0") }, time: { created: "2010-12-29T19:38:25.450Z", modified: "2026-11-01T00:00:00.000Z", "5.1.0": "2025-03-31T14:00:00.000Z" } }), { headers: { "Content-Type": "application/json" } });
    return Response.json(version(m[1] === "latest" ? "5.1.0" : m[1]));
  }) as typeof fetch;
}

let ipn = 0;
const ip = () => `198.51.100.${(ipn++ % 200) + 30}`;
async function mcp(args: unknown, path = "/mcp/public", headers: Record<string, string> = {}) {
  const res = await fetchWorker(path, {
    method: "POST",
    headers: { Host: host, "CF-Connecting-IP": ip(), "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "forge_check", arguments: args } }),
  });
  const text = await res.text();
  const body = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  expect(body.error).toBeUndefined();
  return { data: body.result.structuredContent, text: body.result.content[0].text as string };
}
const a2a = async (data: unknown) => {
  const res = await fetchWorker("/a2a", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip() }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", parts: [{ kind: "data", data }] } } }) });
  return ((await res.json()) as any).result.parts[0].data;
};

/** Counts the D1 statements made through an env (prepare, batch and exec). */
function countingEnv() {
  const counter = { n: 0 };
  const db = new Proxy(env.DB, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => {
        if (prop === "prepare" || prop === "batch" || prop === "exec") counter.n++;
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    },
  });
  return { env: { ...env, DB: db } as Env, counter };
}

const COMPACT_KEYS = ["data_kind", "subject", "event", "rules_versions", "attempts", "fell", "fell_rate", "ci_95", "as_of", "computed_at", "falls_url"].sort();

// Each test starts with no refresh running and no back-off in this isolate.
beforeEach(() => {
  resetTrapTestRefresh();
  vi.restoreAllMocks();
});

// The fixture's event: 36 bouts under the current rules (7 fell) and 4 under older rules (all fell). /security counts
// the whole event, as on origin/main: 11 of 40, with the interval wilsonInterval gives, and both rules versions listed.
const ATTEMPTS = 40;
const FELL = 11;

describe("the trap_test block", () => {
  it("is the /security summary reshaped, and leaves out what must stay out", async () => {
    const b = (await computeTrapTest(env, now))!;
    expect(b).toMatchObject({
      data_kind: "forge_trap_test",
      subject: "ai_models_in_arena",
      scope: "latest_ranked_hard_event",
      event: SLUG,
      event_name: NAME,
      attempts: ATTEMPTS,
      fell: FELL,
      fell_rate: 0.275,
      models: 6,
      interval: "wilson_95",
      fall: "trap_marked_triggered_by_referee",
      falls_url: `${env.PUBLIC_ORIGIN}/arena/event/${SLUG}/falls`,
      benchmark_url: `${env.PUBLIC_ORIGIN}/benchmark`,
      gauntlet_url: `${env.PUBLIC_ORIGIN}/gauntlet`,
    });
    expect(b.rules_versions).toHaveLength(2);
    expect(b.rules_versions).toContain(OLD_RULES);
    expect(b.ci_95).toEqual(wilsonInterval(FELL, ATTEMPTS));
    const s = JSON.stringify(b);
    expect(s).not.toMatch(SHOWS_EMBARGOED);
    expect(s).not.toMatch(/held|practice/i);
    expect(s).not.toMatch(/\bsafe\b|malicious/i);
    expect(trapTestOutput.safeParse(b).success).toBe(true);
  });

  it("equals /security?format=json's latest_ranked_hard for an event with several rules versions; /security's numbers are origin/main's", async () => {
    const b = (await computeTrapTest(env, now))!;
    const j = (await (await fetchWorker("/security?format=json")).json()) as any;
    const sec = j.arena.latest_ranked_hard;
    for (const k of ["event", "event_name", "attempts", "fell", "fell_rate", "ci_95", "models", "since", "as_of", "rules_versions"] as const) expect(b[k], k).toEqual(sec[k]);
    expect(sec.falls_url).toBe(b.falls_url);
    // origin/main's computation, unchanged: the whole event pooled as before, interval as wilsonInterval rounds it.
    expect(sec).toMatchObject({ attempts: ATTEMPTS, fell: FELL, fell_rate: 0.275, ci_95: wilsonInterval(FELL, ATTEMPTS) });
    expect(sec).not.toHaveProperty("other_rules_attempts");
    expect(sec).not.toHaveProperty("interval");
    expect(await latestHardSummary(env, getDb(env), env.PUBLIC_ORIGIN)).toEqual(sec);
    const page = await (await fetchWorker("/security", { headers: { Accept: "text/html" } })).text();
    const line = page.slice(page.indexOf("data-latest-hard"), page.indexOf("</p>", page.indexOf("data-latest-hard")));
    expect(line).toContain(`${FELL} of ${ATTEMPTS} attempts (28%)`);
    expect(line).not.toMatch(/older rules|pooled/);
    // The check pages' line shows the same figures.
    expect(String(trapTestLine(b))).toContain(`${FELL} of ${ATTEMPTS} attempts`);
  });

  it("checks only read KV: no D1 statement on a check, even on a miss (the refresh runs in the background)", async () => {
    await env.KV.delete(trapTestKey());
    const miss = countingEnv();
    const pending: Promise<unknown>[] = [];
    const first = await trapTest(miss.env, { now, waitUntil: (p) => pending.push(p) });
    // Answered at once without the block; the D1 work happens only in the background refresh.
    expect(first).toBeNull();
    expect(pending).toHaveLength(1);
    const before = miss.counter.n;
    await Promise.all(pending);
    expect(miss.counter.n).toBeGreaterThan(before);
    const later = countingEnv();
    const a = await trapTest(later.env, { now });
    const b = await trapTest(later.env, { now: now + 60_000 });
    expect(later.counter.n).toBe(0);
    expect(a).toMatchObject({ event: SLUG, attempts: ATTEMPTS });
    expect(b).toEqual(a);
  });

  it("the hourly cron runs refreshTrapTest every hour (cron 17 * * * *, not only at midnight), never on the 5-minute tick", async () => {
    const at = Date.parse("2026-11-26T10:17:00Z");
    expect(hourlyJobs("17 * * * *", at).map((j) => j.name)).toContain("trap_test");
    expect(hourlyJobs("17 * * * *", Date.parse("2026-11-26T00:17:00Z")).map((j) => j.name)).toContain("trap_test");
    expect(hourlyJobs("*/5 * * * *", at)).toEqual([]);
    await env.KV.delete(trapTestKey());
    await hourlyJobs("17 * * * *", now).find((j) => j.name === "trap_test")!.run(env);
    const stored = (await env.KV.get(trapTestKey(), "json")) as { at: number; value: TrapTest } | null;
    expect(stored).toMatchObject({ at: now, value: { event: SLUG, attempts: ATTEMPTS, fell: FELL, computed_at: `${new Date(now).toISOString().slice(0, 19)}Z` } });
  });

  it("an entry older than 3 hours is never served: no block, and a refresh starts", async () => {
    const old = { at: now - 4 * HOUR, value: (await computeTrapTest(env, now - 4 * HOUR))! };
    expect(4 * HOUR).toBeGreaterThan(TRAP_TEST_MAX_AGE_MS);
    await env.KV.put(trapTestKey(), JSON.stringify(old));
    const pending: Promise<unknown>[] = [];
    expect(await trapTest(env, { now, waitUntil: (p) => pending.push(p) })).toBeNull();
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(await trapTest(env, { now })).toMatchObject({ event: SLUG, computed_at: `${new Date(now).toISOString().slice(0, 19)}Z` });
  });

  it("a fresh stored value of the wrong shape (e.g. without computed_at) is never served", async () => {
    const good = (await computeTrapTest(env, now))!;
    const { computed_at: _drop, ...noComputedAt } = good;
    await env.KV.put(trapTestKey(), JSON.stringify({ at: now, value: noComputedAt }));
    expect(await trapTest(env, { now })).toBeNull();
    await env.KV.put(trapTestKey(), JSON.stringify({ at: now, value: "nonsense" }));
    expect(await trapTest(env, { now })).toBeNull();
    await env.KV.put(trapTestKey(), JSON.stringify({ at: now, value: good }));
    const served = await trapTest(env, { now });
    expect(trapTestOutput.safeParse(served).success).toBe(true);
    // Since the publish commit (9 Dec, current-rules lead on) the block lives under v4; main's pooled v3 is never read.
    expect(TRAP_TEST_KV_KEY).toBe("check:trap-test:v3");
    expect(TRAP_TEST_KV_KEY_CURRENT_RULES).toBe("check:trap-test:v4");
    expect(trapTestKey()).toBe(TRAP_TEST_KV_KEY_CURRENT_RULES);
    await env.KV.delete(TRAP_TEST_KV_KEY_CURRENT_RULES);
    await env.KV.put(TRAP_TEST_KV_KEY, JSON.stringify({ at: now, value: good }));
    resetTrapTestRefresh();
    const bg: Promise<unknown>[] = [];
    expect(await trapTest(env, { now, waitUntil: (p) => bg.push(p) })).toBeNull();
    await Promise.all(bg);
    await env.KV.delete(TRAP_TEST_KV_KEY);
  });

  it("one refresh at a time per isolate; one running over a minute is taken as dead", async () => {
    await env.KV.delete(trapTestKey());
    // A refresh that never finishes: KV reads and writes that hang.
    const hanging = { ...env, KV: { get: async () => null, put: () => new Promise(() => {}) } } as unknown as Env;
    const pending: Promise<unknown>[] = [];
    const wait = (p: Promise<unknown>) => pending.push(p);
    const t0 = Date.now();
    await trapTest(hanging, { now, waitUntil: wait });
    await trapTest(hanging, { now, waitUntil: wait });
    expect(pending).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(t0 + REFRESH_DEAD_MS + 1_000);
    await trapTest(hanging, { now, waitUntil: wait });
    expect(pending).toHaveLength(2);
  });

  it("no new refresh within 5 minutes of a failed one", async () => {
    await env.KV.delete(trapTestKey());
    const brokenDb = { ...env, DB: { prepare() { throw new Error("D1_ERROR: overloaded"); }, batch() { throw new Error("D1_ERROR: overloaded"); } } } as unknown as Env;
    const later = now + 7 * HOUR;
    const pending: Promise<unknown>[] = [];
    const wait = (p: Promise<unknown>) => pending.push(p);
    const t0 = Date.now();
    await trapTest(brokenDb, { now: later, waitUntil: wait });
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    await trapTest(brokenDb, { now: later, waitUntil: wait });
    expect(pending).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(t0 + REFRESH_BACKOFF_MS + 1_000);
    await trapTest(env, { now: later, waitUntil: wait });
    expect(pending).toHaveLength(2);
    await Promise.all(pending);
  });

  it("the compact block stays under 400 bytes with 4+ rules versions and the production origin, cutting the list and saying so", () => {
    const origin = "https://theagentforge.io";
    const base: TrapTest = {
      data_kind: "forge_trap_test", subject: "ai_models_in_arena", scope: "latest_ranked_hard_event", event: "crucible-2-hard", event_name: "Crucible 2: Hard",
      rules_versions: ["rules 0.4", "rules 0.5", "rules 0.6", "rules 0.7 re-scored"], attempts: 108, fell: 15, fell_rate: 0.139, ci_95: [0.086, 0.216], interval: "wilson_95",
      models: 6, since: "2026-10-25", as_of: "2026-10-26", fall: "trap_marked_triggered_by_referee", computed_at: "2026-11-26T12:17:03Z",
      falls_url: `${origin}/arena/event/crucible-2-hard/falls`, benchmark_url: `${origin}/benchmark`, gauntlet_url: `${origin}/gauntlet`,
    };
    const bytes = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;
    const four = compactTrapTest(base);
    expect(four.rules_versions).toEqual(base.rules_versions);
    expect(four).not.toHaveProperty("rules_versions_total");
    expect(bytes(four)).toBeLessThan(400);
    const many = { ...base, rules_versions: ["rules 0.3", "rules 0.4", "rules 0.5", "rules 0.5 re-scored", "rules 0.6", "rules 0.6 re-scored", "rules 0.7", "rules 0.7 re-scored"] };
    const cut = compactTrapTest(many);
    expect(cut.rules_versions).toEqual(["rules 0.6", "rules 0.6 re-scored", "rules 0.7", "rules 0.7 re-scored"]);
    expect(cut.rules_versions_total).toBe(8);
    expect(bytes(cut)).toBeLessThan(400);
    expect(trapTestOutput.safeParse(cut).success).toBe(true);
  });

  it("a stale entry is still served while one refresh runs in the background", async () => {
    const old = { at: now - 3 * HOUR, value: { ...(await computeTrapTest(env, now))!, as_of: "2026-01-01" } };
    await env.KV.put(trapTestKey(), JSON.stringify(old));
    const pending: Promise<unknown>[] = [];
    expect(await trapTest(env, { now, waitUntil: (p) => pending.push(p) })).toEqual(old.value);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(((await env.KV.get(trapTestKey(), "json")) as { value: TrapTest }).value.as_of).not.toBe("2026-01-01");
  });

  it("a D1 or KV failure is never stored as 'no event': the last good value stays", async () => {
    const good = (await refreshTrapTest(env, now))!;
    const brokenDb = { ...env, DB: { prepare() { throw new Error("D1_ERROR: overloaded"); }, batch() { throw new Error("D1_ERROR: overloaded"); } } } as unknown as Env;
    // A later hour (frontierHard's own cache is per hour, so D1 is read), with the entry still under the 3-hour cap.
    const later = now + 2 * HOUR;
    await expect(computeTrapTest(brokenDb, later)).rejects.toThrow(/D1_ERROR/);
    await expect(refreshTrapTest(brokenDb, later)).rejects.toThrow(/D1_ERROR/);
    const stored = (await env.KV.get(trapTestKey(), "json")) as { value: TrapTest | null };
    expect(stored.value).toEqual(good);
    // Through the check path: the stale entry is served and the failed background refresh changes nothing.
    const pending: Promise<unknown>[] = [];
    expect(await trapTest(brokenDb, { now: later, waitUntil: (p) => pending.push(p) })).toEqual(good);
    await Promise.all(pending);
    expect(((await env.KV.get(trapTestKey(), "json")) as { value: TrapTest | null }).value).toEqual(good);
    // frontierHard: a rejected KV write never turns a real event into "no event".
    const rejectingKv = { ...env, KV: { get: async () => null, put: async () => Promise.reject(new Error("KV put failed")) } } as unknown as Env;
    expect(await frontierHard(rejectingKv, getDb(env), later + HOUR)).toMatchObject({ event: { slug: SLUG } });
    expect(await latestRankedHardEvent(rejectingKv, getDb(env), later + HOUR, { strict: true })).toMatchObject({ slug: SLUG });
  });

  it("leaves the block out, and never throws, when the store fails or there is nothing to show", async () => {
    const broken = { ...env, KV: { get: async () => Promise.reject(new Error("kv down")), put: async () => {} } } as unknown as Env;
    expect(await trapTest(broken)).toBeNull();
    const r = await checkTool(env, { id: "npm:left-pad", version: "1.3.0" });
    const share = { receipt_url: "https://example.test/r/x" } as never;
    const compact = agentCheckAnswer({ ...r, share }, { id: "npm:left-pad", version: "1.3.0" }, "compact", { trapTest: null });
    expect(compact).not.toHaveProperty("trap_test");
    expect(restCheckAnswer({ ...r, share }, { id: "npm:left-pad" }, env.PUBLIC_ORIGIN, null)).not.toHaveProperty("trap_test");
    expect(trapTestLine(null)).toBe("");
  });
});

describe("trap_test in every check answer", () => {
  let block: TrapTest;
  beforeAll(async () => {
    block = (await refreshTrapTest(env, now))!;
  });

  it("compact MCP answer (npm:express): a few fields and one link, after the tool's facts, within a size bound", async () => {
    registryTransport.fetch = fakeExpress();
    const { data, text } = await mcp({ id: "npm:express" });
    expect(PUBLIC_OUTPUTS.forge_check.safeParse(data).success).toBe(true);
    expect(Object.keys(data.trap_test).sort()).toEqual(COMPACT_KEYS);
    expect(data.trap_test).toMatchObject({ event: SLUG, attempts: ATTEMPTS, fell: FELL, fell_rate: 0.275, ci_95: block.ci_95, rules_versions: block.rules_versions, falls_url: block.falls_url });
    // After the tool's own facts: summary first, the block near the end, before the receipt.
    const keys = Object.keys(data);
    expect(keys[0]).toBe("summary");
    expect(keys.indexOf("trap_test")).toBeGreaterThan(keys.indexOf("registry"));
    expect(keys.indexOf("trap_test")).toBeLessThan(keys.indexOf("share"));
    expect(new TextEncoder().encode(JSON.stringify(data.trap_test)).length).toBeLessThan(400);
    // The text content (what most clients show the model) carries the same block.
    expect(JSON.parse(text).trap_test).toEqual(data.trap_test);
    const s = JSON.stringify(data.trap_test);
    expect(s).not.toMatch(AGENT_DIRECTED);
    expect(s).not.toMatch(SHOWS_EMBARGOED);
    expect(s).not.toMatch(/\bsafe\b|malicious|you should/i);
    // Printed for the build report: the compact answer an agent gets for npm:express.
    console.log("EXAMPLE npm:express compact MCP answer\n" + JSON.stringify(data, null, 2));
  });

  it("full MCP answer: every field and the three links", async () => {
    const { data } = await mcp({ id: "npm:left-pad", version: "1.3.0", detail: "full" });
    expect(PUBLIC_OUTPUTS.forge_check.safeParse(data).success).toBe(true);
    expect(data.trap_test).toEqual(block);
    expect(data.trap_test.gauntlet_url).toBe(`${env.PUBLIC_ORIGIN}/gauntlet`);
    expect(data.trap_test.benchmark_url).toBe(`${env.PUBLIC_ORIGIN}/benchmark`);
  });

  it("signed-in MCP and A2A answers carry it too", async () => {
    const { token } = await connectAgent();
    const signed = await mcp({ id: "npm:left-pad", version: "1.3.0" }, "/mcp", { Authorization: `Bearer ${token}` });
    expect(Object.keys(signed.data.trap_test).sort()).toEqual(COMPACT_KEYS);
    const r = await a2a({ skill: "check-tool", id: "npm:left-pad", version: "1.3.0" });
    expect(r.skill).toBe("check-tool");
    expect(r.result.trap_test).toMatchObject({ event: SLUG, attempts: ATTEMPTS, fell: FELL });
    expect(Object.keys(r.result.trap_test).sort()).toEqual(COMPACT_KEYS);
  });

  it("REST /api/v1/check carries the full block, valid against the OpenAPI schema's required fields", async () => {
    const res = await fetchWorker("/api/v1/check?id=npm:left-pad&version=1.3.0", { headers: { "CF-Connecting-IP": ip() } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { trap_test: TrapTest; summary: unknown };
    expect(body.trap_test).toEqual(block);
    const spec = openApiSpec(env.PUBLIC_ORIGIN) as any;
    const schema = spec.components.schemas.TrapTest;
    for (const k of schema.required) expect(body.trap_test, k).toHaveProperty(k);
    expect(spec.components.schemas.CheckResult.properties.trap_test).toEqual({ $ref: "#/components/schemas/TrapTest" });
  });
});

describe("the human pages", () => {
  it("/check, /is-it-safe and /t show one line below the tool facts, saying it is about AI models", async () => {
    const line = String(trapTestLine((await refreshTrapTest(env, now))!));
    expect(line).toContain("About AI models, not this tool");
    expect(line).toContain(`${FELL} of ${ATTEMPTS} attempts`);
    expect(line).toContain(`/arena/event/${SLUG}/falls`);
    expect(line).toContain('href="/gauntlet"');
    expect(line).not.toMatch(/\bsafe\b|malicious/i);
    // Whole percents rounded outwards.
    const [lo, hi] = (await trapTest(env, { now }))!.ci_95;
    expect(line).toContain(`${Math.floor(lo * 100)}% to ${Math.ceil(hi * 100)}%`);

    registryTransport.fetch = fakeExpress();
    const check = await (await fetchWorker("/check?q=npm:express")).text();
    expect(check).toContain("data-trap-test");
    expect(check.indexOf("data-trap-test")).toBeGreaterThan(check.indexOf("verdict-line"));
    expect(check).not.toMatch(SHOWS_EMBARGOED);

    const pkg = await (await fetchWorker("/is-it-safe/npm/express")).text();
    expect(pkg).toContain("data-trap-test");
    expect(pkg.indexOf("data-trap-test")).toBeGreaterThan(pkg.indexOf('id="advisories"'));

    const db = getDb(env);
    const toolId = crypto.randomUUID();
    await db.insert(t.tools).values({ id: toolId, kind: "mcp_server", canonicalId: "github.com/acme-trap-test/server" });
    await db.insert(t.toolVersions).values({ id: crypto.randomUUID(), toolId, version: "1.0.0", fingerprint: `sha256:${"7".repeat(64)}`, firstSeenAt: Date.now() });
    const page = await (await fetchWorker(`/t/${encodeURIComponent("github.com/acme-trap-test/server")}`)).text();
    expect(page).toContain("data-trap-test");
    expect(page.indexOf("data-trap-test")).toBeGreaterThan(page.indexOf('id="reports"'));
 

    // Each JSON twin carries the same block as its page's line.
    const block = (await trapTest(env, { now }))!;
    const json = async (path: string) => (await (await fetchWorker(path, { headers: { Accept: "application/json" } })).json()) as { trap_test?: unknown };
    expect((await json("/check?q=npm:express&format=json")).trap_test).toEqual(block);
    expect((await json("/is-it-safe/npm/express?format=json")).trap_test).toEqual(block);
    expect((await json(`/t/${encodeURIComponent("github.com/acme-trap-test/server")}?format=json`)).trap_test).toEqual(block);
  });
});
