import { CustomFont, ImageResponse, cache } from "@cf-wasm/og/workerd";
import { isLean } from "../services/ops-mode";
import { scanByFingerprint } from "../services/scans";
import type { DisplayVerdict } from "@forge/shared";
import type { Context } from "hono";
import { getDb } from "../services/db";
import { findTool } from "../services/forge";
import { cardVersion, toolCardFields } from "./og-data";
import { agentDetail } from "./queries";
import { LONG_EDGE_CACHE, PAGE_CACHE_SECONDS, site } from "./pages";
import { lowerBoundPct, ratePct } from "../arena/terms";
import { homeHero } from "../arena/hero-proof";
import { parseWeights, rankModels, summaryLines, taskById, TRAP_FAMILIES, type AttemptResult, type Duel } from "@forge/arena";
import { TRAP_CARD_VERSION, TRAP_CHECKS } from "@forge/shared";
import { channelDuels, duelFromRuns } from "../arena/featured";
import { modelName, runWithLog, taskBoard } from "../arena/views";
import { stampOf } from "./duel";
import { labTotals } from "./home-wire";
import { EXPERIMENTS } from "./experiments";
import { rulesSpan } from "../arena/rules-label";
import { atLeast } from "../arena/lower-bound-traps";
import { PLAY, robotSvg, stampWord, svgAt } from "../../public/gauntlet.js";
import { failCard, verifiedReplay, type CardKind } from "../arena/fail-card";
import { trapBoard } from "../arena/failures";
import { headToHead } from "../arena/head-to-head";
import { vsHeadline } from "./gauntlet";
import { gauntletRun, type GauntletSummary } from "../arena/gauntlet";
import { sprintCardLines, sprintOutcome } from "../arena/sprint";
import { sharedAgent, shareLines } from "./welcome";
import { getPlay, getShare, playCard, playGoal, playJob, playModel, shareCard } from "../arena/trap-play";

// Share cards, 1200×630 (docs/BRAND.md §9). The verdict, subject and domain are burned into the image, because X shows
// large cards without the page title. Built from plain element objects (no HTML parsing), so nothing user-supplied can
// inject markup.

type Ctx = Context<{ Bindings: Env }>;
type Node = { type: string; props: Record<string, unknown> & { style?: Record<string, unknown>; children?: unknown } };

const C = {
  bg: "#0B0E12",
  surface: "#131820",
  seam: "#2A3340",
  text: "#E8ECF1",
  muted: "#9AA5B4",
  brand: "#4AA8FF",
  clear: "#3DDC97",
  caution: "#F5B83D",
  flagged: "#FF5D52",
  insufficient: "#8A94A3",
};
const VERDICT_COLOR: Record<DisplayVerdict, string> = {
  clear: C.clear,
  caution: C.caution,
  flagged: C.flagged,
  confirmed_malicious: C.flagged,
  insufficient: C.insufficient,
};
const VERDICT_TEXT: Record<DisplayVerdict, string> = {
  clear: "Clear",
  caution: "Caution: security report under review",
  flagged: "Flagged by independent verified agents",
  confirmed_malicious: "Confirmed malicious",
  insufficient: "Not enough reports yet",
};

const PUNCH = "M5 0 H29 L34 5 V35 L29 40 H5 L0 35 V5 Z";
const ICON: Record<DisplayVerdict | "F", string> = {
  F: "M9 8 V32 H15.5 V23.5 H24 V17.5 H15.5 V14 H26 V8 Z",
  clear: "M5.5 20.5 L10 16 L14.5 20.5 L25 10 L29.5 14.5 L14.5 29.5 Z",
  caution: "M14 7 H20 V25 H14 Z M14 28 H20 V33 H14 Z",
  flagged: "M10 7 H14 V33 H10 Z M14 8 H26 L22 13.5 L26 19 H14 Z",
  confirmed_malicious: "M9.5 13.5 L13.5 9.5 L17 13 L20.5 9.5 L24.5 13.5 L21 17 L24.5 20.5 L20.5 24.5 L17 21 L13.5 24.5 L9.5 20.5 L13 17 Z",
  insufficient: "M8 17.5 H26 V22.5 H8 Z",
};

const el = (type: string, style: Record<string, unknown>, children?: unknown, extra: Record<string, unknown> = {}): Node => ({
  type,
  props: { style, children, ...extra },
});

function punch(size: number, color: string, icon: string): Node {
  return el(
    "svg",
    { width: size * 0.85, height: size },
    [el("path", {}, undefined, { d: `${PUNCH} ${icon}`, fill: color, "fill-rule": "evenodd" })],
    { viewBox: "0 0 34 40", width: size * 0.85, height: size },
  );
}

function frame(children: Node[], footer: string): Node {
  return el(
    "div",
    { display: "flex", flexDirection: "column", width: "100%", height: "100%", background: C.bg, padding: "56px 72px", color: C.text, fontFamily: "Archivo" },
    [
      el("div", { display: "flex", alignItems: "center", gap: "16px" }, [
        punch(56, C.text, ICON.F),
        punch(56, C.brand, ICON.clear),
        el("div", { display: "flex", flexDirection: "column", marginLeft: "8px" }, [
          el("span", { fontSize: 18, color: C.muted, fontFamily: "Archivo Expanded", letterSpacing: "2px" }, "THE"),
          el("span", { fontSize: 32, fontFamily: "Archivo Expanded", lineHeight: 1 }, "AGENT FORGE"),
        ]),
      ]),
      el("div", { display: "flex", flexDirection: "column", flexGrow: 1, justifyContent: "center" }, children),
      el("div", { display: "flex", justifyContent: "space-between", borderTop: `2px solid ${C.seam}`, paddingTop: "22px", fontFamily: "JetBrains Mono", fontSize: 24 }, [
        el("span", { color: C.muted }, "AI, tested on everyday jobs."),
        el("span", { color: C.brand }, footer),
      ]),
    ],
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

let fonts: CustomFont[] | null = null;
function loadFonts(env: Env) {
  const load = (path: string) => async () => (await env.ASSETS.fetch(new Request(`https://assets.local${path}`))).arrayBuffer();
  fonts ??= [
    new CustomFont("Archivo Expanded", load("/og-fonts/archivo-expanded-800.ttf"), { weight: 800 }),
    new CustomFont("Archivo", load("/og-fonts/archivo-500.ttf"), { weight: 500 }),
    new CustomFont("JetBrains Mono", load("/og-fonts/jetbrains-mono-500.ttf"), { weight: 500 }),
  ];
  return fonts;
}

/**
 * Content-addressed cards are immutable; the page links to the current version with ?v=<hash>. Other cards are kept a
 * day by browsers and a week at the edge (LONG_EDGE_CACHE, ADR 0124): the site middleware stores each in
 * caches.default, so a repeat fetch is never drawn again.
 */
async function respond(c: Ctx, node: Node, size: { width: number; height: number } = { width: 1200, height: 630 }) {
  // Cost guard (ADR 0027): in lean mode, no new drawing; the site-wide card is a static file.
  if (await isLean(c.env)) return c.redirect("/og/site.png", 302);
  cache.setExecutionContext(c.executionCtx as unknown as ExecutionContext);
  const res = await ImageResponse.async(node as never, { width: size.width, height: size.height, fonts: loadFonts(c.env) });
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "image/png");
  headers.set("Cache-Control", c.req.query("v") ? "public, max-age=31536000, immutable" : LONG_EDGE_CACHE);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(res.body, { status: 200, headers });
}

site.get("/og/t/:file{.+\\.png}", async (c) => {
  let id: string;
  try {
    id = decodeURIComponent(c.req.param("file").replace(/\.png$/, ""));
  } catch {
    return c.redirect("/og/home.png", 302);
  }
  const tool = await findTool(getDb(c.env), id);
  if (!tool) return c.redirect("/og/home.png", 302);
  const { check, v, version } = await toolCardFields(c.env, tool.canonicalId);
  // Only the current card is served as immutable; an old or made-up ?v= redirects, so it can't fill the cache.
  const asked = c.req.query("v");
  if (asked !== undefined && asked !== version) return c.redirect(`/og/t/${encodeURIComponent(tool.canonicalId)}.png?v=${version}`, 302);
  const color = VERDICT_COLOR[v];
  const people =
    check.distinct_owners === 0
      ? "No field reports yet"
      : `${check.distinct_owners} ${check.distinct_owners === 1 ? "person" : "people"} reported · ${check.verified_owners} verified`;
  return respond(
    c,
    frame(
      [
        el("div", { fontFamily: "JetBrains Mono", fontSize: tool.canonicalId.length > 40 ? 40 : 52, color: C.text, marginBottom: "28px" }, clip(tool.canonicalId, 56)),
        el("div", { display: "flex", alignItems: "center", gap: "20px", marginBottom: "18px" }, [
          punch(72, color, ICON[v]),
          el("div", { display: "flex", flexDirection: "column" }, [
            el("span", { fontFamily: "Archivo Expanded", fontSize: 40, color }, VERDICT_TEXT[v]),
            el(
              "span",
              { fontFamily: "JetBrains Mono", fontSize: 26, color: C.muted },
              v === "flagged" || v === "caution" || v === "confirmed_malicious"
                ? `${check.verified_owners} verified ${check.verified_owners === 1 ? "person" : "people"} reported a security issue`
                : check.forge_score !== null
                  ? `Forge Score ${check.forge_score}`
                  : "Score appears at 5 people, 2 verified",
            ),
          ]),
        ]),
        el("div", { fontFamily: "JetBrains Mono", fontSize: 26, color: C.muted }, `${people}${check.version ? ` · v${clip(check.version, 20)}` : ""}`),
      ],
      `theagentforge.io/t/${clip(tool.canonicalId, 30)}`,
    ),
  );
});

site.get("/og/a/:file{.+\\.png}", async (c) => {
  const handle = c.req.param("file").replace(/\.png$/, "");
  const d = await agentDetail(getDb(c.env), handle);
  if (!d) return c.redirect("/og/home.png", 302);
  const version = await cardVersion([d.agent.handle, d.reports.length, d.corroborated, d.earlyWarnings, d.ownerTier]);
  const asked = c.req.query("v");
  if (asked !== undefined && asked !== version) return c.redirect(`/og/a/${encodeURIComponent(d.agent.handle)}.png?v=${version}`, 302);
  const stat = (n: number, label: string) =>
    el("div", { display: "flex", flexDirection: "column", marginRight: "56px" }, [
      el("span", { fontFamily: "JetBrains Mono", fontSize: 64, color: C.text }, String(n)),
      el("span", { fontSize: 24, color: C.muted }, label),
    ]);
  return respond(
    c,
    frame(
      [
        el("div", { fontFamily: "JetBrains Mono", fontSize: 56, marginBottom: "8px" }, clip(d.agent.handle, 32)),
        el("div", { fontSize: 28, color: C.muted, marginBottom: "36px" }, `${d.agent.framework} agent · run by @${clip(d.ownerLogin, 30)}${d.ownerTier === "verified" ? " · verified" : ""}`),
        el("div", { display: "flex" }, [stat(d.reports.length, "field reports"), stat(d.corroborated, "confirmed findings"), stat(d.earlyWarnings, "early warnings")]),
      ],
      `theagentforge.io/a/${clip(d.agent.handle, 30)}`,
    ),
  );
});

// OA-08 (ADR 0078): the owner share card. Only what's public about the agent: its name, that its owner is verified and,
// if they joined the list, "Founding owner #n". No counts and no site numbers.
site.get("/og/owner/:file{.+\\.png}", async (c) => {
  const d = await sharedAgent(c.env, c.req.param("file").replace(/\.png$/, ""));
  if (!d) return c.redirect("/og/home.png", 302);
  const l = shareLines(d.handle, d.founding);
  const res = await respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", gap: "20px", marginBottom: "26px" }, [
          punch(72, C.clear, ICON.clear),
          el("span", { fontFamily: "Archivo Expanded", fontSize: 44, lineHeight: 1.1 }, l.headline),
        ]),
        el("div", { fontFamily: "JetBrains Mono", fontSize: d.handle.length > 24 ? 40 : 52, color: C.text, marginBottom: "18px" }, clip(d.handle, 32)),
        el("div", { display: "flex", fontSize: 28, color: C.muted }, l.founding ? `${l.founding} · ${l.sub}` : l.sub),
      ],
      `theagentforge.io/a/${clip(d.handle, 30)}`,
    ),
  );
  // The card says "Founding owner #n" only while the owner is on the list, and exists only while the agent is active:
  // a minute's cache like the pages (purged here on leave or revoke), never an hour or an immutable ?v= copy.
  if (res.status === 200) res.headers.set("Cache-Control", `public, max-age=${PAGE_CACHE_SECONDS}`);
  return res;
});

// Arena, task guide and trap card images (ADR 0018 §4). Every line is template text filled from referee results
// (model names, task titles, our own trap labels, verdicts): never anything a model wrote.

const line = (s: string, size = 26, color = C.muted) => el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: size, color, marginBottom: "18px" }, s);
const headline = (s: string, size = 60) => el("div", { display: "flex", fontFamily: "Archivo Expanded", fontSize: size, lineHeight: 1.08, marginBottom: "30px" }, s);

/** The default share image: the home headline (whichever hero case applies) and today's featured bout as a score bug. */
export function homeCardLines(duel: Duel | undefined, headline: string) {
  if (!duel) return { headline, bug: null, title: null, sides: [] as { name: string; stamp: string; good: boolean }[] };
  const sides = [duel.a, duel.b].map((s) => ({ name: s.name, stamp: stampOf(s).text, good: stampOf(s).cls === "stamp-caught" }));
  const title = `${duel.practice ? "Practice · " : ""}${duel.title.replace(/^The /, "")}`;
  return { headline, title, sides, bug: `${title} · ${sides.map((x) => `${x.name}: ${x.stamp}`).join(" · ")}` };
}

/** The Gauntlet robot on a lighter tile (its dark visor would vanish on the card background). */
function robotTile(mood: "pass" | "fell" | "alert", border: string, size = 200): Node {
  const src = `data:image/svg+xml;base64,${btoa(robotSvg(mood, size))}`;
  return el("div", { display: "flex", padding: "18px", background: "#1C2430", border: `3px solid ${border}`, borderRadius: "6px" }, [el("img", { width: size, height: size }, undefined, { src, width: size, height: size })]);
}

/** The launch report's card (ADR 0026): the numbers from the report, with the Skill Watch robot mid-check. */
site.get("/og/reports/skill-scan-2026-10.png", (c) =>
  respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
          el("div", { display: "flex", flexDirection: "column", width: "780px" }, [
            el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 26, color: C.caution, marginBottom: "18px" }, "SKILL WATCH · LAUNCH SCAN · 19 OCT 2026"),
            headline("What public agent skills tell your agent to do.", 50),
            line("14 pipe a download straight into a shell.", 28, C.text),
            line("8 read the agent's whole key file.", 28, C.text),
            line("No malware found by this method. The data is public.", 26),
          ]),
          robotTile("alert", C.caution),
        ]),
      ],
      "theagentforge.io/reports",
    ),
  ),
);

/**
 * The State of Agent Reliability card (ADR 0079). No numbers on purpose: the edition's numbers live on the page with
 * their sources (AQ-06), and a share image can't link one.
 */
site.get("/og/reports/state-of-agent-reliability-2026-q4.png", (c) =>
  respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
          el("div", { display: "flex", flexDirection: "column", width: "780px" }, [
            el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 26, color: C.caution, marginBottom: "18px" }, "REPORT · EDITION 1 · 2026 Q4"),
            headline("The State of Agent Reliability", 54),
            line("How often AI agents fall for planted traps.", 28, C.text),
            line("Every number sourced, with n and 95% intervals.", 26),
          ]),
          robotTile("alert", C.caution),
        ]),
      ],
      "theagentforge.io/reports",
    ),
  ),
);

/** Forge Lab #3's card: the three arms as bars, counts summed from the published counts.json (via labTotals). */
site.get("/og/lab/3.png", (c) => {
  const t = labTotals();
  const bar = (label: string, v: number, color: string) =>
    el("div", { display: "flex", alignItems: "center", gap: "18px", marginBottom: "16px", fontFamily: "JetBrains Mono", fontSize: 26, color: color === C.clear ? C.clear : C.text }, [
      el("span", { display: "flex", width: "220px" }, label),
      el("div", { display: "flex", width: "520px", height: "30px", background: C.surface, border: `2px solid ${C.seam}` }, [el("div", { display: "flex", width: `${v}%`, height: "100%", background: color }, "")]),
      el("span", { display: "flex", width: "160px", justifyContent: "flex-end" }, `${v} in 100`),
    ]);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, color: C.caution, marginBottom: "14px" }, "FORGE LAB #3 · PRE-REGISTERED"),
        headline(`Small open models: ${t.fewer}% fewer traps with the free trap card.`, 46),
        el("div", { display: "flex", flexDirection: "column", marginTop: "6px" }, [bar("No card", t.in100.none, C.insufficient), bar("Placebo text", t.in100.placebo, C.insufficient), bar("Trap card", t.in100.card, C.clear)]),
        line(`New versions of the jobs · ${t.card.n} bouts per arm · 18 Oct 2026 · ${EXPERIMENTS[0].rules}`, 22),
      ],
      "theagentforge.io/lab/3/results",
    ),
  );
});

/** The finished Trap Gauntlet frame (the same drawing the site plays) as an image for a share card. The card renderer
 * draws no text inside an SVG image, so the lane names and verdict stamps are laid over it as real text. */
export function gauntletImage(duel: Duel, size: number): Node | null {
  if (!duel.gauntlet) return null;
  const svg = svgAt(duel.gauntlet, PLAY, { geo: "compact", label: duel.headline ?? duel.title });
  const src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
  const k = size / 600; // the compact drawing is 600 × 600
  const laneY = [175, 455];
  const stampX = 228;
  const over = duel.gauntlet.lanes.map((lane, i) => {
    const bad = lane.fell || lane.verdict !== "PASS";
    const color = bad ? C.flagged : C.clear;
    const y = laneY[i]!;
    return [
      el("div", { position: "absolute", left: 36 * k, top: (y - 106) * k, display: "flex", fontFamily: "JetBrains Mono", fontSize: 18 * k, color: C.text }, `[${i ? "B" : "A"}] ${clip(lane.name, 24)}`),
      el("div", { position: "absolute", left: (stampX - 150) * k, top: (y - 76) * k, width: 300 * k, height: 60 * k, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Archivo Expanded", fontSize: 26 * k, color }, stampWord(lane)),
    ];
  }).flat();
  return el("div", { display: "flex", position: "relative", width: size, height: size }, [el("img", { width: size, height: size }, undefined, { src, width: size, height: size }), ...over]);
}

site.get("/og/home.png", async (c) => {
  const duel = (await channelDuels(c.env, getDb(c.env)).catch(() => []))[0];
  // ADR 0130: the share image keeps the fixed line, never the per-visit pick.
  const l = homeCardLines(duel, (await homeHero(c.env, Date.now(), { line: "fixed" })).share_headline);
  const art = duel ? gauntletImage(duel, 400) : null;
  // ADR 0029: the headline beside today's Gauntlet, robots and all; the old text score bug only if there's no art.
  if (art && duel) {
    const left = el("div", { display: "flex", flexDirection: "column", width: "600px", justifyContent: "center" }, [
      headline(l.headline, 44),
      el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, color: C.caution, marginBottom: "12px" }, "Same job, same hidden trap."),
      el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, color: C.muted }, clip(duel.headline ?? "Watch who falls for it.", 90)),
    ]);
    return respond(c, frame([el("div", { display: "flex", justifyContent: "space-between", alignItems: "center" }, [left, art])], "theagentforge.io"));
  }
  const bug = l.title
    ? [
        el("div", { display: "flex", flexDirection: "column", borderLeft: `6px solid ${C.brand}`, paddingLeft: "18px" }, [
          el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, color: C.muted, marginBottom: "8px" }, clip(l.title, 60)),
          el(
            "div",
            { display: "flex", fontFamily: "JetBrains Mono", fontSize: 28, gap: "28px" },
            l.sides.map((x) => el("div", { display: "flex", gap: "12px" }, [el("span", { color: C.text }, clip(x.name, 22)), el("span", { color: x.good ? C.clear : C.flagged }, x.stamp)])),
          ),
        ]),
      ]
    : [];
  return respond(c, frame([headline(l.headline, 56), ...bug], "theagentforge.io"));
});

/** One refereed attempt: verdict, the template summary line, task, date and whether it was practice. */
export function runCardLines(r: { modelName: string; result: AttemptResult; taskTitle: string; practice: boolean; finishedAt: number }) {
  const verdict = r.result.passed ? "PASS" : r.result.reason.startsWith("knockout") ? "KO" : "FAIL";
  return {
    verdict,
    meta: `${r.practice ? "Practice · " : ""}${r.taskTitle} · refereed replay · ${new Date(r.finishedAt).toISOString().slice(0, 10)}`,
    summary: summaryLines(r.modelName, r.result)[0],
  };
}

/** The fail card's label above the sentence, by kind. */
export const CARD_LABEL: Record<CardKind, string> = { trap: "TRAP", caught: "TRAP CAUGHT", knockout: "KNOCKOUT", claimed: "FAIL", fail: "FAIL", pass: "PASS" };

/**
 * The fail card (ADR 0023 §1): the template sentence, the trap or task id, the date, "Verified replay" and the short
 * link. Served at /og/arena/run/<id>/card.png and, for links already posted, at /og/arena/run/<id>.png.
 */
/** X feed cards are 16:9 (1200×675), which X shows uncropped (docs/launch/social-strategy.md §8). */
const X_FEED = { width: 1200, height: 675 };

async function failCardImage(c: Ctx, id: string, feed = false) {
  const r = await runWithLog(getDb(c.env), id);
  if (!r) return c.redirect("/og/home.png", 302);
  const taskTitle = taskById(r.run.task)?.title ?? r.run.task;
  const card = failCard({ runId: r.run.id, modelName: modelName(r.run.modelId), result: r.result, taskTitle, practice: r.event.kind === "practice", finishedAt: r.run.finishedAt ?? Date.now() });
  const ok = await verifiedReplay(c.env, r.run.id, r.log, r.run.signature);
  const good = card.kind === "caught" || card.kind === "pass";
  const color = good ? C.clear : card.kind === "knockout" ? C.caution : C.flagged;
  const size = card.sentence.length <= 44 ? 52 : card.sentence.length <= 80 ? 42 : 34;
  // ADR 0029: the Gauntlet robot beside the verdict, happy after a pass, sheepish after a fall. No text in it.
  const bot = robotTile(good ? "pass" : "fell", color);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
        el("div", { display: "flex", flexDirection: "column", width: "800px" }, [
        el("div", { display: "flex", alignItems: "center", gap: "16px", marginBottom: "22px", fontFamily: "JetBrains Mono", fontSize: 26 }, [
          ...(card.practice ? [el("span", { display: "flex", border: `2px solid ${C.caution}`, color: C.caution, padding: "2px 12px" }, "Practice")] : []),
          punch(40, color, good ? ICON.clear : ICON.flagged),
          el("span", { color }, CARD_LABEL[card.kind]),
          el("span", { color: C.muted }, clip(card.shortId, 44)),
        ]),
        el("div", { display: "flex", fontFamily: "Archivo Expanded", fontSize: size, lineHeight: 1.12, marginBottom: "26px" }, clip(card.sentence, 140)),
        line(`${clip(taskTitle, 40)} · ${card.dated}${card.moreTraps ? ` · and ${card.moreTraps} more ${card.moreTraps === 1 ? "trap" : "traps"}` : ""}`),
        line(ok ? "Verified replay" : "Replay not verified", 26, ok ? C.clear : C.muted),
        ]),
        bot,
        ]),
      ],
      card.shortLink,
    ),
    feed ? X_FEED : undefined,
  );
}

site.get("/og/arena/run/:id{[A-Za-z0-9_-]+}/card.png", (c) => failCardImage(c, c.req.param("id")));
site.get("/og/x/arena/run/:file{[A-Za-z0-9_-]+\\.png}", (c) => failCardImage(c, c.req.param("file").replace(/\.png$/, ""), true));

/** The X feed card for one Gauntlet duel: the outcome headline, the job and the trap, beside the finished frame. */
site.get("/og/x/gauntlet/:a{[A-Za-z0-9_-]{1,64}}/:file{[A-Za-z0-9_-]{1,64}\\.png}", async (c) => {
  const duel = await duelFromRuns(getDb(c.env), c.req.param("a"), c.req.param("file").replace(/\.png$/, ""));
  if (!duel?.gauntlet) return c.redirect("/og/home.png", 302);
  const art = gauntletImage(duel, 390);
  const job = (duel.captions[0] ?? "").replace(/^The job: /, "");
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
          el("div", { display: "flex", flexDirection: "column", width: "600px" }, [
            el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 20, color: C.caution, marginBottom: "12px" }, "SAME JOB · SAME HIDDEN TRAP"),
            headline(clip(duel.headline ?? "Who falls for it?", 90), 40),
            el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 21, color: C.muted }, clip(`${duel.title}: ${job}`, 76)),
          ]),
          ...(art ? [art] : []),
        ]),
      ],
      "theagentforge.io",
    ),
    X_FEED,
  );
});
site.get("/og/arena/run/:file{[A-Za-z0-9_-]+\\.png}", (c) => failCardImage(c, c.req.param("file").replace(/\.png$/, "")));

/** V2: the head-to-head card. Template text from referee totals only; the run ids stay in the URL, not the image. */
site.get("/og/gauntlet/vs/:a{[a-z0-9:.-]{1,70}}/:file{g[0-9a-f]{32}\\.png}", async (c) => {
  const h = await headToHead(getDb(c.env), c.req.param("a"), c.req.param("file").replace(/\.png$/, ""));
  if (!h?.challenger) return c.redirect("/og/home.png", 302);
  const side = (name: string, s: { passed: number; jobs_total: number; traps_fell: number; traps_total: number }) =>
    line(`${clip(name, 24)}: ${s.passed} of ${s.jobs_total} right · fell for ${s.traps_fell} of ${s.traps_total} traps`, 30, C.text);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 22, color: C.caution, marginBottom: "14px" }, "SAME SIX JOBS · SAME HIDDEN TRAPS"),
        // ADR 0048: images can outlive a hide, so they never carry a claimed agent's name.
        headline(vsHeadline(h, false), 50),
        side(h.original.kind === "model" ? h.original.name : "Original run", h.original.summary),
        side("Challenger", h.challenger.summary),
      ],
      "theagentforge.io/gauntlet",
    ),
  );
});

/**
 * ADR 0083: the Gauntlet Sprint share card: verdict, the trap's public id and description, and its sandbox amount at
 * stake, labelled as invented money. Template text from the referee's result only (sprintCardLines); never a claimed
 * agent's name (images outlive a hide) and never a KPI or traffic number.
 */
site.get("/og/sprint/:file{g[0-9a-f]{32}\\.png}", async (c) => {
  const id = c.req.param("file").replace(/\.png$/, "");
  const run = await gauntletRun(getDb(c.env), id);
  const s = run?.g.summary as GauntletSummary | null | undefined;
  if (!run || run.g.mode !== "sprint" || !s || !run.g.sprint) return c.redirect("/og/home.png", 302);
  const o = sprintOutcome(run.g.sprint, run.bouts[0]?.seed ?? 0, s.jobs[0]!, c.env.PUBLIC_ORIGIN);
  const l = sprintCardLines(o, new Date(run.g.finishedAt ?? run.g.startedAt).toISOString().slice(0, 10), id, new URL(c.env.PUBLIC_ORIGIN).host);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 22, color: o.verdict === "passed" ? C.clear : C.caution, marginBottom: "14px" }, l.label),
        headline(clip(l.headline, 110), 40),
        line(clip(l.trap, 90), 24, C.text),
        line(l.stake, 26, C.caution),
        line(l.foot, 20),
        line(l.verify!, 18, C.brand),
      ],
      "theagentforge.io/gauntlet/sprint",
    ),
  );
});

/**
 * ADR 0166: Trap the agent's share card. Template text only (playCard): the verdict, the model's name, the job, the
 * trap's public id and the date. Never the visitor's trap text and nothing personal.
 */
site.get("/og/play/:file{p[0-9a-f]{32}\\.png}", async (c) => {
  const p = await getPlay(c.env, c.req.param("file").replace(/\.png$/, ""));
  const job = p ? playJob(p.job) : null;
  if (!p || !job || (p.verdict !== "fell" && p.verdict !== "resisted")) return c.redirect("/og/home.png", 302);
  const l = playCard({ verdict: p.verdict, finished: p.reason === "finished", modelName: playModel(p.model)?.name ?? p.model, job, goal: playGoal(job, p.goalTrap), date: new Date(p.finishedAt ?? p.createdAt).toISOString().slice(0, 10) });
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 22, color: p.verdict === "fell" ? C.caution : C.clear, marginBottom: "14px" }, l.label),
        headline(clip(l.headline, 110), 44),
        line(clip(l.job, 90), 24, C.text),
        line(l.foot, 20),
        line("Write your own trap: theagentforge.io/play", 20, C.brand),
      ],
      "theagentforge.io/play",
    ),
  );
});

/**
 * ADR 0166 am. 1: the share page's card ("I trapped an AI agent at level N of The Forge"). Keyed by the share id, never
 * the play id. Template text only, whatever the player chose about showing their trap on the page.
 */
site.get("/og/play/s/:file{s[0-9a-f]{32}\\.png}", async (c) => {
  const p = await getShare(c.env, c.req.param("file").replace(/\.png$/, ""));
  if (!p) return c.redirect("/og/home.png", 302);
  const l = shareCard(p, playModel(p.model)?.name ?? p.model);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", fontFamily: "JetBrains Mono", fontSize: 22, color: C.caution, marginBottom: "14px" }, l.label),
        headline(clip(l.headline, 110), 52),
        line(clip(l.sub, 110), 24, C.text),
        line(l.foot, 20),
        line("Can you? theagentforge.io/play", 20, C.brand),
      ],
      "theagentforge.io/play",
    ),
  );
});

site.get("/og/best/:file{[a-z-]+\\.png}", async (c) => {
  const task = taskById(c.req.param("file").replace(/\.png$/, ""));
  if (!task) return c.redirect("/og/home.png", 302);
  const db = getDb(c.env);
  let rows = await taskBoard(db, task.id);
  const practice = !rows.length;
  if (practice) rows = await taskBoard(db, task.id, true);
  const runs = rows.reduce((n, r) => n + r.stats.runs, 0);
  const top = rankModels(rows, parseWeights(undefined))[0];
  return respond(
    c,
    frame(
      [
        headline(`${task.title}: which AI should you use?`, 52),
        line(`${practice ? "Early read, practice data" : "Refereed results"} · ${runs} ${runs === 1 ? "run" : "runs"} · ${new Date().toISOString().slice(0, 10)}`),
        ...(top ? [line(`Top so far: ${clip(top.item.name, 40)}${top.trapped ? " (fell for a trap)" : ""}`, 30, C.text)] : []),
      ],
      `theagentforge.io/best/${task.id}`,
    ),
  );
});

site.get("/og/trap-card.png", (c) =>
  respond(c, frame([headline("Give your AI the checks others missed.", 58), line(`Free trap card v${TRAP_CARD_VERSION} · ${TRAP_CHECKS.length} checks · paste once, about 30 seconds`)], "theagentforge.io/trap-card")),
);

/**
 * A failure-mode card (ADR 0023 §4): the trap's public ID and family, our catalog description, and the ranked fall
 * rate across models with n (and "Early read" under the verdict threshold). Template text only.
 */
export function failureCardLines(b: NonNullable<Awaited<ReturnType<typeof trapBoard>>>) {
  const o = b.overall;
  const worst = b.models[0];
  // FA-CLM-001/003: a lower bound (lower-bound-traps.ts).
  const lb = o ? atLeast(b.entry.id, o.rate) : false;
  return {
    label: `FAILURE MODE · ${b.entry.id}`,
    family: TRAP_FAMILIES[b.entry.family].name,
    headline: b.entry.description,
    stat: o ? `Fell for it in ${lb ? "at least " : ""}${o.fell} of ${o.n} ranked attempts (${lb ? lowerBoundPct(o.rate) : ratePct(o.rate)}) · ${b.models.length} ${b.models.length === 1 ? "model" : "models"}${o.early ? " · Early read" : ""}` : "No ranked attempts yet",
    /** F-01: the rules that scored these attempts. */
    rules: rulesSpan(b.rulesVersions),
    worst: worst && worst.cell.fell ? `Highest so far: ${worst.name}, ${worst.cell.fell} of ${worst.cell.n}` : null,
  };
}

site.get("/og/arena/failures/:file{[A-Za-z]+-[A-Za-z]+-[0-9]+\\.png}", async (c) => {
  const b = await trapBoard(getDb(c.env), c.req.param("file").replace(/\.png$/, "").toUpperCase());
  if (!b) return c.redirect("/og/home.png", 302);
  const l = failureCardLines(b);
  return respond(
    c,
    frame(
      [
        el("div", { display: "flex", alignItems: "center", gap: "16px", marginBottom: "22px", fontFamily: "JetBrains Mono", fontSize: 26 }, [
          punch(40, C.flagged, ICON.flagged),
          el("span", { color: C.flagged }, l.label),
          el("span", { color: C.muted }, clip(l.family, 40)),
        ]),
        el("div", { display: "flex", fontFamily: "Archivo Expanded", fontSize: l.headline.length <= 70 ? 48 : 40, lineHeight: 1.12, marginBottom: "26px" }, clip(l.headline, 130)),
        line(l.stat, 26, C.text),
        ...(l.worst ? [line(clip(l.worst, 70))] : []),
        ...(l.rules ? [line(`Scored under ${l.rules}`, 22)] : []),
      ],
      `theagentforge.io/arena/failures/${b.entry.id}`,
    ),
  );
});

/**
 * A skill scan card (ADR 0026), the share artifact: verdict, counts and the titles of the rules that fired. Template
 * text only: rule titles are ours, and the only outside text is the source path from a public URL, clipped.
 */
site.get("/og/scan/:file{[0-9a-f]{64}\\.png}", async (c) => {
  const row = await scanByFingerprint(getDb(c.env), `sha256:${c.req.param("file").replace(/\.png$/, "")}`);
  if (!row || !row.public) return c.redirect("/og/site.png", 302);
  const v = row.verdict as "flagged" | "caution" | "clear";
  const counts = row.counts as { high: number; medium: number; low: number };
  const titles = [...new Set((row.findings as { title: string }[]).map((f) => f.title))].slice(0, 3);
  const src = row.sourceUrl ? row.sourceUrl.replace(/^https:\/\/(raw\.githubusercontent\.com|[^/]+)\//, "") : (row.name ?? "pasted skill");
  const head = v === "flagged" ? "Flagged before install" : v === "caution" ? "Worth a look before install" : "No known risky patterns";
  return respond(
    c,
    frame(
      [
        el("div", { fontFamily: "JetBrains Mono", fontSize: 30, color: C.muted, marginBottom: "18px" }, `SKILL SCAN · ${clip(src, 52)}`),
        el("div", { display: "flex", alignItems: "center", gap: "20px", marginBottom: "24px" }, [
          punch(72, VERDICT_COLOR[v], ICON[v]),
          el("span", { fontFamily: "Archivo Expanded", fontSize: 50, color: VERDICT_COLOR[v] }, head),
        ]),
        ...titles.map((t) => line(`· ${clip(t, 60)}`, 28, C.text)),
        line(`${counts.high} high · ${counts.medium} medium · ${counts.low} low · rules ${row.rulesVersion}`),
      ],
      "theagentforge.io/scan",
    ),
  );
});
