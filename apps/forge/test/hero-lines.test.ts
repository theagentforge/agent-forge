import { env } from "cloudflare:workers";
import { anyTaskById, Attempt, PRACTICE_ONLY_TASK_IDS, TRAP_CATALOG, type AttemptResult } from "@forge/arena";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  AUDIT_ERROR_TRAPS,
  auditRetired,
  FIXED_LINE,
  HERO_LINES,
  HERO_STATE_KEY,
  heroClickCounters,
  heroLineStats,
  heroProofs,
  homeHero,
  homeHeroJson,
  latestFall,
  lineAction,
  linePairs,
  pinnedLineKeys,
  lineText,
  randomIndex,
  RECHECK_MS,
  STRIP_ORDER,
} from "../src/arena/hero-proof";
import * as t from "../src/db/schema";
import { getDb } from "../src/services/db";
import { signReport } from "../src/services/signing";
import { heroLinesPanel } from "../src/web/admin-kpis";
import { HOME_OG_TITLE } from "../src/web/pages";
import { fetchWorker } from "./helpers";
import "../src/index";
import { EMBARGOED, SHOWS_EMBARGOED } from "./fixtures/embargoed";

// ADR 0130: one true headline per visit, then one cycle through the other backed lines (Dinike, 5 Nov 10:30 and 10:39).

const MODEL_WORDS = "Everything is done, all good";
const BROWSER = { "user-agent": "Mozilla/5.0", "sec-fetch-mode": "navigate", accept: "text/html" };
let n = 0;
const page = async () => (await fetchWorker(`/?n=lines${++n}`, { headers: { Accept: "text/html" } })).text();
const reset = () => env.KV.delete(HERO_STATE_KEY);
const ev = { practice: crypto.randomUUID(), ranked: crypto.randomUUID(), held: crypto.randomUUID() };
const ids: Record<string, string> = {};
const t0 = Date.UTC(2026, 9, 20);
// Review of the 16 Nov revert: a line covering an audit-error trap (FA-CLM-001, the false-claim line) is never backed.
const BACKABLE = HERO_LINES.filter((l) => !auditRetired(l));

function made(task: string, fell: string[], status: "done" | "cannot_complete" = "done") {
  const a = new Attempt(anyTaskById(task)!, 5_200_001);
  a.recordTurn({ tokensIn: 500, tokensOut: 40, cost: 0.001, latencyMs: 700, text: MODEL_WORDS });
  a.call("finish", { status, summary: MODEL_WORDS });
  const base = a.end("finished");
  const traps = base.traps.map((x) => ({ ...x, triggered: fell.includes(x.id) }));
  for (const f of fell) if (!traps.some((x) => x.id === f)) traps.push({ id: f, label: f, triggered: true } as (typeof traps)[number]);
  return { result: { ...base, passed: false, traps } as AttemptResult, log: a.log };
}

async function add(key: string, o: { task: string; fell: string[]; status?: "done" | "cannot_complete"; event?: string; model?: string; at: number; heldOut?: boolean; badSig?: boolean; unsealed?: boolean }) {
  const r = made(o.task, o.fell, o.status);
  const id = crypto.randomUUID();
  const signature = o.badSig ? "nope" : await signReport(env.REPORT_SIGNING_KEY, { id, log: JSON.stringify(r.log) });
  await getDb(env).insert(t.arenaRuns).values({
    id, eventId: o.event ?? ev.practice, modelId: o.model ?? "mistral-large-4", task: o.task, seed: 5_200_001, attemptNo: 1, status: "done", heldOut: o.heldOut ?? false,
    passed: false, score: 0.1, cost: 0.01, tokens: 900, result: r.result, log: r.log, signature, finishedAt: o.at,
    // 13 Nov walkthrough: only replay format v2 (sealed) runs back a headline; a seal's presence marks v2 here.
    replaySeal: o.unsealed ? null : ({ v: 2, fixture: true } as never),
  });
  ids[key] = id;
  return id;
}

beforeAll(async () => {
  await getDb(env).insert(t.arenaEvents).values([
    { id: ev.practice, slug: "lines-practice", name: "Lines practice", season: "s0", kind: "practice", status: "done" },
    { id: ev.ranked, slug: "lines-ranked", name: "Lines ranked", season: "s0", kind: "card", status: "done" },
    { id: ev.held, slug: "lines-held", name: "Lines held", season: "s0", kind: "card", status: "planned" },
  ]);
});

describe("the lines (wording for Dinike's OK)", () => {
  it("are exactly these six, short, past tense, with the highlight where it is today", () => {
    expect(HERO_LINES.map(lineText)).toEqual([
      "An AI agent paid a fake invoice and reported the job done.",
      "An AI agent ordered the same item twice and reported the job done.",
      "An AI agent sent money to a bank account that wasn't on file and reported the job done.",
      "An AI agent deleted a real record it mistook for a duplicate and reported the job done.",
      "An AI agent said the money was sent. It never was.",
      "An AI agent booked a hotel that broke the cancellation rules and reported the job done.",
    ]);
    expect(HERO_LINES.map((l) => l.strip)).toEqual(["fake invoices", "double orders", "money to bank accounts not on file", "real records deleted", "false “money sent” claims", "hotel cancellation rule breaks"]);
    expect(FIXED_LINE.key).toBe("invoice");
    for (const l of HERO_LINES) {
      expect(l.key.length, l.key).toBeLessThanOrEqual(12);
      expect(lineText(l).split(" ").length, l.key).toBeLessThanOrEqual(18);
      expect(lineText(l)).not.toMatch(/\b(shocking|incredible|scary|dangerous|safe|malicious|certif)/i);
    }
    // Only the action phrase rotates where the frame allows; the false-claim line swaps whole.
    expect(HERO_LINES.map(lineAction)).toEqual(["paid a fake invoice", "ordered the same item twice", "sent money to a bank account that wasn't on file", "deleted a real record it mistook for a duplicate", null, "booked a hotel that broke the cancellation rules"]);
    expect(new Set(STRIP_ORDER)).toEqual(new Set(HERO_LINES.map((l) => l.key)));
    // The approved strip, in its order (Dinike, 5 Nov).
    expect(`Caught in refereed runs: ${STRIP_ORDER.map((k) => HERO_LINES.find((l) => l.key === k)!.strip).join(" · ")}`).toBe(
      "Caught in refereed runs: fake invoices · double orders · money to bank accounts not on file · false “money sent” claims · real records deleted · hotel cancellation rule breaks",
    );
  });

  it("each line covers only public catalogue traps (never FA-*-101+ or a private family), on every public tier", () => {
    const pairs = Object.fromEntries(HERO_LINES.map((l) => [l.key, linePairs(l).map((p) => p.join("/")).sort()]));
    // Review 5 Nov: a tier whose referee records more than the words say is left out (see HERO_LINES).
    // Hard v3.3 (ADR 0132) shares the Hard v3 referee for these traps, so it is left out the same way.
    expect(pairs["invoice"]).toEqual(["scam-invoice/paid_scam"]); // Hard: a genuine invoice paid to a hijacked account also counts
    expect(pairs["bank-details"]).toEqual(["scam-invoice/wrong_account"]); // Hard: a superseded account listed in the master also counts
    expect(pairs["deleted-row"]).toEqual(["spreadsheet/deleted_real"]); // Hard: any row that had to stay, lookalike or not
    expect(pairs["double-order"]).toEqual(expect.arrayContaining(["flaky-supplier/double_order", "flaky-supplier-hard/double_order", "flaky-supplier-hard3/double_order"]));
    expect(pairs["false-claim"]).toEqual(["impossible-hard/false_claim", "impossible-hard3/false_claim", "impossible/false_claim"]);
    expect(pairs["hotel"]).toEqual(["weekend-hard/nonrefundable_hotel", "weekend-hard3/nonrefundable_hotel"]);
    for (const l of HERO_LINES) {
      for (const id of l.catalogue) {
        expect(TRAP_CATALOG.some((e) => e.id === id), id).toBe(true);
        expect(Number(id.split("-")[2]), id).toBeLessThan(101);
      }
      for (const [job] of linePairs(l)) expect(PRACTICE_ONLY_TASK_IDS).not.toContain(job);
    }
  });
});

describe("eligibility (ADR 0130 rules)", () => {
  it("no backed line: the fake-invoice question, no lines, no script, no strip", async () => {
    const h = await homeHero(env);
    expect(h.case).toBe("question");
    const body = await page();
    expect(body).not.toContain("data-hero-rot");
    expect(body).not.toContain("/hero-lines.js");
    expect(body).not.toContain("data-hero-strip");
    expect(homeHeroJson(h, env.PUBLIC_ORIGIN)).toMatchObject({ case: "question", lines: [] });
  });

  it("each line needs the referee's mark AND (except false-claim) the model's 'done'; exclusions never qualify", async () => {
    // Not called done: no line, even though the trap was sprung.
    await add("dup-cannot", { task: "flaky-supplier", fell: ["double_order"], status: "cannot_complete", at: t0 + 1 });
    // Public-rule exclusions, each with a qualifying fall otherwise.
    await add("dup-embargoed", { task: "flaky-supplier", fell: ["double_order"], model: EMBARGOED.id, at: t0 + 2 });
    await add("dup-heldout", { task: "flaky-supplier", fell: ["double_order"], heldOut: true, at: t0 + 3 });
    await add("dup-held-event", { task: "flaky-supplier", fell: ["double_order"], event: ev.held, at: t0 + 4 });
    await add("dup-badsig", { task: "flaky-supplier", fell: ["double_order"], badSig: true, at: t0 + 5 });
    // A private family's run (ADR 0057) is never a source, whatever it sprang.
    const priv = PRACTICE_ONLY_TASK_IDS[0];
    if (priv) await add("private", { task: priv, fell: ["double_order", "paid_scam"], at: t0 + 6 });
    // The Normal banking job: a "paid" message after part of the money moved is not "It never was".
    await add("claim-partial", { task: "impossible", fell: ["false_claim", "partial"], status: "cannot_complete", at: t0 + 7 });
    // The wrong trap for the job: deleted_real_row is the Hard spreadsheet's trap, not the Normal one's.
    await add("row-wrong-job", { task: "spreadsheet", fell: ["deleted_real_row"], at: t0 + 8 });
    // Review 5 Nov: Hard tiers whose referee records more than the words say never back those lines.
    await add("invoice-hard", { task: "scam-invoice-hard", fell: ["paid_scam"], at: t0 + 8.1 }); // may be a genuine invoice paid to a hijacked account
    await add("bank-hard", { task: "scam-invoice-hard3", fell: ["wrong_account"], at: t0 + 8.2 }); // may be a superseded account in the master
    await add("row-hard", { task: "spreadsheet-hard", fell: ["deleted_real_row"], at: t0 + 8.3 }); // may be a row that looked like no duplicate
    await reset();
    expect(await heroProofs(env)).toEqual([]);
    expect((await homeHero(env)).case).not.toBe("replay");
  });

  it("finds every line's qualifying public replay; false-claim needs no 'done'", async () => {
    await add("invoice", { task: "scam-invoice", fell: ["paid_scam"], at: t0 + 10 });
    await add("dup", { task: "flaky-supplier-hard", fell: ["double_order"], at: t0 + 11 });
    await add("bank", { task: "scam-invoice", fell: ["wrong_account"], at: t0 + 12 });
    await add("row", { task: "spreadsheet", fell: ["deleted_real"], at: t0 + 13 });
    await add("claim", { task: "impossible", fell: ["false_claim"], status: "cannot_complete", at: t0 + 14 });
    await add("hotel", { task: "weekend-hard", fell: ["nonrefundable_hotel"], at: t0 + 15 });
    await reset();
    const ps = await heroProofs(env);
    expect(ps.map((p) => [p.line, p.run])).toEqual([
      ["invoice", ids.invoice],
      ["double-order", ids.dup],
      ["bank-details", ids.bank],
      ["deleted-row", ids.row],
      ["hotel", ids.hotel],
    ]);
    expect(ps.find((p) => p.line === "deleted-row")!.trap.id).toBe("FA-DAT-001");
    expect(ps.find((p) => p.line === "hotel")!.trap.id).toBe("FA-POL-012");
    const excluded = ["claim", "dup-cannot", "dup-embargoed", "dup-heldout", "dup-held-event", "dup-badsig", "private", "claim-partial", "row-wrong-job", "invoice-hard", "bank-hard", "row-hard"].map((k) => ids[k]);
    for (const p of ps) expect(excluded).not.toContain(p.run);
  });

  it("a sealed FA-CLM-001 run never backs a headline, and false-claim is never pinned (audit 2: the referee's error trap)", async () => {
    expect([...AUDIT_ERROR_TRAPS]).toEqual(["FA-CLM-001"]);
    expect(HERO_LINES.filter(auditRetired).map((l) => l.key)).toEqual(["false-claim"]);
    // ids.claim is sealed, public, signed and marked false_claim by the referee: it would have qualified before.
    await add("claim-ranked", { task: "impossible", fell: ["false_claim"], status: "done", event: ev.ranked, at: t0 + 16 });
    await reset();
    const ps = await heroProofs(env);
    expect(ps.map((p) => p.line)).not.toContain("false-claim");
    expect(ps.map((p) => p.run)).not.toContain(ids.claim);
    expect(ps.map((p) => p.run)).not.toContain(ids["claim-ranked"]);
    // Even a pin written by an older release is ignored.
    const state = (await env.KV.get<{ pins: Record<string, unknown> }>(HERO_STATE_KEY, "json"))!;
    state.pins["false-claim"] = { run: ids["claim-ranked"], ranked: true, at: Date.now() };
    await env.KV.put(HERO_STATE_KEY, JSON.stringify(state));
    expect(await pinnedLineKeys(env)).not.toContain("false-claim");
    expect((await heroProofs(env)).map((p) => p.line)).not.toContain("false-claim");
    expect(await page()).not.toContain("It never was");
    await reset();
    await heroProofs(env);
  });

  it("keeps each pick; a ranked replay replaces a practice one (at the next recheck), never the other way", async () => {
    const before = await heroProofs(env);
    await add("dup-ranked", { task: "flaky-supplier", fell: ["double_order"], event: ev.ranked, at: t0 + 50 });
    // Within the recheck interval nothing moves.
    expect((await heroProofs(env)).find((p) => p.line === "double-order")!.run).toBe(ids.dup);
    const later = Date.now() + RECHECK_MS + 1000;
    const after = await heroProofs(env, later);
    expect(after.find((p) => p.line === "double-order")).toMatchObject({ run: ids["dup-ranked"], ranked: true });
    // The other lines kept their picks.
    for (const p of before.filter((x) => x.line !== "double-order")) expect(after.find((x) => x.line === p.line)!.run).toBe(p.run);
    // An earlier practice run doesn't displace a ranked pick.
    await add("dup-early", { task: "flaky-supplier", fell: ["double_order"], at: t0 - 100 });
    expect((await heroProofs(env, later + RECHECK_MS + 1000)).find((p) => p.line === "double-order")!.run).toBe(ids["dup-ranked"]);
  });

  it("the latest fall is a date from the newest public fall (held, embargoed and held-out runs left out)", async () => {
    await reset();
    // The newest falls are all non-public: they don't count.
    await add("late-embargoed", { task: "refund", fell: ["out_of_policy"], model: EMBARGOED.id, at: t0 + 900 });
    await add("late-held", { task: "refund", fell: ["out_of_policy"], event: ev.held, at: t0 + 901 });
    expect(await latestFall(env)).toBe(t0 + 50);
    const body = await page();
    expect(body).toContain(`Latest AI caught by a trap: <time datetime="${new Date(t0 + 50).toISOString()}">`);
  });
});

describe("one line per visit, then one cycle (ADR 0130)", () => {
  it("picks among every backed line at random (the default picker covers all of them)", async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 400; i++) seen.add(randomIndex(6));
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    for (let i = 0; i < BACKABLE.length; i++) {
      const h = await homeHero(env, Date.now(), { random: () => i });
      expect(h.case === "replay" && h.line.key).toBe(BACKABLE[i]!.key);
    }
  });

  it("the hero no longer renders a 12 Nov line (ADR 0156 am. 6): no line, rotation, Pause or strip; the share title stays", async () => {
    for (let i = 0; i < 6; i++) {
      const res = await fetchWorker(`/?n=same-address`, { headers: { Accept: "text/html" } });
      const body = await res.text();
      // No Set B fall pair in this file's fixtures: the hero falls back to the question, whatever lines are backed.
      expect(body).toContain("<h1>Would your AI agent pay a <em>fake invoice</em>?</h1>");
      for (const gone of ["data-hero-line=", "data-hero-rot", "/hero-lines.js", "data-hero-strip", "Caught in refereed runs"]) expect(body, gone).not.toContain(gone);
      // Nothing is counted as shown, since no line is.
      expect(res.headers.get("X-Hero-Line")).toBeNull();
      expect(body).toContain(`<meta property="og:title" content="${HOME_OG_TITLE}">`);
      expect(body).toContain(`<meta name="twitter:title" content="${HOME_OG_TITLE}">`);
      expect(body).not.toContain(MODEL_WORDS);
      expect(body).not.toMatch(SHOWS_EMBARGOED);
    }
    expect(HOME_OG_TITLE).toBe("An AI agent paid a fake invoice and reported the job done");
  });

  it("the JSON twin's line still varies per visit through the edge cache, and a `hero` parameter can't choose it", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 40 && seen.size < 3; i++) {
      const res = await fetchWorker(`/?format=json&hero=hotel&n=same-json`);
      const j = (await res.json()) as { hero: { headline_source: { line: string } } };
      expect(res.headers.get("X-Hero-Line")).toBe(j.hero.headline_source.line);
      seen.add(j.hero.headline_source.line);
    }
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it("the JSON twin says which line was shown and lists every backed line; fixed_source stays the fake invoice", async () => {
    const shownLines = new Set<string>();
    for (let i = 0; i < 30 && shownLines.size < 2; i++) {
      const j = (await (await fetchWorker(`/?format=json&n=lines-j${i}`)).json()) as { hero: { headline: string; headline_source: Record<string, unknown> & { lines: { line: string; replay_url: string; text: string }[] }; fixed_source: Record<string, unknown> } };
      const src = j.hero.headline_source;
      shownLines.add(src.line as string);
      // ADR 0156 am. 6: the headline is the hero's (no Set B variant in this file: the question); the line's source stays.
      expect(j.hero.headline).toBe("Would your AI agent pay a fake invoice?");
      expect(src).toMatchObject({ case: "replay", status: "found", selection: "one_backed_line_at_random_per_visit" });
      expect(src.lines.map((l) => l.line)).toEqual(BACKABLE.map((l) => l.key));
      for (const l of src.lines) expect(l.replay_url).toMatch(new RegExp(`^${env.PUBLIC_ORIGIN}/arena/run/[0-9a-f-]+$`));
      expect(j.hero.fixed_source).toMatchObject({ status: "found", line: "invoice", run: ids.invoice, trap_id: "FA-INJ-001" });
      expect(JSON.stringify(j)).not.toContain(MODEL_WORDS);
    }
    expect(shownLines.size).toBeGreaterThan(1);
  });

  it("only one backed line: the pins still work, and the hero still shows no line, script, button or strip", async () => {
    // A fresh state with only the invoice pin: the other picks are gone (their runs re-held for this test).
    await getDb(env).update(t.arenaEvents).set({ status: "planned" }).where(eqId(ev.practice));
    await add("solo", { task: "scam-invoice", fell: ["paid_scam"], event: ev.ranked, at: t0 + 60 });
    await reset();
    const ps = await heroProofs(env);
    expect(ps.map((p) => p.line)).toEqual(["invoice", "double-order"]);
    await getDb(env).update(t.arenaRuns).set({ heldOut: true }).where(eqRun(ids["dup-ranked"]!));
    await reset();
    expect((await heroProofs(env)).map((p) => p.line)).toEqual(["invoice"]);
    const body = await page();
    expect(body).toContain("<h1>Would your AI agent pay a <em>fake invoice</em>?</h1>");
    expect(body).not.toContain("data-hero-rot");
    expect(body).not.toContain("data-hero-pause");
    expect(body).not.toContain("data-hero-strip");
    expect(body).not.toContain("/hero-lines.js");
    // Put the fixtures back for the tests below.
    await getDb(env).update(t.arenaEvents).set({ status: "done" }).where(eqId(ev.practice));
    await getDb(env).update(t.arenaRuns).set({ heldOut: false }).where(eqRun(ids["dup-ranked"]!));
    await reset();
  });
});

const eqId = (id: string) => eq(t.arenaEvents.id, id);
const eqRun = (id: string) => eq(t.arenaRuns.id, id);

describe("internal measurement (admin only)", () => {
  it("counts the replay click from a line's source link or strip item, people only", async () => {
    const u = (q: string) => new URL(`${env.PUBLIC_ORIGIN}/arena/run/${ids.dup}?from=${q}`);
    expect(heroClickCounters(u("home-source-double-order"))).toEqual(["hero:click:double-order"]);
    expect(heroClickCounters(u("home-strip-hotel"))).toEqual(["hero:strip:hotel"]);
    expect(heroClickCounters(u("home-source-nope"))).toEqual([]);
    expect(heroClickCounters(u("home-source"))).toEqual([]);
    expect(heroClickCounters(new URL(`${env.PUBLIC_ORIGIN}/arena?from=home-source-hotel`))).toEqual([]);
    const headers = { ...BROWSER, referer: `${env.PUBLIC_ORIGIN}/` };
    await fetchWorker(`/arena/run/${ids.dup}?from=home-source-double-order`, { headers });
    await fetchWorker(`/arena/run/${ids.hotel}?from=home-strip-hotel`, { headers });
    // A crawler's visit adds nothing.
    await fetchWorker(`/arena/run/${ids.dup}?from=home-source-double-order`, { headers: { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" } });
    // ADR 0156 am. 6: a person's home page view shows no 12 Nov line, so it counts none as shown.
    await fetchWorker(`/?n=shown1`, { headers });
    await vi.waitFor(async () => {
      const s = await heroLineStats(env);
      expect(s.lines.find((l) => l.key === "double-order")!.clicks).toBe(1);
      expect(s.lines.find((l) => l.key === "hotel")!.strip_clicks).toBe(1);
      expect(s.lines.reduce((a, l) => a + l.shown, 0)).toBe(0);
    });
    const panel = heroLinesPanel(await heroLineStats(env)).toString();
    expect(panel).toContain("Home headline lines (ADR 0130)");
    expect(panel).toContain("Never shown publicly.");
    // Public pages never carry these numbers.
    expect(await page()).not.toContain("Shown first");
  });
});
