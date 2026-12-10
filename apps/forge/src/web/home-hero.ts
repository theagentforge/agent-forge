import { html } from "hono/html";
import type { HeroVariant } from "../arena/hero-variants";
import { HERO_VARIANTS_SCRIPT, heroReplay } from "./home-landing";

// The 12 Nov home page's headline, Set B (ADR 0156 amendment 6; Dinike, 30 Nov 11:31 and 11:32 Colombo: "the headline
// should dynamically change every few seconds so in one visit the visitor sees the full spectrum"). The day's variants
// (arena/hero-variants.ts: one per public trap a frontier model fell for in a ranked bout, each with the replay of
// exactly that fall) are all in the cached HTML. public/hero-variants.js (classic, right after this block, so before the
// first paint) picks a random start; public/hero-rotate.js then shows the next one about every HERO_ROTATE_MS, with a
// Pause button, pausing while keyboard focus is inside it and while the tab is hidden (never on hover), and under reduced
// motion still rotating but with an instant swap (ADR 0156 am. 8).

/** The rotation script (an ES module: it runs after the picker, and the tests import its pure functions). */
export const HERO_ROTATE_SCRIPT = "/hero-rotate.js";
/**
 * The home hero's terminal rows (site.css .hero-vars .lp-term): fewer than the landing's TERM_ROWS, so the replay sits
 * lower without pushing the page down; the highlighted trap call is always kept (heroTermLines).
 */
export const HOME_TERM_ROWS = 6;
/** The `?from=` tag on a variant's replay links: counted per trap (arena/hero-proof.ts heroClickCounters, `hero:var:<id>`). */
export const variantFrom = (trapId: string) => `home-var-${trapId}`;
/** How long each variant shows (public/hero-rotate.js HERO_ROTATE_MS; a test pins the two together). 5 s since ADR 0156 am. 8 (Dinike, 30 Nov 18:39). */
export const HERO_ROTATE_MS = 5000;

/**
 * The headline and its replay (ADR 0156 am. 7, Dinike 30 Nov 16:17: the replay beside the headline, Pause next to it).
 * DOM order, which is the phone order: `before` (the claim and proof links), the h1, the controls (Pause and "Show
 * another trap"), `between` (the sub-line, the buttons and the Sprint line), the replay, then `after`. From 960 px the
 * block is two columns (site.css .hv-split): everything but the replay on the left, the replay in the right column
 * beside the headline, so the h1, its replay, Pause and Run the Gauntlet are all in the first screen.
 * The h1 holds the first variant (the no-JS view); hidden copies of every h1 sit in its grid cell and every replay sits
 * in one grid cell, the others hidden and inert, so the block is as tall as its tallest variant whichever shows (no
 * layout shift). The h1 is never announced (aria-live off); the status line speaks only after the visitor presses
 * "Show another trap". The whole block is the rotation's root: keyboard focus anywhere in it holds it still (a resting mouse doesn't).
 */
export function variantHero(variants: HeroVariant[], between: unknown = "", parts: { before?: unknown; after?: unknown } = {}) {
  const first = variants[0]!;
  const many = variants.length > 1;
  return html`<div class="hero-vars hv-split" data-hero-variants="${variants.length}"${many ? html` data-hero-auto` : ""}>
${parts.before ? html`<div class="hv-before">${parts.before}</div>` : ""}
<div class="hero-cell hv-h1-cell"><h1 id="home-h1" aria-live="off" data-variant-h1 data-trap="${first.trap_id}">${first.h1}</h1>${many ? variants.map((v) => html`<p class="hero-size hv-h1-size" aria-hidden="true" data-nosnippet>${v.h1}</p>`) : ""}</div>
${many ? html`<p class="hv-controls"><button type="button" class="hero-pause hero-pause-off" data-hero-pause aria-pressed="false"><span class="hero-ico" aria-hidden="true"></span><span class="hero-lbl" data-hero-pause-label>Pause headlines</span></button><button type="button" class="btn chamfer lp-another" data-variant-next hidden>Show another trap →</button></p>` : ""}
<div class="hv-actions">${between}</div>
<div class="hero-cell hv-slot" data-variant-slot>${variants.map((v, i) =>
    i
      ? html`<div class="lp-variant hero-size" data-variant="${i}" data-trap="${v.trap_id}" data-h1="${v.h1}" aria-hidden="true" inert data-nosnippet>${heroReplay(v.fall.duel, v.fall.format, `-${i}`, HOME_TERM_ROWS, variantFrom(v.trap_id))}</div>`
      : html`<div class="lp-variant" data-variant="0" data-trap="${v.trap_id}" data-h1="${v.h1}">${heroReplay(v.fall.duel, v.fall.format, "", HOME_TERM_ROWS, variantFrom(v.trap_id))}</div>`,
  )}</div>
${parts.after ? html`<div class="hv-after">${parts.after}</div>` : ""}
<p class="sr-only" aria-live="polite" data-variant-status></p>
</div>
${many ? html`<script src="${HERO_VARIANTS_SCRIPT}"></script>` : ""}`;
}

/** The JSON twin's view of the variants: catalogue words, ids and links only, never anything a model wrote. */
export function variantsJson(variants: HeroVariant[], origin: string) {
  return {
    selection: "every_variant_in_turn_from_a_random_start",
    interval_ms: HERO_ROTATE_MS,
    variants: variants.map((v) => {
      const fell = v.fall.duel.gauntlet!.lanes.find((l) => l.fell)!;
      return { trap_id: v.trap_id, headline: v.h1, models_fell: v.models_fell, model: fell.model, model_name: fell.name, replay_format: v.fall.format, replay_url: `${origin}/arena/run/${fell.id}` };
    }),
  };
}
