import { injectionSignals, scanSkill, textLike, urlProblem, SCAN_RULES_VERSION, type ScanFamily, type ScanSeverity } from "@forge/shared";
import { canonicalJson, sha256Hex } from "@forge/shared/drift-monitor";
import { sourceHash } from "./proof";
import { fetchUrlProblem, safeFetchText, type SafeFetchError } from "./safe-fetch";

// A2A agent cards in the check (ADR 0165). Outside agents asked forge_check about other agents' A2A cards
// (duami.ai/bot, azuland.cn, longyiagent.online/.../agent-card.json) and got "unknown". Now a check of a URL that is an
// agent card, or of a site that publishes one at /.well-known/agent-card.json (or the older agent.json), reads the
// published card and answers with structured facts about it: its fingerprint, who it says it is, its skills, the
// auth it declares, where its endpoints point, whether it is signed, our scanner's pattern hits on its text, and when
// we first and last saw it (drift). We read the card; we never use the agent: every answer says so
// (`tested_by_forge: false`, `basis: "published_card_read"`). Nothing here calls a card or agent safe or malicious.
//
// ADR 0157: a card is third-party text. Names, ids and versions come back only when they read as identifiers (not
// sentences, no injection pattern); descriptions and examples never come back, they are only scanned. URLs come back
// only when they pass the URL rule.

export const CARD_MAX_BYTES = 65_536;
/** The whole look-up, every candidate address and redirect included. */
export const CARD_BUDGET_MS = 6_000;
/** Kept answers (per asked address), so a popular card costs one fetch per window. */
const CACHE_FOUND_S = 600;
const CACHE_MISSING_S = 3_600;
const CACHE_ERROR_S = 300;
/** The first/last-seen record is rewritten at most once an hour per card unless its fingerprint changes. */
const SEEN_BUMP_MS = 3_600_000;
const SEEN_TTL_S = 400 * 86_400;
export const CARD_PATHS = ["/.well-known/agent-card.json", "/.well-known/agent.json"] as const;
const MAX_SKILLS = 20;
/**
 * ADR 0165 review: outbound requests per host per UTC day (card candidates, redirect hops and jku key sets), so a
 * check can't be used to send a stream of requests to one site. Counted in KV; a failed read refuses (fails closed).
 */
export const CARD_FETCHES_PER_HOST_PER_DAY = 60;
/** ADR 0165 re-review: no one caller (daily-salted code of its address or agent) may use more than this of a host's budget. */
export const CARD_FETCHES_PER_CALLER_PER_HOST = 10;
/** The last facts read for an address, kept for a capped host's answers (at least 24 h). */
const LAST_FOUND_TTL_S = 7 * 86_400;
/** URLs longer than this are left out of compact answers (ADR 0056 size budget). */
export const COMPACT_URL_MAX = 200;
const MAX_INTERFACES = 5;
const MAX_SCHEMES = 10;

/** Hosts whose URLs are already answered another way (code hosts, package registries). */
const NOT_CARD_HOSTS = /(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|npmjs\.com|npmjs\.org|pypi\.org|pythonhosted\.org|smithery\.ai|modelcontextprotocol\.io)$/;

export type AgentCardStatus = "found" | "not_found" | "not_a_card" | SafeFetchError;
export type AuthType = "apiKey" | "http" | "oauth2" | "openIdConnect" | "mutualTLS" | "other";

export interface AgentCardFacts {
  data_kind: "a2a_agent_card";
  status: AgentCardStatus;
  /** Always false: we read the published card; we didn't use the agent. */
  tested_by_forge: false;
  basis: "published_card_read";
  /** The addresses tried, in order (our own well-known guesses, or the card URL as asked). */
  tried: string[];
  /** Where the card was read from, after redirects (found only). */
  card_url?: string;
  fetched_at?: string;
  /** sha256 of the card's canonical JSON (RFC 8785 style: sorted keys, no spaces). */
  fingerprint?: string;
  bytes?: number;
  name?: string | null;
  provider?: { organization: string | null; url: string | null } | null;
  version?: string | null;
  protocol_version?: string | null;
  url?: string | null;
  interfaces?: { url: string; transport: string | null }[];
  skills?: { id: string | null; name: string | null; tags: string[] }[];
  skills_total?: number;
  /** Text the card holds that isn't shown because it reads as a sentence or an instruction (counted, not shown). */
  withheld_fields?: number;
  auth?: { schemes: { name: string | null; type: AuthType; scheme?: string | null }[]; required: boolean };
  hosts?: { card_host: string; endpoint_hosts: string[]; endpoint_host_mismatch: boolean; mismatched_hosts: string[] };
  signature?: AgentCardSignatureCheck;
  pattern_hits?: { rules_version: string; counts: Record<ScanSeverity, number>; hits: { rule: string; family: ScanFamily; severity: ScanSeverity; field: string }[] };
  /** True when the host's request budget was used up and these are the last facts read (as of `fetched_at`). */
  capped?: true;
  seen?: { first_seen: string; last_seen: string; fingerprint_changed: boolean; previous_fingerprint: string | null; changed_at: string | null; changes: number };
}

export interface AgentCardSignatureCheck {
  signed: boolean;
  count: number;
  alg: string | null;
  /** Where the verifying key came from: a JWKS URL named in the header (jku), a key inside the header (jwk), or none. */
  key_source: "jku" | "jwk" | "none";
  /** "valid" / "invalid": checked with that key; "not_checked": we couldn't (reason given). */
  verified: "valid" | "invalid" | "not_checked";
  not_checked_reason?: "unsigned" | "unsupported_alg" | "no_key" | "key_fetch_failed" | "malformed";
  /** jku only: true when the key set is on the card's own host. It proves the card is intact, not who made it. */
  key_from_card_origin?: boolean;
  /** jwk only: the key came inside the signature's own header, so a valid result proves only that the card is unchanged. */
  self_supplied?: true;
}

/** Swapped in tests: the clock for first/last seen. */
export const agentCardClock = { now: () => Date.now() };

/** The addresses to try for a check, or null when the check isn't one an agent card could answer. */
export function agentCardTarget(q: { id?: string; url?: string; fingerprint?: string }, origin: string): { key: string; candidates: string[] } | null {
  if (q.fingerprint) return null;
  const raw = q.url ?? q.id ?? "";
  if (!/^https?:\/\//i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  u.protocol = "https:";
  u.hash = "";
  const host = u.hostname.toLowerCase();
  if (NOT_CARD_HOSTS.test(host) || fetchUrlProblem(u.toString(), origin)) return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (/\.json$/i.test(path)) {
    const only = `${u.origin}${path}${u.search}`;
    return { key: only, candidates: [only] };
  }
  const candidates = CARD_PATHS.map((p) => `${u.origin}${p}`);
  if (path && path !== "") candidates.push(`${u.origin}${path}/.well-known/agent-card.json`);
  return { key: `${u.origin}${path}`, candidates };
}

/** An identifier-like string from the card, or null (counted as withheld when it held something). */
function ident(v: unknown, max = 80, withheld?: { n: number }): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[^\p{L}\p{N} ._@/:+()-]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);
  if (!s) return null;
  if (injectionSignals(v).length || injectionSignals(s).length || textLike(s)) {
    if (withheld) withheld.n++;
    return null;
  }
  return s;
}
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const version = (v: unknown) => (typeof v === "string" && VERSION.test(v.trim()) ? v.trim() : null);
function plainUrl(v: unknown, withheld?: { n: number }): string | null {
  if (typeof v !== "string" || !v) return null;
  if (/^https?:\/\//i.test(v) && urlProblem(v, 2048) === null) return v;
  if (withheld) withheld.n++;
  return null;
}
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** True when parsed JSON looks like an A2A agent card (a name plus an endpoint, interfaces or skills). */
export function looksLikeCard(c: Record<string, unknown>): boolean {
  return typeof c.name === "string" && (typeof c.url === "string" || Array.isArray(c.supportedInterfaces) || Array.isArray(c.additionalInterfaces) || Array.isArray(c.skills));
}

const AUTH_KEYS: Record<string, AuthType> = {
  apiKeySecurityScheme: "apiKey",
  httpAuthSecurityScheme: "http",
  oauth2SecurityScheme: "oauth2",
  openIdConnectSecurityScheme: "openIdConnect",
  mtlsSecurityScheme: "mutualTLS",
};
const AUTH_TYPES: AuthType[] = ["apiKey", "http", "oauth2", "openIdConnect", "mutualTLS"];

/** The security schemes a card declares: A2A 0.x (`type` field) and 1.0 (one key naming the kind). */
export function authOf(card: Record<string, unknown>, withheld: { n: number }): NonNullable<AgentCardFacts["auth"]> {
  const schemes: NonNullable<AgentCardFacts["auth"]>["schemes"] = [];
  for (const [name, v] of Object.entries(obj(card.securitySchemes) ?? {}).slice(0, MAX_SCHEMES)) {
    const s = obj(v) ?? {};
    let type: AuthType = "other";
    let inner = s;
    if (typeof s.type === "string") type = (AUTH_TYPES as string[]).includes(s.type) ? (s.type as AuthType) : s.type === "mtls" ? "mutualTLS" : "other";
    else {
      const k = Object.keys(s).find((x) => x in AUTH_KEYS);
      if (k) (type = AUTH_KEYS[k]!), (inner = obj(s[k]) ?? {});
    }
    schemes.push({ name: ident(name, 64, withheld), type, ...(type === "http" ? { scheme: ident(inner.scheme, 32, withheld) } : {}) });
  }
  const sec = card.security ?? card.securityRequirements;
  const required = Array.isArray(sec) && sec.some((x) => obj(x) && Object.keys(obj(x)!).length > 0);
  return { schemes, required };
}

/** The card's text fields, one per line, each with its path, for the scanner. */
export function cardTextFields(card: Record<string, unknown>): { field: string; text: string }[] {
  const out: { field: string; text: string }[] = [];
  const add = (field: string, v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push({ field, text: v.replace(/[\r\n]+/g, " ").slice(0, 8_192) });
  };
  add("name", card.name);
  add("description", card.description);
  add("provider.organization", obj(card.provider)?.organization);
  arr(card.skills)
    .slice(0, 100)
    .forEach((sk, i) => {
      const s = obj(sk);
      if (!s) return;
      add(`skills[${i}].id`, s.id);
      add(`skills[${i}].name`, s.name);
      add(`skills[${i}].description`, s.description);
      arr(s.tags).slice(0, 20).forEach((t, j) => add(`skills[${i}].tags[${j}]`, t));
      arr(s.examples).slice(0, 20).forEach((t, j) => add(`skills[${i}].examples[${j}]`, t));
    });
  return out;
}

/** Our scanner's rules over the card's text fields: rule ids and the field each hit is in, never the text. */
export async function cardPatternHits(card: Record<string, unknown>): Promise<NonNullable<AgentCardFacts["pattern_hits"]>> {
  const fields = cardTextFields(card);
  const r = await scanSkill(fields.map((f) => f.text).join("\n"));
  return {
    rules_version: r.rules_version ?? SCAN_RULES_VERSION,
    counts: r.counts,
    hits: r.findings.slice(0, 25).map((f) => ({ rule: f.rule, family: f.family, severity: f.severity, field: fields[f.line - 1]?.field ?? "unknown" })),
  };
}

// --- Signatures (A2A AgentCardSignature: a detached JWS over the canonical card without `signatures`) -------------

const b64urlBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const b64urlOf = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

type Alg = { importAlg: Parameters<typeof crypto.subtle.importKey>[2]; verifyAlg: Parameters<typeof crypto.subtle.verify>[0] };
const ALGS: Record<string, Alg> = {
  RS256: { importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyAlg: { name: "RSASSA-PKCS1-v1_5" } },
  RS384: { importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verifyAlg: { name: "RSASSA-PKCS1-v1_5" } },
  RS512: { importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verifyAlg: { name: "RSASSA-PKCS1-v1_5" } },
  PS256: { importAlg: { name: "RSA-PSS", hash: "SHA-256" }, verifyAlg: { name: "RSA-PSS", saltLength: 32 } },
  ES256: { importAlg: { name: "ECDSA", namedCurve: "P-256" }, verifyAlg: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { importAlg: { name: "ECDSA", namedCurve: "P-384" }, verifyAlg: { name: "ECDSA", hash: "SHA-384" } },
  EdDSA: { importAlg: { name: "Ed25519" }, verifyAlg: { name: "Ed25519" } },
};

/** The card's first signature checked, when we can: the key from the header (jwk) or from a jku on the card's own host. */
export async function checkSignature(card: Record<string, unknown>, cardUrl: string, origin: string, deadline: number, allow?: (url: string) => Promise<boolean>): Promise<AgentCardSignatureCheck> {
  const sigs = arr(card.signatures);
  if (!sigs.length) return { signed: false, count: 0, alg: null, key_source: "none", verified: "not_checked", not_checked_reason: "unsigned" };
  const first = obj(sigs[0]);
  const base = { signed: true, count: sigs.length };
  if (!first || typeof first.protected !== "string" || typeof first.signature !== "string") return { ...base, alg: null, key_source: "none", verified: "not_checked", not_checked_reason: "malformed" };
  let header: Record<string, unknown>;
  try {
    header = { ...(obj(first.header) ?? {}), ...(obj(JSON.parse(new TextDecoder().decode(b64urlBytes(first.protected)))) ?? {}) };
  } catch {
    return { ...base, alg: null, key_source: "none", verified: "not_checked", not_checked_reason: "malformed" };
  }
  const algName = typeof header.alg === "string" && header.alg in ALGS ? header.alg : null;
  const alg = algName ? ALGS[algName]! : null;
  const algOut = typeof header.alg === "string" && VERSION.test(header.alg) ? header.alg : null;
  if (!alg) return { ...base, alg: algOut, key_source: "none", verified: "not_checked", not_checked_reason: "unsupported_alg" };
  let jwk: JsonWebKey | null = null;
  let source: AgentCardSignatureCheck["key_source"] = "none";
  let fromOrigin: { key_from_card_origin?: boolean; self_supplied?: true } = {};
  if (obj(header.jwk)) {
    jwk = header.jwk as JsonWebKey;
    source = "jwk";
    fromOrigin = { self_supplied: true };
  } else if (typeof header.jku === "string") {
    source = "jku";
    const jkuHost = hostOf(header.jku);
    fromOrigin = { key_from_card_origin: jkuHost === hostOf(cardUrl) };
    const got = await safeFetchText(header.jku, { origin, maxBytes: 32_768, deadline, allow });
    if (!got.ok) return { ...base, alg: algOut, key_source: source, verified: "not_checked", not_checked_reason: "key_fetch_failed", ...fromOrigin };
    try {
      const keys = arr(obj(JSON.parse(got.text))?.keys).map(obj).filter(Boolean) as Record<string, unknown>[];
      jwk = (keys.find((k) => typeof header.kid === "string" && k.kid === header.kid) ?? (keys.length === 1 ? keys[0] : null)) as JsonWebKey | null;
    } catch {
      jwk = null;
    }
  }
  if (!jwk) return { ...base, alg: algOut, key_source: source, verified: "not_checked", not_checked_reason: source === "jku" ? "key_fetch_failed" : "no_key" };
  try {
    const { signatures: _drop, ...unsigned } = card;
    const input = new TextEncoder().encode(`${first.protected}.${b64urlOf(canonicalJson(unsigned))}`);
    const { alg: _a, use: _u, key_ops: _k, ext: _e, ...pub } = jwk as JsonWebKey & { use?: string };
    const key = await crypto.subtle.importKey("jwk", pub, alg.importAlg, false, ["verify"]);
    const ok = await crypto.subtle.verify(alg.verifyAlg, key, b64urlBytes(first.signature), input);
    return { ...base, alg: algOut, key_source: source, verified: ok ? "valid" : "invalid", ...fromOrigin };
  } catch {
    return { ...base, alg: algOut, key_source: source, verified: "not_checked", not_checked_reason: "malformed", ...fromOrigin };
  }
}

// --- Reading a card ----------------------------------------------------------------------------------------------

/** The facts we answer with, from a parsed card read at `cardUrl`. */
export async function cardFacts(card: Record<string, unknown>, text: string, cardUrl: string, origin: string, deadline: number, tried: string[], allow?: (url: string) => Promise<boolean>): Promise<AgentCardFacts> {
  const withheld = { n: 0 };
  const interfaces: { url: string; transport: string | null }[] = [];
  for (const raw of [...arr(card.supportedInterfaces), ...arr(card.additionalInterfaces)]) {
    const i = obj(raw);
    const u = plainUrl(i?.url, withheld);
    if (u && interfaces.length < MAX_INTERFACES && !interfaces.some((x) => x.url === u)) interfaces.push({ url: u, transport: ident(i?.protocolBinding ?? i?.transport, 32, withheld) });
  }
  const url = plainUrl(card.url, withheld);
  const skillsRaw = arr(card.skills);
  const skills = skillsRaw.slice(0, MAX_SKILLS).map((sk) => {
    const s = obj(sk) ?? {};
    return { id: ident(s.id, 64, withheld), name: ident(s.name, 80, withheld), tags: arr(s.tags).slice(0, 5).map((t) => ident(t, 32, withheld)).filter((t): t is string => !!t) };
  });
  const provider = obj(card.provider);
  const rawHost = hostOf(cardUrl) ?? "";
  const cardHost = /^[a-z0-9.-]{1,253}$/.test(rawHost) ? rawHost : "";
  // Every endpoint address the card names, parsed from the raw values (a withheld URL still counts for the hosts).
  const endpointRaw = [card.url, ...[...arr(card.supportedInterfaces), ...arr(card.additionalInterfaces)].map((i) => obj(i)?.url)].filter((x): x is string => typeof x === "string");
  const endpointHosts = [...new Set(endpointRaw.map(hostOf).filter((h): h is string => !!h && /^[a-z0-9.-]+$/.test(h)))].slice(0, 10);
  const mismatched = endpointHosts.filter((h) => h !== cardHost);
  const [fp, signature, pattern_hits] = await Promise.all([sha256Hex(canonicalJson(card)), checkSignature(card, cardUrl, origin, deadline, allow), cardPatternHits(card)]);
  return {
    data_kind: "a2a_agent_card",
    status: "found",
    tested_by_forge: false,
    basis: "published_card_read",
    tried,
    // ADR 0165 review (M2): the address after redirects is set by a third party (Location), so it is shown only when it
    // passes the URL rule; else the address we asked, which we built from the checked URL; else nothing.
    card_url: plainUrl(cardUrl) ?? plainUrl(tried[tried.length - 1]) ?? undefined,
    fetched_at: new Date(agentCardClock.now()).toISOString(),
    fingerprint: `sha256:${fp}`,
    bytes: new TextEncoder().encode(text).length,
    name: ident(card.name, 80, withheld),
    provider: provider ? { organization: ident(provider.organization, 80, withheld), url: plainUrl(provider.url, withheld) } : null,
    version: version(card.version),
    protocol_version: version(card.protocolVersion),
    url,
    interfaces,
    skills,
    skills_total: skillsRaw.length,
    auth: authOf(card, withheld),
    hosts: { card_host: cardHost, endpoint_hosts: endpointHosts, endpoint_host_mismatch: mismatched.length > 0, mismatched_hosts: mismatched },
    signature,
    pattern_hits,
    withheld_fields: withheld.n,
  };
}

const cacheKey = async (key: string) => `acard:res:v1:${await sha256Hex(key)}`;
const seenKey = async (cardUrl: string) => `acard:seen:v1:${await sha256Hex(cardUrl)}`;

interface Seen {
  first: number;
  last: number;
  fp: string;
  prev: string | null;
  changedAt: number | null;
  changes: number;
}

/** First/last seen and drift for one card URL, in KV (no migration): written when new, changed, or an hour stale. */
export async function observe(env: Pick<Env, "KV">, cardUrl: string, fingerprint: string, now: number): Promise<NonNullable<AgentCardFacts["seen"]>> {
  const k = await seenKey(cardUrl);
  const old = await env.KV.get<Seen>(k, "json").catch(() => null);
  const changed = !!old && old.fp !== fingerprint;
  const next: Seen = old
    ? changed
      ? { first: old.first, last: now, fp: fingerprint, prev: old.fp, changedAt: now, changes: old.changes + 1 }
      : { ...old, last: now }
    : { first: now, last: now, fp: fingerprint, prev: null, changedAt: null, changes: 0 };
  if (!old || changed || now - old.last > SEEN_BUMP_MS) await env.KV.put(k, JSON.stringify(next), { expirationTtl: SEEN_TTL_S }).catch(() => {});
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    first_seen: iso(next.first),
    last_seen: iso(next.last),
    fingerprint_changed: changed,
    previous_fingerprint: next.prev,
    changed_at: next.changedAt ? iso(next.changedAt) : null,
    changes: next.changes,
  };
}

/**
 * A per-host daily budget for outbound card requests, counted in KV: CARD_FETCHES_PER_HOST_PER_DAY in all, and at most
 * CARD_FETCHES_PER_CALLER_PER_HOST of them per caller (`callerCode`, a daily-salted hash). KV is eventually consistent,
 * so both caps are approximate. A failed read refuses (fails closed).
 */
export function hostBudget(env: Pick<Env, "KV">, callerCode = "unknown", limit = CARD_FETCHES_PER_HOST_PER_DAY, perCaller = CARD_FETCHES_PER_CALLER_PER_HOST) {
  return async (url: string) => {
    const host = hostOf(url);
    if (!host) return false;
    const d = new Date(agentCardClock.now()).toISOString().slice(0, 10);
    const hk = `acard:hostcap:${d}:${host}`;
    const ck = `acard:callercap:${d}:${host}:${callerCode}`;
    let used: number, mine: number;
    try {
      [used, mine] = (await Promise.all([env.KV.get(hk), env.KV.get(ck)])).map((v) => Number(v ?? 0)) as [number, number];
    } catch {
      return false;
    }
    if (!Number.isFinite(used) || !Number.isFinite(mine) || used >= limit || mine >= perCaller) return false;
    await Promise.all([env.KV.put(hk, String(used + 1), { expirationTtl: 2 * 86_400 }), env.KV.put(ck, String(mine + 1), { expirationTtl: 2 * 86_400 })]).catch(() => {});
    return true;
  };
}

/** Reads the agent card for a check target (KV-kept answers first). Never throws. */
export async function agentCardFor(env: Pick<Env, "KV" | "PUBLIC_ORIGIN" | "SESSION_SECRET">, target: { key: string; candidates: string[] }, caller = "unknown"): Promise<AgentCardFacts> {
  const ck = await cacheKey(target.key);
  const kept = await env.KV.get<AgentCardFacts>(ck, "json").catch(() => null);
  if (kept && kept.data_kind === "a2a_agent_card") return kept;
  const deadline = Date.now() + CARD_BUDGET_MS;
  const tried: string[] = [];
  let worst = "not_found" as AgentCardStatus;
  let result = null as AgentCardFacts | null;
  const callerCode = await sourceHash(env.SESSION_SECRET, new Date(agentCardClock.now()).toISOString().slice(0, 10), `acard|${caller}`).catch(() => "unknown");
  const allow = hostBudget(env, callerCode);
  const addressHash = await sha256Hex(target.key);
  const lastKey = `acard:last:v1:${addressHash}`;
  const attempt = async (gate: (url: string) => Promise<boolean>, candidates = target.candidates) => {
    try {
      for (const url of candidates) {
        tried.push(url);
        const got = await safeFetchText(url, { origin: env.PUBLIC_ORIGIN, maxBytes: CARD_MAX_BYTES, deadline, allow: gate });
        if (!got.ok) {
          if (got.error !== "not_found") worst = got.error;
          if (got.error === "timeout" || got.error === "host_cap") break;
          continue;
        }
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = obj(JSON.parse(got.text));
        } catch {
          parsed = null;
        }
        if (!parsed || !looksLikeCard(parsed)) {
          worst = "not_a_card";
          continue;
        }
        result = await cardFacts(parsed, got.text, got.url, env.PUBLIC_ORIGIN, deadline, [...tried], gate);
        result.seen = await observe(env, got.url, result.fingerprint!, agentCardClock.now());
        break;
      }
    } catch (e) {
      console.error("agent_card_failed", String(e).slice(0, 120));
      worst = "fetch_failed";
    }
  };
  await attempt(allow);
  // A capped host: the last facts read for this address (scanner hits and host mismatch included), marked capped and
  // dated by their own fetched_at, so one caller using up the budget can't blank the answer for everyone else.
  if (!result && worst === "host_cap") {
    const last = await env.KV.get<AgentCardFacts>(lastKey, "json").catch(() => null);
    if (last && last.status === "found") result = { ...last, capped: true };
    else {
      // ADR 0165 final review: one reserved read per host per UTC day, past the host and caller caps, so a pool of
      // callers can't keep a site's card unread forever. Only the host's canonical well-known addresses
      // (agent-card.json, then agent.json, as one read) get it; any other path on a capped host gets none, so asking
      // for endless paths on one host can't make us fetch them (no traffic amplification).
      const host = hostOf(target.candidates[0] ?? "");
      const canonical = host ? [`https://${host}/.well-known/agent-card.json`, `https://${host}/.well-known/agent.json`] : [];
      const reserved = target.candidates.filter((c) => canonical.includes(c));
      if (host && reserved.length) {
        const firstKey = `acard:firstread:${new Date(agentCardClock.now()).toISOString().slice(0, 10)}:${host}`;
        const used = await env.KV.get(firstKey).catch(() => "unreadable");
        if (used === null) {
          await env.KV.put(firstKey, "1", { expirationTtl: 2 * 86_400 }).catch(() => {});
          tried.length = 0;
          worst = "not_found";
          await attempt(async () => true, reserved);
        }
      }
    }
  }
  if (result && !result.capped) await env.KV.put(lastKey, JSON.stringify(result), { expirationTtl: LAST_FOUND_TTL_S }).catch(() => {});
  const out: AgentCardFacts = result ?? { data_kind: "a2a_agent_card", status: worst, tested_by_forge: false, basis: "published_card_read", tried };
  const ttl = out.capped ? CACHE_ERROR_S : out.status === "found" ? CACHE_FOUND_S : out.status === "not_found" || out.status === "not_a_card" ? CACHE_MISSING_S : CACHE_ERROR_S;
  await env.KV.put(ck, JSON.stringify(out), { expirationTtl: ttl }).catch(() => {});
  return out;
}

/**
 * The compact form for agent channels (ADR 0056 size budget, ADR 0165 review): no tried list, skills cut to 5,
 * interfaces to 2, URLs over COMPACT_URL_MAX characters left out, and the scanner's hits as counts only.
 */
export function compactAgentCard(a: AgentCardFacts) {
  if (a.status !== "found") return { data_kind: a.data_kind, status: a.status, tested_by_forge: a.tested_by_forge, basis: a.basis };
  const short = (u: string | null | undefined) => (u && u.length <= COMPACT_URL_MAX ? u : null);
  const { tried: _t, skills, interfaces, pattern_hits, provider, card_url, url, ...rest } = a;
  return {
    ...rest,
    ...(short(card_url) ? { card_url: short(card_url)! } : {}),
    url: short(url),
    provider: provider ? { organization: provider.organization, url: short(provider.url) } : null,
    interfaces: (interfaces ?? []).filter((i) => short(i.url)).slice(0, 2),
    ...(rest.hosts ? { hosts: { ...rest.hosts, endpoint_hosts: rest.hosts.endpoint_hosts.slice(0, 5), mismatched_hosts: rest.hosts.mismatched_hosts.slice(0, 5) } } : {}),
    skills: (skills ?? []).slice(0, 5),
    ...((skills?.length ?? 0) > 5 ? { skills_shown: 5 } : {}),
    ...(pattern_hits ? { pattern_hits: { rules_version: pattern_hits.rules_version, counts: pattern_hits.counts, hits: pattern_hits.hits.length } } : {}),
  };
}
