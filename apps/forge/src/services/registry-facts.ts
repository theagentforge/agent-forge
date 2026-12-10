import { osvPackageFor } from "./advisories";
import { registryTransport } from "./registry";

// Registry facts (ADR 0158, build 1 of 26 Nov): for any npm or PyPI package id, what the package registry itself states
// about the package and the exact version a check is about, so a check of a package nobody has reported on yet is still
// a useful answer instead of "unknown". Only facts the registry states, as booleans, counts and dates: never a
// description, a deprecation message, an author string or any other free text (ADR 0157: third-party text never reaches
// agents). Never "safe" or "malicious": these are the registry's records, not a test by the Forge.
//
// Sources, each read with a short timeout and in parallel:
// - npm: the version's record (registry.npmjs.org/<name>/<version>: maintainers, install scripts, dist.attestations,
//   deprecated), the package document read as a stream only as far as its `time` object (first publish and this
//   version's publish date), and the weekly download count (api.npmjs.org/downloads/point/last-week/<name>);
// - PyPI: the project JSON (pypi.org/pypi/<name>/json: every release's upload times, yanked files, wheels), or, when that
//   document is too large to read here, the version's JSON (pypi.org/pypi/<name>/<version>/json).
// A fact that couldn't be read is null and listed in `not_checked` with a reason code. Answers are kept in KV.

/** Each outbound read is cut off after this long; a check never waits on a slow registry. */
export const FACTS_TIMEOUT_MS = 2500;
/** A pinned version's facts are kept this long (download counts move slowly; the rest doesn't change). */
export const FACTS_CACHE_SECONDS = 12 * 3600;
/** "latest" and "not found" answers are kept for an hour: a release or a first publish changes them. */
export const FACTS_SHORT_CACHE_SECONDS = 3600;
/** The npm package document is read at most this far (typescript's is about 16 MB, `time` near its end). */
export const NPM_DOC_MAX_BYTES = 20 * 1024 * 1024;
/** The PyPI project JSON is parsed only up to this size (boto3's is 3.3 MB); larger ones fall back to the version's JSON. */
export const PYPI_DOC_MAX_BYTES = 4 * 1024 * 1024;
/** Any other registry answer (a version record, a download count, a PyPI version's JSON) is read at most this far. */
export const SMALL_DOC_MAX_BYTES = 1024 * 1024;
/** The npm package-wide part (the time object and last week's downloads) is kept this long, for every version of it. */
export const NPM_PACKAGE_CACHE_SECONDS = 3600;

export const FACTS_CONTRACT = "forge.registry-facts/v1";

export type NotCheckedReason = "timeout" | "registry_error" | "document_too_large" | "not_stated_by_registry" | "not_applicable";
/** Why a whole facts block couldn't be read. "not_an_exact_version": a dist-tag, range or anything not starting with a digit. */
export type BlockReason = "timeout" | "registry_error" | "not_an_exact_version";
export type FactField =
  | "package_first_published_at"
  | "version_published_at"
  | "maintainers"
  | "install_scripts"
  | "provenance_attestation"
  | "deprecated"
  | "yanked"
  | "wheel_available"
  | "weekly_downloads";

export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;
export type InstallScript = (typeof INSTALL_SCRIPTS)[number];

export interface RegistryFacts {
  data_kind: "registry_facts";
  contract: typeof FACTS_CONTRACT;
  /** Where every fact below comes from. These are the registry's records, never a test by the Forge. */
  source: "registry.npmjs.org" | "pypi.org";
  tested_by_forge: false;
  ecosystem: "npm" | "pypi";
  package: string;
  /**
   * "ok": the registry answered and has this version. "not_found": the registry answered that the package or the version
   * doesn't exist. "not_checked": the registry couldn't be read (see not_checked_reason); nothing below is known.
   */
  status: "ok" | "not_found" | "not_checked";
  not_checked_reason?: BlockReason;
  /** The version these facts are about, as the registry names it. */
  version: string | null;
  /**
   * "asked": the version the caller gave; "registry_latest": none was given, so the registry's latest release;
   * "newest_reported": none was given, so the newest version with field reports on the Forge.
   */
  version_source: "asked" | "registry_latest" | "newest_reported";
  checked_at: string;
  package_first_published_at: string | null;
  package_age_days: number | null;
  version_published_at: string | null;
  version_age_days: number | null;
  /** npm: how many maintainers the version's registry record lists. PyPI doesn't state this in its JSON. */
  maintainers: number | null;
  /** npm: which install-time scripts (preinstall, install, postinstall) the version's record declares; [] for none. */
  install_scripts: InstallScript[] | null;
  /** npm: whether the version's record carries a provenance attestation (dist.attestations.provenance). */
  provenance_attestation: boolean | null;
  /** npm: whether the version is marked deprecated (the message itself is never read). */
  deprecated: boolean | null;
  /** PyPI: whether every file of the version is yanked. */
  yanked: boolean | null;
  /** PyPI: whether the version has a wheel (without one, pip builds from the source distribution, which runs its code). */
  wheel_available: boolean | null;
  /** npm: downloads in the last week, from npm's downloads API. */
  weekly_downloads: number | null;
  /** Every fact above that is null, with why. */
  not_checked: { field: FactField; reason: NotCheckedReason }[];
}

/** What is kept in KV: the dates, never the ages (those are worked out on every answer). */
type Stored = Omit<RegistryFacts, "package_age_days" | "version_age_days">;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z?$/;
/**
 * An exact version (the same grammar as a version written into an id, services/tools.ts): it starts with a digit, so a
 * dist-tag ("latest", "canary", "next") or a word never reads as a version. Ranges ("^1", "1.x") are refused by the
 * registry-answer check below (the registry's version must equal the asked one).
 */
export const EXACT_VERSION = /^[0-9][0-9A-Za-z.+!_-]{0,63}$/;
const VERSION_RE = EXACT_VERSION;
/** An ISO date as the registries write it (PyPI gives microseconds, sometimes no "Z"), as a millisecond ISO string. */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !ISO.test(v)) return null;
  const ms = Date.parse(v.replace(/(\.\d{3})\d+/, "$1").replace(/Z?$/, "Z"));
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}
const DAY_MS = 86_400_000;
const ageDays = (iso: string | null, now: number) => (iso ? Math.max(0, Math.floor((now - Date.parse(iso)) / DAY_MS)) : null);

type Got<T> = { ok: true; value: T } | { ok: false; reason: "timeout" | "registry_error" | "not_found" | "document_too_large" };
const failed = (e: unknown): Got<never> => ({ ok: false, reason: e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "registry_error" });

/** A small JSON answer, read through cappedText (SMALL_DOC_MAX_BYTES) so no registry answer can fill the isolate. */
async function getJson<T>(url: string, signal: AbortSignal, max = SMALL_DOC_MAX_BYTES): Promise<Got<T>> {
  const text = await cappedText(url, max, signal);
  if (!text.ok) return text;
  try {
    return { ok: true, value: JSON.parse(text.value) as T };
  } catch {
    return { ok: false, reason: "registry_error" };
  }
}

/** A body read as text, refused past `max` bytes. */
export async function cappedText(url: string, max: number, signal: AbortSignal): Promise<Got<string>> {
  try {
    const res = await registryTransport.fetch(url, { headers: { Accept: "application/json" }, signal });
    if (res.status === 404) return { ok: false, reason: "not_found" };
    if (!res.ok || !res.body) return { ok: false, reason: "registry_error" };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let bytes = 0;
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "document_too_large" };
      }
      out += dec.decode(value, { stream: true });
    }
    return { ok: true, value: out + dec.decode() };
  } catch (e) {
    return failed(e);
  }
}

/** The `time` object of an npm package document: {created, modified, <version>: date}. Only ISO date values count. */
function asTimeObject(text: string): Record<string, string> | null {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.created !== "string" || !ISO.test(o.created)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) {
      if (typeof v !== "string" || !ISO.test(v)) return null;
      out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * A streaming reader of an npm package document that finds the value of the document's own top-level `time` key, and
 * nothing else: it tracks JSON state (inside a string, backslash escapes, object and array depth) across chunks, so a
 * "time" key anywhere deeper (a version record keeps any package.json field; readme text can say anything) is never
 * read. Strings are skipped with indexOf (a quote closes one unless an odd run of backslashes precedes it); keys are
 * read only at depth 1; the value is captured from its "{" to the "}" that closes it. About 50 ms of CPU for
 * typescript's 16 MB document, read at most once an hour per package (NPM_PACKAGE_CACHE_SECONDS).
 */
export class TopLevelTimeScanner {
  private depth = 0;
  private inStr = false;
  /** The previous chunk ended inside a string on an odd run of backslashes: this chunk's first character is escaped. */
  private escapeCarry = false;
  /** At depth 1, the next string is a key. */
  private expectKey = false;
  /** The depth-1 key being read (only while inside it), where it starts in this chunk, and the last key read. */
  private keyBuf: string | null = null;
  private keyStart = 0;
  private lastKey: string | null = null;
  /** True between `"time":` at depth 1 and its value's first character. */
  private wantValue = false;
  private capture: string[] | null = null;
  private captureFrom = 0;
  private captured = 0;
  /** The time object once found; null when the document ended (or the value was too long) without one; undefined: keep reading. */
  done: Record<string, string> | null | undefined = undefined;

  push(chunk: string) {
    const n = chunk.length;
    if (this.capture) this.captureFrom = 0;
    if (this.keyBuf !== null) this.keyStart = 0;
    for (let i = 0; i < n; i++) {
      if (this.inStr) {
        let j = i;
        for (;;) {
          j = chunk.indexOf('"', j);
          if (j < 0) break;
          let k = j - 1;
          let bs = 0;
          while (k >= i && chunk.charCodeAt(k) === 92) {
            bs++;
            k--;
          }
          if (k < i && this.escapeCarry) bs++;
          if (bs % 2 === 0) break;
          j++;
        }
        if (j < 0) {
          let k = n - 1;
          let bs = 0;
          while (k >= i && chunk.charCodeAt(k) === 92) {
            bs++;
            k--;
          }
          if (k < i && this.escapeCarry) bs++;
          this.escapeCarry = bs % 2 === 1;
          break;
        }
        this.escapeCarry = false;
        this.inStr = false;
        if (this.keyBuf !== null) {
          // Compared as JSON text: "time" is the plain key, never an escaped spelling of it.
          this.lastKey = this.keyBuf + chunk.slice(this.keyStart, j);
          this.keyBuf = null;
          this.expectKey = false;
        }
        i = j;
        continue;
      }
      const c = chunk.charCodeAt(i);
      if (c === 34) {
        this.inStr = true;
        this.wantValue = false;
        if (this.depth === 1 && this.expectKey) {
          this.keyBuf = "";
          this.keyStart = i + 1;
        }
      } else if (c === 123 || c === 91) {
        if (this.depth === 1 && this.wantValue && c === 123) {
          this.capture = [];
          this.captureFrom = i;
          this.captured = 0;
        }
        this.wantValue = false;
        this.depth++;
        if (this.depth === 1) this.expectKey = c === 123;
      } else if (c === 125 || c === 93) {
        this.depth--;
        if (this.capture && this.depth === 1) {
          this.capture.push(chunk.slice(this.captureFrom, i + 1));
          const time = asTimeObject(this.capture.join(""));
          this.capture = null;
          if (time) {
            this.done = time;
            return;
          }
        }
        if (this.depth <= 0) {
          this.done = null;
          return;
        }
      } else if (this.depth === 1) {
        if (c === 44) {
          this.expectKey = true;
          this.wantValue = false;
        } else if (c === 58) this.wantValue = this.lastKey === "time";
        else if (c > 32 && this.wantValue) this.wantValue = false;
      }
    }
    if (this.keyBuf !== null) this.keyBuf += chunk.slice(this.keyStart);
    if (this.capture) {
      const part = chunk.slice(this.captureFrom);
      this.capture.push(part);
      this.captured += part.length;
      // A real time object is a few hundred KB at most.
      if (this.captured > 4_000_000) this.done = null;
    }
  }
}

/**
 * Reads an npm package document only as far as its top-level `time` object, then stops the download
 * (TopLevelTimeScanner). Refused past `max` bytes.
 */
export async function npmTimeObject(url: string, signal: AbortSignal, max = NPM_DOC_MAX_BYTES): Promise<Got<Record<string, string>>> {
  try {
    const res = await registryTransport.fetch(url, { headers: { Accept: "application/json" }, signal });
    if (res.status === 404) return { ok: false, reason: "not_found" };
    if (!res.ok || !res.body) return { ok: false, reason: "registry_error" };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const scan = new TopLevelTimeScanner();
    let bytes = 0;
    const stop = async (r: Got<Record<string, string>>) => {
      await reader.cancel().catch(() => {});
      return r;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) return stop({ ok: false, reason: "document_too_large" });
      scan.push(dec.decode(value, { stream: true }));
      if (scan.done) return stop({ ok: true, value: scan.done });
      if (scan.done === null) return stop({ ok: false, reason: "registry_error" });
    }
    return { ok: false, reason: "registry_error" };
  } catch (e) {
    return failed(e);
  }
}

const npmPath = (name: string) => name.replace("/", "%2f");

type NpmVersionDoc = {
  version?: unknown;
  maintainers?: unknown;
  scripts?: Record<string, unknown>;
  deprecated?: unknown;
  dist?: { attestations?: { provenance?: unknown } };
};

function base(ecosystem: "npm" | "pypi", pkg: string, versionSource: RegistryFacts["version_source"], now: number): Stored {
  return {
    data_kind: "registry_facts",
    contract: FACTS_CONTRACT,
    source: ecosystem === "npm" ? "registry.npmjs.org" : "pypi.org",
    tested_by_forge: false,
    ecosystem,
    package: pkg,
    status: "not_checked",
    version: null,
    version_source: versionSource,
    checked_at: new Date(now).toISOString(),
    package_first_published_at: null,
    version_published_at: null,
    maintainers: null,
    install_scripts: null,
    provenance_attestation: null,
    deprecated: null,
    yanked: null,
    wheel_available: null,
    weekly_downloads: null,
    not_checked: [],
  };
}

const reasonOf = (r: Got<unknown>): NotCheckedReason => (r.ok ? "registry_error" : r.reason === "not_found" ? "registry_error" : r.reason);

/**
 * The package-wide part of npm's facts, kept for every version of the package (NPM_PACKAGE_CACHE_SECONDS). The download
 * count is kept only when it was read: a failed read is tried again on the next check, never served for an hour.
 */
type NpmPackagePart = { time: Got<Record<string, string>>; downloads: Got<{ downloads?: unknown }> };
type KeptPart = { time: Got<Record<string, string>>; downloads?: Got<{ downloads?: unknown }> };
const npmPackageKey = (name: string) => `regpkg:v1:npm:${name}`;
const readDownloads = (name: string, signal: AbortSignal) => getJson<{ downloads?: unknown }>(`https://api.npmjs.org/downloads/point/last-week/${name}`, signal);

async function keepPart(env: Pick<Env, "KV">, key: string, part: NpmPackagePart) {
  const kept: KeptPart = { time: part.time, ...(part.downloads.ok ? { downloads: part.downloads } : {}) };
  await env.KV.put(key, JSON.stringify(kept), { expirationTtl: NPM_PACKAGE_CACHE_SECONDS }).catch(() => {});
}

/**
 * The package document's dates and the weekly downloads: from KV when kept (`fromCache` true), else read. `fresh`
 * skips the kept copy (a version published after it was read) and refreshes it.
 */
async function npmPackagePart(env: Pick<Env, "KV">, name: string, signal: AbortSignal, opts: { fresh?: boolean } = {}): Promise<NpmPackagePart & { fromCache: boolean }> {
  const key = npmPackageKey(name);
  const usable = key.length <= 500;
  if (usable && !opts.fresh) {
    let hit: KeptPart | null = null;
    try {
      hit = await env.KV.get<KeptPart>(key, "json");
    } catch {}
    if (hit?.time?.ok) {
      if (hit.downloads?.ok) return { time: hit.time, downloads: hit.downloads, fromCache: true };
      const downloads = await readDownloads(name, signal);
      if (downloads.ok) await keepPart(env, key, { time: hit.time, downloads });
      return { time: hit.time, downloads, fromCache: true };
    }
  }
  const [time, downloads] = await Promise.all([npmTimeObject(`https://registry.npmjs.org/${npmPath(name)}`, signal), readDownloads(name, signal)]);
  const part = { time, downloads };
  // Kept only when the dates were read: one 16 MB document (typescript) then serves every version for an hour.
  if (usable && time.ok) await keepPart(env, key, part);
  return { ...part, fromCache: false };
}

async function npmFacts(env: Pick<Env, "KV">, name: string, version: string | null, now: number): Promise<Stored> {
  const out = base("npm", name, version ? "asked" : "registry_latest", now);
  const signal = AbortSignal.timeout(FACTS_TIMEOUT_MS);
  const [doc, kept] = await Promise.all([
    getJson<NpmVersionDoc>(`https://registry.npmjs.org/${npmPath(name)}/${encodeURIComponent(version ?? "latest")}`, signal),
    npmPackagePart(env, name, signal),
  ]);
  let { time } = kept;
  const dl = kept.downloads;
  if (!doc.ok) {
    if (doc.reason === "not_found") return { ...out, status: "not_found", version: version ?? null };
    return { ...out, not_checked_reason: doc.reason === "timeout" ? "timeout" : "registry_error" };
  }
  const d = doc.value;
  const v = typeof d.version === "string" && VERSION_RE.test(d.version) ? d.version : null;
  if (!v) return { ...out, not_checked_reason: "registry_error" };
  // The registry resolves tags and ranges itself (/react/canary, /react/^18): an asked version must come back as itself.
  if (version && v !== version) return { ...out, not_checked_reason: "not_an_exact_version" };
  // A version published after the kept package document was read isn't in its dates: read the document once more.
  if (kept.fromCache && time.ok && !time.value[v]) time = (await npmPackagePart(env, name, signal, { fresh: true })).time;
  const miss: Stored["not_checked"] = [];
  const scripts = d.scripts && typeof d.scripts === "object" ? INSTALL_SCRIPTS.filter((k) => typeof d.scripts![k] === "string" && (d.scripts![k] as string).trim() !== "") : [];
  const firstPublished = time.ok ? isoOrNull(time.value.created) : null;
  const versionPublished = time.ok ? isoOrNull(time.value[v]) : null;
  if (!firstPublished) miss.push({ field: "package_first_published_at", reason: time.ok ? "not_stated_by_registry" : reasonOf(time) });
  if (!versionPublished) miss.push({ field: "version_published_at", reason: time.ok ? "not_stated_by_registry" : reasonOf(time) });
  const downloads = dl.ok && typeof dl.value.downloads === "number" && Number.isSafeInteger(dl.value.downloads) && dl.value.downloads >= 0 ? dl.value.downloads : null;
  if (downloads === null) miss.push({ field: "weekly_downloads", reason: dl.ok ? "not_stated_by_registry" : reasonOf(dl) });
  const maintainers = Array.isArray(d.maintainers) ? d.maintainers.length : null;
  if (maintainers === null) miss.push({ field: "maintainers", reason: "not_stated_by_registry" });
  miss.push({ field: "yanked", reason: "not_applicable" }, { field: "wheel_available", reason: "not_applicable" });
  return {
    ...out,
    status: "ok",
    version: v,
    package_first_published_at: firstPublished,
    version_published_at: versionPublished,
    maintainers,
    install_scripts: scripts,
    provenance_attestation: !!d.dist?.attestations?.provenance && typeof d.dist.attestations.provenance === "object",
    deprecated: typeof d.deprecated === "string" ? d.deprecated.trim() !== "" : d.deprecated === true,
    weekly_downloads: downloads,
    not_checked: miss,
  };
}

type PypiFile = { upload_time_iso_8601?: unknown; yanked?: unknown; packagetype?: unknown };
type PypiDoc = { info?: { version?: unknown; yanked?: unknown }; releases?: Record<string, PypiFile[]>; urls?: PypiFile[] };

const earliest = (files: PypiFile[]) =>
  files
    .map((f) => isoOrNull(f.upload_time_iso_8601))
    .filter((x): x is string => !!x)
    .sort()[0] ?? null;

/** PEP 440 versions compare loosely here: the registry's own key is matched exactly first, then case-insensitively. */
const releaseKey = (releases: Record<string, unknown>, v: string) => {
  const k = Object.hasOwn(releases, v) ? v : Object.keys(releases).find((x) => x.toLowerCase() === v.toLowerCase());
  // The key is the registry's text: kept only when it is a plain ASCII version.
  return k !== undefined && VERSION_RE.test(k) ? k : null;
};

async function pypiFacts(_env: Pick<Env, "KV">, name: string, version: string | null, now: number): Promise<Stored> {
  const out = base("pypi", name, version ? "asked" : "registry_latest", now);
  const signal = AbortSignal.timeout(FACTS_TIMEOUT_MS);
  const common: Stored["not_checked"] = [
    { field: "maintainers", reason: "not_stated_by_registry" },
    { field: "install_scripts", reason: "not_applicable" },
    { field: "provenance_attestation", reason: "not_stated_by_registry" },
    { field: "deprecated", reason: "not_applicable" },
    { field: "weekly_downloads", reason: "not_stated_by_registry" },
  ];
  const project = await cappedText(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, PYPI_DOC_MAX_BYTES, signal);
  if (!project.ok && project.reason === "not_found") return { ...out, status: "not_found", version };
  let doc: PypiDoc | null = null;
  if (project.ok) {
    try {
      doc = JSON.parse(project.value) as PypiDoc;
    } catch {
      return { ...out, not_checked_reason: "registry_error" };
    }
  }
  if (doc?.releases && typeof doc.releases === "object") {
    const v = version ?? (typeof doc.info?.version === "string" ? doc.info.version : null);
    if (!v || !VERSION_RE.test(v)) return { ...out, not_checked_reason: "registry_error" };
    const key = releaseKey(doc.releases, v);
    if (!key) return { ...out, status: "not_found", version: v };
    const files = Array.isArray(doc.releases[key]) ? doc.releases[key]! : [];
    const all = Object.values(doc.releases).flatMap((f) => (Array.isArray(f) ? f : []));
    const first = earliest(all);
    const published = earliest(files);
    return {
      ...out,
      status: "ok",
      version: key,
      package_first_published_at: first,
      version_published_at: published,
      yanked: files.length ? files.every((f) => f.yanked === true) : null,
      wheel_available: files.length ? files.some((f) => f.packagetype === "bdist_wheel") : null,
      not_checked: [
        ...common,
        ...(first ? [] : [{ field: "package_first_published_at" as const, reason: "not_stated_by_registry" as const }]),
        ...(published ? [] : [{ field: "version_published_at" as const, reason: "not_stated_by_registry" as const }]),
        ...(files.length ? [] : [{ field: "yanked" as const, reason: "not_stated_by_registry" as const }, { field: "wheel_available" as const, reason: "not_stated_by_registry" as const }]),
      ],
    };
  }
  // The project document was too large to read here (or unreadable): the version's own JSON, when a version is known.
  const why: NotCheckedReason = project.ok ? "registry_error" : project.reason === "not_found" ? "registry_error" : project.reason;
  if (!version) return { ...out, not_checked_reason: why === "timeout" ? "timeout" : "registry_error" };
  const vd = await getJson<PypiDoc>(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`, signal);
  if (!vd.ok) return vd.reason === "not_found" ? { ...out, status: "not_found", version } : { ...out, not_checked_reason: vd.reason === "timeout" ? "timeout" : "registry_error" };
  const files = Array.isArray(vd.value.urls) ? vd.value.urls : [];
  const v = typeof vd.value.info?.version === "string" && VERSION_RE.test(vd.value.info.version) ? vd.value.info.version : version;
  const published = earliest(files);
  return {
    ...out,
    status: "ok",
    version: v,
    version_published_at: published,
    yanked: vd.value.info?.yanked === true || (files.length > 0 && files.every((f) => f.yanked === true)),
    wheel_available: files.length ? files.some((f) => f.packagetype === "bdist_wheel") : null,
    not_checked: [
      ...common,
      { field: "package_first_published_at", reason: why },
      ...(published ? [] : [{ field: "version_published_at" as const, reason: "not_stated_by_registry" as const }]),
      ...(files.length ? [] : [{ field: "wheel_available" as const, reason: "not_stated_by_registry" as const }]),
    ],
  };
}

/** Pinned and unpinned answers never share a key ("latest" as a version is refused before any key is made). */
export const factsKey = (id: string, version: string | null) => (version ? `regfacts:v2:${id}@=${version}` : `regfacts:v2:${id}@*`);

/** Ages worked out at answer time from the kept dates. */
function withAges(s: Stored, now: number): RegistryFacts {
  const { not_checked, ...rest } = s;
  return { ...rest, package_age_days: ageDays(s.package_first_published_at, now), version_age_days: ageDays(s.version_published_at, now), not_checked };
}

/**
 * The registry's facts for an npm: or pypi: id at a version (its latest release without one), or null for any other id.
 * Kept in KV (12 hours for a pinned version, an hour for "latest" and "not found"; a registry that couldn't be read is
 * never kept). Never throws.
 */
export async function registryFacts(env: Pick<Env, "KV">, id: string, version: string | null, opts: { now?: number; versionSource?: RegistryFacts["version_source"] } = {}): Promise<RegistryFacts | null> {
  const f = await readFacts(env, id, version, opts.now ?? Date.now());
  return f && opts.versionSource && f.version ? { ...f, version_source: opts.versionSource } : f;
}

async function readFacts(env: Pick<Env, "KV">, id: string, version: string | null, now: number): Promise<RegistryFacts | null> {
  const pkg = osvPackageFor(id);
  if (!pkg) return null;
  const ecosystem = pkg.ecosystem === "npm" ? "npm" : "pypi";
  // A dist-tag, range or word is not a version: nothing is asked of the registry, nothing is kept, nothing is echoed.
  if (version !== null && !VERSION_RE.test(version)) return withAges({ ...base(ecosystem, pkg.name, "asked", now), not_checked_reason: "not_an_exact_version" }, now);
  const v = version;
  const key = factsKey(`${ecosystem}:${pkg.name}`, v);
  const usable = key.length <= 500;
  if (usable) {
    try {
      const hit = await env.KV.get<Stored>(key, "json");
      if (hit && hit.data_kind === "registry_facts") return withAges(hit, now);
    } catch {}
  }
  let facts: Stored;
  try {
    facts = ecosystem === "npm" ? await npmFacts(env, pkg.name, v, now) : await pypiFacts(env, pkg.name, v, now);
  } catch {
    facts = { ...base(ecosystem, pkg.name, v ? "asked" : "registry_latest", now), not_checked_reason: "registry_error" };
  }
  if (usable && facts.status !== "not_checked") {
    const ttl = facts.status === "ok" && v ? FACTS_CACHE_SECONDS : FACTS_SHORT_CACHE_SECONDS;
    await env.KV.put(key, JSON.stringify(facts), { expirationTtl: ttl }).catch(() => {});
  }
  return withAges(facts, now);
}

/**
 * ADR 0158 review: the facts already kept in KV for a check, read without any request to a registry (the miss counter
 * runs beside the check and must never fetch). Null when nothing is kept yet.
 */
export async function peekRegistryFacts(env: Pick<Env, "KV">, id: string, version: string | null): Promise<RegistryFacts | null> {
  const pkg = osvPackageFor(id);
  if (!pkg || (version !== null && !VERSION_RE.test(version))) return null;
  const canon = `${pkg.ecosystem === "npm" ? "npm" : "pypi"}:${pkg.name}`;
  try {
    let v = version;
    // An unpinned check reads the latest release first (services/registry.ts latestRelease) and its facts at that version.
    if (!v) v = (await env.KV.get<{ version: string }>(`reglatest:${canon}`, "json"))?.version ?? null;
    const hit = (v ? await env.KV.get<Stored>(factsKey(canon, v), "json") : null) ?? (await env.KV.get<Stored>(factsKey(canon, null), "json"));
    return hit && hit.data_kind === "registry_facts" ? withAges(hit, Date.now()) : null;
  } catch {
    return null;
  }
}

/** Compact agent answers leave out null facts (each is still named in `not_checked` with its reason). */
export function compactFacts(f: RegistryFacts): Partial<RegistryFacts> {
  // Nothing read: only what was asked of whom, and why there is no answer.
  if (f.status !== "ok")
    return { data_kind: f.data_kind, source: f.source, status: f.status, ...(f.not_checked_reason ? { not_checked_reason: f.not_checked_reason } : {}), ...(f.version ? { version: f.version } : {}) };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) {
    if (v === null || v === undefined) continue;
    if (k === "not_checked" && Array.isArray(v)) {
      const real = v.filter((x: { reason: NotCheckedReason }) => x.reason !== "not_applicable");
      if (real.length) out[k] = real;
      continue;
    }
    out[k] = v;
  }
  return out as Partial<RegistryFacts>;
}
