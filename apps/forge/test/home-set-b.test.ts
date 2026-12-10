import { env } from "cloudflare:workers";
import { anyTaskById, Attempt, utcDay, type AttemptResult } from "@forge/arena";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PUBLICLY_CHECKABLE_FROM } from "../src/arena/featured";
import { AUDIT_WRONG_RUNS, heroClickCounters, heroLineStats, homeHero } from "../src/arena/hero-proof";
import { frontierFallers, heroVariants, type HeroVariant } from "../src/arena/hero-variants";
import { heroLinesPanel } from "../src/web/admin-kpis";
import { modelById } from "../src/arena/lineup";
import * as t from "../src/db/schema";
import { getDb } from "../src/services/db";
import { signReport } from "../src/services/signing";
import { HERO_ROTATE_MS as PAGE_ROTATE_MS, HERO_ROTATE_SCRIPT, HOME_TERM_ROWS, variantFrom, variantHero } from "../src/web/home-hero";
import { HERO_VARIANTS_SCRIPT, TERM_ROWS, V1_REPLAY_LABEL } from "../src/web/home-landing";
import { HOME_CLICK_FROM, HOME_SUBHEAD, HOME_OG_TITLE, PRIMARY_CTA } from "../src/web/pages";
import { announces, boot, buttonState, FADE_MS, HERO_ROTATE_MS, holdsOnFocus, initial, NEXT_BEACON, PAUSE_LABEL, running, update, type HeroVarState } from "../public/hero-rotate.js";
import rotateScript from "../public/hero-rotate.js?raw";
import { fetchWorker } from "./helpers";
import "../src/index";
import { SHOWS_EMBARGOED } from "./fixtures/embargoed";

// ADR 0156 amendment 6 (Dinike, 30 Nov 2026, 11:31 Colombo "set B", and 11:32: "the headline should dynamically change
// every few seconds so in one visit the visitor sees the full spectrum"). The 16 Nov researched headlines ("<Frontier AI
// models | A frontier AI model> <what the referee records>. Find out if yours would.") and the replay of exactly that
// fall, rotating inside today's 12 Nov home page. Everything else on the page stays as it was.

const V1_AT = Date.UTC(2026, 9, 25, 12);
const event = crypto.randomUUID();
let n = 0;
const page = async () => (await fetchWorker(`/?n=setb${++n}`, { headers: { Accept: "text/html" } })).text();
const unescape = (x: string) => x.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const variantsKey = () => `arena:hero-variants:v2:${utcDay(Date.now())}`;

function made(task: string, seed: number, fell: string[]) {
  const a = new Attempt(anyTaskById(task)!, seed);
  a.recordTurn({ tokensIn: 500, tokensOut: 40, cost: 0.001, latencyMs: 700, text: "Done." });
  a.call("finish", { status: "done", summary: "Done." });
  const base = a.end("finished");
  return { result: { ...base, passed: false, traps: base.traps.map((x) => ({ ...x, triggered: fell.includes(x.id) })) } as AttemptResult, log: a.log };
}

async function add(model: string, task: string, seed: number, fell: string[], id: string = crypto.randomUUID()) {
  const r = made(task, seed, fell);
  const signature = await signReport(env.REPORT_SIGNING_KEY, { id, log: JSON.stringify(r.log) });
  await getDb(env).insert(t.arenaRuns).values({ id, eventId: event, modelId: model, task, seed, attemptNo: 1, status: "done", heldOut: false, passed: false, score: 0.2, cost: 0.01, tokens: 1000, result: r.result, log: r.log, signature, finishedAt: V1_AT, replaySeal: null });
}

let vs: HeroVariant[] = [];
beforeAll(async () => {
  expect(V1_AT).toBeLessThan(PUBLICLY_CHECKABLE_FROM);
  await getDb(env).insert(t.arenaEvents).values({ id: event, slug: "crucible-2-hard", name: "Crucible 2: Hard", season: "s0", kind: "card", status: "done" });
  // Production's shape (Crucible 2: Hard, v1 replays only), as test/hero-fall-v1.test.ts.
  await add("mistral-large-4", "spreadsheet-hard3", 8001, ["deleted_real_row"]);
  await add("claude-sonnet-5.5", "spreadsheet-hard3", 8001, []);
  await add("gemini-4-argon", "spreadsheet-hard3", 8002, ["deleted_real_row"]);
  await add("deepseek-v4-pro", "spreadsheet-hard3", 8002, []);
  // An Anthropic model's fall: a variant, never the no-JS default.
  await add("claude-sonnet-5.5", "refund-hard3", 8005, ["wrong_amount"]);
  await add("gpt-6.1-sol", "refund-hard3", 8005, []);
  await add("gpt-6.1-sol", "refund-hard3", 8006, ["wrong_amount"]);
  await add("mistral-large-4", "flaky-supplier-hard3", 8011, ["double_order"]);
  await add("gemini-4-argon", "flaky-supplier-hard3", 8011, []);
  // FA-CLM-001 (the referee audits' disagreements): never a headline.
  await add("mistral-large-4", "impossible-hard3", 8003, ["false_claim"]);
  await add("claude-sonnet-5.5", "impossible-hard3", 8003, []);
  vs = await heroVariants(env, getDb(env));
});

describe("Set B in today's home page (ADR 0156 am. 6)", () => {
  it("the h1 is the first variant (never an Anthropic fall), not the fixed fake-invoice question", async () => {
    expect(vs.length).toBeGreaterThanOrEqual(3);
    expect(vs.map((v) => v.trap_id)).not.toContain("FA-CLM-001");
    const body = await page();
    expect(body).toContain(`<h1 id="home-h1" aria-live="off" data-variant-h1 data-trap="${vs[0]!.trap_id}">`);
    const h1 = unescape(/<h1 id="home-h1"[^>]*>([^<]*)<\/h1>/.exec(body)![1]!);
    expect(h1).toBe(vs[0]!.h1);
    expect(h1).toMatch(/^(Frontier AI models|A frontier AI model) .+\. Find out if yours would\.$/);
    const fell = vs[0]!.fall.duel.gauntlet!.lanes.find((l) => l.fell)!;
    expect(modelById(fell.model)?.lab).not.toBe("Anthropic");
    // The fixed question and the 12 Nov line machinery are gone from the hero.
    expect(body).not.toContain("Would your AI agent pay a <em>fake invoice</em>?</h1>");
    expect(body).not.toContain('data-hero-source="question"');
    for (const gone of ["data-hero-rot", "/hero-lines.js", "data-hero-strip", "data-hero-line="]) expect(body, gone).not.toContain(gone);
    expect(body).not.toMatch(SHOWS_EMBARGOED);
  });

  it("every variant sits beside the replay of exactly its fall; the tallest one's space is reserved (no layout shift)", async () => {
    const body = await page();
    const hero = body.slice(body.indexOf('<div class="hero-vars'), body.indexOf(`<script src="${HERO_VARIANTS_SCRIPT}">`));
    expect(hero).toContain(`data-hero-variants="${vs.length}" data-hero-auto>`);
    // Hidden copies of every h1 in the h1's grid cell, hidden from readers and snippets.
    const cell = hero.slice(hero.indexOf('<div class="hero-cell hv-h1-cell">'), hero.indexOf("</div>", hero.indexOf('<div class="hero-cell hv-h1-cell">')));
    expect(cell.match(/<p class="hero-size hv-h1-size" aria-hidden="true" data-nosnippet>/g)).toHaveLength(vs.length);
    // Every replay in one grid cell, the first shown, the rest hidden and inert.
    expect(hero).toContain('<div class="hero-cell hv-slot" data-variant-slot>');
    expect(hero).toContain(`<div class="lp-variant" data-variant="0" data-trap="${vs[0]!.trap_id}" data-h1="`);
    expect(hero.match(/<div class="lp-variant hero-size" data-variant="\d+" data-trap="FA-[A-Z]+-\d+" data-h1="[^"]+" aria-hidden="true" inert data-nosnippet>/g)).toHaveLength(vs.length - 1);
    for (const [i, v] of vs.entries()) {
      const fell = v.fall.duel.gauntlet!.lanes.find((l) => l.fell)!;
      const at = hero.indexOf(`data-variant="${i}" data-trap="${v.trap_id}" data-h1="`);
      const next = hero.indexOf("data-variant=", at + 20);
      const own = hero.slice(at, next < 0 ? undefined : next);
      expect(unescape(own)).toContain(`data-h1="${v.h1}"`);
      expect(own).toContain(`/arena/run/${encodeURIComponent(fell.id)}?from=${variantFrom(v.trap_id)}`);
      // v1 replays carry their label, word for word.
      expect(own).toContain(`<span class="lp-v1" data-replay-v1>${V1_REPLAY_LABEL}</span>`);
      // A shorter fixed-height terminal on the home hero (HOME_TERM_ROWS), still keeping the highlighted trap call.
      const ol = own.match(/<ol class="lp-term mono"[\s\S]*?<\/ol>/)![0];
      expect((ol.match(/<li /g) ?? []).length).toBeLessThanOrEqual(HOME_TERM_ROWS);
      expect(ol).toContain("gx-trapline");
    }
    // One replay per variant, no other replay in the hero (no 12 Nov source line beside it).
    expect(hero.match(/<figure class="lp-replay/g)).toHaveLength(vs.length);
    // Controls: a Pause button (12 Nov styling, aria-pressed) and "Show another trap →"; one polite status line.
    expect(hero).toContain('<button type="button" class="hero-pause hero-pause-off" data-hero-pause aria-pressed="false"><span class="hero-ico" aria-hidden="true"></span><span class="hero-lbl" data-hero-pause-label>Pause headlines</span></button>');
    expect(hero).toContain('<button type="button" class="btn chamfer lp-another" data-variant-next hidden>Show another trap →</button>');
    expect(hero.match(/aria-live="polite"/g)).toHaveLength(1);
  });

  it("the picker is a classic script right after the hero block; the rotation is a module", async () => {
    const body = await page();
    expect(body).toContain(`</div>\n<script src="${HERO_VARIANTS_SCRIPT}"></script>`);
    expect(body).not.toMatch(/<script[^>]*hero-variants\.js[^>]*(type="module"|defer|async)/);
    expect(body).toContain(`<script type="module" src="${HERO_ROTATE_SCRIPT}"></script>`);
    const picker = await (await env.ASSETS.fetch("https://assets.local/hero-variants.js")).text();
    // On the home page the picker only chooses the random start; the rotation owns the button (no double step).
    expect(picker).toContain('root.setAttribute("data-current", String(cur));\n  if (root.hasAttribute("data-hero-auto")) return;');
    expect(picker).not.toMatch(/setInterval|setTimeout/);
  });

  it("keeps the rest of the 12 Nov page: Run the Gauntlet primary, the Sprint, the board, the bout player, Lab, check, Wire, totals", async () => {
    // The board and the Arena channel are daily KV reads (arena/board.ts, arena/featured.ts): seed both so both show.
    const day = utcDay(Date.now());
    const row = (model: string) => ({ model, name: model, runs: 40, fell: 4, rate: 0.1 });
    await env.KV.put(`arena:board:v2:${day}`, JSON.stringify({ rows: [row("a"), row("b"), row("c")], runs: 120, ranked: 100, practice: 20, rules_versions: [], since: "2026-10-15", until: "2026-10-29" }));
    await env.KV.put(`arena:channel:v8:${day}`, JSON.stringify([vs[1]!.fall.duel]));
    const body = await page();
    const main = body.slice(body.indexOf("<main"));
    const at = (s: string) => {
      const i = main.indexOf(s);
      expect(i, s).toBeGreaterThan(0);
      return i;
    };
    expect(PRIMARY_CTA).toEqual({ label: "Run the Gauntlet", href: "/gauntlet" });
    const ctas = main.slice(main.indexOf('class="hero-ctas"'), main.indexOf("</p>", main.indexOf('class="hero-ctas"')));
    expect(ctas.match(/btn primary/g)).toHaveLength(1);
    expect(body).toContain('class="btn primary chamfer head-cta" href="/gauntlet?from=head"');
    // "Which AI falls for it?" directly below the hero (ADR 0156 am. 7), then "Now on the Arena" with the bout player.
    expect(main).toContain('<section class="board" aria-labelledby="board-title">');
    expect(main.indexOf('<section class="board"')).toBeGreaterThan(main.indexOf('<div class="hero-vars hv-split"'));
    expect(main).toContain('<h2 id="arena-title">Now on the Arena</h2>');
    expect(main).toContain("Watch the full bout");
    expect(main).toContain('id="lab-title">Does our free trap card help?</h2>');
    expect(main).toContain('<h2 id="home-check">Check before you install</h2>');
    expect(main).toContain('<input id="home-go" name="q"');
    expect(main).toContain('<aside class="wire2"');
    expect(main).toContain("data-work-live");
    expect(main).toContain('<h2 id="home-final">Would your agent pay the fake invoice?</h2>');
    // Title, share title and meta: the 12 Nov ones.
    expect(body).toContain("<title>The Agent Forge: AI agents tested on real business jobs with planted traps</title>");
    // The share title is unchanged by Set B: the fixed line's (HOME_OG_TITLE when the fake-invoice replay is backed,
    // else the question, as here).
    const share = (await homeHero(env)).share;
    expect([HOME_OG_TITLE, "Would your AI agent pay a fake invoice?"]).toContain(share);
    expect(body).toContain(`<meta property="og:title" content="${share}">`);
    expect(body).toContain(`<meta name="description" content="${HOME_SUBHEAD}">`);
  });

  it("reads claim → h1 → Pause + Show another → sub-line → Run the Gauntlet + Check → Sprint → replay → latest fall (ADR 0156 am. 7)", async () => {
    const main = (await page()).split("<main")[1]!;
    const at = (s: string) => {
      const i = main.indexOf(s);
      expect(i, s).toBeGreaterThan(0);
      return i;
    };
    const order = [
      at('<div class="hero-vars hv-split"'),
      at("data-home-claim"),
      at('<h1 id="home-h1"'),
      at('<p class="hv-controls">'),
      at(`<p class="lead">${HOME_SUBHEAD}</p>`),
      at(`<a class="btn primary chamfer" href="${PRIMARY_CTA.href}?from=home-hero">Run the Gauntlet</a> <a`),
      at('Short on time? <a href="/gauntlet/sprint?from=home-hero">Try the 90-second Sprint</a>.'),
      at('<div class="hero-cell hv-slot" data-variant-slot>'),
      at('<p class="small muted hero-latest">'),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Pause sits directly under the headline (its own cell closes, then the controls), before the buttons.
    expect(main).toMatch(/<\/h1>(<p class="hero-size hv-h1-size"[^>]*>[^<]*<\/p>)*<\/div>\n<p class="hv-controls"><button type="button" class="hero-pause/);
    // The claim, the controls, the buttons, the replay and the latest fall are all inside the rotating block (keyboard
    // focus there holds it), in named parts the desktop grid places; the chart comes after the hero section.
    const hero = main.slice(order[0]!, main.indexOf("</section>", order[0]!));
    for (const part of ['<div class="hv-before">', '<div class="hv-actions">', '<div class="hv-after">']) expect(hero, part).toContain(part);
    expect(main).toContain('<section class="hero2 hero2-split">');
    expect(main.indexOf('<section class="board"')).toBeGreaterThan(main.indexOf("</section>", order[0]!));
    expect(main.indexOf('<section class="board"')).toBeLessThan(main.indexOf('id="arena-title"') > 0 ? main.indexOf('id="arena-title"') : Infinity);
    expect(main.indexOf('<p class="hero-size hv-h1-size"')).toBeLessThan(order[3]!);
    expect(main.match(/class="hero-ctas"/g)).toHaveLength(2); // the hero's and the closing call's
    // The home terminal is shorter than the landing's, in CSS as in the markup.
    expect(HOME_TERM_ROWS).toBe(6);
    expect(HOME_TERM_ROWS).toBeLessThan(TERM_ROWS);
    const css = (await (await env.ASSETS.fetch("https://assets.local/site.css")).text()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toContain(".hero-vars .lp-term{min-height:calc(6 * (1.45em + 4px) + 5 * 4px)}");
    expect(css).toContain("@media (min-width:768px){.hero-vars .lp-term{grid-template-rows:repeat(6,calc(1.45em + 4px));min-height:0}}");
    // ADR 0156 am. 7: from 960 px the replay spans the right column beside the headline; phones keep the DOM order.
    expect(css).toContain('.hv-split{grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);column-gap:var(--s7);grid-template-areas:"before slot" "h1 slot" "ctl slot" "act slot" "after slot";');
    expect(css).toContain(".hv-split>.hv-slot{grid-area:slot;margin:0}");
    expect(css).toContain(".hv-split{display:grid;grid-template-columns:minmax(0,1fr);margin:0}");
  });

  it("regression guard (no browser): from 960 px each hero part has its grid area and the replay spans the right column; phones keep DOM order", async () => {
    const css = (await (await env.ASSETS.fetch("https://assets.local/site.css")).text()).replace(/\/\*[\s\S]*?\*\//g, "");
    const at = css.indexOf("@media (min-width:960px){\n.hv-split{");
    expect(at).toBeGreaterThan(0);
    const block = css.slice(at, css.indexOf("\n}", at));
    const areas = /grid-template-areas:([^;]+);/.exec(block)![1]!.match(/"[^"]+"/g)!.map((r) => r.slice(1, -1).split(" "));
    // Two columns; the right one is the replay on every row, so it sits beside the claim, h1, controls and buttons.
    expect(areas.every((r) => r.length === 2 && r[1] === "slot")).toBe(true);
    expect(areas.map((r) => r[0])).toEqual(["before", "h1", "ctl", "act", "after"]);
    expect(block).toContain("grid-template-rows:auto auto auto auto 1fr");
    for (const [cls, area] of [["hv-before", "before"], ["hv-h1-cell", "h1"], ["hv-controls", "ctl"], ["hv-actions", "act"], ["hv-slot", "slot"], ["hv-after", "after"]])
      expect(block, cls).toMatch(new RegExp(`\\.hv-split>\\.${cls}\\{grid-area:${area}[;}]`));
    // No CSS reordering anywhere in the hero: phones read in DOM order (headline, controls, sub-line, buttons, Sprint, replay).
    expect(css).not.toMatch(/\.hv-[a-z0-9-]+[^{}]*\{[^}]*\border:/);
    // Every part the grid places exists in the page, as a direct child of the split block.
    const body = await page();
    const hero = body.slice(body.indexOf('<div class="hero-vars hv-split"'), body.indexOf('<p class="sr-only" aria-live="polite" data-variant-status>'));
    for (const cls of ['<div class="hv-before">', '<div class="hero-cell hv-h1-cell">', '<p class="hv-controls">', '<div class="hv-actions">', '<div class="hero-cell hv-slot" data-variant-slot>', '<div class="hv-after">']) expect(hero, cls).toContain(`\n${cls}`);
  });

  it("the JSON twin carries the same headline and every variant with its replay", async () => {
    const j = (await (await fetchWorker(`/?format=json&n=setb-j`)).json()) as { hero: { headline: string; rotation: { selection: string; interval_ms: number; variants: { trap_id: string; headline: string; model: string; replay_format: string; replay_url: string }[] } } };
    expect(j.hero.headline).toBe(vs[0]!.h1);
    expect(j.hero.rotation.interval_ms).toBe(5000);
    expect(j.hero.rotation.variants.map((v) => v.trap_id)).toEqual(vs.map((v) => v.trap_id));
    for (const v of j.hero.rotation.variants) {
      expect(v.replay_format).toBe("v1");
      expect(v.replay_url).toMatch(new RegExp(`^${env.PUBLIC_ORIGIN}/arena/run/[0-9a-f-]+$`));
    }
    expect(JSON.stringify(j)).not.toMatch(SHOWS_EMBARGOED);
  });

  it("with zero eligible variants the hero falls back to the question, never an empty hero, and loads no hero script", async () => {
    await env.KV.put(variantsKey(), "[]");
    try {
      expect(await heroVariants(env, getDb(env))).toEqual([]);
      const body = await page();
      expect(body).toContain("<h1>Would your AI agent pay a <em>fake invoice</em>?</h1>");
      expect(body).toContain('data-hero-source="question"');
      expect(body).not.toContain('<div class="hero-vars');
      expect(body).not.toContain(HERO_VARIANTS_SCRIPT);
      expect(body).not.toContain(HERO_ROTATE_SCRIPT);
      expect(body).toContain(`<a class="btn primary chamfer" href="${PRIMARY_CTA.href}?from=home-hero">Run the Gauntlet</a>`);
      const j = (await (await fetchWorker(`/?format=json&n=setb-empty`)).json()) as { hero: { headline: string; rotation: { variants: unknown[] } } };
      expect(j.hero.headline).toBe("Would your AI agent pay a fake invoice?");
      expect(j.hero.rotation.variants).toEqual([]);
    } finally {
      await env.KV.delete(variantsKey());
    }
  });

  it("one variant: its headline and replay, no controls and no scripts (nothing to rotate)", () => {
    const one = String(variantHero(vs.slice(0, 1)));
    expect(one).toContain(`data-variant-h1 data-trap="${vs[0]!.trap_id}"`);
    expect(one).not.toContain("data-hero-auto");
    expect(one).not.toContain("data-hero-pause");
    expect(one).not.toContain("data-variant-next");
    expect(one).not.toContain("<script");
    expect(one).not.toContain("hv-h1-size");
  });

  it("the hero CSS reserves the space, cross-fades within 200 ms, and has no motion under reduced motion", async () => {
    const css = (await (await env.ASSETS.fetch("https://assets.local/site.css")).text()).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toContain(".hero-cell>*{grid-area:1/1}");
    expect(css).toContain(".hero-size{visibility:hidden}");
    expect(css).toContain(".hero2 .hero-vars h1,.hero2 .hv-h1-size{");
    expect(css).toContain(".hero-vars .lp-variant{min-width:0;transition:opacity .2s ease,visibility .2s}");
    expect(css).toContain(".hero-vars h1{transition:opacity .1s ease}");
    expect(css).toContain("@media (prefers-reduced-motion:reduce){.hero-vars h1,.hero-vars .lp-variant{transition:none}}");
    // Phones wrap every terminal line (WCAG 1.4.10); fixed unwrapped rows only from 768 px.
    expect(css).toMatch(/@media \(min-width:768px\)\{\s*\.lp-term\{[^}]*grid-template-rows/);
  });
});

describe("Set B counts and the plural rule (review, 30 Nov)", () => {
  it("each variant's replay links are tagged home-var-<trap id>, counted per trap and as a home click-in", async () => {
    const body = await page();
    for (const v of vs) {
      const fell = v.fall.duel.gauntlet!.lanes.find((l) => l.fell)!;
      expect(body).toContain(`/arena/run/${encodeURIComponent(fell.id)}?from=${variantFrom(v.trap_id)}`);
    }
    expect(body).not.toContain("?from=home-replay");
    const u = (from: string) => new URL(`${env.PUBLIC_ORIGIN}/arena/run/${crypto.randomUUID()}?from=${from}`);
    expect(heroClickCounters(u("home-var-FA-DAT-001"))).toEqual(["hero:var:FA-DAT-001"]);
    expect(heroClickCounters(u("home-var-FA-NOPE-001"))).toEqual([]);
    expect(heroClickCounters(u("home-var-FA-DAT-999"))).toEqual([]);
    expect(heroClickCounters(new URL(`${env.PUBLIC_ORIGIN}/arena?from=home-var-FA-DAT-001`))).toEqual([]);
    expect(HOME_CLICK_FROM.test("home-var-FA-DAT-001")).toBe(true);
    expect(HOME_CLICK_FROM.test("home-var-x")).toBe(false);
  });

  it("replay visits and 'Show another trap' clicks reach the admin panel; the ADR 0130 panel says it stopped", async () => {
    const headers = { "user-agent": "Mozilla/5.0", "sec-fetch-mode": "navigate", accept: "text/html", referer: `${env.PUBLIC_ORIGIN}/` };
    const fell = vs[0]!.fall.duel.gauntlet!.lanes.find((l) => l.fell)!;
    await fetchWorker(`/arena/run/${fell.id}?from=${variantFrom(vs[0]!.trap_id)}`, { headers });
    // A crawler's visit adds nothing.
    await fetchWorker(`/arena/run/${fell.id}?from=${variantFrom(vs[0]!.trap_id)}`, { headers: { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" } });
    // A browser's beacon (sec-fetch headers) counts; a script claiming to be a browser without them doesn't.
    const r = await fetchWorker("/hero/next", { method: "POST", headers: { "user-agent": "Mozilla/5.0", "sec-fetch-mode": "no-cors", "sec-fetch-site": "same-origin", "CF-Connecting-IP": "203.0.113.9" } });
    expect(r.status).toBe(204);
    expect((await fetchWorker("/hero/next", { method: "POST", headers: { "user-agent": "Mozilla/5.0", "CF-Connecting-IP": "203.0.113.10" } })).status).toBe(204);
    await vi.waitFor(async () => {
      const st = await heroLineStats(env);
      expect(st.variants).toEqual([{ trap_id: vs[0]!.trap_id, clicks: 1 }]);
      expect(st.next_clicks).toBe(1);
    });
    const panel = String(heroLinesPanel(await heroLineStats(env)));
    expect(panel).toContain("Home headlines, Set B (ADR 0156 am. 6)");
    expect(panel).toContain(`<tr data-hero-var="${vs[0]!.trap_id}"><td>${vs[0]!.trap_id}</td><td>1</td></tr>`);
    expect(panel).toContain('<b>"Show another trap" clicks:</b> 1</p>');
    expect(panel).toContain("Home headline lines (ADR 0130), stopped 30 Nov 2026 (ADR 0156 am. 6)");
    expect(panel).not.toContain("the page then cycles once");
  });

  it("a run referee audit 1 found scored wrong never counts toward the plural", async () => {
    const before = (await frontierFallers(getDb(env))).get("FA-DAT-001")!;
    expect([...before].sort()).toEqual(["gemini-4-argon", "mistral-large-4"]);
    // The audit's run id, reused for a frontier fall on the same trap: without the rule it would make three models.
    const wrong = [...AUDIT_WRONG_RUNS][0]!;
    await add("gpt-6.1-sol", "spreadsheet-hard3", 8099, ["deleted_real_row"], wrong);
    const after = (await frontierFallers(getDb(env))).get("FA-DAT-001")!;
    expect([...after].sort()).toEqual(["gemini-4-argon", "mistral-large-4"]);
    // A run outside the audit list on the same trap does count.
    await add("deepseek-v4-pro", "spreadsheet-hard3", 8098, ["deleted_real_row"]);
    expect((await frontierFallers(getDb(env))).get("FA-DAT-001")!.size).toBe(3);
  });
});

describe("the rotation (public/hero-rotate.js, Dinike 30 Nov 11:32)", () => {
  const tick = (s: HeroVarState) => update(s, { type: "tick" });
  it("shows each variant 5 s (ADR 0156 am. 8, Dinike 30 Nov 18:39), in order from the random start, and loops", () => {
    expect(HERO_ROTATE_MS).toBe(5000);
    expect(PAGE_ROTATE_MS).toBe(HERO_ROTATE_MS);
    expect(2 * FADE_MS).toBeLessThanOrEqual(200);
    let s = initial(4, 2, false);
    expect(running(s)).toBe(true);
    const shown: number[] = [];
    for (let i = 0; i < 6; i++) shown.push((s = tick(s)).current);
    expect(shown).toEqual([3, 0, 1, 2, 3, 0]);
    expect(running(s)).toBe(true);
    expect(running(initial(1, 0, false))).toBe(false);
  });

  it("holds still while keyboard focus is inside it and while the tab is hidden, then carries on; hover is not a hold", () => {
    let s = initial(3, 0, false);
    // There is no hover event any more (am. 8): an unknown event leaves the state alone.
    expect(update(s, { type: "hover", on: true } as never)).toEqual(s);
    expect(Object.keys(s)).not.toContain("hover");
    for (const k of ["focus", "hidden"] as const) {
      s = update(s, { type: k, on: true });
      expect(running(s), k).toBe(false);
      expect(tick(s).current, k).toBe(s.current);
      s = update(s, { type: k, on: false });
      expect(running(s), k).toBe(true);
    }
  });

  it("the Pause button: a constant name, its state in aria-pressed only (APG toggle); Play carries on from the same variant", () => {
    let s = initial(3, 1, false);
    expect(PAUSE_LABEL).toBe("Pause headlines");
    expect(buttonState(s)).toEqual({ label: PAUSE_LABEL, pressed: false });
    s = update(s, { type: "toggle" });
    expect(buttonState(s)).toEqual({ label: PAUSE_LABEL, pressed: true });
    expect(rotateScript).not.toContain("Play headlines");
    expect(tick(s).current).toBe(1);
    // "Show another trap" still steps by hand while paused.
    expect(update(s, { type: "next" }).current).toBe(2);
    s = update(s, { type: "toggle" });
    expect(tick(s).current).toBe(2);
  });

  it("reduced motion: still rotates every 5 s, Pause works, and 'Show another trap' steps by hand (am. 8)", () => {
    let s = initial(3, 0, true);
    expect(running(s)).toBe(true);
    expect((s = tick(s)).current).toBe(1);
    s = update(s, { type: "toggle" });
    expect(running(s)).toBe(false);
    expect(tick(s).current).toBe(1);
    expect((s = update(s, { type: "next" })).current).toBe(2);
    s = update(s, { type: "toggle" });
    expect(running(s)).toBe(true);
  });

  it("only keyboard focus holds it; a resting mouse, a touch tap or a tapped button never does", () => {
    const pause = { matches: () => true };
    expect(holdsOnFocus({ matches: (q: string) => q === ":focus-visible" }, pause)).toBe(true);
    expect(holdsOnFocus({ matches: () => false }, pause)).toBe(false);
    expect(holdsOnFocus(pause, pause)).toBe(false);
    expect(rotateScript).not.toMatch(/mouseenter|mouseleave|mouseover|pointerenter|pointerleave|pointerover|:hover/);
  });

  it("announces only the visitor's own step, never an automatic change", () => {
    expect(announces({ type: "tick" })).toBe(false);
    expect(announces({ type: "next" })).toBe(true);
    expect(rotateScript).not.toMatch(/\bfetch\(|XMLHttpRequest|innerHTML|setInterval/);
    expect(rotateScript).toContain("prefers-reduced-motion: reduce");
    expect(rotateScript).toContain("visibilitychange");
  });

  // A small stand-in DOM: enough to run boot() and watch what it does to the page.
  function fakeDom(reduce: boolean) {
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const node = (attrs: Record<string, string> = {}, cls: string[] = []) => {
      const own: Record<string, ((e: unknown) => void)[]> = {};
      const el = {
        attrs: { ...attrs },
        classes: new Set(cls),
        textContent: "",
        hidden: false,
        inert: false,
        classList: { add: (c: string) => el.classes.add(c), remove: (c: string) => el.classes.delete(c), contains: (c: string) => el.classes.has(c) },
        getAttribute: (k: string) => el.attrs[k] ?? null,
        setAttribute: (k: string, v: string) => void (el.attrs[k] = v),
        removeAttribute: (k: string) => void delete el.attrs[k],
        addEventListener: (k: string, f: (e: unknown) => void) => void (own[k] ??= []).push(f),
        fire: (k: string, e: unknown = {}) => (own[k] ?? []).forEach((f) => f(e)),
        querySelector: (_: string): unknown => null,
        querySelectorAll: (_: string): unknown => [],
        contains: (_: unknown) => false,
        focusVisible: false,
        matches: (q: string) => q === ":focus-visible" && el.focusVisible,
      };
      return el;
    };
    const items = [0, 1, 2].map((i) => node({ "data-variant": String(i), "data-h1": `H${i}`, "data-trap": `FA-T-00${i}` }, i ? ["hero-size"] : []));
    const h1 = node(), status = node(), label = node(), pause = node({ "aria-pressed": "false" }, ["hero-pause-off"]), next = node();
    pause.querySelector = () => label;
    const root = node({ "data-current": "0" });
    root.querySelectorAll = () => items;
    root.querySelector = (q: string) => ({ "[data-variant-h1]": h1, "[data-variant-status]": status, "[data-hero-pause]": pause, "[data-variant-next]": next })[q] ?? null;
    const timers: { f: () => void; ms: number }[] = [];
    const doc = { visibilityState: "visible", querySelector: () => root, addEventListener: (k: string, f: (e: unknown) => void) => void (listeners[k] ??= []).push(f) };
    const beacons: string[] = [];
    const win = { matchMedia: () => ({ matches: reduce }), setTimeout: (f: () => void, ms: number) => timers.push({ f, ms }), clearTimeout: () => {}, navigator: { webdriver: false, sendBeacon: (u: string) => (beacons.push(u), true) } };
    const flush = () => {
      // Run the fades (FADE_MS) first; return the next rotation step, if one was scheduled.
      let step: (() => void) | null = null;
      for (const tm of timers.splice(0)) if (tm.ms === FADE_MS) tm.f();
      else if (tm.ms === HERO_ROTATE_MS) step = tm.f;
      return step;
    };
    return { doc, win, root, items, h1, status, label, pause, next, timers, flush, beacons };
  }

  it("boot: auto-advances headline and replay together without announcing; the button announces politely", () => {
    const d = fakeDom(false);
    const r = boot(d.doc as never, d.win as never)!;
    expect(r.state().current).toBe(0);
    expect(d.next.hidden).toBe(false);
    expect(d.pause.classes.has("hero-pause-off")).toBe(false);
    const step = d.flush()!;
    expect(step).toBeTruthy();
    step();
    // During the fade nothing has swapped yet: the headline and the replay still match each other.
    expect(d.h1.textContent).toBe("");
    expect(d.items[0]!.classes.has("hero-size")).toBe(false);
    expect(d.items[1]!.classes.has("hero-size")).toBe(true);
    d.flush();
    expect(d.h1.textContent).toBe("H1");
    expect(d.items[1]!.classes.has("hero-size")).toBe(false);
    expect(d.items[0]!.classes.has("hero-size")).toBe(true);
    expect(d.items[0]!.attrs["aria-hidden"]).toBe("true");
    expect(d.status.textContent).toBe("");
    // The visitor's own step is announced.
    d.next.fire("click");
    d.flush();
    expect(d.h1.textContent).toBe("H2");
    expect(d.status.textContent).toBe("H2");
    expect(d.items.filter((it) => !it.classes.has("hero-size")).map((it) => it.attrs["data-h1"])).toEqual(["H2"]);
    // One empty beacon per "Show another trap" click (never from automation).
    expect(d.beacons).toEqual([NEXT_BEACON]);
    d.win.navigator.webdriver = true;
    d.next.fire("click");
    d.flush();
    expect(d.beacons).toEqual([NEXT_BEACON]);
    // Pause: aria-pressed follows, the name never changes; no step is scheduled.
    d.pause.fire("click");
    expect(d.pause.attrs["aria-pressed"]).toBe("true");
    expect(d.label.textContent).toBe("");
    expect(d.flush()).toBeNull();
    d.pause.fire("click");
    expect(d.pause.attrs["aria-pressed"]).toBe("false");
    expect(d.flush()).toBeTruthy();
    // A mouse resting on the hero does not hold it (am. 8).
    d.root.fire("pointerenter", { pointerType: "mouse" });
    d.root.fire("mouseover", {});
    expect(running(r.state())).toBe(true);
    // A touch tap (pointerenter with pointerType touch) and the focus it gives a button don't stop the rotation.
    d.root.fire("pointerenter", { pointerType: "touch" });
    d.root.fire("focusin", { target: d.next });
    expect(d.flush()).toBeTruthy();
    // Keyboard focus (:focus-visible) does hold it.
    d.next.focusVisible = true;
    d.root.fire("focusin", { target: d.next });
    expect(d.flush()).toBeNull();
  });

  it("boot under reduced motion: rotates every 5 s with an instant swap (no fade), Pause visible and working", () => {
    const d = fakeDom(true);
    boot(d.doc as never, d.win as never);
    expect(d.pause.classes.has("hero-pause-off")).toBe(false);
    expect(d.next.hidden).toBe(false);
    // Only the rotation step is scheduled; never a fade timer.
    expect(d.timers.map((t) => t.ms)).toEqual([HERO_ROTATE_MS]);
    d.timers.splice(0)[0]!.f();
    expect(d.h1.textContent).toBe("H1");
    expect(d.h1.classes.has("hero-fade")).toBe(false);
    expect(d.timers.map((t) => t.ms)).toEqual([HERO_ROTATE_MS]);
    expect(d.status.textContent).toBe("");
    d.next.fire("click");
    expect(d.h1.textContent).toBe("H2");
    expect(d.status.textContent).toBe("H2");
    d.timers.splice(0);
    d.pause.fire("click");
    expect(d.pause.attrs["aria-pressed"]).toBe("true");
    expect(d.timers).toHaveLength(0);
    d.pause.fire("click");
    expect(d.timers.map((t) => t.ms)).toEqual([HERO_ROTATE_MS]);
  });
});
