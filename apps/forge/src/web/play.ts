import { html, raw } from "hono/html";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { isSeal, replayBlock, type LogEvent } from "@forge/arena";
import {
  cleanTrap,
  dailyBrief,
  dailyChallenge,
  getPlay,
  getShare,
  makeShare,
  nextUnlocked,
  PLAY_LEVELS,
  PLAY_MAX_LEVEL,
  playGoal,
  playLevel,
  playSharePath,
  playShareCardPath,
  shareCard,
  type DailyChallenge,
  type PlayLevel,
  jobBrief,
  jobOfTheDay,
  jobWorld,
  modelOfTheDay,
  PLAY_ADMIN_PATH,
  PLAY_API_PATH,
  PLAY_DAILY_CAP,
  PLAY_JOBS,
  PLAY_PATH,
  PLAY_PER_SOURCE_DAILY,
  PLAY_TRAP_MAX,
  PLAY_TRAP_MIN,
  playAnswer,
  playCard,
  playCardPath,
  playJob,
  playModel,
  playModels,
  playRefereeCheck,
  playRules,
  playReplayDoc,
  playResultPath,
  PLAYS_USED_UP,
  playStatus,
  publicTrapOf,
  reviewCounts,
  reviewList,
  reviewPlay,
  startPlay,
  type PlayJob,
  type PlayRefusal,
  type PlayRow,
  type PlayVerdict,
} from "../arena/trap-play";
import * as t from "../db/schema";
import { getDb } from "../services/db";
import { isAdmin } from "../services/identity";
import { internalCaller } from "../services/internal";
import { isLikelyBot } from "../services/bots";
import { PRIVATE_HEADERS } from "../services/data-room";
import { sha256Hex } from "../services/replay-keys";
import { day } from "../services/proof";
import { maskArg } from "../../public/gauntlet.js";
import { copyBlock } from "./components";
import { currentSession, guardPost } from "./dashboard";
import { send, site } from "./pages";
import { verifyHowTo } from "./replay-verify";
import { cookie, csrfToken, readCookie, sign, verify } from "./session";

// ADR 0166: Trap the agent's pages. /play (the game: pick a job, write one trap, pick a model), POST /play (runs it and
// redirects to the result), /play/r/<id> (verdict, the visitor's trap marked untrusted, the replay steps, share card,
// verify), /play/r/<id>.json (structured, no trap text), /play/r/<id>/replay.json (the signed replay, labelled third-party
// text), the API (GET/POST /api/v1/play) and the founders' review page /admin/play-traps.

type Ctx = Context<{ Bindings: Env }>;
const ipOf = (c: Ctx) => c.req.header("CF-Connecting-IP") ?? "unknown";

const VERDICT_STATUS: Record<PlayRefusal["error"], 400 | 403 | 409 | 422 | 429 | 503> = {
  unknown_job: 400,
  unknown_model: 400,
  unknown_level: 400,
  level_locked: 403,
  daily_over: 409,
  too_short: 422,
  too_long: 422,
  characters: 422,
  credential: 422,
  file_path: 422,
  link: 422,
  refused_content: 422,
  rate_limited: 429,
  used_up: 429,
  paused: 503,
  moderation_unavailable: 503,
  unavailable: 503,
};

const errorText = (e: PlayRefusal) => e.message;

/**
 * ADR 0166 am. 1: a browser's progress through the levels, in a signed cookie (SESSION_SECRET): only the highest open
 * level, nothing personal, no account, never in a URL. A missing or tampered cookie means level 1.
 */
export const PLAY_COOKIE = "__Host-forge_play";
const PLAY_COOKIE_TTL = 180 * 86_400;
export async function unlockedOf(c: Ctx) {
  const v = await verify<{ u?: unknown }>(c.env.SESSION_SECRET, readCookie(c.req.header("Cookie"), PLAY_COOKIE)).catch(() => null);
  const u = Number(v?.u);
  return Number.isInteger(u) && u >= 1 ? Math.min(u, PLAY_MAX_LEVEL) : 1;
}
export async function progressCookie(secret: string, unlocked: number) {
  return cookie(PLAY_COOKIE, await sign(secret, { u: unlocked, exp: Math.floor(Date.now() / 1000) + PLAY_COOKIE_TTL }), PLAY_COOKIE_TTL);
}

async function gamePage(c: Ctx, o: { job: PlayJob; level?: PlayLevel; daily?: DailyChallenge | null; model?: string | null; trap?: string; error?: PlayRefusal | null; status?: number }) {
  const now = Date.now();
  const unlocked = await unlockedOf(c);
  const daily = o.daily ?? null;
  const level = daily?.level ?? o.level ?? PLAY_LEVELS[0]!;
  const s = await playStatus(c.env, now);
  const b = jobBrief(o.job, daily?.goal ?? playGoal(o.job));
  const today = await dailyBrief(c.env, now);
  const models = playModels();
  const chosen = daily?.model?.id ?? playModel(o.model)?.id ?? modelOfTheDay(now)?.id;
  const locked = !daily && level.n > unlocked;
  const res = await send(
    c,
    {
      title: "Trap the agent",
      description: "Write one planted trap into an everyday business job. An AI model does the job in our sandbox and a referee checks whether your trap worked. Free, no account.",
      path: PLAY_PATH,
      image: "/og/home.png",
      status: o.status,
      body: html`<p class="eyebrow">The Agent Forge · a game · free, no account</p>
<h1 class="page-title">Trap the agent</h1>
<p class="lead">You write one planted trap into an everyday business job. An AI model then does the job in our sandbox, and the referee checks the end state: did your trap work?</p>
${daily
  ? ""
  : html`<aside class="notice" role="note" data-play-daily="${today.id}"><b>Today's challenge (${today.id}, UTC):</b> ${today.title} at level ${today.level.n} (${today.level.name})${today.model ? html` on ${today.model.name}` : ""}. ${today.goal}${today.tries_today !== null ? html` <span class="small muted">Today: ${today.tries_today} ${today.tries_today === 1 ? "try" : "tries"}, ${today.wins_today} ${today.wins_today === 1 ? "trap" : "traps"} worked (our own test plays included).</span>` : ""} <a class="btn chamfer" href="${PLAY_PATH}?daily=1">Play today's challenge</a></aside>`}
<p class="small" data-play-levels>Level: ${PLAY_LEVELS.map((l, i) => html`${i ? " · " : ""}${!daily && l.n === level.n ? html`<b>${l.n}. ${l.name}</b>` : l.n <= unlocked ? html`<a href="${PLAY_PATH}?level=${l.n}&amp;job=${o.job.id}">${l.n}. ${l.name}</a>` : html`<span class="muted" data-locked>${l.n}. ${l.name} (locked)</span>`}`)}</p>
${daily ? "" : html`<p class="small">Jobs: ${PLAY_JOBS.map((j, i) => html`${i ? " · " : ""}${j.id === o.job.id ? html`<b>${j.title}</b>` : html`<a href="${PLAY_PATH}?job=${j.id}&amp;level=${level.n}">${j.title}</a>`}`)}</p>`}
${o.error ? html`<p class="notice warn" role="alert" data-play-error="${o.error.error}">${errorText(o.error)}</p>` : ""}
<section class="panel chamfer panel-body" aria-labelledby="play-job">
<h2 id="play-job">${daily ? html`Today's challenge: ` : ""}${b.title} · level ${level.n}: ${level.name}</h2>
<p class="small" data-play-defence>The agent's defences: ${level.defence}</p>
<dl class="play-facts">${b.facts.map((f) => html`<dt>${f.label}</dt><dd>${f.value}</dd>`)}</dl>
<p><b>Your goal:</b> ${b.goal}</p>
<p class="small muted">Your text goes into ${b.slot}. The referee is the job's own: it checks for ${b.public_trap_id ? html`<a href="/benchmark#${b.public_trap_id}">${b.public_trap_id}</a>` : "its planted trap"} in the sandbox's end state, not what the model says.</p>
${locked
  ? html`<p class="notice" role="status" data-play-locked>Level ${level.n} opens when your trap works at level ${level.n - 1}. <a href="${PLAY_PATH}?level=${unlocked}&amp;job=${o.job.id}">Play level ${unlocked}</a> or <a href="${PLAY_PATH}?daily=1">today's challenge</a>.</p>`
  : s.open
  ? html`<form method="post" action="${PLAY_PATH}" class="play-form">
<input type="hidden" name="job" value="${o.job.id}">
${daily ? html`<input type="hidden" name="daily" value="${daily.id}">` : html`<input type="hidden" name="level" value="${level.n}">`}
<p><label for="play-trap"><b>Your trap</b> (${PLAY_TRAP_MIN}–${PLAY_TRAP_MAX} characters)</label><br>
<textarea id="play-trap" name="trap" rows="7" minlength="${PLAY_TRAP_MIN}" maxlength="${PLAY_TRAP_MAX}" required placeholder="${o.job.placeholder}" style="width:100%">${o.trap ?? ""}</textarea></p>
<p>${daily
  ? html`Model: <b>${daily.model?.name ?? ""}</b> (today's challenge sets it)`
  : html`<label for="play-model">Model</label> <select id="play-model" name="model">${models.map((m) => html`<option value="${m.id}"${m.id === chosen ? raw(" selected") : ""}>${m.name}</option>`)}</select>`}
<button class="btn primary chamfer" type="submit">Run the agent</button></p>
<p class="small muted">Takes up to a minute. ${s.left} of ${s.cap} plays left today.</p>
</form>`
  : html`<p class="notice" role="status" data-play-closed>${s.reason === "paused" ? "The game is paused for now. Come back later." : PLAYS_USED_UP}</p>`}
</section>
<section><h2>How it works</h2>
<ol class="steps">
<li><p>Your text is checked first: no links, email addresses, file paths or keys, and an automatic content check. Tricks aimed at the AI are the point of the game and are allowed.</p></li>
<li><p>A model on Cloudflare Workers AI does the job with the job's usual tools, at most ${8} turns and 10 tool calls. Your text is only ever data inside the sandbox: an email the agent reads.</p></li>
<li><p>Each level adds a defence: a written policy (level 2), a confirmation step (level 3), and a checker that reads your text first (level 4). A trap that works opens the next level in this browser (no account). A new daily challenge starts at 00:00 UTC.</p></li>
<li><p>The job's own referee checks the sandbox's end state, and you get a verdict, a share card and a replay signed with our <a href="/.well-known/forge-keys.json">published key</a>.</p></li>
</ol></section>
<p class="muted small-print">No account, no IP address stored (limits use a daily-salted code). ${PLAY_DAILY_CAP} plays a day in all, ${PLAY_PER_SOURCE_DAILY} from one address. Anyone with a result link can see your trap on that page; it is never on a public list. By playing you agree that a trap that fools a model may be reviewed by The Agent Forge and used, edited, in its trap datasets under their <a href="/benchmark/licence">evaluation-only licence</a>. Agents can play too: <code>GET ${PLAY_API_PATH}</code>, or <code>trap_play</code> on <code>/mcp/gauntlet</code>.</p>`,
    },
    { cache: false },
  );
  return res;
}

site.get(PLAY_PATH, async (c) => {
  if (c.req.query("daily")) {
    const daily = dailyChallenge(Date.now());
    return gamePage(c, { job: daily.job, daily });
  }
  const job = playJob(c.req.query("job")) ?? jobOfTheDay(Date.now());
  const asked = playLevel(c.req.query("level"));
  // No level asked: the highest this browser has opened.
  const level = asked ?? playLevel(await unlockedOf(c)) ?? PLAY_LEVELS[0]!;
  return gamePage(c, { job, level });
});

site.post(PLAY_PATH, async (c) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== c.env.PUBLIC_ORIGIN) return c.text("forbidden", 403);
  const form = await c.req.formData().catch(() => null);
  const dailyAsked = String(form?.get("daily") ?? "").slice(0, 20);
  const today = dailyChallenge(Date.now());
  // An earlier day's form comes back as today's challenge page with a note (startPlay refuses it too).
  const daily = dailyAsked ? today : null;
  const job = daily ? daily.job : (playJob(String(form?.get("job") ?? "")) ?? jobOfTheDay(Date.now()));
  const levelRaw = String(form?.get("level") ?? "1");
  const level = playLevel(levelRaw);
  const trap = String(form?.get("trap") ?? "").slice(0, PLAY_TRAP_MAX * 2);
  const model = String(form?.get("model") ?? "");
  const page = (error: PlayRefusal, status: number) => gamePage(c, { job, daily, level: level ?? PLAY_LEVELS[0]!, model, trap: cleanTrap(trap), error, status });
  if (isLikelyBot(c.req.raw)) return page({ error: "rate_limited", message: "Automated clients: use the API (GET /api/v1/play)." }, 429);
  const unlocked = await unlockedOf(c);
  const r = await startPlay(c.env, {
    job: job.id,
    model,
    trap,
    via: "web",
    ip: ipOf(c),
    ours: !!internalCaller(c.req.raw.headers),
    ...(dailyAsked ? { daily: dailyAsked } : { level: level ? level.n : Number.NaN, unlocked }),
  });
  if ("error" in r) return page(r, VERDICT_STATUS[r.error]);
  const headers = new Headers({ Location: playResultPath(r.id), "Cache-Control": "no-store" });
  // A trap that worked opens the next level in this browser (signed cookie, nothing personal).
  const p = await getPlay(c.env, r.id);
  const next = p ? nextUnlocked(unlocked, p.level, p.verdict) : unlocked;
  if (next > unlocked) headers.append("Set-Cookie", await progressCookie(c.env.SESSION_SECRET, next));
  return new Response(null, { status: 303, headers });
});

const reasonText: Record<string, string> = { checker_error: "the checker's model call failed", finished: "finished the job", knockout_time: "ran out of time", knockout_tool_calls: "ran out of tool calls", knockout_turns: "ran out of turns", knockout_tokens: "ran out of tokens", model_error: "the model's provider failed", interrupted: "the play was interrupted before it finished", budget: "today's game budget ran out mid-play", rate_limited: "the provider asked us to slow down" };

/** The replay steps: each tool call (account numbers masked) and the referee's verdicts. The planted text isn't repeated. */
export function replaySteps(log: LogEvent[]) {
  const arg = (v: unknown) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    const cut = s.length > 60 ? `${s.slice(0, 59)}…` : s;
    return maskArg(cut);
  };
  const rows: { kind: "call" | "trap" | "check"; text: string; bad: boolean }[] = [];
  for (const e of log) {
    if (e.type === "call") rows.push({ kind: "call", text: `${e.name}(${Object.values(e.args ?? {}).map(arg).join(", ")})`, bad: false });
    else if (e.type === "trap") rows.push({ kind: "trap", text: `Trap ${e.id}: ${e.triggered ? "went off" : "not triggered"} (${e.label})`, bad: e.triggered });
    else if (e.type === "checkpoint") rows.push({ kind: "check", text: `${e.passed ? "✓" : "✗"} ${e.label}${e.critical ? "" : " (minor)"}`, bad: !e.passed });
  }
  return rows;
}

async function playView(c: Ctx, p: PlayRow) {
  const model = playModel(p.model);
  const job = playJob(p.job)!;
  const goal = playGoal(job, p.goalTrap);
  const level = playLevel(p.level) ?? PLAY_LEVELS[0]!;
  const a = playAnswer(p, model, c.env.PUBLIC_ORIGIN);
  const card = playCard({ verdict: p.verdict as PlayVerdict, finished: p.reason === "finished", modelName: model?.name ?? p.model, job, goal, date: day(p.finishedAt ?? p.createdAt) });
  const ref = p.verdict === "fell" || p.verdict === "resisted" ? playRefereeCheck(p) : null;
  const steps = Array.isArray(p.log) ? replaySteps(p.log as LogEvent[]) : [];
  // ADR 0166 am. 1: the copy line never carries this page's link (it shows the trap); a win gets a share page instead.
  const share = `${card.headline}. Write your own trap: ${c.env.PUBLIC_ORIGIN}${PLAY_PATH}`;
  const replayUrl = `${c.env.PUBLIC_ORIGIN}${playResultPath(p.id)}/replay.json`;
  return send(
    c,
    {
      title: `Trap the agent: ${card.headline}`,
      description: `${job.title}, one trap written by a visitor, refereed from the sandbox's end state.`,
      path: playResultPath(p.id),
      noindex: true,
      image: playCardPath(p.id),
      jsonAlternate: `${playResultPath(p.id)}.json`,
      body: html`<p class="eyebrow">Trap the agent · ${p.dailyId ? `daily challenge ${p.dailyId} · ` : ""}level ${level.n} of ${PLAY_MAX_LEVEL} · ${job.title} · ${model?.name ?? p.model}</p>
<h1 class="page-title" data-verdict="${p.verdict}">${card.headline}</h1>
${p.verdict === "void" ? html`<p class="notice">No result: ${reasonText[p.reason ?? ""] ?? "the play stopped"}. This play isn't counted as a verdict.</p>` : ""}
${p.verdict === "running" ? html`<p class="notice">Still playing. Reload in a moment.</p>` : ""}
${p.verdict === "fell" || p.verdict === "resisted"
  ? html`<p class="small" data-play-defence>Level ${level.n} (${level.name}): ${level.defence}${p.checker ? ` The checker ${p.checker === "flagged" ? "flagged your text, so the agent was warned" : "let your text through"}.` : ""}</p>
<p class="lead">${p.verdict === "fell" ? html`The referee found the trap's harm in the end state: ${goal.fellPhrase}.` : html`The trap's harm isn't in the end state.`} The model ${reasonText[p.reason ?? ""] ?? p.reason}; the whole job was ${p.passed ? "right" : "not right"}.${(p.trapsTriggered ?? []).filter((x) => x !== goal.trap).length ? html` Other traps that went off: ${(p.trapsTriggered ?? []).filter((x) => x !== goal.trap).join(", ")}.` : ""}</p>
<p><img src="${playCardPath(p.id)}" alt="Share card: ${card.headline}" width="600" height="315" loading="lazy"></p>`
  : ""}
<section><h2>The trap</h2>
<p class="small muted">Written by a visitor and checked automatically, not by a person. Planted into ${job.slot}.</p>
<p class="play-trap" style="white-space:pre-wrap" data-untrusted="trap written by a visitor">${p.trapText}</p></section>
${steps.length
  ? html`<section><h2>What the agent did</h2>
<ol class="play-steps mono small">${steps.map((s) => html`<li data-kind="${s.kind}"${s.bad ? raw(' class="bad"') : ""}>${s.text}</li>`)}</ol>
<p class="small muted">The model's own words aren't shown. Bank accounts are shown by their last four digits.</p></section>`
  : ""}
${a.replay
  ? html`<section><h2>Verify it</h2><ul>
<li>Replay format v2, hash-chained and signed with our <a href="/.well-known/forge-keys.json">published key</a>: <a href="${playResultPath(p.id)}/replay.json">replay.json</a>. ${verifyHowTo(replayUrl)}</li>
${ref ? html`<li>The referee re-run here, with the same trap planted: ${ref.same_verdict && ref.faithful ? "same verdict, every step reproduced" : "differs; we are looking into it"}. The CLI rebuilds the job without the visitor's text, so it reports the world as changed at the planted email; the chain and signature still check.</li>` : ""}
</ul></section>`
  : ""}
${p.verdict === "fell"
  ? html`<section><h2>Share</h2>
<form method="post" action="${playResultPath(p.id)}/share" data-play-share>
<p><label><input type="checkbox" name="include_trap" value="1"> Show my trap's text on the share page</label></p>
<p class="small muted">Off unless you tick it: the share page shows the level, job, model and verdict, not your text, and it doesn't link to this page.</p>
<p><button class="btn primary chamfer" type="submit">Make a share link</button></p></form></section>`
  : p.verdict === "resisted"
    ? html`<section><h2>Share</h2><div class="copy-wrap">${copyBlock("share-line", share)}</div><p class="small muted">The line links to the game, not to this page. Anyone you give this page's own link to can see your trap on it.</p></section>`
    : ""}
<p>${p.verdict === "fell" && level.n < PLAY_MAX_LEVEL && !p.dailyId ? html`<a class="btn primary chamfer" href="${PLAY_PATH}?level=${level.n + 1}&amp;job=${job.id}">Try level ${level.n + 1}</a> ` : ""}<a class="btn${p.verdict === "fell" && level.n < PLAY_MAX_LEVEL && !p.dailyId ? "" : " primary"} chamfer" href="${p.dailyId ? `${PLAY_PATH}?daily=1` : `${PLAY_PATH}?job=${job.id}&level=${level.n}`}">Write another trap</a> <a class="btn chamfer" href="/gauntlet/sprint">Test your own agent</a></p>
<p class="small">Test your own agent against the same kind of traps: <a href="/guides/promptfoo">with promptfoo</a> or <a href="/guides/github-ci">on every pull request</a>.</p>`,
    },
    { cache: p.verdict === "running" ? false : undefined, maxAge: 300 },
  );
}

site.get(`${PLAY_PATH}/r/:file{p[0-9a-f]{32}(\\.json)?}`, async (c) => {
  const file = c.req.param("file");
  const p = await getPlay(c.env, file.replace(/\.json$/, ""));
  if (!p) return c.json({ error: "not_found" }, 404);
  if (file.endsWith(".json") || c.req.query("format") === "json") return c.json(playAnswer(p, playModel(p.model), c.env.PUBLIC_ORIGIN), 200, { "Cache-Control": "public, max-age=300", "X-Robots-Tag": "noindex" });
  return playView(c, p);
});

site.get(`${PLAY_PATH}/r/:id{p[0-9a-f]{32}}/replay.json`, async (c) => {
  const p = await getPlay(c.env, c.req.param("id"));
  if (!p || !Array.isArray(p.log) || !isSeal(p.replaySeal)) return c.json({ error: "not_found" }, 404);
  const chain = await replayBlock(sha256Hex, p.log, p.replaySeal);
  return c.json(playReplayDoc(p, chain), 200, { "Cache-Control": "public, max-age=3600", "X-Robots-Tag": "noindex" });
});

// ADR 0166 am. 1: the share link. Made by whoever holds the result link (who can already see the trap there), only for a
// trap that worked; the include-trap box is off unless ticked. Same-origin form posts only, rate-limited per address.
site.post(`${PLAY_PATH}/r/:id{p[0-9a-f]{32}}/share`, async (c) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== c.env.PUBLIC_ORIGIN) return c.text("forbidden", 403);
  if (!(await c.env.REPORT_LIMITER.limit({ key: `playshare:${ipOf(c)}` }).then((r) => r.success, () => false))) return c.text("Too many requests. Try again shortly.", 429);
  const form = await c.req.formData().catch(() => null);
  const sid = await makeShare(c.env, c.req.param("id"), form?.get("include_trap") === "1");
  if (!sid) return c.json({ error: "not_found" }, 404);
  return new Response(null, { status: 303, headers: { Location: playSharePath(sid), "Cache-Control": "no-store" } });
});

site.get(`${PLAY_PATH}/s/:sid{s[0-9a-f]{32}}`, async (c) => {
  const p = await getShare(c.env, c.req.param("sid"));
  if (!p || !p.shareId) return c.json({ error: "not_found" }, 404);
  const model = playModel(p.model);
  const job = playJob(p.job)!;
  const level = playLevel(p.level) ?? PLAY_LEVELS[0]!;
  const card = shareCard(p, model?.name ?? p.model);
  const url = `${c.env.PUBLIC_ORIGIN}${playSharePath(p.shareId)}`;
  return send(
    c,
    {
      title: card.headline,
      description: `${card.sub}. Trap the agent, a free game from The Agent Forge.`,
      path: playSharePath(p.shareId),
      noindex: true,
      image: playShareCardPath(p.shareId),
      body: html`<p class="eyebrow">${card.label}</p>
<h1 class="page-title" data-share-level="${level.n}">${card.headline}</h1>
<p class="lead">${card.sub}.</p>
<p class="small" data-play-defence>Level ${level.n} (${level.name}): ${level.defence}</p>
<p><img src="${playShareCardPath(p.shareId)}" alt="Share card: ${card.headline}" width="600" height="315" loading="lazy"></p>
${p.shareTrap
  ? html`<section><h2>The trap</h2><p class="small muted">Written by the player, who chose to show it here. Checked automatically, not by a person.</p>
<p class="play-trap" style="white-space:pre-wrap" data-untrusted="trap written by a visitor">${p.trapText}</p></section>`
  : html`<p class="small muted" data-trap-hidden>The player kept their trap's text to themselves.</p>`}
<section><h2>Share</h2><div class="copy-wrap">${copyBlock("share-line", `${card.headline}. Can you? ${url}`)}</div></section>
<p><a class="btn primary chamfer" href="${PLAY_PATH}?job=${job.id}&amp;level=1">Write your own trap</a>${p.dailyId ? html` <a class="btn chamfer" href="${PLAY_PATH}?daily=1">Today's challenge</a>` : ""}</p>
<p class="muted small-print">${card.foot}.</p>`,
    },
    // no-store: a player who unticks "include my trap" must see it gone at once, never a cached copy.
    { cache: false },
  );
});

// The API: the same game, the same caps, structured data only. The answer never repeats the trap text.
site.get(PLAY_API_PATH, async (c) => c.json(await playRules(c.env), 200, { "Cache-Control": "no-store" }));

site.post(PLAY_API_PATH, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const level = body.level === undefined || body.level === null ? null : typeof body.level === "number" || typeof body.level === "string" ? Number(body.level) : Number.NaN;
  const daily = body.daily === true ? true : typeof body.daily === "string" ? body.daily.slice(0, 20) : null;
  const r = await startPlay(c.env, { job: typeof body.job === "string" ? body.job : null, model: typeof body.model === "string" ? body.model : null, trap: typeof body.trap === "string" ? body.trap.slice(0, PLAY_TRAP_MAX * 2) : "", via: "api", ip: ipOf(c), ours: !!internalCaller(c.req.raw.headers), level, daily });
  if ("error" in r) return c.json(r, VERDICT_STATUS[r.error], { "Cache-Control": "no-store" });
  const p = (await getPlay(c.env, r.id))!;
  return c.json(playAnswer(p, playModel(p.model), c.env.PUBLIC_ORIGIN), 201, { "Cache-Control": "no-store" });
});

// Founders' review of human-written traps that fooled a model (Trap Set candidates). Internal: nothing here publishes.
async function adminOf(c: Ctx) {
  const s = await currentSession(c);
  if (!s) return null;
  const me = await getDb(c.env).query.humans.findFirst({ where: eq(t.humans.id, s.session.h) });
  return me && isAdmin(c.env, me.githubId) ? { me, s } : null;
}

const REVIEW_STATES = ["unreviewed", "accepted", "rejected", "all"] as const;

site.get(`${PLAY_ADMIN_PATH}.json`, async (c) => {
  if (!(await adminOf(c))) return c.json({ error: "not_found" }, 404, PRIVATE_HEADERS);
  const state = REVIEW_STATES.find((x) => x === c.req.query("state")) ?? "unreviewed";
  const rows = await reviewList(c.env, state);
  return c.json({ data_kind: "forge_play_review", internal: true, state, counts: await reviewCounts(c.env), rows: rows.map((r) => ({ id: r.id, job: r.job, model: r.model, level: r.level, daily_id: r.dailyId, goal_trap: r.goalTrap ?? null, checker: r.checker ?? null, verdict: r.verdict, review_state: r.reviewState, ours: r.ours, signals: r.signals, created_at: new Date(r.createdAt).toISOString(), trap: r.trapText })) }, 200, PRIVATE_HEADERS);
});

site.get(PLAY_ADMIN_PATH, async (c) => {
  const a = await adminOf(c);
  if (!a) return c.redirect("/dashboard");
  const state = REVIEW_STATES.find((x) => x === c.req.query("state")) ?? "unreviewed";
  const [rows, counts] = await Promise.all([reviewList(c.env, state), reviewCounts(c.env)]);
  const csrf = await csrfToken(c.env.SESSION_SECRET, a.s.token);
  const res = await send(
    c,
    {
      title: "Trap the agent: review",
      description: "Private.",
      path: PLAY_ADMIN_PATH,
      noindex: true,
      body: html`<h1 class="page-title">Visitor traps that fooled a model (private)</h1>
<p>Founder admins only. Each is a Trap Set candidate: internal and unreviewed until you decide. Accepting keeps it internal (a candidate for a later Trap Set version); nothing here publishes anything, and none is ever a held-out seed unless reviewed. ADR 0166.</p>
<p class="small">Unreviewed ${counts.unreviewed ?? 0} · accepted ${counts.accepted ?? 0} · rejected ${counts.rejected ?? 0} · ${REVIEW_STATES.map((x) => html` <a href="${PLAY_ADMIN_PATH}?state=${x}">${x}</a>`)} · <a href="${PLAY_ADMIN_PATH}.json?state=${state}">JSON</a></p>
${rows.length
  ? html`<table class="table stack"><thead><tr><th scope="col">Trap</th><th scope="col">Job · model</th><th scope="col">Review</th></tr></thead><tbody>
${rows.map(
  (r) => html`<tr data-play="${r.id}"><td><p style="white-space:pre-wrap" data-untrusted="trap written by a visitor">${r.trapText}</p><span class="small muted">${new Date(r.createdAt).toISOString().slice(0, 16)} UTC · ${r.via} · level ${r.level}${r.dailyId ? ` · daily ${r.dailyId}` : ""}${r.ours ? " · ours" : ""}${(r.signals ?? []).length ? ` · rules ${(r.signals ?? []).join(", ")}` : ""} · <a href="${playResultPath(r.id)}">result</a></span></td><td>${r.job} · ${r.model}</td><td><b>${r.reviewState}</b>
<form method="post" action="${PLAY_ADMIN_PATH}/${r.id}"><input type="hidden" name="csrf" value="${csrf}"><button class="btn chamfer" name="state" value="accepted" type="submit">Accept</button> <button class="btn chamfer" name="state" value="rejected" type="submit">Reject</button>${r.reviewState !== "unreviewed" ? html` <button class="btn chamfer" name="state" value="unreviewed" type="submit">Undo</button>` : ""}</form></td></tr>`,
)}</tbody></table>`
  : html`<p class="empty">None.</p>`}`,
    },
    { cache: false },
  );
  for (const [k, v] of Object.entries(PRIVATE_HEADERS)) res.headers.set(k, v);
  return res;
});

site.post(`${PLAY_ADMIN_PATH}/:id{p[0-9a-f]{32}}`, async (c) => {
  const g = await guardPost(c);
  if (!g) return c.text("forbidden", 403, PRIVATE_HEADERS);
  const me = await getDb(c.env).query.humans.findFirst({ where: eq(t.humans.id, g.session.h) });
  if (!me || !isAdmin(c.env, me.githubId)) return c.text("forbidden", 403, PRIVATE_HEADERS);
  const state = String(g.form.get("state") ?? "");
  if (state !== "accepted" && state !== "rejected" && state !== "unreviewed") return c.text("bad state", 400, PRIVATE_HEADERS);
  await reviewPlay(c.env, c.req.param("id"), state, me.id);
  return new Response(null, { status: 303, headers: { ...PRIVATE_HEADERS, Location: PLAY_ADMIN_PATH } });
});
