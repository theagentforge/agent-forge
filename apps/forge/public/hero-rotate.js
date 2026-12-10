// The home headline's rotation (ADR 0156 am. 6 and 8; Dinike, 30 Nov 11:32 Colombo: "the headline should dynamically
// change every few seconds so in one visit the visitor sees the full spectrum"; 30 Nov 18:39: "it should change every 5
// seconds"). hero-variants.js has already picked a random start (data-current) before the first paint. This shows the
// next variant, headline and replay together, every HERO_ROTATE_MS, in order, and loops. WCAG 2.2.2: a visible Pause
// button (aria-pressed, next to the headline); it also holds still while keyboard focus (:focus-visible) is inside the
// hero and while the tab is hidden. A resting mouse never holds it (am. 8: the hero fills the first screen, so a hover
// hold froze it for anyone whose pointer sat there). Reduced motion still rotates, but swaps instantly (no fade or
// transition: WCAG 2.3.3 is about motion animation, and the Pause button stays visible and works). "Show another trap"
// steps by hand in every case. Automatic changes are never announced (the h1 is aria-live="off"); only the visitor's own
// "Show another trap" speaks, politely. No network, no HTML strings.

export const HERO_ROTATE_MS = 5000;
/** The headline's fade out, then in (≤ 200 ms in all); the replays cross-fade in CSS. None under reduced motion. */
export const FADE_MS = 100;

/** The rotation's state. Reduced motion changes only how a step looks (an instant swap), never whether it plays. */
export function initial(n, current, reduce) {
  const c = Math.min(Math.max(0, current | 0), Math.max(0, n - 1));
  return { n, current: c, reduce: !!reduce, playing: n > 1, focus: false, hidden: false };
}

/** Whether the next variant is due by itself (the timer runs only then). */
export const running = (s) => s.n > 1 && s.playing && !s.focus && !s.hidden;

/** The one state machine: tick (a step is due), next (the visitor's button), toggle (Pause/Play), focus / hidden. Pure. */
export function update(s, ev) {
  switch (ev.type) {
    case "tick":
      return running(s) ? { ...s, current: (s.current + 1) % s.n } : s;
    case "next":
      return s.n > 1 ? { ...s, current: (s.current + 1) % s.n } : s;
    case "toggle":
      return s.n < 2 ? s : { ...s, playing: !s.playing };
    case "focus":
      return { ...s, focus: !!ev.on };
    case "hidden":
      return { ...s, hidden: !!ev.on };
    default:
      return s;
  }
}

/** Only the visitor's own step is announced; automatic changes never are. */
export const announces = (ev) => ev.type === "next";

/**
 * The Pause button: a toggle button with a constant name and its state in aria-pressed only (WAI-ARIA APG, button
 * pattern: a toggle's label must not change when its state does). Pressed = paused; the icon follows aria-pressed (CSS).
 */
export const PAUSE_LABEL = "Pause headlines";
export const buttonState = (s) => ({ label: PAUSE_LABEL, pressed: !s.playing });

/** Only keyboard focus holds it (:focus-visible); a tap that focuses a button doesn't, nor does the Pause button itself. */
export const holdsOnFocus = (target, pause) => !!target && target !== pause && typeof target.matches === "function" && target.matches(":focus-visible");

/** "Show another trap" clicks, counted as one empty beacon (internal, no visitor data), never from automation. */
export const NEXT_BEACON = "/hero/next";

export function boot(doc, win) {
  const root = doc.querySelector("[data-hero-auto]");
  if (!root) return null;
  const items = root.querySelectorAll("[data-variant]");
  const h1 = root.querySelector("[data-variant-h1]");
  const status = root.querySelector("[data-variant-status]");
  const pause = root.querySelector("[data-hero-pause]");
  const next = root.querySelector("[data-variant-next]");
  if (items.length < 2 || !h1 || !pause || !next) return null;
  const mq = win.matchMedia ? win.matchMedia("(prefers-reduced-motion: reduce)") : null;
  // Read at every step, so turning the setting on or off mid-visit takes effect at once.
  const reduced = () => !!(mq && mq.matches);
  let s = initial(items.length, Number(root.getAttribute("data-current")) || 0, reduced());
  let timer = 0;
  const label = () => pause.setAttribute("aria-pressed", String(buttonState(s).pressed));
  // The headline and its replay change in the same step (never one without the other, not even during the fade).
  const show = (from, to, say) => {
    const was = items[from];
    const el = items[to];
    const swap = () => {
      for (const it of items) if (it !== el && !it.classList.contains("hero-size")) {
        it.classList.add("hero-size");
        it.setAttribute("aria-hidden", "true");
        it.inert = true;
      }
      was.classList.add("hero-size");
      was.setAttribute("aria-hidden", "true");
      was.inert = true;
      el.classList.remove("hero-size");
      el.removeAttribute("aria-hidden");
      el.inert = false;
      h1.textContent = el.getAttribute("data-h1");
      h1.setAttribute("data-trap", el.getAttribute("data-trap"));
      h1.classList.remove("hero-fade");
      if (say && status) status.textContent = h1.textContent;
    };
    if (reduced()) return swap();
    h1.classList.add("hero-fade");
    win.setTimeout(swap, FADE_MS);
  };
  const go = (ev) => {
    const before = s.current;
    s = update(s, ev);
    if (s.current !== before) show(before, s.current, announces(ev));
    label();
    win.clearTimeout(timer);
    if (running(s)) timer = win.setTimeout(() => go({ type: "tick" }), HERO_ROTATE_MS);
  };
  next.hidden = false;
  next.addEventListener("click", () => {
    go({ type: "next" });
    try {
      if (win.navigator && win.navigator.sendBeacon && !win.navigator.webdriver) win.navigator.sendBeacon(NEXT_BEACON);
    } catch (e) {}
  });
  pause.addEventListener("click", () => go({ type: "toggle" }));
  // Keyboard focus inside the hero (a link, the replay, "Show another trap") holds it still; the Pause button itself
  // doesn't, or it could never start again from the keyboard; nor does a tap that happens to focus a button.
  root.addEventListener("focusin", (e) => go({ type: "focus", on: holdsOnFocus(e.target, pause) }));
  root.addEventListener("focusout", (e) => {
    if (!root.contains(e.relatedTarget)) go({ type: "focus", on: false });
  });
  doc.addEventListener("visibilitychange", () => go({ type: "hidden", on: doc.visibilityState === "hidden" }));
  pause.classList.remove("hero-pause-off");
  go({ type: "hidden", on: doc.visibilityState === "hidden" });
  return { state: () => s };
}

if (typeof document !== "undefined" && typeof window !== "undefined") boot(document, window);
