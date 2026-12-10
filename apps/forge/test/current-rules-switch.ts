import { CORRECTIONS, RULES_0_7_C2H_CORRECTION, type Correction } from "../src/arena/corrections";

/** The day the simulated publish commit dates the correction (and so the switch). */
export const SWITCH_DATE = "2026-12-01";
/** The draft's date before its publish commit (c091e326 set the real one, 2026-12-09). */
export const DRAFT_DATE = "2026-11-30";

/** Puts the live entry back exactly as it was when `mutate` ran. */
function patchLive(mutate: (c: Correction) => void) {
  const c = CORRECTIONS.find((x) => x.id === RULES_0_7_C2H_CORRECTION)!;
  const saved = structuredClone(c);
  mutate(c);
  return () => {
    for (const k of Object.keys(c)) delete (c as unknown as Record<string, unknown>)[k];
    Object.assign(c, saved);
  };
}

/**
 * Simulates a publish commit of the second rules 0.7 re-score (ADR 0159 am. 4) with other counts or another date:
 * fills the correction's counts, dates it SWITCH_DATE and marks it applied and published (corrections.ts
 * currentRulesLeadOn), with no unfaithful runs unless `extra` gives them. Returns a function that restores the live entry.
 */
export function switchOn(extra: Partial<Correction> = {}) {
  return patchLive((c) => Object.assign(c, { date: SWITCH_DATE, published: true, applied: true, unfaithfulRuns: [], counts: { checked: 72, changed: 0, passToFail: 0, failToPass: 0, events: 1, models: 6, unfaithful: 0, excluded: 0 }, ...extra }));
}

/**
 * The states before the publish commit, for the surfaces that read the live CORRECTIONS (pages, JSON, MCP):
 * "draft" is the entry as it stood on main (unpublished, not applied, no counts, no unfaithful runs, dated 30 Nov);
 * "applied" is after the production apply but before the publish commit (counts and unfaithful runs in, unpublished).
 * Returns a function that restores the live (published) entry.
 */
export function switchOff(stage: "draft" | "applied") {
  return patchLive((c) => {
    Object.assign(c, { date: DRAFT_DATE, published: false, applied: stage === "applied" });
    if (stage === "draft") {
      c.counts = null;
      delete c.unfaithfulRuns;
    }
  });
}

/** The same states as fresh arrays, for the functions that take a `corrections` argument (nothing live is touched). */
export function correctionsAt(stage: "draft" | "applied" | "published"): Correction[] {
  return CORRECTIONS.map((c) => {
    if (c.id !== RULES_0_7_C2H_CORRECTION || stage === "published") return structuredClone(c);
    const x: Correction = { ...structuredClone(c), date: DRAFT_DATE, published: false, applied: stage === "applied" };
    if (stage === "draft") {
      x.counts = null;
      delete x.unfaithfulRuns;
    }
    return x;
  });
}
