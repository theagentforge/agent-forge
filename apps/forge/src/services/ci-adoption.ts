import { and, eq, gte, like, sql } from "drizzle-orm";
import * as t from "../db/schema";
import { getDb } from "./db";
import { day } from "./proof";
import { bump } from "./usage";

// CI as the default way in (ADR 0165). Every check answer carries the forge-check GitHub Action as data (`ci`), /check
// has an "Add to your repo" section, and a README badge (/badge/checked.svg?repo=owner/name) says "checked by The
// Forge", with the date of the repo's last Action run when that run proved itself (a GitHub OIDC token, opt-in with the
// Action's count-repo input). Badge fetches by repo and GitHub-signed Action calls by public repo are internal counts only
// (usage_daily `ci:badge_repo:<repo>` and `ci:action_repo:<repo>`); no public counter reads them.

/** Swapped in tests: where GitHub's OIDC keys are fetched from (services/house.ts verifyActionsToken). */
export const oidcTransport: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) };

export const ACTION_USES = "theagentforge/forge-check@v1";
export const BADGE_PATH = "/badge/checked.svg";
/** Distinct repo keys of each kind kept per day, so made-up names can't grow the table. */
export const REPO_KEYS_PER_DAY = 500;
const LASTRUN_TTL_S = 400 * 86_400;
/** Repos that are ours: never counted as outside adoption. */
const OUR_OWNERS = ["theagentforge"];

export const ACTION_WORKFLOW_YAML = `# .github/workflows/forge-check.yml
name: Forge check
on: [push, pull_request]
permissions:
  contents: read
jobs:
  forge-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: ${ACTION_USES}`;

export interface CiOffer {
  data_kind: "ci_offer";
  kind: "github_action";
  uses: string;
  step: string;
  workflow_path: string;
  setup_url: string;
  /** ADR 0170: the step-by-step guide (full answers only; the compact form keeps its size budget). */
  guide_url: string;
  badge_url_template: string;
  badge_markdown_template: string;
  /** What the badge's last-run date needs: the Action's count-repo input and the id-token permission. */
  badge_date_requires: { action_input: "count-repo: true"; permission: "id-token: write" };
}

/** The Action and the badge, as data for every check answer (never instructions). */
export function ciOffer(origin: string): CiOffer {
  const badge = `${origin}${BADGE_PATH}?repo={owner}/{repo}`;
  return {
    data_kind: "ci_offer",
    kind: "github_action",
    uses: ACTION_USES,
    step: `- uses: ${ACTION_USES}`,
    workflow_path: ".github/workflows/forge-check.yml",
    setup_url: `${origin}/check#add-to-repo`,
    guide_url: `${origin}/guides/github-ci`,
    badge_url_template: badge,
    badge_markdown_template: badgeMarkdownFor(origin, "{owner}/{repo}"),
    badge_date_requires: { action_input: "count-repo: true", permission: "id-token: write" },
  };
}

/** ADR 0165: the compact answers' form (ADR 0056 size budget): what the Action is and where setup and the badge are. */
export const compactCiOffer = (o: CiOffer) => ({ data_kind: o.data_kind, uses: o.uses, setup_url: o.setup_url });

export const badgeMarkdownFor = (origin: string, repo: string) => `[![checked by The Forge](${origin}${BADGE_PATH}?repo=${repo})](${origin}/check?from=badge-checked)`;

const REPO = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/;
/** owner/name in lower case, or null when it isn't a GitHub repository name. */
export function repoName(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (!REPO.test(s)) return null;
  const name = s.split("/")[1]!;
  return name === "." || name === ".." ? null : s;
}
const ours = (repo: string) => OUR_OWNERS.includes(repo.split("/")[0]!);

async function bumpCapped(env: Env, prefix: string, repo: string, now: number) {
  const key = `${prefix}${repo}`;
  const [row] = await getDb(env)
    .select({ n: sql<number>`count(*)`, mine: sql<number>`sum(${t.usageDaily.key} = ${key})` })
    .from(t.usageDaily)
    .where(and(eq(t.usageDaily.day, day(now)), like(t.usageDaily.key, `${prefix}%`)));
  if (!Number(row?.mine ?? 0) && Number(row?.n ?? 0) >= REPO_KEYS_PER_DAY) return false;
  await bump(env, [key], now);
  return true;
}

/** A badge fetch is written to D1 at most once per repo per hour (ADR 0165 review); a KV marker holds the hour. */
export const BADGE_WRITE_EVERY_S = 3_600;

/** Counts a badge fetch for a repo (internal), at most once an hour per repo. Never throws. */
export async function recordBadgeRepo(env: Env, raw: string | null | undefined, now = Date.now()) {
  try {
    const repo = repoName(raw);
    if (!repo || ours(repo)) return false;
    const mark = `ci:badgeseen:${repo}`;
    if (await env.KV.get(mark).catch(() => null)) return false;
    await env.KV.put(mark, "1", { expirationTtl: BADGE_WRITE_EVERY_S }).catch(() => {});
    return await bumpCapped(env, "ci:badge_repo:", repo, now);
  } catch (e) {
    console.error("recordBadgeRepo failed", String(e).slice(0, 120));
    return false;
  }
}

/** Counts one GitHub-signed call from a workflow in a public repo (internal) and keeps its date for the badge. Never throws. */
export async function recordActionRun(env: Env, raw: string, now = Date.now()) {
  try {
    const repo = repoName(raw);
    if (!repo) return null;
    await env.KV.put(`ci:lastrun:${repo}`, day(now), { expirationTtl: LASTRUN_TTL_S }).catch(() => {});
    if (!ours(repo)) await bumpCapped(env, "ci:action_repo:", repo, now);
    return repo;
  } catch (e) {
    console.error("recordActionRun failed", String(e).slice(0, 120));
    return null;
  }
}

/** The UTC day a workflow in the repo last called our Action endpoint (GitHub-signed), or null. */
export async function lastRunDay(env: Pick<Env, "KV">, repo: string | null): Promise<string | null> {
  if (!repo) return null;
  const v = await env.KV.get(`ci:lastrun:${repo}`).catch(() => null);
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/** Badge repos and Action repos over the last 7 and 28 full days (internal: /admin/kpis and the Scout signals). */
export async function ciAdoption(env: Env, now = Date.now()) {
  const yesterday = day(now - 86_400_000);
  const since28 = day(now - 28 * 86_400_000);
  const since7 = day(now - 7 * 86_400_000);
  const rows = await getDb(env)
    .select({ day: t.usageDaily.day, key: t.usageDaily.key, n: t.usageDaily.n })
    .from(t.usageDaily)
    .where(and(gte(t.usageDaily.day, since28), sql`${t.usageDaily.day} <= ${yesterday}`, like(t.usageDaily.key, "ci:%_repo:%")));
  const pick = (prefix: string, since: string) => {
    const by = new Map<string, number>();
    for (const r of rows) if (r.key.startsWith(prefix) && r.day >= since) by.set(r.key.slice(prefix.length), (by.get(r.key.slice(prefix.length)) ?? 0) + r.n);
    const top = [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([repo, n]) => ({ repo, n }));
    return { repos: by.size, fetches_or_runs: [...by.values()].reduce((a, b) => a + b, 0), top };
  };
  return {
    data_kind: "ci_adoption",
    as_of: yesterday,
    definition:
      "Badge repos: distinct repo= values on /badge/checked.svg fetches (README embeds, via GitHub's image proxy; anyone can put any repo name in the link). Action repos: distinct public repositories in which a workflow called our Action endpoint with a GitHub-signed token (opt-in: count-repo: true and id-token: write); runs without it can't be told apart by repo. Badge counts are repo-hours: at most one count per repo per hour. Our own repositories are left out. Internal only.",
    badge_repos: { last_7_days: pick("ci:badge_repo:", since7), last_28_days: pick("ci:badge_repo:", since28) },
    action_public_repos: { last_7_days: pick("ci:action_repo:", since7), last_28_days: pick("ci:action_repo:", since28) },
  };
}
