// The home hero's variants (ADR 0156 am. 3, am. 6): a classic script right after the hero, so one variant is picked at
// random before the first paint; the hero reserves the tallest variant's space. On the home page (data-hero-auto) the
// rotation module (hero-rotate.js) starts from that pick and owns the controls; elsewhere a button steps to the next.
(function () {
  var root = document.querySelector("[data-hero-variants]");
  if (!root) return;
  var items = root.querySelectorAll("[data-variant]");
  var n = items.length;
  if (n < 2) return;
  var h1 = root.querySelector("[data-variant-h1]");
  var status = root.querySelector("[data-variant-status]");
  var btn = root.querySelector("[data-variant-next]");
  var cur = 0;
  function show(i, say) {
    var was = items[cur], el = items[i];
    was.classList.add("hero-size");
    was.setAttribute("aria-hidden", "true");
    was.inert = true;
    el.classList.remove("hero-size");
    el.removeAttribute("aria-hidden");
    el.inert = false;
    h1.textContent = el.getAttribute("data-h1");
    h1.setAttribute("data-trap", el.getAttribute("data-trap"));
    cur = i;
    if (say && status) status.textContent = h1.textContent;
  }
  var pick = crypto.getRandomValues(new Uint32Array(1))[0] % n;
  if (pick) show(pick, false);
  root.setAttribute("data-current", String(cur));
  if (root.hasAttribute("data-hero-auto")) return;
  if (btn) {
    btn.hidden = false;
    btn.addEventListener("click", function () { show((cur + 1) % n, true); });
  }
})();
