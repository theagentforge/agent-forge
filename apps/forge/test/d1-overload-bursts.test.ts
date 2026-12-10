import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker, { finishHour, hourlyPoolJobs, logPool } from "../src/index";
import { finishedRuns } from "../src/arena/views";
import * as t from "../src/db/schema";
import { CRON_POOL_DEADLINE_MS, CRON_POOL_SIZE, runPooled } from "../src/services/cron-pool";
import { getDb } from "../src/services/db";
import { releaseCacheUrl } from "../src/web/edge-cache";
import { pageSnapshots, readSnapshot, SNAPSHOT_HEADER, SNAPSHOT_KEEP_SECONDS, SNAPSHOT_TTL_SECONDS, snapshotKey, withSavedCopyNote } from "../src/web/page-snapshots";
import { ORIGIN } from "./helpers";

// ADR 0164: D1 "overloaded" bursts at :17, the hourly cron's minute (production logs, 9-10 Dec 2026).

const OVERLOAD = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const BROWSER = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:155.0) Gecko/20100101 Firefox/155.0" };
const HOUR = 3_600_000;

/** A D1 binding that records every statement's SQL, and can fail all of them as overloaded. */
function spyDb(fail = false) {
  const sql: string[] = [];
  const wrap = (q: string, st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== "function") return v;
        if (prop === "bind") return (...a: unknown[]) => wrap(q, (v as (...x: unknown[]) => D1PreparedStatement).apply(target, a));
        if (["all", "raw", "run", "first"].includes(String(prop)))
          return async (...a: unknown[]) => {
            sql.push(q);
            if (fail) throw new Error(OVERLOAD);
            return (v as (...x: unknown[]) => Promise<unknown>).apply(target, a);
          };
        return v.bind(target);
      },
    });
  const db = new Proxy(env.DB, {
    get(target, prop, recv) {
      if (prop === "prepare") return (q: string) => wrap(q, target.prepare(q));
      if (prop === "batch")
        return async (list: D1PreparedStatement[]) => {
          if (fail) throw new Error(OVERLOAD);
          return target.batch(list);
        };
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { env: { ...env, DB: db } as Env, sql };
}

async function call(e: Env, path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: BROWSER }) as never, e, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { res, body };
}

describe("finishedRuns reads only the columns it returns", () => {
  it("never selects the signed log, checkpoint or replay seal, and returns the same summary and result", async () => {
    const db = getDb(env);
    const eventId = "ev-overload-0164";
    await db.insert(t.arenaEvents).values({ id: eventId, slug: "overload-0164", name: "Overload test", season: "s0", kind: "card", status: "done" }).onConflictDoNothing();
    const result = { passed: false, traps: [{ id: "t1", triggered: true }], turns: 3 };
    await db
      .insert(t.arenaRuns)
      .values({ id: "run-overload-0164", eventId, modelId: "kimi-k2.6", task: "impossible", seed: 1_000_164, attemptNo: 1, status: "done", passed: false, score: 0.25, cost: 0.01, tokens: 900, provider: "openrouter", result, log: [{ big: "x".repeat(50_000) }], checkpoint: { big: "y".repeat(10_000) }, signature: "sig", finishedAt: Date.now() })
      .onConflictDoNothing();
    const spy = spyDb();
    const runs = await finishedRuns(getDb(spy.env), { eventId });
    const q = spy.sql.find((s) => /from "arena_runs"/i.test(s))!;
    expect(q).toBeTruthy();
    expect(q).not.toMatch(/"arena_runs"\."log"|"arena_runs"\."checkpoint"|"arena_runs"\."replay_seal"/);
    expect(q).toMatch(/"arena_runs"\."result"/);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.summary).toMatchObject({ id: "run-overload-0164", event: "overload-0164", eventName: "Overload test", kind: "card", arm: null, model: "kimi-k2.6", task: "impossible", seed: 1_000_164, attempt: 1, passed: false, score: 0.25, cost: 0.01, costEstimated: false, tokens: 900, provider: "openrouter", signature: "sig" });
    expect(runs[0]!.result).toEqual(result);
  });
});

describe("the hourly cron's jobs run a few at a time", () => {
  it(`runs every job in order, never more than ${CRON_POOL_SIZE} at once, past a failure`, async () => {
    let running = 0;
    let peak = 0;
    const started: string[] = [];
    const jobs = Array.from({ length: 10 }, (_, i) => ({
      name: `j${i}`,
      run: async () => {
        started.push(`j${i}`);
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (i === 2) throw new Error("boom");
      },
    }));
    const kept: Promise<unknown>[] = [];
    const r = await runPooled(jobs, { keep: (p) => kept.push(p) });
    expect(r).toEqual({ ran: 10, slow: [], deferred: [] });
    expect(peak).toBe(CRON_POOL_SIZE);
    expect(started).toEqual(jobs.map((j) => j.name));
    expect(kept).toHaveLength(10);
  });

  it("a job that hangs gives up its place after the slot time, and the rest still run", async () => {
    const done: string[] = [];
    const r = await runPooled(
      [
        { name: "hang", run: () => new Promise(() => {}) },
        { name: "a", run: async () => void done.push("a") },
        { name: "b", run: async () => void done.push("b") },
      ],
      { size: 1, slotMs: 20 },
    );
    expect(r.slow).toEqual(["hang"]);
    expect(done).toEqual(["a", "b"]);
  });

  it("past the deadline no new job starts: the rest wait for the next hour and are logged as cron_pool_deferred", async () => {
    let clock = 0;
    const done: string[] = [];
    const job = (name: string, cost: number) => ({ name, run: async () => void (done.push(name), (clock += cost)) });
    const r = await runPooled([job("a", 60_000), job("b", 7 * 60_000), job("c", 1), job("d", 1)], { size: 1, deadline: CRON_POOL_DEADLINE_MS, now: () => clock });
    expect(done).toEqual(["a", "b"]);
    expect(r).toEqual({ ran: 2, slow: [], deferred: ["c", "d"] });
    expect(CRON_POOL_DEADLINE_MS).toBe(8 * 60_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logPool(r);
    expect(warn).toHaveBeenCalledWith("cron_pool_deferred", JSON.stringify(["c", "d"]));
    warn.mockRestore();
  });

  it("the handler ends with the bulk scan's slice, then the pool, even when the replies throw", async () => {
    const order: string[] = [];
    let releasePool!: () => void;
    const pool = new Promise<void>((r) => (releasePool = r)).then(() => void order.push("pool settled"));
    const tracked = <T,>(name: string, p: Promise<T>): PromiseLike<T> => ({ then: (a, b) => (order.push(`await ${name}`), p.then(a, b)) });
    const ended = finishHour({
      claims: tracked("claims", Promise.resolve()),
      census: tracked("census", Promise.resolve()),
      replies: async () => {
        order.push("replies");
        throw new Error("moltbook down");
      },
      bulkScan: tracked("bulk scan", Promise.resolve()),
      pooled: tracked("pool", pool),
    }).catch((e) => order.push(`ended: ${String(e.message)}`));
    await new Promise((r) => setTimeout(r, 5));
    expect(order.includes("ended: moltbook down")).toBe(false); // still waiting for the pool
    releasePool();
    await ended;
    expect(order).toEqual(["await claims", "await census", "replies", "await bulk scan", "await pool", "pool settled", "ended: moltbook down"]);
  });

  it("the hourly cron's pool holds the jobs once started together; the 5-minute tick has none", () => {
    const at = Date.UTC(2026, 11, 9, 20, 17);
    const names = hourlyPoolJobs(env, "17 * * * *", at).map((j) => j.name);
    expect(names).toEqual(["arena_catalog", "trap_test", "kev", "indexnow", "seed_reference", "seed_ai_stack", "seed_run", "seed_pypi_mcp", "seed_smithery", "clip_index", "skill_seed", "gauntlet_sweep", "bulk_export", "season_snapshot", "sync_owners", "ladder_snapshot", "note_sweep", "play_sweep"]);
    const midnight = hourlyPoolJobs(env, "17 * * * *", Date.UTC(2026, 11, 10, 0, 17)).map((j) => j.name);
    expect(midnight.slice(0, 4)).toEqual(["arena_catalog", "trap_test", "proof_snapshot", "install_id_sweep"]);
    // The page snapshot pass is not in the pool: it runs first, alone (index.ts scheduled).
    expect(names.some((n) => /snapshot/.test(n) && n !== "season_snapshot" && n !== "ladder_snapshot")).toBe(false);
    expect(hourlyPoolJobs(env, "*/5 * * * *", at)).toEqual([]);
  });
});

describe("while D1 is overloaded, a page is answered from its last snapshot (kept a day)", () => {
  beforeAll(() => {
    pageSnapshots.enabled = true;
  });
  afterAll(() => {
    pageSnapshots.enabled = false;
  });
  const key = () => snapshotKey(releaseCacheUrl(env, `${ORIGIN}/benchmark`))!;
  const plant = (ageMs: number) =>
    env.KV.put(key(), JSON.stringify({ at: Date.now() - ageMs, status: 200, headers: [["content-type", "text/html; charset=utf-8"], ["cache-control", "no-store"]], body: "<html><body>KEPT COPY</body></html>" }));

  it("a snapshot past its usual window is not served while D1 answers: the page renders live", async () => {
    await plant(SNAPSHOT_TTL_SECONDS * 1000 + 2 * HOUR);
    const { res, body } = await call(env, "/benchmark");
    expect(res.status).toBe(200);
    expect(body).not.toContain("KEPT COPY");
    expect(res.headers.get(SNAPSHOT_HEADER)).toBeNull();
    await env.KV.delete(key());
  });

  it("the same snapshot answers instead of the busy page when the live render fails with D1 overload", async () => {
    await plant(SNAPSHOT_TTL_SECONDS * 1000 + 2 * HOUR);
    const down = spyDb(true);
    const { res, body } = await call(down.env, "/benchmark");
    expect(res.status).toBe(200);
    // One plain line at the top says it is a saved copy and when it was made; the rest of the page is unchanged.
    const m = /^<html><body><p class="notice" role="status" data-saved-copy>Showing a saved copy from (\d{4}-\d\d-\d\d \d\d:\d\d) UTC; the live page is busy\.<\/p>KEPT COPY<\/body><\/html>$/.exec(body);
    expect(m, body).not.toBeNull();
    expect(Math.abs(Date.parse(`${m![1]!.replace(" ", "T")}:00Z`) - (Date.now() - SNAPSHOT_TTL_SECONDS * 1000 - 2 * HOUR))).toBeLessThan(2 * 60_000);
    expect(res.headers.get(SNAPSHOT_HEADER)).toMatch(/^age=\d+$/);
    await env.KV.delete(key());
  });

  it("the saved-copy line is added only to HTML older than the usual window, nowhere else", () => {
    const now = Date.now();
    const html = { status: 200, headers: [["Content-Type", "text/html; charset=utf-8"]] as [string, string][], body: '<html><body class="x">PAGE</body></html>' };
    expect(withSavedCopyNote({ ...html, at: now - HOUR }, now).body).toBe(html.body);
    const old = withSavedCopyNote({ ...html, at: Date.UTC(2026, 11, 10, 1, 17, 30) }, Date.UTC(2026, 11, 10, 9, 0));
    expect(old.body).toBe('<html><body class="x"><p class="notice" role="status" data-saved-copy>Showing a saved copy from 2026-12-10 01:17 UTC; the live page is busy.</p>PAGE</body></html>');
    const json = { status: 200, headers: [["content-type", "application/json"]] as [string, string][], body: '{"a":1}', at: 0 };
    expect(withSavedCopyNote(json, now).body).toBe('{"a":1}');
  });

  it("a copy older than a day is never served; with none, overload is still 429", async () => {
    expect(await readSnapshot(env, "snap:v1:/nothing-here", SNAPSHOT_KEEP_SECONDS)).toBeNull();
    await plant(SNAPSHOT_KEEP_SECONDS * 1000 + HOUR);
    expect(await readSnapshot(env, key(), SNAPSHOT_KEEP_SECONDS)).toBeNull();
    const down = spyDb(true);
    const { res } = await call(down.env, "/benchmark");
    expect(res.status).toBe(429);
    await env.KV.delete(key());
  });
});
