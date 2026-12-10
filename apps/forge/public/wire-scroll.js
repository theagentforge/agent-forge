// The Wire's scrolling (ADR 0156 am. 8; Dinike, 30 Nov 18:39: scrolling down the home page and stopping over the Wire
// made the box misbehave). The Wire's window is always scrollable (site.css), so a wheel over it would scroll the box
// and stop the page mid-scroll. This hands the wheel to the page while the visitor is scrolling the page through it:
// the box takes the wheel only once the page has been still, with the pointer over the box, for SETTLE_MS. At either
// end of the box the page carries on (overscroll-behavior: auto). No network, no HTML.

/** How long the page must have been still, and the pointer over the box, before a wheel scrolls the box. */
export const SETTLE_MS = 500;

/** Where a wheel step goes: "page" while the page is scrolling or the pointer has only just arrived, else "box". */
export function routeWheel(now, overSince, pageScrolledAt, scrollable) {
  if (!scrollable) return "page";
  return now - pageScrolledAt < SETTLE_MS || now - overSince < SETTLE_MS ? "page" : "box";
}

/** A wheel event's distance in pixels (deltaMode 0 pixels, 1 lines, 2 pages). */
export function wheelPixels(delta, mode, pageHeight) {
  return mode === 1 ? delta * 16 : mode === 2 ? delta * pageHeight : delta;
}

export function boot(doc, win) {
  const box = doc.querySelector(".wire2-window");
  if (!box) return null;
  const now = () => (win.performance ? win.performance.now() : Date.now());
  let overSince = -Infinity;
  let pageScrolledAt = -Infinity;
  win.addEventListener("scroll", () => (pageScrolledAt = now()), { passive: true });
  box.addEventListener("pointerenter", () => (overSince = now()));
  box.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) return; // pinch or browser zoom
      const scrollable = box.scrollHeight - box.clientHeight > 1;
      if (routeWheel(now(), overSince, pageScrolledAt, scrollable) === "box") return;
      // A trackpad gesture that began elsewhere sends non-cancellable events: the browser already scrolls the page
      // for those, so scrolling it again here would double the speed (review 30 Nov).
      if (!e.cancelable) return;
      e.preventDefault();
      const h = win.innerHeight || 800;
      win.scrollBy({ left: wheelPixels(e.deltaX, e.deltaMode, h), top: wheelPixels(e.deltaY, e.deltaMode, h), behavior: "instant" });
      pageScrolledAt = now();
    },
    { passive: false },
  );
  return { route: () => routeWheel(now(), overSince, pageScrolledAt, box.scrollHeight - box.clientHeight > 1) };
}

if (typeof document !== "undefined" && typeof window !== "undefined") boot(document, window);
