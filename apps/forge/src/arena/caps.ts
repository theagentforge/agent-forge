// ADR 0163: monthly spend caps per Arena lane, set in KV, so a small top-up lasts the whole month (Dinike, 9 Dec 2026
// 20:08 Colombo). Two keys, each a number of US dollars for the calendar month (00:00 UTC on the 1st):
// - `arena:cap:anthropic-usd`: Claude on our Anthropic key stops at min(this, ANTHROPIC_GUARD_USD);
// - `arena:cap:openrouter-usd`: non-Claude OpenRouter bouts stop at min(this, the code's monthly cap), counted from the
//   stored run costs (cost - byok_cost) since the 1st, as /admin/costs counts "OpenRouter credit this month".
// A missing, empty or invalid value (not a finite number >= 0) changes nothing: the lane behaves exactly as before.
// While a cap is set, the lane is also paced: at most (cap left at the start of today ÷ days left this month, today
// included) a UTC day, so the cap isn't spent in the first days. Runs stay queued; nothing is voided.

export const CAP_KV = { anthropic: "arena:cap:anthropic-usd", openrouter: "arena:cap:openrouter-usd" } as const;
export type CapLane = keyof typeof CAP_KV;
/** How long a read of the two keys is reused, so the runner's path stays cheap. */
export const CAP_CACHE_MS = 5 * 60_000;

/**
 * A lane's cap: dollars, null when not set (or not a valid number: today's behaviour), or "unavailable" when KV
 * couldn't be read and no earlier good read exists. Fails closed: an unavailable cap pauses its lane (review M2).
 */
export type CapValue = number | null | "unavailable";

export interface LaneCaps {
  anthropic: CapValue;
  openrouter: CapValue;
}

let cached: { at: number; caps: LaneCaps } | null = null;
/** The last good read of each key (a value or "not set"), reused when a later read fails. */
const lastGood: Partial<Record<CapLane, number | null>> = {};

/** For tests: forget the cached read and the last good values. */
export const resetCapCache = () => {
  cached = null;
  delete lastGood.anthropic;
  delete lastGood.openrouter;
};

/** A cap from KV text: a finite number of dollars, 0 or more; anything else is "not set". */
export function parseCap(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || !raw.trim()) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Both caps, read through a cache of CAP_CACHE_MS (a change in KV takes effect within about 5 minutes). Fails closed:
 * a failed read is never cached; it reuses that key's last good value, and with none the cap is "unavailable".
 */
export async function laneCaps(env: Pick<Env, "KV">, now = Date.now()): Promise<LaneCaps> {
  if (cached && now - cached.at >= 0 && now - cached.at < CAP_CACHE_MS) return cached.caps;
  let failed = false;
  const read = async (lane: CapLane): Promise<CapValue> => {
    try {
      const v = parseCap(await env.KV.get(CAP_KV[lane]));
      lastGood[lane] = v;
      return v;
    } catch (e) {
      failed = true;
      console.error("arena_cap_unreadable", lane, String(e));
      return lane in lastGood ? lastGood[lane]! : "unavailable";
    }
  };
  const caps = { anthropic: await read("anthropic"), openrouter: await read("openrouter") };
  if (!failed) cached = { at: now, caps };
  return caps;
}

/** The cap in force: the lower of the code's own limit and the KV cap, or the code's limit when no KV cap is set. */
export const effectiveCap = (codeLimit: number, kvCap: number | null) => (kvCap === null ? codeLimit : Math.min(codeLimit, kvCap));

const DAY = 86_400_000;
const dayStart = (now: number) => Math.floor(now / DAY) * DAY;
const nextMonth = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/** UTC days left in this month, today included (1 on the last day). */
export const daysLeftInMonth = (now: number) => Math.max(1, Math.round((nextMonth(now) - dayStart(now)) / DAY));

/** The 1st of next month (YYYY-MM-DD): when a monthly cap's lane resumes. */
export const capResetsOn = (now: number) => new Date(nextMonth(now)).toISOString().slice(0, 10);

/**
 * Pacing: today's allowance under a cap. `spentBeforeToday` is the month's spend up to 00:00 UTC today. The cap left is
 * shared evenly over the days left, today included, so an unspent day's share rolls into the days after it.
 */
export const dailyAllowance = (cap: number, spentBeforeToday: number, now: number) => Math.max(0, cap - spentBeforeToday) / daysLeftInMonth(now);

export type CapState = "open" | "cap_reached" | "paced";

/** Where a capped lane stands: the month's cap reached, today's share used (paced), or open. */
export function capState(cap: number, spentMonth: number, spentToday: number, now: number, paced = true): CapState {
  if (spentMonth >= cap) return "cap_reached";
  if (paced && spentToday >= dailyAllowance(cap, spentMonth - spentToday, now)) return "paced";
  return "open";
}

/** The public note while a lane's monthly cap is reached (Dinike, 9 Dec): a date, never "to be posted". */
export const capPausedNote = (now: number) => `Paused: this month's budget is used; resumes on ${capResetsOn(now)}.`;
