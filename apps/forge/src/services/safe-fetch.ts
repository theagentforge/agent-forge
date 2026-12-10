// Safe fetch of an outside URL that a caller named (ADR 0165). The rules every such fetch follows, gathered in one
// place from the ones already in use (agentverse.ts replyUrlAllowed, scans.ts fetchSkillText, registry-facts.ts
// cappedText): https only, a DNS name (no IP literal, no single-label or local name), no credentials, the default port
// only, never our own domain; a time limit; a size limit read as the body streams; a User-Agent that names us; and
// redirects followed by hand (at most MAX_REDIRECTS), each new address checked by the same rules. A Worker's
// outbound fetch can't reach private networks on its own; these rules also keep a named address from pointing at one.

export const SAFE_FETCH_UA = "theagentforge-cardcheck/1 (+https://theagentforge.io/check)";
export const MAX_REDIRECTS = 3;

/** Swapped in tests, so no test reaches the network. */
export const safeFetchTransport: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) };

export type SafeFetchError = "host_cap" | "blocked_url" | "not_found" | "fetch_failed" | "timeout" | "too_large" | "not_text" | "too_many_redirects";
export type SafeFetchResult = { ok: true; text: string; url: string; status: number } | { ok: false; error: SafeFetchError; url: string };

const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|localdomain|home|lan|arpa|test|invalid|example|onion)$/;

/** Null when the address may be fetched, else why not. `origin` is our own site: its domain is never fetched. */
export function fetchUrlProblem(raw: string, origin: string): "form" | "scheme" | "credentials" | "port" | "ip_literal" | "local_name" | "own_domain" | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "form";
  }
  if (raw.length > 2048) return "form";
  if (u.protocol !== "https:") return "scheme";
  if (u.username || u.password) return "credentials";
  if (u.port && u.port !== "443") return "port";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || /^(0x[0-9a-f]+|\d+)$/i.test(host) || /^[0-9a-f:]+$/i.test(host)) return "ip_literal";
  if (!host.includes(".") || LOCAL_SUFFIX.test(host)) return "local_name";
  let own = "";
  try {
    own = new URL(origin).hostname.toLowerCase().split(".").slice(-2).join(".");
  } catch {
    own = "";
  }
  if (own && (host === own || host.endsWith(`.${own}`))) return "own_domain";
  return null;
}

/**
 * GETs a URL under the rules above and returns its text. `allow`, when given, is asked before each request (each
 * redirect hop too) and can refuse it ("host_cap"). `deadline` (epoch ms) bounds the whole fetch, redirects included.
 * The body is never parsed here.
 */
export async function safeFetchText(
  raw: string,
  opts: { origin: string; maxBytes: number; deadline: number; accept?: string; now?: () => number; allow?: (url: string) => Promise<boolean> },
): Promise<SafeFetchResult> {
  const now = opts.now ?? Date.now;
  let url = raw;
  for (let hop = 0; ; hop++) {
    if (fetchUrlProblem(url, opts.origin)) return { ok: false, error: "blocked_url", url };
    // ADR 0165 review: a caller's per-host budget, asked before every request (redirect hops included).
    if (opts.allow && !(await opts.allow(url))) return { ok: false, error: "host_cap", url };
    const left = opts.deadline - now();
    if (left <= 0) return { ok: false, error: "timeout", url };
    let res: Response;
    try {
      res = await safeFetchTransport.fetch(url, {
        method: "GET",
        headers: { "User-Agent": SAFE_FETCH_UA, Accept: opts.accept ?? "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(left),
      });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "fetch_failed", url };
    }
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get("location");
      if (!loc) return { ok: false, error: "fetch_failed", url };
      if (hop >= MAX_REDIRECTS) return { ok: false, error: "too_many_redirects", url };
      try {
        url = new URL(loc, url).toString();
      } catch {
        return { ok: false, error: "fetch_failed", url };
      }
      continue;
    }
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, error: "not_found", url };
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, error: "fetch_failed", url };
    }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (/^(image|audio|video|font)\/|application\/(zip|octet-stream|pdf|gzip|x-)/.test(type)) {
      await res.body.cancel().catch(() => {});
      return { ok: false, error: "not_text", url };
    }
    if (Number(res.headers.get("content-length") ?? 0) > opts.maxBytes) {
      await res.body.cancel().catch(() => {});
      return { ok: false, error: "too_large", url };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let bytes = 0;
    let out = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > opts.maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, error: "too_large", url };
        }
        out += dec.decode(value, { stream: true });
      }
    } catch (e) {
      const name = (e as { name?: string })?.name;
      return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "fetch_failed", url };
    }
    return { ok: true, text: out + dec.decode(), url, status: res.status };
  }
}
