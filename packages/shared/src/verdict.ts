import { MIN_OWNERS_FOR_SCORE, type CheckSecurity, type CheckVerdict } from "./scoring";

// The verdict strings shared by the website, the CLI and the plugin hook (docs/BRAND.md §5.5, §10).

export type DisplayVerdict = CheckVerdict | "insufficient";

export interface VerdictInput {
  known: boolean;
  tool: { id: string } | null;
  version: string | null;
  forge_score: number | null;
  distinct_owners: number;
  verified_owners: number;
  security_status: CheckSecurity;
  page_url: string | null;
  /** Published advisories (crisis-wave plan C2): the line names the one behind an advisory-based verdict. */
  public_signals_summary?: { advisories: { id: string; kind: string }[]; total?: number } | null;
  /**
   * ADR 0152: false when no advisory source was checked (no npm or PyPI package, or OSV didn't answer). Missing on
   * answers from before the field existed, which are read as checked (the old behaviour).
   */
  advisories_checked?: boolean;
}

/** The advisory id behind an advisory-based verdict: a malicious-package record first. */
export const advisoryIdOf = (c: Pick<VerdictInput, "public_signals_summary">) =>
  c.public_signals_summary?.advisories.find((a) => a.kind === "malicious")?.id ?? c.public_signals_summary?.advisories[0]?.id ?? null;

export const PUNCH: Record<DisplayVerdict, string> = {
  clear: "[F✓]",
  caution: "[F!]",
  flagged: "[F⚑]",
  confirmed_malicious: "[F✕]",
  insufficient: "[F–]",
};

export const VERDICT_WORD: Record<DisplayVerdict, string> = {
  clear: "clear",
  caution: "caution",
  flagged: "flagged",
  confirmed_malicious: "confirmed malicious",
  insufficient: "not enough reports yet",
};

/** "Clear" is only shown once there is a score; before that the honest answer is "not enough reports". */
export function displayVerdict(c: Pick<VerdictInput, "security_status" | "forge_score">): DisplayVerdict {
  if (c.security_status === "unknown") return "insufficient";
  if (c.security_status !== "clear") return c.security_status;
  return c.forge_score === null ? "insufficient" : "clear";
}

/** ADR 0152: added to a clear or not-enough-reports line when `advisories_checked` is false. */
export const ADVISORIES_NOT_CHECKED = "advisories not checked";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Audit 30 Nov (must-fix 5): what the advisory lookup found, for a tool with no field reports, so the line says what
 * the answer's `security_status` and `advisories_checked` say (ADR 0152, ADR 0158). "Checked, nothing found" in words,
 * never "safe". Nothing on an answer from before `advisories_checked` existed (the old line, unchanged).
 */
export function advisoryWords(c: Pick<VerdictInput, "advisories_checked" | "public_signals_summary" | "security_status" | "version">): string | null {
  if (c.advisories_checked === false) return ADVISORIES_NOT_CHECKED;
  if (c.advisories_checked !== true || !c.public_signals_summary) return null;
  const n = c.public_signals_summary.total ?? c.public_signals_summary.advisories.length;
  if (c.security_status === "clear") return c.version ? `advisories checked (OSV): none match ${c.version}` : "advisories checked (OSV): none found";
  if (n > 0 && c.security_status === "unknown") return `${plural(n, "published advisory", "published advisories")} (OSV) for some versions`;
  return null;
}

export function verdictLine(c: VerdictInput): string {
  const v = displayVerdict(c);
  const subject = c.tool ? `${c.tool.id}${c.version ? `@${c.version}` : ""}` : "unknown tool";
  // A published advisory speaks for itself, known tool or not: name it.
  const advisory = advisoryIdOf(c);
  if (advisory && (v === "flagged" || v === "caution") && (!c.known || c.verified_owners === 0))
    return [PUNCH[v], v, `published advisory ${advisory}`, subject, ...(c.page_url ? [c.page_url.replace(/^https?:\/\//, "")] : [])].join(" · ");
  if (!c.known) {
    const adv = advisoryWords(c);
    return [PUNCH.insufficient, "not enough reports yet (0 of 5)", subject, "no field reports yet", ...(adv ? [adv] : [])].join(" · ");
  }
  const parts: string[] = [PUNCH[v]];
  switch (v) {
    case "clear":
      parts.push("clear", `Forge Score ${c.forge_score}`, plural(c.distinct_owners, "independent agent"), subject);
      if (c.advisories_checked === false) parts.push(ADVISORIES_NOT_CHECKED);
      break;
    case "insufficient":
      parts.push(`not enough reports yet (${Math.min(c.distinct_owners, MIN_OWNERS_FOR_SCORE)} of ${MIN_OWNERS_FOR_SCORE})`, subject);
      if (c.advisories_checked === false) parts.push(ADVISORIES_NOT_CHECKED);
      break;
    case "caution":
      parts.push("caution", "security report under review", subject);
      break;
    case "flagged":
      parts.push("flagged", `${plural(c.verified_owners, "independent verified agent")} reported a security issue`, subject);
      break;
    case "confirmed_malicious":
      parts.push("confirmed malicious", subject);
      break;
  }
  if (c.page_url) parts.push(c.page_url.replace(/^https?:\/\//, ""));
  return parts.join(" · ");
}
