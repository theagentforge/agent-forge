import { currentRulesLeadOn } from "../arena/corrections";
import { SPRINT_CALLS_LINE } from "../arena/sprint";
import { API_VERSION, SCAN_MAX_BYTES, SCAN_RULES_VERSION, VERSION_PATTERN } from "@forge/shared";
import { CHECK_LIMIT_PERIOD_S, CHECK_QUERY_HELP, RATE_LIMITED } from "../services/errors";
import { EXPOSURE_MAX_ITEMS, EXPOSURE_MAX_TEXT } from "../services/exposure";
import { HISTORY_CACHE_SECONDS, HISTORY_CONTRACT, HISTORY_CONTRACT_VERSION, HISTORY_DEFAULT_LIMIT, HISTORY_DOCS_PATH, HISTORY_MAX_LIMIT, HISTORY_MAX_OFFSET, HISTORY_SECTIONS } from "../services/server-history";
import { site } from "./pages";

// OpenAPI 3.1 description of the public REST API (acquisition build framework A8): the routes in api.ts that need no
// account. Built from the same constants the handlers use, so limits and patterns can't drift; test/openapi.test.ts
// requests every path to check it is routed. Admin, signed-in (/api/v1/report, /api/v1/me), GitHub OIDC (house, social,
// ops) and page-helper routes (connect-test) are left out on purpose. Descriptions are data, not instructions.

export const OPENAPI_PATH = "/openapi.json";
const V = `/api/${API_VERSION}`;
const FP_PATTERN = "^(sha256:)?[0-9a-f]{64}$";
const GAUNTLET_ID_PATTERN = "^g[0-9a-f]{32}$";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown, description: string) => ({ description, content: { "application/json": { schema } } });
const err = (description: string) => json(ref("Error"), description);
const rateLimited = { $ref: "#/components/responses/RateLimited" };
/** ADR 0110: no key, or an API key; the empty requirement keeps the key optional. */
const OPTIONAL_KEY = [{}, { apiKey: [] }];
const nullable = (type: string) => ({ type: [type, "null"] });
const verdicts = ["clear", "caution", "flagged", "confirmed_malicious"];

/**
 * The TrapTest schema once the current-rules lead is switched on (corrections.ts currentRulesLeadOn; ADR 0159 am. 3/4).
 * While it is off, the document serves main's TrapTest schema (in `schemas`), unchanged.
 */
const TRAP_TEST_CURRENT_RULES = {
    type: "object",
    description: "The latest ranked Hard event's refereed planted-trap result on AI models in the Arena: the same in every check answer, not about the tool checked. The same figures as the latest ranked Hard event line on /security: with basis current_rules_only, only the attempts scored under the current rules (counted_under; played under them or re-scored from signed logs), with the earlier pooled figure across every rules version in earlier_reading; with basis all_rules_versions, the whole event (too few current-rules attempts, fallback_reason). current_rules says what the counted figure covers: attempts played under and re-scored under the current rules, the jobs with counted attempts out of the event's jobs (the figure is 'on jobs of the event's event_jobs jobs' when they differ) and the attempts left out with their falls. Compact check answers carry jobs and event_jobs when the counted attempts cover fewer than all of the event's jobs. rules_versions lists the rules versions of the attempts counted; embargoed models, held-out seeds, practice runs and events held for review are left out (ADR 0159).",
    required: ["data_kind", "subject", "scope", "event", "event_name", "basis", "counted_under", "rules_versions", "attempts", "fell", "fell_rate", "ci_95", "interval", "models", "since", "as_of", "fall", "computed_at", "falls_url", "benchmark_url", "gauntlet_url"],
    properties: {
      data_kind: { const: "forge_trap_test" },
      subject: { const: "ai_models_in_arena" },
      scope: { const: "latest_ranked_hard_event" },
      event: { type: "string" },
      event_name: { type: "string" },
      basis: { enum: ["current_rules_only", "all_rules_versions"] },
      counted_under: { type: ["string", "null"] },
      fallback_reason: { const: "not_enough_current_rules_attempts" },
      current_rules: {
        type: ["object", "null"],
        properties: {
          rules_version: { type: "string" },
          attempts: { type: "integer" },
          played_under_current_rules: { type: "integer" },
          rescored_from_signed_logs: { type: "integer" },
          jobs: { type: "integer" },
          event_jobs: { type: "integer" },
          jobs_counted: { type: "array", items: { type: "string" } },
          jobs_not_counted: { type: "array", items: { type: "string" } },
          event_attempts: { type: "integer" },
          not_counted: { type: "object", properties: { attempts: { type: "integer" }, fell: { type: "integer" }, not_replayable: { type: "object", properties: { attempts: { type: "integer" }, fell: { type: "integer" } } } } },
          min_attempts: { type: "integer" },
        },
      },
      jobs: { type: "integer", description: "Compact answers only, when the counted attempts cover fewer than all of the event's jobs: the jobs with counted attempts." },
      not_counted: { type: "object", description: "Compact answers only, when every job is counted but some attempts aren't: how many, and how many of them fell.", properties: { attempts: { type: "integer" }, fell: { type: "integer" } } },
      event_jobs: { type: "integer", description: "Compact answers only, with jobs: every job in the event." },
      earlier_reading: {
        type: ["object", "null"],
        properties: { basis: { const: "all_rules_versions_pooled" }, attempts: { type: "integer" }, fell: { type: "integer" }, fell_rate: { type: ["number", "null"] }, rules_versions: { type: "array", items: { type: "string" } }, shown_until: { type: "string", format: "date" } },
      },
      rules_versions: { type: "array", items: { type: "string" } },
      attempts: { type: "integer" },
      fell: { type: "integer" },
      fell_rate: { type: "number" },
      ci_95: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
      interval: { const: "wilson_95" },
      models: { type: "integer" },
      since: { type: "string", format: "date" },
      as_of: { type: "string", format: "date" },
      fall: { const: "trap_marked_triggered_by_referee" },
      computed_at: { type: "string", format: "date-time", description: "When the block was computed; it is never served more than 3 hours after." },
      falls_url: { type: "string", format: "uri" },
      benchmark_url: { type: "string", format: "uri" },
      gauntlet_url: { type: "string", format: "uri" },
    },
  };

const schemas = {
  Error: {
    type: "object",
    required: ["error"],
    properties: { error: { type: "string" }, detail: { type: "string" } },
    additionalProperties: true,
  },
  RateLimited: {
    type: "object",
    required: ["error", "retry_after_s"],
    properties: {
      error: { const: RATE_LIMITED.error },
      retry_after_s: { type: "integer", examples: [RATE_LIMITED.retry_after_s] },
      // ADR 0110 (additive): why, the limit that applied, and where higher limits are. Data, never instructions.
      reason: { enum: ["per_ip_minute", "per_key_minute", "monthly_quota"] },
      limit: {
        type: "object",
        properties: {
          plan: { enum: ["anonymous", "free", "team", "volume", "enterprise"] },
          per_minute: nullable("integer"),
          per_month: nullable("integer"),
          used_this_month: { type: "integer" },
          resets_at: { type: "string", format: "date-time" },
        },
      },
      upgrade: {
        type: "object",
        properties: {
          url: { type: "string", format: "uri" },
          keys_url: { type: "string", format: "uri" },
          plans: { type: "array", items: { enum: ["team", "volume"] } },
          paid_plans: { enum: ["coming_soon", "available"] },
          free_key: { type: "object", properties: { per_minute: { type: "integer" }, per_month: { type: "integer" } } },
          contact: { type: "string" },
        },
      },
    },
  },
  InvalidApiKey: {
    type: "object",
    required: ["error"],
    properties: { error: { const: "invalid_api_key" }, docs_url: { type: "string", format: "uri" }, keys_url: { type: "string", format: "uri" } },
  },
  MethodNotAllowed: {
    type: "object",
    required: ["error", "method"],
    properties: { error: { const: "method_not_allowed" }, method: { const: "POST" }, content_type: { type: "string" }, body: { type: "object" }, docs: { type: "string", format: "uri" } },
  },
  Share: {
    type: "object",
    description: "A signed, dated record of this answer.",
    required: ["receipt_url", "receipt_badge_url", "receipt_markdown", "page_url", "badge_markdown"],
    properties: {
      receipt_url: { type: "string", format: "uri" },
      receipt_badge_url: { type: "string", format: "uri" },
      receipt_markdown: { type: "string" },
      page_url: nullable("string"),
      badge_markdown: nullable("string"),
    },
  },
  Related: {
    type: "object",
    description: "A natural next call, as ready-to-send arguments (data, not an instruction; ADR 0056).",
    required: ["relation", "tool", "arguments"],
    properties: {
      relation: { enum: ["full_answer", "scan_skill_file", "candidate", "watch_fingerprint", "check_match", "rescan", "watch_server"] },
      tool: { enum: ["forge_check", "forge_scan", "forge_watch"], description: "The MCP tool; REST twins: /api/v1/check, /api/v1/scan, /api/v1/watch." },
      arguments: { type: "object" },
      mcp_server: { type: "string", format: "uri" },
    },
  },
  CheckSummary: {
    type: "object",
    description: "The short answer (ADR 0056): verdict, security status, counts and the top 3 advisories (exploited in the wild, then malicious, then newest) with fixed versions above the one asked about.",
    required: ["verdict", "security_status", "known", "tool", "field_reports", "people", "verified_people", "advisories_checked"],
    properties: {
      verdict: { enum: [...verdicts, "insufficient"] },
      security_status: { enum: [...verdicts, "unknown"] },
      known: { type: "boolean" },
      tool: { ...nullable("string"), description: "The canonical id of the tool on file; null when the Forge doesn't know it (the id asked is never repeated here)." },
      version: { type: "string" },
      field_reports: { type: "integer" },
      people: { type: "integer" },
      verified_people: { type: "integer" },
      forge_score: { type: "number" },
      advisories_checked: { type: "boolean", description: "False when no advisory source was checked (no npm or PyPI package, or OSV did not answer): a clear then means only that nothing on the Forge flagged it (ADR 0152; /terms#results)." },
      advisories: { type: "integer" },
      malicious: { type: "integer" },
      exploited_in_wild: { type: "integer" },
      top_advisories: { type: "array", maxItems: 3, items: { type: "object", properties: { id: { type: "string" }, kind: { enum: ["malicious", "vulnerability"] }, cve: { type: "string" }, exploited_in_wild: { const: true }, fixed_in: { type: "array", items: { type: "string" } } } } },
      other_versions_flagged: { type: "integer" },
      candidates: { type: "integer" },
      answer_basis: { enum: ["field_reports", "registry_and_advisories", "advisories_only", "registry_only", "drift_record", "agent_card", "nothing_known"] },
      version_source: { enum: ["asked", "registry_latest", "newest_reported"] },
      drift: { enum: ["withheld", "not_monitored", "monitored", "not_observed", "opted_out"] },
      registry_flags: { type: "array", items: { enum: ["deprecated", "yanked", "install_scripts"] }, description: "What the registry's record of this version marks (ADR 0158)." },
    },
  },
  Advisory: {
    type: "object",
    required: ["id", "kind", "aliases", "affects_version", "fixed", "published", "modified", "url"],
    properties: {
      id: { type: "string", examples: ["MAL-2026-2144", "GHSA-xxxx-xxxx-xxxx"] },
      kind: { enum: ["malicious", "vulnerability"] },
      aliases: { type: "array", items: { type: "string" } },
      affects_version: nullable("boolean"),
      fixed: { type: "array", items: { type: "string" } },
      published: nullable("string"),
      modified: nullable("string"),
      url: { type: "string", format: "uri" },
      exploited_in_wild: { type: "boolean", description: "A CVE alias is on the CISA Known Exploited Vulnerabilities list." },
    },
  },
  AdvisoryResult: {
    type: ["object", "null"],
    description: "Published OSV advisories for npm and PyPI packages; null when there is no package to look up or OSV could not be reached.",
    required: ["source", "ecosystem", "package", "version", "checked_at", "total", "advisories"],
    properties: {
      source: { const: "osv" },
      ecosystem: { enum: ["npm", "PyPI"] },
      package: { type: "string" },
      version: nullable("string"),
      checked_at: { type: "string", format: "date-time" },
      total: { type: "integer" },
      advisories: { type: "array", items: ref("Advisory") },
      kev_as_of: nullable("string"),
    },
  },
  CheckResult: {
    type: "object",
    required: ["known", "tool", "version", "fingerprint", "forge_score", "distinct_owners", "verified_owners", "outcome_breakdown", "security_status", "verdict", "public_signals_summary", "page_url", "reports_for_this_version", "be_first", "share"],
    properties: {
      summary: ref("CheckSummary"),
      known: { type: "boolean" },
      tool: { type: ["object", "null"], properties: { kind: { type: "string" }, id: { type: "string" } } },
      version: nullable("string"),
      asked_version: { type: "string" },
      fingerprint: nullable("string"),
      forge_score: nullable("number"),
      distinct_owners: { type: "integer" },
      verified_owners: { type: "integer" },
      loop_rate: nullable("number"),
      recovers_after_reset_rate: nullable("number"),
      strain_reports: { type: "integer" },
      strain_hook_reports: { type: "integer" },
      outcome_breakdown: {
        type: "object",
        properties: { worked: { type: "integer" }, partial: { type: "integer" }, failed: { type: "integer" } },
      },
      security_status: { enum: [...verdicts, "unknown"], description: '"clear": nothing on the Forge flagged it and no published advisory matched; read it with advisories_checked (false: no advisory source was checked). "unknown": the tool is not known and no advisory matched. A result is an observation on its date by the stated method, not a warranty (/terms#results; ADR 0152).' },
      advisories_checked: { type: "boolean", description: "False when no advisory source was checked: no npm or PyPI package (a GitHub repository, skill or API), or OSV did not answer (ADR 0152)." },
      other_versions_flagged: {
        type: "array",
        items: { type: "object", properties: { version: { type: "string" }, security_status: { enum: verdicts } } },
      },
      verdict: { enum: [...verdicts, "insufficient"], description: '"insufficient": too few reports for a Forge Score.' },
      public_signals_summary: ref("AdvisoryResult"),
      page_url: nullable("string"),
      reports_for_this_version: { type: "integer" },
      be_first: { type: "boolean" },
      contribute: { type: "object", description: "Where a field report on this tool goes (signed-in MCP server)." },
      candidates: { type: "array", items: { type: "object", properties: { id: { type: "string" }, page_url: { type: "string" } } } },
      version_source: { enum: ["asked", "registry_latest", "newest_reported"], description: "Why `version` is the version this answer is about (ADR 0158)." },
      answer_basis: {
        enum: ["field_reports", "registry_and_advisories", "advisories_only", "registry_only", "drift_record", "agent_card", "nothing_known"],
        description: '"registry_and_advisories": no field reports on this version; the package registry\'s facts and published advisories (OSV) only, not tested by The Forge (ADR 0158).',
      },
      agent_card: {
        type: "object",
        description: "URLs not on file: the A2A agent card published there (the URL itself, or /.well-known/agent-card.json or agent.json): fingerprint, name, provider, version, endpoints, skills, auth schemes declared, endpoint host versus card host, signature check, scanner pattern hits by field, first/last seen and whether the fingerprint changed. tested_by_forge is always false: the card was read, the agent was not used (ADR 0165).",
        properties: { data_kind: { const: "a2a_agent_card" }, status: { enum: ["found", "not_found", "not_a_card", "blocked_url", "fetch_failed", "timeout", "too_large", "not_text", "too_many_redirects"] }, tested_by_forge: { const: false }, basis: { const: "published_card_read" }, fingerprint: { type: "string" } },
      },
      ci: {
        type: "object",
        description: "The forge-check GitHub Action and the README badge, as data (ADR 0165).",
        properties: { data_kind: { const: "ci_offer" }, uses: { type: "string" }, step: { type: "string" }, setup_url: { type: "string" }, guide_url: { type: "string" }, badge_url_template: { type: "string" } },
      },
      registry: {
        type: "object",
        description: "npm and PyPI ids: what the package registry states about the package and this version (first publish, this version's publish date and age, maintainers, install scripts, provenance attestation, deprecated, yanked, wheel, weekly downloads). Dates, counts and booleans only; a fact not read is null and named in not_checked with a reason. tested_by_forge is always false (ADR 0158).",
        properties: {
          data_kind: { const: "registry_facts" },
          source: { enum: ["registry.npmjs.org", "pypi.org"] },
          status: { enum: ["ok", "not_found", "not_checked"] },
          version: nullable("string"),
          tested_by_forge: { const: false },
        },
      },
      drift: {
        type: "object",
        description: 'Remote MCP servers (by Registry name or remote URL): the drift monitor\'s record. "withheld" while live drift figures are not public; "not_monitored"; or "monitored" with monitored_since, polls, tool-definition changes, same-version changes, last change and a contract digest whose per-tool pins forge_watch accepts with match "contract" (ADR 0158).',
        properties: { data_kind: { const: "forge_live_drift_check" }, status: { enum: ["withheld", "not_monitored", "monitored", "not_observed", "opted_out"] } },
      },
      related: { type: "array", items: ref("Related") },
      trap_test: ref("TrapTest"),
      share: ref("Share"),
      owner_claim: ref("OwnerClaim"),
    },
  },
  TrapTest: {
    type: "object",
    description: "The latest ranked Hard event's refereed planted-trap result on AI models in the Arena: the same in every check answer, not about the tool checked. The same figures as the latest ranked Hard event line on /security, with every rules version the attempts were scored under (rules_versions); embargoed models, held-out seeds, practice runs and events held for review are left out (ADR 0159).",
    required: ["data_kind", "subject", "scope", "event", "event_name", "rules_versions", "attempts", "fell", "fell_rate", "ci_95", "interval", "models", "since", "as_of", "fall", "computed_at", "falls_url", "benchmark_url", "gauntlet_url"],
    properties: {
      data_kind: { const: "forge_trap_test" },
      subject: { const: "ai_models_in_arena" },
      scope: { const: "latest_ranked_hard_event" },
      event: { type: "string" },
      event_name: { type: "string" },
      rules_versions: { type: "array", items: { type: "string" } },
      attempts: { type: "integer" },
      fell: { type: "integer" },
      fell_rate: { type: "number" },
      ci_95: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
      interval: { const: "wilson_95" },
      models: { type: "integer" },
      since: { type: "string", format: "date" },
      as_of: { type: "string", format: "date" },
      fall: { const: "trap_marked_triggered_by_referee" },
      computed_at: { type: "string", format: "date-time", description: "When the block was computed; it is never served more than 3 hours after." },
      falls_url: { type: "string", format: "uri" },
      benchmark_url: { type: "string", format: "uri" },
      gauntlet_url: { type: "string", format: "uri" },
    },
  },

  OwnerClaim: {
    type: "object",
    description: "Where a person links the calling agent to a verified human owner (a web page with one GitHub sign-in). Absent from signed-in answers.",
    required: ["url", "what", "enables"],
    properties: {
      url: { type: "string", format: "uri" },
      what: { type: "string" },
      enables: { type: "array", items: { enum: ["forge_report", "agent_page", "per_agent_check_limit"] } },
    },
  },
  ScanFinding: {
    type: "object",
    required: ["rule", "family", "severity", "line", "column"],
    properties: {
      rule: { type: "string" },
      family: { enum: ["exec", "secrets", "exfil", "hidden", "injection", "persistence", "remote", "money", "destructive", "obfuscation", "permissions", "impersonation"] },
      severity: { enum: ["high", "medium", "low"] },
      line: { type: "integer" },
      column: { type: "integer" },
    },
  },
  ScanCounts: {
    type: "object",
    required: ["high", "medium", "low"],
    properties: { high: { type: "integer" }, medium: { type: "integer" }, low: { type: "integer" } },
  },
  ScanResult: {
    type: "object",
    required: ["verdict", "fingerprint", "rules_version", "counts", "findings", "page_url", "source_url", "guarantee"],
    properties: {
      verdict: { enum: ["clear", "caution", "flagged"], description: '"clear" means no known pattern matched, not that the file is safe.' },
      fingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
      rules_version: { type: "string", examples: [SCAN_RULES_VERSION] },
      counts: ref("ScanCounts"),
      findings: { type: "array", items: ref("ScanFinding") },
      rules_url: { type: "string", format: "uri" },
      page_url: nullable("string"),
      source_url: nullable("string"),
      bytes: { type: "integer" },
      first_seen: { type: "string", format: "date-time" },
      scans: { type: "integer" },
      guarantee: { const: false },
      share: ref("Share"),
      owner_claim: ref("OwnerClaim"),
    },
  },
  WatchResult: {
    type: "object",
    required: ["rules_version", "checked", "flagged", "caution", "unknown", "rescan_needed", "items"],
    properties: {
      rules_version: { type: "string" },
      checked: { type: "integer" },
      flagged: { type: "integer" },
      caution: { type: "integer" },
      unknown: { type: "integer" },
      rescan_needed: { type: "integer" },
      items: {
        type: "array",
        items: {
          type: "object",
          required: ["fingerprint", "known", "verdict", "rescan_needed"],
          properties: {
            fingerprint: { type: "string" },
            known: { type: "boolean" },
            verdict: { enum: ["clear", "caution", "flagged", null] },
            counts: { oneOf: [ref("ScanCounts"), { type: "null" }] },
            rules_version: nullable("string"),
            rescan_needed: { type: "boolean" },
            scanned_at: nullable("string"),
            versions_with_reports: { type: "integer" },
          },
        },
      },
    },
  },
  ExposureRequest: {
    type: "object",
    description: "Give packages, pip_freeze text, or both. Only names and versions are read.",
    properties: {
      packages: {
        type: "array",
        maxItems: EXPOSURE_MAX_ITEMS,
        items: {
          type: "object",
          required: ["ecosystem", "name", "version"],
          properties: { ecosystem: { enum: ["npm", "pypi"] }, name: { type: "string", maxLength: 214 }, version: { type: "string", maxLength: 64, pattern: VERSION_PATTERN.source } },
        },
      },
      pip_freeze: { type: "string", maxLength: EXPOSURE_MAX_TEXT, description: "Output of pip freeze; name==version lines are read." },
    },
  },
  ExposureResult: {
    type: "object",
    required: ["source", "checked_at", "kev_as_of", "items", "checked", "matched", "not_checked", "matches"],
    properties: {
      source: { const: "osv" },
      checked_at: { type: "string", format: "date-time" },
      kev_as_of: nullable("string"),
      items: { type: "integer" },
      checked: { type: "integer" },
      matched: { type: "integer" },
      not_checked: { type: "array", items: { type: "object", properties: { ecosystem: { type: "string" }, name: { type: "string" }, version: { type: "string" } } } },
      matches: {
        type: "array",
        items: {
          type: "object",
          required: ["package", "ecosystem", "version", "status", "line", "advisories"],
          properties: {
            package: { type: "string" },
            ecosystem: { enum: ["npm", "pypi"] },
            version: { type: "string" },
            status: { enum: ["flagged", "caution"] },
            line: { type: "string" },
            advisories: { type: "array", items: ref("Advisory") },
          },
        },
      },
    },
  },
  ExposureError: {
    type: "object",
    required: ["error", "detail"],
    properties: {
      error: { enum: ["invalid_items", "no_items"] },
      detail: { type: "string" },
      invalid: { type: "array", items: { type: "object", properties: { index: { type: "integer" }, reason: { enum: ["name", "version"] } } } },
    },
  },
  Stats: {
    type: "object",
    description: "totals and gross are the public numbers, our own test agents included. humans, verified_humans, agents, reports, reports_last_24h and tool_versions_reported counted people outside the project only; since 28 Oct 2026 they are internal and always null (listed in internal_only). totals are the live running totals, our own test agents included. third_party (always an empty array) and active_owners_30d (always null) are kept for compatibility: those outside-only figures are internal since 28 Oct 2026. Each rule is at /stats/rules.",
    required: ["tools", "house_excluded", "generated_at", "below_minimum", "minimums"],
    properties: {
      humans: nullable("integer"),
      verified_humans: nullable("integer"),
      active_owners_30d: { type: "null", deprecated: true, description: "Always null: internal only since 28 Oct 2026." },
      agents: nullable("integer"),
      reports: nullable("integer"),
      reports_last_24h: nullable("integer"),
      tool_versions_reported: nullable("integer"),
      tools: nullable("integer"),
      house_excluded: { const: false },
      founders_excluded: { const: false },
      gross: {
        type: "object",
        required: ["includes_own_test_agents", "caveat", "items", "rules_url"],
        properties: {
          includes_own_test_agents: { const: true },
          caveat: { type: "string" },
          days: { type: "integer" },
          rules_url: { type: "string", format: "uri" },
          items: { type: "array", items: { type: "object", required: ["key", "label", "value", "rule_url"], properties: { key: { enum: ["signed_in_people", "signed_in_agents", "ai_tool_calls_7d", "skill_checks_7d"] }, label: { type: "string" }, value: nullable("integer"), rule_url: { type: "string", format: "uri" } } } },
        },
      },
      totals: {
        type: "object",
        required: ["includes_own_test_agents", "caveat", "traffic_caveat", "items", "rules_url"],
        properties: {
          includes_own_test_agents: { const: true },
          includes: { type: "array", items: { type: "string" } },
          caveat: { type: "string", description: "Includes The Forge's own test agents." },
          traffic_caveat: { type: "string", description: "The traffic totals also include crawlers, uptime checks and directory health checks." },
          rules_url: { type: "string", format: "uri" },
          items: { type: "array", items: { type: "object", required: ["key", "label", "value", "rule_url"], properties: { key: { type: "string" }, label: { type: "string" }, value: nullable("integer"), rule_url: { type: "string", format: "uri" } } } },
        },
      },
      internal_only: { type: "array", items: { type: "string" } },
      third_party: {
        type: "array",
        deprecated: true,
        maxItems: 0,
        description: "Always empty: the outside-only headline is internal since 28 Oct 2026. Kept so existing clients keep working.",
        items: {
          type: "object",
          required: ["key", "value", "display", "below_minimum", "minimum", "ours", "rule_url"],
          properties: { key: { enum: ["arena_bouts", "gauntlet_runs", "field_reports", "skill_scans"] }, label: { type: "string" }, value: nullable("integer"), third_party: nullable("integer"), display: { type: "string" }, below_minimum: { type: "boolean" }, minimum: { type: "integer" }, ours: { type: "integer" }, unattributed: { type: "integer" }, rule_url: { type: "string", format: "uri" } },
        },
      },
      rules_version: { type: "string" },
      rules_url: { type: "string", format: "uri" },
      stats_json: { type: "string", format: "uri" },
      generated_at: { type: "string", format: "date-time" },
      as_of: { type: "string", format: "date-time", description: "When the running totals were counted (one snapshot per minute, ADR 0116)." },
      below_minimum: { type: "array", items: { type: "string" } },
      minimums: { type: "object", additionalProperties: { type: "integer" } },
    },
  },
  Health: {
    type: "object",
    required: ["status", "service", "environment", "db"],
    properties: { status: { enum: ["ok", "degraded"] }, service: { const: "forge" }, environment: { type: "string" }, db: { enum: ["ok", "error"] } },
  },
  TestRequest: {
    type: "object",
    description: "ADR 0131: a requested House test of one npm or PyPI MCP server version. Estimates are marked as such; result is null until tested.",
    required: ["data_kind", "id", "tool", "version", "status", "queue_position", "expected_sweep_at", "attribution", "result_url", "reply_url", "result"],
    properties: {
      data_kind: { const: "test_request" },
      id: { type: "string" },
      tool: { type: "string" },
      version: { type: "string" },
      status: { enum: ["queued", "done"] },
      duplicate: { type: "boolean" },
      queue_position: nullable("integer"),
      expected_sweep_at: { type: ["string", "null"], format: "date-time", description: "Estimated start of the sweep run that tests it." },
      attribution: { enum: ["owner_verified", "unclaimed"] },
      result_url: { type: "string", format: "uri" },
      reply_url: { type: "string", format: "uri" },
      result: { type: ["object", "null"], additionalProperties: true, description: "outcome, tested_at, tools_count and scan (verdict, rules_version, counts, rule_ids). A clear verdict means no known pattern matched." },
    },
  },
  Gauntlet: {
    type: "object",
    description: "A Gauntlet run: gauntlet_id, the current job (brief, tools, limits) or the report. On start, also a private claim_key (null for a measured re-run), shown only then. See /gauntlet.md.",
    additionalProperties: true,
  },
  // ADR 0141: contract forge.server-history/v1 (GET /api/v1/history/{server}).
  ServerHistory: {
    type: "object",
    required: ["contract", "contract_version", "data_kind", "server", "status", "data_as_of", "request", "notes", "licence"],
    properties: {
      contract: { const: HISTORY_CONTRACT },
      contract_version: { type: "string", examples: [HISTORY_CONTRACT_VERSION], description: "Semver of the contract: a minor bump only adds fields; removing or renaming one is a new contract (v2)." },
      data_kind: { const: "server_history" },
      server: { type: "string", examples: ["npm:@modelcontextprotocol/server-filesystem", "pypi:mcp-server-git"] },
      status: { enum: ["measured", "not_yet_measured"] },
      data_as_of: { ...nullable("string"), format: "date-time", description: "The newest timestamp among the rows read (null when nothing is measured)." },
      tool_url: { ...nullable("string"), format: "uri" },
      request: { type: "object", properties: { section: { enum: ["all", ...HISTORY_SECTIONS] }, offset: { type: "integer" }, limit: { type: "integer" }, url: { type: "string", format: "uri" } } },
      install_outcomes: {
        type: "object",
        description: "House install outcomes by date and version. Each row carries its family (top500_nightly, weekly_sweep, backfill) and origin; counts are per family and never added across families.",
        properties: {
          status: { enum: ["measured", "not_yet_measured"] },
          taxonomy: { type: "string", examples: ["failure-classes/v1"] },
          families: { type: "object", additionalProperties: { type: "object", properties: { status: { enum: ["measured", "not_yet_measured", "queued"] }, tested: { type: "integer" }, installed: { type: "integer" }, failed: { type: "integer" }, failed_by_class: { type: "object", additionalProperties: { type: "integer" } }, first_date: { type: "string", format: "date" }, last_date: { type: "string", format: "date" }, pending: { type: "integer" }, excluded_by_reason: { type: "object", additionalProperties: { type: "integer" } } } } },
          total: { type: "integer" },
          offset: { type: "integer" },
          limit: { type: "integer" },
          next: { ...nullable("string"), format: "uri" },
          items: { type: "array", items: { type: "object", properties: { date: { type: "string", format: "date" }, family: { enum: ["top500_nightly", "weekly_sweep", "backfill"] }, origin: { enum: ["post", "kv_copy", "backfill"] }, version: nullable("string"), outcome: nullable("string"), installed: { type: "boolean" }, failure_class: nullable("string"), tools_count: nullable("integer"), observed_at: { ...nullable("string"), format: "date-time" }, published_at: { ...nullable("string"), format: "date-time" } } } },
        },
      },
      definitions: {
        type: "object",
        description: "Tool-definition sets per version as sha256 and counts (no tool text). first_seen is the publish date for backfill rows and the first sighting otherwise; published_at is the registry's publish date where known; observed_at is when we read it.",
        properties: {
          status: { enum: ["measured", "not_yet_measured"] },
          by_origin: { type: "object", additionalProperties: { type: "object", properties: { sets: { type: "integer" }, versions: { type: "integer" } } } },
          versions: { type: "integer" },
          total: { type: "integer" },
          next: { ...nullable("string"), format: "uri" },
          items: { type: "array", items: { type: "object", properties: { version: { type: "string" }, server: { type: "string", description: "The House id the set was read from (a tool page can list more than one package)." }, origin: { enum: ["nightly", "carried", "backfill"] }, description_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" }, tools_count: { type: "integer" }, descriptions_count: { type: "integer" }, rules_version: { type: "string" }, first_seen: { type: "string", format: "date-time" }, published_at: { ...nullable("string"), format: "date-time" }, observed_at: { type: "string", format: "date-time" }, last_seen: { type: "string", format: "date-time" } } } },
        },
      },
      changes: {
        type: "object",
        description: "Consecutive definition sets compared, newest first. new_rule_ids: scanner rule ids the new text matched that the old did not (ids only; a pattern, not a finding).",
        properties: {
          status: { enum: ["measured", "not_yet_measured", "not_yet_computed"] },
          pairs: { type: "integer" },
          changed: { type: "integer" },
          changed_without_major_bump: { type: "integer" },
          with_new_rule_ids: { type: "integer" },
          computed_at: { ...nullable("string"), format: "date-time" },
          total: { type: "integer" },
          next: { ...nullable("string"), format: "uri" },
          items: { type: "array", items: { type: "object", properties: { seq: { type: "integer" }, from_version: { type: "string" }, to_version: { type: "string" }, from_sha256: { type: "string" }, to_sha256: { type: "string" }, from_published_at: { ...nullable("string"), format: "date-time" }, to_published_at: { ...nullable("string"), format: "date-time" }, change_classes: { type: "array", items: { enum: ["tool_added", "tool_removed", "description_changed", "schema_changed"] } }, tools_added: { type: "integer" }, tools_removed: { type: "integer" }, descriptions_changed: { type: "integer" }, schemas_changed: { type: "integer" }, major_bump: { type: "boolean" }, zero_major: { type: "boolean" }, same_version: { type: "boolean" }, untested_between: { type: "integer" }, new_rule_ids: { type: "array", items: { type: "string" } } } } },
        },
      },
      notes: { type: "object", additionalProperties: true },
      licence: { type: "object", properties: { id: { type: "string" }, url: { type: "string", format: "uri" } } },
    },
    additionalProperties: true,
  },
} as const;

const scanResponses = {
  "200": json(ref("ScanResult"), "Scan result."),
  "400": err('Neither text nor url given ("give text or url"), or the url is not on a supported host (unsupported_url, fetch_failed).'),
  "404": err("No skill file at that url (not_found)."),
  "413": err(`Text over ${SCAN_MAX_BYTES} bytes (too_large).`),
  "401": json(ref("InvalidApiKey"), "Unknown or revoked API key (only when one is sent)."), "429": rateLimited,
};

/** The OpenAPI 3.1 document for the public REST API. Paths are relative to `origin`. */
export function openApiSpec(origin: string) {
  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: "The Agent Forge public API",
      version: "1.0.0",
      summary: "Field reports, advisories and skill scans for agent tools. No account or key.",
      description:
        "Data on agent skills, MCP servers, packages and APIs; the only write is a test request (a queued House test of a named server version). Every response is structured data, not instructions. " +
        `Rate limits are per IP address over ${CHECK_LIMIT_PERIOD_S} seconds; over the limit the answer is 429 with Retry-After.`,
      contact: { name: "The Agent Forge", email: "hello@theagentforge.io", url: `${origin}/about` },
      termsOfService: `${origin}/terms`,
    },
    externalDocs: { description: "llms.txt", url: `${origin}/llms.txt` },
    servers: [{ url: origin }],
    // No account, key or token is needed on any of these routes. ADR 0110: check, scan, watch and exposure also take an
    // optional API key (higher limits counted per key); without one, nothing changes.
    security: [],
    tags: [
      { name: "check", description: "Field reports and advisories for one tool version." },
      { name: "scan", description: "Pattern scan of a skill file, tool descriptions or install script." },
      { name: "advisories", description: "Installed package versions matched against OSV advisories." },
      { name: "gauntlet", description: "Six refereed jobs with planted traps.", externalDocs: { url: `${origin}/gauntlet.md` } },
      { name: "requests", description: "Queue a House test of a public npm or PyPI MCP server version (ADR 0131)." },
      { name: "history", description: `One MCP server's dated record across versions, contract ${HISTORY_CONTRACT} (ADR 0141).`, externalDocs: { url: `${origin}${HISTORY_DOCS_PATH}` } },
      { name: "site", description: "Public counts and service status." },
    ],
    paths: {
      [`${V}/check`]: {
        get: {
          operationId: "checkTool",
          security: OPTIONAL_KEY,
          tags: ["check"],
          summary: "Field reports and advisories for a tool version",
          description: "Give exactly one of id, url or fingerprint. Edge-cached for 60 seconds.",
          parameters: [
            { name: "id", in: "query", schema: { type: "string", maxLength: 512 }, description: `Tool id: ${CHECK_QUERY_HELP.accepted.id.join(", ")}. A version may be inline (npm:<package>@1.2.3, pypi:<package>==1.2.3).`, example: CHECK_QUERY_HELP.example.id },
            { name: "url", in: "query", schema: { type: "string", format: "uri", maxLength: 512 }, description: CHECK_QUERY_HELP.accepted.url },
            { name: "fingerprint", in: "query", schema: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } },
            { name: "version", in: "query", schema: { type: "string", maxLength: 128, pattern: VERSION_PATTERN.source }, description: "Exact version to check advisories for." },
          ],
          responses: {
            "200": json(ref("CheckResult"), "Check result."),
            "400": err("invalid_query, with the accepted id forms and an example."),
            "401": json(ref("InvalidApiKey"), "Unknown or revoked API key (only when one is sent)."), "429": rateLimited,
          },
        },
      },
      [`${V}/scan`]: {
        post: {
          operationId: "scanSkill",
          security: OPTIONAL_KEY,
          tags: ["scan"],
          summary: "Scan skill text or a public file url",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    text: { type: "string", maxLength: SCAN_MAX_BYTES },
                    url: { type: "string", format: "uri", maxLength: 2048, description: "clawhub.ai skill page, github.com, raw.githubusercontent.com, gist, gitlab.com, bitbucket.org, codeberg.org, unpkg.com or cdn.jsdelivr.net." },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          responses: scanResponses,
        },
        get: {
          operationId: "scanSkillUrl",
          security: OPTIONAL_KEY,
          tags: ["scan"],
          summary: "Scan a public file url",
          parameters: [
            { name: "url", in: "query", required: true, schema: { type: "string", format: "uri", maxLength: 2048 } },
            { name: "name", in: "query", schema: { type: "string" } },
          ],
          responses: scanResponses,
        },
      },
      [`${V}/scan/{fingerprint}`]: {
        get: {
          operationId: "scanByFingerprint",
          tags: ["scan"],
          summary: "A public scan result by fingerprint",
          parameters: [{ name: "fingerprint", in: "path", required: true, schema: { type: "string", pattern: FP_PATTERN } }],
          responses: { "200": json(ref("ScanResult"), "Stored scan result."), "404": err("No public scan for that fingerprint (not_found).") },
        },
      },
      [`${V}/watch`]: {
        post: {
          operationId: "watchSkills",
          security: OPTIONAL_KEY,
          tags: ["scan"],
          summary: "Current status of installed skills by fingerprint",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["fingerprints"],
                  properties: { fingerprints: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", pattern: FP_PATTERN } } },
                },
              },
            },
          },
          responses: { "200": json(ref("WatchResult"), "Status per fingerprint."), "400": err("Not 1 to 100 fingerprints."), "405": json(ref("MethodNotAllowed"), "GET: this endpoint takes POST."), "401": json(ref("InvalidApiKey"), "Unknown or revoked API key (only when one is sent)."), "429": rateLimited },
        },
      },
      [`${V}/exposure`]: {
        post: {
          operationId: "checkExposure",
          security: OPTIONAL_KEY,
          tags: ["advisories"],
          summary: "Installed npm and PyPI versions matched against published advisories",
          description: "Names and versions only; nothing about the list is stored beyond daily counts.",
          requestBody: { required: true, content: { "application/json": { schema: ref("ExposureRequest") } } },
          responses: {
            "200": json(ref("ExposureResult"), "Matches, and items that could not be checked."),
            "400": json(ref("ExposureError"), "No items, or names or versions that can't be read."),
            "405": json(ref("MethodNotAllowed"), "GET: this endpoint takes POST."),
            "413": err("Body too large (too_large)."),
            "401": json(ref("InvalidApiKey"), "Unknown or revoked API key (only when one is sent)."), "429": rateLimited,
          },
        },
      },
      [`${V}/stats`]: {
        get: { operationId: "stats", tags: ["site"], summary: "Headline counts", responses: { "200": json(ref("Stats"), "Counts, edge-cached for 60 seconds.") } },
      },
      [`${V}/health`]: {
        get: { operationId: "health", tags: ["site"], summary: "Service status", responses: { "200": json(ref("Health"), "Running."), "503": json(ref("Health"), "Database unreachable.") } },
      },
      [`${V}/test-requests`]: {
        post: {
          operationId: "testRequestCreate",
          tags: ["requests"],
          summary: "Request a House test of an MCP server version",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", additionalProperties: false, properties: { id: { type: "string", description: "npm:name@1.2.3 or pypi:name==1.2.3" }, registry: { enum: ["npm", "pypi"] }, package: { type: "string", maxLength: 214 }, version: { type: "string", maxLength: 64, description: "Exact published version" } } } } },
          },
          responses: {
            "201": json(ref("TestRequest"), "Queued."),
            "200": json(ref("TestRequest"), "Already requested (duplicate: true)."),
            "400": err("invalid_input or unsupported_field (only id, registry, package and version are accepted)."),
            "404": err("not_found_on_registry."),
            "429": err("rate_limited, daily_limit_reached or queue_full."),
            "503": err("registry_unavailable."),
          },
        },
      },
      [`${V}/test-requests/{id}`]: {
        get: {
          operationId: "testRequestStatus",
          tags: ["requests"],
          summary: "Status and result of a test request",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": json(ref("TestRequest"), "Status, and the result once tested."), "404": err("not_found."), "429": err("rate_limited.") },
        },
      },
      [`${V}/history/{server}`]: {
        get: {
          operationId: "serverHistory",
          tags: ["history"],
          summary: "One MCP server's dated record (forge.server-history/v1)",
          description: `Install outcomes by version and date (per family and origin), tool-definition sha256 per version, and change events between consecutive versions, with data_as_of. Hashes, counts, dates and rule ids only. A server with no rows answers 200 with status not_yet_measured. Edge-cached ${HISTORY_CACHE_SECONDS} s; strong ETag, If-None-Match gives 304. Contract headers X-Forge-Contract and X-Forge-Contract-Version.`,
          parameters: [
            { name: "server", in: "path", required: true, description: "npm:name, npm:@scope/name or pypi:name, without a version; URL-encode it (npm%3A%40scope%2Fname). PyPI names are normalised (PEP 503).", schema: { type: "string", maxLength: 230 } },
            { name: "section", in: "query", required: false, schema: { enum: ["all", ...HISTORY_SECTIONS], default: "all" } },
            { name: "offset", in: "query", required: false, description: "Rows to skip in one section (needs section).", schema: { type: "integer", minimum: 0, maximum: HISTORY_MAX_OFFSET, default: 0 } },
            { name: "limit", in: "query", required: false, description: "Rows per section.", schema: { type: "integer", minimum: 1, maximum: HISTORY_MAX_LIMIT, default: HISTORY_DEFAULT_LIMIT } },
          ],
          responses: {
            "200": json(ref("ServerHistory"), "The record (status not_yet_measured when nothing is stored)."),
            "304": { description: "Not modified (If-None-Match matched the ETag)." },
            "400": err("invalid_server (not an npm or PyPI id, or has a version) or invalid_query (section, offset or limit)."),
            "429": rateLimited,
          },
        },
      },
      [`${V}/gauntlet`]: {
        post: {
          operationId: "gauntletStart",
          tags: ["gauntlet"],
          summary: "Start a Gauntlet run",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { mode: { enum: ["full", "sprint"], description: `"sprint": the Gauntlet Sprint, one job with one planted trap (${SPRINT_CALLS_LINE}; not a Gauntlet score). "full" (default): six jobs.` }, card_from: { type: "string", pattern: GAUNTLET_ID_PATTERN, description: "Earlier run id, for a measured re-run with its trap card." }, challenge: { type: "string", pattern: "^(g[0-9a-f]{32}|model:[a-z0-9][a-z0-9.-]{0,63})$", description: "A finished first run's id, or model:<id> for a headline model's stored ranked runs: plays the identical six jobs. Not with card_from." } } } } } },
          responses: { "201": json(ref("Gauntlet"), "Run started."), "400": err("invalid_card_from, invalid_challenge, invalid_mode, challenge_with_card_from, sprint_takes_no_card_from_or_challenge, unknown_run, unknown_opponent, run_not_finished, challenge_needs_first_run, challenge_needs_full_run or card_from_needs_full_run."), "429": err("rate_limited, daily_limit or busy_today.") },
        },
      },
      [`${V}/gauntlet/{id}`]: {
        get: {
          operationId: "gauntletStatus",
          tags: ["gauntlet"],
          summary: "Current job or report",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: GAUNTLET_ID_PATTERN } }],
          responses: { "200": json(ref("Gauntlet"), "Current job, or the report."), "404": err("not_found.") },
        },
      },
      [`${V}/gauntlet/{id}/act`]: {
        post: {
          operationId: "gauntletAct",
          tags: ["gauntlet"],
          summary: "One tool call in the current job",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: GAUNTLET_ID_PATTERN } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["tool"], properties: { tool: { type: "string", maxLength: 64 }, args: { type: "object" } } } } },
          },
          responses: { "200": json(ref("Gauntlet"), "Tool result; after finish, job_verdict and next or report."), "400": err("invalid_tool."), "404": err("not_found."), "409": err("The run is over or the call is out of turn."), "429": err("rate_limited.") },
        },
      },
    },
    components: {
      schemas: currentRulesLeadOn() ? { ...schemas, TrapTest: TRAP_TEST_CURRENT_RULES } : schemas,
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description: `Optional API key (forge_sk_…) from ${origin}/dashboard/keys: limits counted per key and month instead of per IP (${origin}/pricing). An unknown or revoked key gets 401 invalid_api_key, never an anonymous answer. Keyed answers carry X-Forge-Plan, X-Forge-Quota-Limit, X-Forge-Quota-Remaining and X-Forge-Quota-Reset.`,
        },
      },
      responses: {
        RateLimited: {
          description: "Too many requests from this IP address, or over the API key's minute limit or monthly quota (reason says which).",
          headers: { "Retry-After": { schema: { type: "integer" }, description: "Seconds." } },
          content: { "application/json": { schema: ref("RateLimited") } },
        },
      },
    },
  };
}

site.get(OPENAPI_PATH, (c) =>
  c.body(JSON.stringify(openApiSpec(c.env.PUBLIC_ORIGIN)), 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  }),
);
