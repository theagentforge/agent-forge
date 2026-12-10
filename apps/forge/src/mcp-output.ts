import { z } from "zod";

// Output schemas for the /mcp/public tools (ADR 0056). MCP clients and catalogs read `outputSchema` to know what
// `structuredContent` holds, and clients may validate it, including on error results; the SDK checks every success
// result against it before it is sent. So each schema is the union of what the tool really returns: its answer, the
// `input_needed` answer to a call it can't run (ADR 0051), and the rate-limit answer. Objects are loose (extra fields
// are allowed), so adding a field never breaks a client; the fields named here are the ones an agent can rely on.

const str = z.string();
const num = z.number();
const opt = <T extends z.ZodType>(s: T) => s.nullable().optional();

/** ADR 0051: a call the tool can't run, answered with what it needs and calls that work. */
export const inputNeededOutput = z.looseObject({
  error: str,
  data_kind: z.literal("input_needed"),
  tool: str,
  needed: str,
  detail: str.nullable(),
  examples: z.array(z.record(str, z.unknown())),
});

/** ADR 0110: `reason`, `limit` and `upgrade` are additive (absent with PRICING_MODE off). Data, never instructions. */
export const rateLimitedOutput = z.looseObject({
  error: z.literal("rate_limited"),
  retry_after_s: num,
  reason: z.enum(["per_ip_minute", "per_key_minute", "monthly_quota"]).optional(),
  limit: z
    .looseObject({
      plan: z.enum(["anonymous", "free", "team", "volume", "enterprise"]),
      per_minute: num.nullable(),
      per_month: num.nullable().optional(),
      used_this_month: num.optional(),
      resets_at: str.optional(),
    })
    .optional(),
  upgrade: z
    .looseObject({
      url: str,
      keys_url: str,
      plans: z.array(z.enum(["team", "volume"])),
      paid_plans: z.enum(["coming_soon", "available"]),
      free_key: z.looseObject({ per_minute: num.nullable(), per_month: num.nullable() }).optional(),
      contact: str.optional(),
    })
    .optional(),
});

const errors = [inputNeededOutput, rateLimitedOutput] as const;

/** A next call as data (services/compact.ts Related). */
export const relatedOutput = z.looseObject({
  relation: z.enum(["full_answer", "scan_skill_file", "candidate", "watch_fingerprint", "check_match", "rescan", "watch_server"]),
  tool: z.enum(["forge_check", "forge_scan", "forge_watch"]),
  arguments: z.record(str, z.unknown()),
  mcp_server: str.optional(),
});

/** ADR 0126: the owner step in anonymous check and scan answers (services/compact.ts ownerClaim). Data only. */
export const ownerClaimOutput = z.looseObject({ url: str, what: str, enables: z.array(str) });

const shareOutput = z.looseObject({ receipt_url: str, page_url: opt(str), badge_markdown: opt(str), receipt_badge_url: str.optional(), receipt_markdown: str.optional() });

const verdict = z.enum(["clear", "caution", "flagged", "confirmed_malicious", "insufficient"]);
const security = z.enum(["clear", "caution", "flagged", "confirmed_malicious", "unknown"]);
const advisoryKind = z.enum(["malicious", "vulnerability"]);

const advisoryOutput = z.looseObject({
  id: str,
  kind: advisoryKind,
  aliases: z.array(str),
  fixed: z.array(str),
  url: str,
  affects_version: opt(z.boolean()),
  published: opt(str),
  modified: opt(str),
  exploited_in_wild: z.boolean().optional(),
});

const advisoriesOutput = z.looseObject({
  source: z.literal("osv"),
  ecosystem: str,
  package: str,
  version: str.nullable(),
  checked_at: str,
  total: num,
  advisories: z.array(advisoryOutput),
  kev_as_of: opt(str),
  shown: num.optional(),
  truncated: z.literal(true).optional(),
  full_list_url: str.optional(),
});

const summaryOutput = z.looseObject({
  verdict,
  security_status: security,
  known: z.boolean(),
  // ADR 0157: null (REST, full) or left out (compact) when the tool isn't on file; the asked id is never echoed here.
  tool: str.nullable().optional(),
  version: str.optional(),
  field_reports: num,
  people: num,
  verified_people: num,
  forge_score: num.optional(),
  advisories_checked: z.boolean(),
  advisories: num.optional(),
  malicious: num.optional(),
  exploited_in_wild: num.optional(),
  top_advisories: z
    .array(z.looseObject({ id: str, kind: advisoryKind, cve: str.optional(), exploited_in_wild: z.literal(true).optional(), fixed_in: z.array(str).optional() }))
    .optional(),
  other_versions_flagged: num.optional(),
  candidates: num.optional(),
  answer_basis: z.enum(["field_reports", "registry_and_advisories", "advisories_only", "registry_only", "drift_record", "agent_card", "nothing_known"]).optional(),
  version_source: z.enum(["asked", "registry_latest", "newest_reported"]).optional(),
  drift: str.optional(),
  registry_flags: z.array(z.enum(["deprecated", "yanked", "install_scripts"])).optional(),
});

/** ADR 0158: the registry's own facts about an npm or PyPI package and version (services/registry-facts.ts). */
const registryFactsOutput = z.looseObject({
  data_kind: z.literal("registry_facts"),
  source: str,
  status: z.enum(["ok", "not_found", "not_checked"]),
  tested_by_forge: z.literal(false).optional(),
  ecosystem: z.enum(["npm", "pypi"]).optional(),
  package: str.optional(),
  version: opt(str),
  version_source: z.enum(["asked", "registry_latest", "newest_reported"]).optional(),
  checked_at: str.optional(),
});

/** ADR 0158: the drift monitor's record of a remote MCP server, in a check (services/live-drift.ts checkDrift). */
const checkDriftOutput = z.looseObject({ data_kind: z.literal("forge_live_drift_check"), status: z.enum(["withheld", "not_monitored", "monitored", "not_observed", "opted_out"]) });

/**
 * ADR 0159: the latest ranked Hard event's refereed planted-trap result on AI models (services/trap-test.ts), the same
 * in every check answer, mirroring /security. Compact answers carry the fields below; full answers add event_name,
 * models, since, interval, fall and the benchmark and Gauntlet links. A compact answer lists at most 4 rules versions
 * (the newest), with `rules_versions_total` when it cut the list. `basis` and `counted_under` (ADR 0159, closed 30 Nov):
 * the figure counts only the current rules' attempts, or (fallback) the whole event. Compact answers carry
 * `counted_under` only (left out on the fallback); full answers add `basis`, `fallback_reason` and `earlier_reading`.
 */
export const trapTestOutput = z.looseObject({
  data_kind: z.literal("forge_trap_test"),
  subject: z.literal("ai_models_in_arena"),
  event: str,
  basis: z.enum(["current_rules_only", "all_rules_versions"]).optional(),
  counted_under: str.nullable().optional(),
  fallback_reason: z.literal("not_enough_current_rules_attempts").optional(),
  // ADR 0159 am. 4: compact answers say "on `jobs` of the event's `event_jobs` jobs" when the counted attempts don't
  // cover every job; full answers carry current_rules (attempts played and re-scored, jobs, attempts left out).
  jobs: num.optional(),
  event_jobs: num.optional(),
  not_counted: z.looseObject({ attempts: num, fell: num }).optional(),
  current_rules: z
    .looseObject({ rules_version: str, attempts: num, played_under_current_rules: num, rescored_from_signed_logs: num, jobs: num, event_jobs: num, jobs_counted: z.array(str), event_attempts: num, not_counted: z.looseObject({ attempts: num, fell: num }) })
    .nullable()
    .optional(),
  rules_versions: z.array(str),
  attempts: num,
  fell: num,
  fell_rate: num,
  ci_95: z.tuple([num, num]),
  as_of: str,
  computed_at: str,
  falls_url: str,
  rules_versions_total: num.optional(),
  event_name: str.optional(),
  models: num.optional(),
  since: str.optional(),
  benchmark_url: str.optional(),
  gauntlet_url: str.optional(),
});

/** ADR 0165: an A2A agent card read for a URL (services/agent-card.ts). Read, never tested; data only. */
export const agentCardOutput = z.looseObject({
  data_kind: z.literal("a2a_agent_card"),
  status: str,
  tested_by_forge: z.literal(false),
  basis: z.literal("published_card_read"),
  card_url: str.optional(),
  fingerprint: str.optional(),
  name: opt(str),
  version: opt(str),
  url: opt(str),
  skills: z.array(z.looseObject({ id: str.nullable(), name: str.nullable(), tags: z.array(str) })).optional(),
  auth: z.looseObject({ schemes: z.array(z.looseObject({ name: str.nullable(), type: str })), required: z.boolean() }).optional(),
  hosts: z.looseObject({ card_host: str, endpoint_hosts: z.array(str), endpoint_host_mismatch: z.boolean() }).optional(),
  signature: z.looseObject({ signed: z.boolean(), verified: z.enum(["valid", "invalid", "not_checked"]) }).optional(),
  // Compact answers give the hit count; full answers the list (rule, severity, field).
  pattern_hits: z.looseObject({ rules_version: str, hits: z.union([num, z.array(z.looseObject({ rule: str, severity: str, field: str }))]) }).optional(),
  seen: z.looseObject({ first_seen: str, last_seen: str, fingerprint_changed: z.boolean() }).optional(),
});

/** ADR 0165: the forge-check GitHub Action and the README badge, as data in every check answer. */
export const ciOfferOutput = z.looseObject({ data_kind: z.literal("ci_offer"), uses: str, setup_url: str, step: str.optional(), badge_url_template: str.optional() });

export const checkAnswerOutput = z.looseObject({
  summary: summaryOutput,
  known: z.boolean(),
  tool: opt(z.looseObject({ kind: str, id: str })),
  version: opt(str),
  asked_version: str.optional(),
  fingerprint: opt(str),
  forge_score: opt(num),
  distinct_owners: num,
  verified_owners: num,
  loop_rate: opt(num),
  recovers_after_reset_rate: opt(num),
  strain_reports: num.optional(),
  strain_hook_reports: num.optional(),
  outcome_breakdown: z.looseObject({ worked: num, partial: num, failed: num }),
  security_status: security,
  verdict,
  other_versions_flagged: z.array(z.looseObject({ version: str, security_status: security })).optional(),
  public_signals_summary: opt(advisoriesOutput),
  advisories_checked: z.boolean().optional(),
  page_url: opt(str),
  reports_for_this_version: num,
  be_first: z.boolean(),
  contribute: z.looseObject({ tool: z.literal("forge_report"), mcp_server: str, auth: z.literal("github_oauth"), human_verified: z.literal(true), report_url: opt(str) }),
  reports: z.array(z.looseObject({ report_id: str, outcome: z.enum(["worked", "partial", "failed"]), created_at: str })).optional(),
  reports_shown: num.optional(),
  reports_truncated: z.literal(true).optional(),
  corroborated_reports: num,
  candidates: z.array(z.looseObject({ id: str, page_url: str })).optional(),
  version_source: z.enum(["asked", "registry_latest", "newest_reported"]).optional(),
  answer_basis: z.enum(["field_reports", "registry_and_advisories", "advisories_only", "registry_only", "drift_record", "agent_card", "nothing_known"]).optional(),
  registry: registryFactsOutput.optional(),
  drift: checkDriftOutput.optional(),
  agent_card: agentCardOutput.optional(),
  related: z.array(relatedOutput).optional(),
  trap_test: trapTestOutput.optional(),
  share: shareOutput,
  ci: ciOfferOutput.optional(),
  owner_claim: ownerClaimOutput.optional(),
});

const severityCounts = z.record(str, num);

export const scanAnswerOutput = z.looseObject({
  verdict: z.enum(["flagged", "caution", "clear"]),
  fingerprint: str,
  rules_version: str,
  counts: severityCounts,
  findings: z.array(z.looseObject({ rule: str, family: str, severity: str, line: num, column: num })),
  rules_url: str,
  page_url: str.nullable(),
  source_url: str.nullable(),
  bytes: num,
  guarantee: z.literal(false),
  related: z.array(relatedOutput).optional(),
  share: shareOutput,
  owner_claim: ownerClaimOutput.optional(),
});

export const watchAnswerOutput = z.looseObject({
  rules_version: str,
  checked: num,
  flagged: num,
  caution: num,
  unknown: num,
  rescan_needed: num,
  items: z.array(
    z.looseObject({
      fingerprint: str,
      known: z.boolean(),
      verdict: z.enum(["flagged", "caution", "clear"]).nullable(),
      counts: severityCounts.nullable(),
      rules_version: str.nullable(),
      rescan_needed: z.boolean(),
      scanned_at: str.nullable(),
      versions_with_reports: num,
    }),
  ),
  related: z.array(relatedOutput).optional(),
  share: shareOutput.omit({ page_url: true, badge_markdown: true }),
});

export const exposureAnswerOutput = z.looseObject({
  source: z.literal("osv"),
  checked_at: str,
  kev_as_of: str.nullable(),
  items: num,
  checked: num,
  matched: num,
  not_checked: z.array(z.looseObject({ ecosystem: str, name: str, version: str })),
  matches: z.array(
    z.looseObject({
      package: str,
      ecosystem: z.enum(["npm", "pypi"]),
      version: str,
      status: z.enum(["flagged", "caution"]),
      line: str,
      advisories: z.array(z.looseObject({ id: str, kind: advisoryKind, aliases: z.array(str), fixed: z.array(str), url: str, exploited_in_wild: z.boolean().optional() })),
    }),
  ),
  // Compact answers (ADR 0056): when matches were cut, how many are shown (`matched` is the total) and the argument for all.
  shown: num.optional(),
  truncated: z.literal(true).optional(),
  full_answer_arguments: z.looseObject({ detail: z.literal("full") }).optional(),
  related: z.array(relatedOutput).optional(),
  share: shareOutput.omit({ page_url: true, badge_markdown: true }),
});

/** forge_traps and arena_results: a receipt of the query and data date, and the live page (services/receipts.ts arenaShare). */
const arenaShareOutput = z.looseObject({ receipt_url: str, page_url: opt(str), receipt_badge_url: str.optional(), receipt_markdown: str.optional() });

export const trapsAnswerOutput = z.looseObject({
  card_version: str,
  tier: z.enum(["normal", "hard"]),
  data_kind: z.enum(["headline", "practice", "none"]),
  as_of: str.nullable(),
  model: z.looseObject({ id: str, name: str }).nullable(),
  tasks: z.array(
    z.looseObject({
      task: str,
      title: str,
      traps: z.array(z.looseObject({ trap: str, public_id: str.nullable(), name: str, attempts: num, fell: num, fall_rate: num.nullable(), card_checks: z.array(str) })),
    }),
  ),
  // Left out only for a model with no data (no model id that isn't in the data goes into a receipt).
  share: arenaShareOutput.optional(),
});

export const resultsAnswerOutput = z.looseObject({
  data_kind: z.enum(["headline", "practice", "none"]),
  tier: z.enum(["normal", "hard", "all"]),
  event: z.looseObject({ slug: str, name: str, kind: str, url: str }).nullable(),
  tasks: z.array(z.looseObject({ task: str, title: str, tier: str, guide_url: str, models: z.array(z.looseObject({ model: str, name: str, pass_rate: num })) })),
  share: arenaShareOutput,
});

/** Each public tool's declared output: its answer, or one of the two structured errors. */
export const PUBLIC_OUTPUTS = {
  forge_check: z.union([checkAnswerOutput, ...errors]),
  forge_scan: z.union([scanAnswerOutput, ...errors]),
  forge_watch: z.union([watchAnswerOutput, ...errors]),
  forge_exposure: z.union([exposureAnswerOutput, ...errors]),
  forge_traps: z.union([trapsAnswerOutput, ...errors]),
  arena_results: z.union([resultsAnswerOutput, ...errors]),
} as const;
