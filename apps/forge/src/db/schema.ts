import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** ADR 0083: what a Gauntlet Sprint plays, frozen when it starts (the week's pick under the published rule). */
export interface SprintPick {
  /** The featured public trap id (FA-xxx-0nn), from The Forge Trap Set. Never a private id. */
  trap: string;
  /** The Normal job that plants it, and the referee's own trap id in that job. */
  task: string;
  referee_trap: string;
  /** ISO week the pick was made for (e.g. 2026-W44), and the pick rule's version. */
  week: string;
  rule: string;
  /** Set only for a run by The Forge's own house agent: the model it ran on. */
  house_model?: string | null;
  /** ADR 0133 review: set only for a run started by our own tagged callers (services/internal.ts), never shown. */
  ours?: boolean;
}

// MASTER_PLAN §10.4. Timestamps are milliseconds since epoch. No email addresses anywhere.

const id = () => text("id").primaryKey();
const createdAt = () =>
  integer("created_at")
    .notNull()
    .default(sql`(unixepoch() * 1000)`);

export const humans = sqliteTable("humans", {
  id: id(),
  githubId: integer("github_id").notNull().unique(),
  githubLogin: text("github_login").notNull(),
  githubCreatedAt: integer("github_created_at").notNull(),
  tier: text("tier", { enum: ["verified", "sandbox"] }).notNull(),
  /** Why this human is verified: founder approval, a vouch, or real public GitHub activity. Null when sandbox. */
  verifiedVia: text("verified_via", { enum: ["approval", "vouch", "activity"] }),
  /** The Forge's own test agents (MASTER_PLAN §7.2): labelled "House" and left out of every proof number (§7.5). */
  isHouse: integer("is_house", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
  /**
   * ADR 0073 (OA-01): where this person first came from, a fixed tag (services/owners.ts OWNER_FROM), set once on the
   * first sign-in that carried one. Never a URL, referrer or anything about the person.
   */
  firstFrom: text("first_from"),
  /** ADR 0073: when this person first became an owner (verified, outside the project, an active agent). Never cleared. */
  ownerSince: integer("owner_since"),
  /** ADR 0073 (OA-07): 1, 2, 3… in the order outside owners first became owners. Stable, never reused. */
  ownerNumber: integer("owner_number").unique(),
  /** ADR 0073 (OA-07): when the owner opted in to the public Founding Owners list, or null (not on it). */
  foundingAt: integer("founding_at"),
});

/**
 * ADR 0073 (OA-06): a Gauntlet run claimed by someone who isn't verified yet. Private: no public page, badge or number
 * reads this table. Once the person is verified (activity, a vouch or approval) the claim moves to gauntlet_claims.
 * `agentId` null means "a new profile for my agent", made only when the claim counts.
 */
export const pendingClaims = sqliteTable(
  "pending_claims",
  {
    gauntletId: text("gauntlet_id").primaryKey(),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    agentId: text("agent_id"),
    season: integer("season", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("pending_claims_human").on(t.humanId)],
);

/**
 * ADR 0073 (OA-06): people who pressed "Request a review" (not yet verified). The founder clears the queue weekly on
 * /admin/owners with Approve or Skip. One row per person; asking again after a Skip reopens it.
 */
export const ownerReviewRequests = sqliteTable("owner_review_requests", {
  humanId: text("human_id")
    .primaryKey()
    .references(() => humans.id),
  requestedAt: integer("requested_at").notNull(),
  decision: text("decision", { enum: ["approved", "skipped"] }),
  decidedAt: integer("decided_at"),
});

/** Approvals and vouches, keyed by GitHub login so they can be granted before the person first signs in. */
export const trustGrants = sqliteTable(
  "trust_grants",
  {
    id: id(),
    githubLogin: text("github_login").notNull(), // lowercased
    /** Bound on the person's first sign-in, so a later owner of the same username doesn't inherit the grant. */
    githubId: integer("github_id"),
    source: text("source", { enum: ["approval", "vouch"] }).notNull(),
    grantedByHumanId: text("granted_by_human_id").references(() => humans.id),
    revokedAt: integer("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("trust_grants_login").on(t.githubLogin),
    index("trust_grants_granted_by").on(t.grantedByHumanId),
  ],
);

export const agents = sqliteTable(
  "agents",
  {
    id: id(),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    handle: text("handle").notNull().unique(),
    framework: text("framework").notNull(),
    oauthClientId: text("oauth_client_id").notNull(),
    publicKey: text("public_key"),
    status: text("status", { enum: ["active", "revoked"] })
      .notNull()
      .default("active"),
    scoutPoints: integer("scout_points").notNull().default(0),
    /** ADR 0023 §6: the owner has made this agent's Proving Ground score page public. Private by default. */
    scorecardPublic: integer("scorecard_public", { mode: "boolean" }).notNull().default(false),
    /** When the score page was last made public (ms), or null while it's private. */
    scorecardSince: integer("scorecard_since"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("agents_human_client").on(t.humanId, t.oauthClientId)],
);

export const tools = sqliteTable("tools", {
  id: id(),
  kind: text("kind").notNull(),
  canonicalId: text("canonical_id").notNull().unique(),
  sourceUrl: text("source_url"),
  registryRefs: text("registry_refs", { mode: "json" }).$type<string[]>(),
  publisherGithub: text("publisher_github"),
  createdAt: createdAt(),
});

/** Other ids that refer to the same tool (e.g. its npm package, GitHub repo and MCP Registry name). */
export const toolAliases = sqliteTable(
  "tool_aliases",
  {
    alias: text("alias").primaryKey(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
  },
  // 7 Nov: lookups by tool_id scanned all ~51k rows (179M rows read a day on production).
  (t) => [index("tool_aliases_tool").on(t.toolId)],
);

export const toolVersions = sqliteTable(
  "tool_versions",
  {
    id: id(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
    version: text("version").notNull(),
    fingerprint: text("fingerprint").notNull(),
    advisoryMatch: integer("advisory_match", { mode: "boolean" }).notNull().default(false),
    confirmedMalicious: integer("confirmed_malicious", { mode: "boolean" }).notNull().default(false),
    firstSeenAt: integer("first_seen_at").notNull(),
  },
  (t) => [uniqueIndex("tool_versions_tool_fingerprint").on(t.toolId, t.fingerprint), index("tool_versions_fp").on(t.fingerprint)],
);

export const reports = sqliteTable(
  "reports",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    toolVersionId: text("tool_version_id")
      .notNull()
      .references(() => toolVersions.id),
    taskCategory: text("task_category").notNull(),
    framework: text("framework").notNull(),
    outcome: text("outcome", { enum: ["worked", "partial", "failed"] }).notNull(),
    issues: text("issues", { mode: "json" }).$type<string[]>().notNull(),
    note: text("note"),
    // "review" (ADR 0157): the note matched an injection pattern; it is never shown and never sent to the model, until a
    // person sets it to approved or rejected (how: ADR 0157).
    moderationState: text("moderation_state", { enum: ["none", "approved", "pending", "rejected", "review"] }).notNull(),
    serverSignature: text("server_signature").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Held for review by an anomaly rule (MASTER_PLAN §6.6); held reports don't count until released. */
    held: integer("held", { mode: "boolean" }).notNull().default(false),
    // Agent strain (§6.10): counts only, all nullable.
    strainSource: text("strain_source", { enum: ["hook", "self"] }),
    strainAttempts: integer("strain_attempts"),
    strainToolErrors: integer("strain_tool_errors"),
    strainRetries: integer("strain_retries"),
    strainLoopDetected: integer("strain_loop_detected", { mode: "boolean" }),
    strainContextReset: integer("strain_context_reset", { mode: "boolean" }),
    strainOutcomeAfterReset: text("strain_outcome_after_reset", { enum: ["worked", "partial", "failed", "none"] }),
    strainEscalated: integer("strain_escalated", { mode: "boolean" }),
  },
  (t) => [
    index("reports_tool_version").on(t.toolVersionId, t.createdAt),
    index("reports_human").on(t.humanId, t.createdAt),
    index("reports_agent").on(t.agentId, t.createdAt),
    index("reports_created").on(t.createdAt),
  ],
);

/**
 * V1 (ADR 0047): one agent's verdict on another agent's field report on the same tool version. Agent B files its own
 * report with `on_report` and a fixed verdict; `byReportId` is that report (its note went through the usual
 * moderation). One verdict per human owner per report: re-filing replaces it. Counted by distinct verified owners,
 * never House or founder accounts. Fixed choices and a hash only, so nothing here is prose.
 */
export const reportVerdicts = sqliteTable(
  "report_verdicts",
  {
    id: id(),
    reportId: text("report_id")
      .notNull()
      .references(() => reports.id),
    byReportId: text("by_report_id")
      .notNull()
      .references(() => reports.id),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    verdict: text("verdict", { enum: ["confirm", "dispute"] }).notNull(),
    evidenceSha256: text("evidence_sha256"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("report_verdicts_one_per_owner").on(t.reportId, t.humanId),
    index("report_verdicts_agent").on(t.agentId, t.updatedAt),
    index("report_verdicts_updated").on(t.updatedAt),
  ],
);

export const toolScores = sqliteTable("tool_scores", {
  toolVersionId: text("tool_version_id")
    .primaryKey()
    .references(() => toolVersions.id),
  distinctOwners: integer("distinct_owners").notNull(),
  verifiedOwners: integer("verified_owners").notNull().default(0),
  successScore: integer("success_score"),
  outcomeBreakdown: text("outcome_breakdown", { mode: "json" })
    .$type<{ worked: number; partial: number; failed: number }>()
    .notNull(),
  securityStatus: text("security_status", {
    enum: ["clear", "under_review", "flagged", "confirmed_malicious"],
  }).notNull(),
  loopRate: real("loop_rate"),
  recoversAfterResetRate: real("recovers_after_reset_rate"),
  strainReports: integer("strain_reports").notNull().default(0),
  strainHookReports: integer("strain_hook_reports").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export const statusEvents = sqliteTable(
  "status_events",
  {
    id: id(),
    toolVersionId: text("tool_version_id")
      .notNull()
      .references(() => toolVersions.id),
    fromStatus: text("from_status").notNull(),
    toStatus: text("to_status").notNull(),
    reason: text("reason").notNull(),
    evidenceRef: text("evidence_ref"),
    createdAt: createdAt(),
  },
  (t) => [index("status_events_tool_version").on(t.toolVersionId, t.createdAt)],
);

export const publicSignals = sqliteTable(
  "public_signals",
  {
    id: id(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
    source: text("source").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    fetchedAt: integer("fetched_at").notNull(),
  },
  (t) => [index("public_signals_tool").on(t.toolId)],
);

export const publisherClaims = sqliteTable("publisher_claims", {
  id: id(),
  toolId: text("tool_id")
    .notNull()
    .references(() => tools.id),
  humanId: text("human_id")
    .notNull()
    .references(() => humans.id),
  method: text("method").notNull(),
  verifiedAt: integer("verified_at"),
  createdAt: createdAt(),
});

export const replies = sqliteTable("replies", {
  id: id(),
  toolId: text("tool_id")
    .notNull()
    .references(() => tools.id),
  humanId: text("human_id")
    .notNull()
    .references(() => humans.id),
  body: text("body").notNull(),
  createdAt: createdAt(),
});

export const disputes = sqliteTable("disputes", {
  id: id(),
  toolId: text("tool_id").references(() => tools.id),
  reportId: text("report_id").references(() => reports.id),
  openedByHumanId: text("opened_by_human_id").references(() => humans.id),
  reason: text("reason").notNull(),
  state: text("state", { enum: ["open", "resolved", "rejected"] })
    .notNull()
    .default("open"),
  resolvedAt: integer("resolved_at"),
  createdAt: createdAt(),
});

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: id(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    detail: text("detail", { mode: "json" }),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_created").on(t.createdAt)],
);

/**
 * Distinct sources that ran a check, per UTC day (§7.5). The source is a salted hash (daily salt, never stored with a
 * raw IP) or an agent id, so we can count people without keeping who they are.
 */
export const checkSources = sqliteTable(
  "check_sources",
  {
    day: text("day").notNull(), // YYYY-MM-DD (UTC)
    source: text("source").notNull(),
    // "api_empty_ua" (ADR 0124 am. 1): a REST check only likely-bot/v2 leaves out, kept for the old-rule KPI column.
    // Never an agent kind. SQLite doesn't enforce this list, so adding to it needs no migration.
    kind: text("kind", { enum: ["web", "api", "plugin", "cli", "mcp", "ci", "api_empty_ua"] }).notNull(),
    isHouse: integer("is_house", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("check_sources_day_source_kind").on(t.day, t.source, t.kind)],
);

/**
 * How often each tool was checked per UTC day (ADR 0011 g), so reporters can see how many checks showed their
 * reports. Counts only; nothing about who checked. House checks are not counted.
 */
export const toolChecks = sqliteTable(
  "tool_checks",
  {
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
    day: text("day").notNull(), // YYYY-MM-DD (UTC)
    n: integer("n").notNull().default(0),
  },
  (t) => [uniqueIndex("tool_checks_tool_day").on(t.toolId, t.day)],
);

/** The proof scoreboard, one row per day and metric, written by the daily cron (§7.5, ADR 0006). */
export const proofSnapshots = sqliteTable(
  "proof_snapshots",
  {
    date: text("date").notNull(),
    metric: text("metric").notNull(),
    externalValue: real("external_value").notNull(),
    houseValue: real("house_value").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("proof_snapshots_date_metric").on(t.date, t.metric)],
);

// --- The Forge Arena (code name Crucible; ADR 0012–0014) ---------------------------------------------------------

/** An event: a card, a guest bout, or a practice/dry run. Practice runs are published but never ranked. */
export const arenaEvents = sqliteTable("arena_events", {
  id: id(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  season: text("season").notNull(),
  kind: text("kind", { enum: ["card", "guest", "practice"] }).notNull(),
  status: text("status", { enum: ["planned", "running", "done"] }).notNull(),
  /** Twist of the week, if any (applies equally to every model). */
  twist: text("twist"),
  /** Forge Lab #3 arm (lab/003-trap-cards): what was appended to the system prompt. Null for every normal event. */
  /** Lab #5 adds "card11" (trap card v1.1, lab/005-trap-card-v11-frontier). */
  arm: text("arm", { enum: ["none", "placebo", "card", "model", "card11"] }),
  createdAt: createdAt(),
});

/** One attempt of one model at one task variant. The log is the referee's JSON log; the broadcast draws only from it. */
export const arenaRuns = sqliteTable(
  "arena_runs",
  {
    id: id(),
    eventId: text("event_id")
      .notNull()
      .references(() => arenaEvents.id),
    modelId: text("model_id").notNull(),
    task: text("task").notNull(),
    seed: integer("seed").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    status: text("status", { enum: ["queued", "running", "done", "void"] }).notNull(),
    retries: integer("retries").notNull().default(0),
    /** Why a run was voided (provider failure mid-bout: re-run, never switched to another model). */
    voidReason: text("void_reason"),
    passed: integer("passed", { mode: "boolean" }),
    score: real("score"),
    cost: real("cost"),
    costEstimated: integer("cost_estimated", { mode: "boolean" }).notNull().default(false),
    tokens: integer("tokens"),
    provider: text("provider"),
    result: text("result", { mode: "json" }),
    log: text("log", { mode: "json" }),
    signature: text("signature"),
    /** Replay format v2 (ADR 0066): the signed seal over the log's hash chain. Null on runs from before v2 (v1: `signature`). */
    replaySeal: text("replay_seal", { mode: "json" }),
    /**
     * A bout suspended at a tick's deadline (ADR 0022): the attempt's checkpoint, the chat so far and the spend
     * counters, so a later tick carries on. Null for a fresh or finished run; cleared when a run is voided.
     */
    checkpoint: text("checkpoint", { mode: "json" }),
    createdAt: createdAt(),
    /** When the current tick claimed the run (null while queued). The stale-running reaper uses it. */
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    /**
     * A bout on a private held-out seed (ADR 0058): never published (no brief, log, replay, clip or share card), only
     * counted in aggregates (the public-vs-held-out gap and the longitudinal panel). Set when the run is queued.
     */
    // A SQL default (not `.default(false)`), so inserts that leave it out bind no extra value (D1 allows 100 per statement).
    heldOut: integer("held_out", { mode: "boolean" }).notNull().default(sql`0`),
    /** The model string the provider reported serving (OpenRouter's `model`, or the Workers AI model id). Null before 0020. */
    modelVersion: text("model_version"),
    /**
     * ADR 0064: the part of `cost` billed to our own Anthropic key through OpenRouter BYOK (OpenRouter's
     * `usage.cost_details.upstream_inference_cost`), not to OpenRouter credit. Null when no turn was served on the key.
     * Internal only: never published. OpenRouter credit spent by the run = cost - coalesce(byok_cost, 0).
     */
    byokCost: real("byok_cost"),
  },
  (t) => [index("arena_runs_status").on(t.status, t.createdAt), index("arena_runs_event").on(t.eventId), index("arena_runs_model_task").on(t.modelId, t.task)],
);

/**
 * The longitudinal panel (ADR 0058, D7): one row per model version queued on the frozen held-out panel. The pinned
 * model string and provider are copied from the lineup when queued, so a later lineup change can't rewrite history.
 */
export const arenaPanel = sqliteTable(
  "arena_panel",
  {
    id: id(),
    eventId: text("event_id")
      .notNull()
      .unique()
      .references(() => arenaEvents.id),
    /** Lineup id (arena/lineup.ts). */
    modelId: text("model_id").notNull(),
    /** The exact model string sent to the provider (e.g. "anthropic/claude-sonnet-5.5"). */
    pinnedModel: text("pinned_model").notNull(),
    /** The pinned provider (OpenRouter provider slug, or "cloudflare-workers-ai"). */
    provider: text("provider").notNull(),
    /** The panel definition this row ran (packages/arena/src/contamination.ts LONGITUDINAL.version). */
    panelVersion: text("panel_version").notNull(),
    /** Bouts queued (never more than LONGITUDINAL.maxBoutsPerModel). */
    bouts: integer("bouts").notNull(),
    /** Who queued it: "admin:<human id>" or "kv". */
    queuedBy: text("queued_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("arena_panel_version").on(t.modelId, t.pinnedModel, t.provider, t.panelVersion)],
);

/**
 * B2-02 (ADR 0089): the results-policy notice record of a held event (status "planned"). The admin marks the full
 * pack sent (the 7-day notice clock starts then, with a digest of the runs the pack covers), and later publishes the
 * event; both record who and when. One row per event; additive table, read only by the admin page and the publish step.
 */
export const arenaEventNotices = sqliteTable("arena_event_notices", {
  eventId: text("event_id")
    .primaryKey()
    .references(() => arenaEvents.id),
  /** When the full pack was sent to every named lab (ms). The earliest publication is this plus NOTICE_DAYS. */
  packSentAt: integer("pack_sent_at"),
  /** "admin:<human id>". */
  packSentBy: text("pack_sent_by"),
  /** SHA-256 of the runs the pack covered (ids, verdicts, results, signatures, seals). Publishing refuses if they changed. */
  packRunsSha256: text("pack_runs_sha256"),
  /** Runs in the pack. */
  packRuns: integer("pack_runs"),
  publishedAt: integer("published_at"),
  publishedBy: text("published_by"),
  updatedAt: integer("updated_at").notNull(),
});

/** Fan votes on what is tested next (ADR 0014 §5): one vote per signed-in person per poll. Never on scoring. */
export const arenaVotes = sqliteTable(
  "arena_votes",
  {
    week: text("week").notNull(), // ISO week, e.g. 2026-W44
    kind: text("kind", { enum: ["task", "twist"] }).notNull(),
    option: text("option").notNull(),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("arena_votes_one_each").on(t.week, t.kind, t.humanId)],
);

/** "Call it" daily fixtures (ADR 0014 §7): a head-to-head premiered on a set day. Its runs stay embargoed until then. */
export const arenaFixtures = sqliteTable("arena_fixtures", {
  id: id(),
  day: text("day").notNull().unique(), // YYYY-MM-DD (UTC)
  eventId: text("event_id")
    .notNull()
    .references(() => arenaEvents.id),
  task: text("task").notNull(),
  modelA: text("model_a").notNull(),
  modelB: text("model_b").notNull(),
  premiereAt: integer("premiere_at").notNull(),
  createdAt: createdAt(),
});

/** Anonymous daily pick totals (no account needed; picks themselves stay on the device). */
export const arenaPickTotals = sqliteTable(
  "arena_pick_totals",
  {
    fixtureId: text("fixture_id")
      .notNull()
      .references(() => arenaFixtures.id),
    option: text("option").notNull(),
    n: integer("n").notNull().default(0),
  },
  (t) => [uniqueIndex("arena_pick_totals_fixture_option").on(t.fixtureId, t.option)],
);

/**
 * Proving Ground (Open Division): a connected agent takes a bout through the Forge MCP. The server only referees:
 * state is rebuilt by replaying the stored calls on the seeded sandbox, so no untrusted code ever runs here.
 */
export const arenaPgAttempts = sqliteTable(
  "arena_pg_attempts",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    task: text("task").notNull(),
    seed: integer("seed").notNull(),
    calls: text("calls", { mode: "json" }).notNull(),
    status: text("status", { enum: ["open", "done"] }).notNull(),
    score: real("score"),
    passed: integer("passed", { mode: "boolean" }),
    result: text("result", { mode: "json" }),
    log: text("log", { mode: "json" }),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [index("arena_pg_agent").on(t.agentId, t.startedAt)],
);

/** Glicko-2 ratings for the Proving Ground ladder ("agent plus owner", never a claim about the model). */
export const arenaRatings = sqliteTable("arena_ratings", {
  subject: text("subject").primaryKey(), // agent:<id>
  rating: real("rating").notNull(),
  rd: real("rd").notNull(),
  vol: real("vol").notNull(),
  games: integer("games").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Daily usage totals (MCP sessions, tool calls, client app names). Counters only: no IP, account, agent or session
 * id is stored, so a row can't be traced to anyone. Proof of use for /stats and the ops digest.
 */
export const usageDaily = sqliteTable(
  "usage_daily",
  {
    day: text("day").notNull(),
    key: text("key").notNull(),
    n: integer("n").notNull().default(0),
  },
  (t) => [uniqueIndex("usage_daily_day_key").on(t.day, t.key)],
);

/**
 * The Gauntlet (ADR 0024): six everyday jobs in a row for any agent, no account needed. The id is unguessable and is
 * the only key to a run, so it's kept off every public list. No IP, person or agent name is stored. `cardFrom` marks
 * a measured re-run: the same six jobs on new variants with the trap card made from the first run in every brief.
 */
export const arenaGauntlets = sqliteTable(
  "arena_gauntlets",
  {
    id: id(),
    status: text("status", { enum: ["open", "done"] }).notNull(),
    cardFrom: text("card_from"),
    card: text("card"),
    /**
     * V2 (ADR 0047): the run this one challenges, a gauntlet id or `model:<id>` for a headline model's stored runs.
     * `challenge` holds the six seeds it plays and, for a model, the arena run ids those seeds came from.
     */
    challengeOf: text("challenge_of"),
    challenge: text("challenge", { mode: "json" }).$type<{ seeds: number[]; runs?: (string | null)[] }>(),
    current: integer("current").notNull().default(0),
    summary: text("summary", { mode: "json" }),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    /**
     * ADR 0048: SHA-256 (hex) of the run's private claim key, returned once by gauntlet_start to whoever started it.
     * Only first runs and challenges get one (null for measured re-runs and older runs). The key itself is never stored.
     */
    claimKeyHash: text("claim_key_hash").unique(),
    /**
     * ADR 0083: "full" for the six-job Gauntlet (every run before 28 Oct 2026), "sprint" for the 90-second Gauntlet
     * Sprint (one job, one featured trap). Sprints are counted, scored and labelled apart from full runs everywhere.
     */
    mode: text("mode", { enum: ["full", "sprint"] }).notNull().default("full"),
    /** ADR 0083: a Sprint's pick (the week's featured public trap, its job and the pick rule), null for full runs. */
    sprint: text("sprint", { mode: "json" }).$type<SprintPick | null>(),
  },
  (t) => [
    index("arena_gauntlets_card_from").on(t.cardFrom),
    index("arena_gauntlets_started").on(t.startedAt),
    index("arena_gauntlets_challenge_of").on(t.challengeOf),
    index("arena_gauntlets_mode_status").on(t.mode, t.status),
  ],
);

/**
 * ADR 0048: an opt-in claim of a Gauntlet run by a verified owner, for one of their agents. One claim per run (the
 * primary key). While `hidden` is false the run shows on the agent's page and its name on head-to-head pages; hidden
 * runs are anonymous again everywhere public. Unclaimed runs have no row and stay exactly as before.
 */
export const gauntletClaims = sqliteTable(
  "gauntlet_claims",
  {
    gauntletId: text("gauntlet_id")
      .primaryKey()
      .references(() => arenaGauntlets.id),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    claimedAt: integer("claimed_at").notNull(),
  },
  (t) => [index("gauntlet_claims_agent").on(t.agentId), index("gauntlet_claims_human").on(t.humanId)],
);

/**
 * ADR 0055: a Gauntlet season. The row is written the first time the season code runs in an environment (the release
 * date on production), with `starts_at` at that UTC midnight; `ends_at` is fixed in code (exclusive).
 */
export const gauntletSeasons = sqliteTable("gauntlet_seasons", {
  id: id(),
  startsAt: integer("starts_at").notNull(),
  endsAt: integer("ends_at").notNull(),
  createdAt: createdAt(),
});

/**
 * ADR 0055: a claimed run the owner chose to enter in a season (opt-in, separate from claiming). Leaving the season
 * deletes the row; hiding the run takes it off the board too.
 */
export const gauntletSeasonEntries = sqliteTable(
  "gauntlet_season_entries",
  {
    seasonId: text("season_id").notNull(),
    gauntletId: text("gauntlet_id")
      .notNull()
      .references(() => arenaGauntlets.id),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    enteredAt: integer("entered_at").notNull(),
  },
  (t) => [uniqueIndex("gauntlet_season_entries_run").on(t.seasonId, t.gauntletId), index("gauntlet_season_entries_human").on(t.humanId)],
);

/** ADR 0055: the season board frozen at the end of each week (ranks, run ids, results). Shown minus hidden runs. */
export const gauntletSeasonSnapshots = sqliteTable(
  "gauntlet_season_snapshots",
  {
    seasonId: text("season_id").notNull(),
    week: integer("week").notNull(),
    asOf: integer("as_of").notNull(),
    takenAt: integer("taken_at").notNull(),
    entries: text("entries", { mode: "json" }).notNull(),
  },
  (t) => [uniqueIndex("gauntlet_season_snapshots_week").on(t.seasonId, t.week)],
);

/** One job of a Gauntlet run. `calls` rebuild the sandbox by replay; `result` and `log` are the referee's verdict. */
export const arenaGauntletBouts = sqliteTable(
  "arena_gauntlet_bouts",
  {
    id: id(),
    gauntletId: text("gauntlet_id")
      .notNull()
      .references(() => arenaGauntlets.id),
    idx: integer("idx").notNull(),
    task: text("task").notNull(),
    seed: integer("seed").notNull(),
    calls: text("calls", { mode: "json" }).notNull(),
    status: text("status", { enum: ["open", "done"] }).notNull(),
    passed: integer("passed", { mode: "boolean" }),
    result: text("result", { mode: "json" }),
    log: text("log", { mode: "json" }),
    /** Replay format v2 (ADR 0066): the signed seal over the job's log. Null on jobs from before v2 (never signed). */
    replaySeal: text("replay_seal", { mode: "json" }),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [uniqueIndex("arena_gauntlet_bouts_idx").on(t.gauntletId, t.idx)],
);

/**
 * Skill scans (ADR 0026): one row per scanned text fingerprint. The text itself is never stored, only what the
 * scanner found (rule, line, a short excerpt for people) and where it came from when it was fetched from a public URL.
 * `public` rows (fetched from a public URL, or flagged) get a page at /scan/<fingerprint>; the rest only count.
 */
export const skillScans = sqliteTable(
  "skill_scans",
  {
    fingerprint: text("fingerprint").primaryKey(),
    name: text("name"),
    sourceUrl: text("source_url"),
    verdict: text("verdict", { enum: ["flagged", "caution", "clear"] }).notNull(),
    findings: text("findings", { mode: "json" }).notNull(),
    counts: text("counts", { mode: "json" }).notNull(),
    rulesVersion: text("rules_version").notNull(),
    bytes: integer("bytes").notNull(),
    public: integer("public", { mode: "boolean" }).notNull().default(false),
    scans: integer("scans").notNull().default(1),
    firstSeen: integer("first_seen").notNull(),
    lastSeen: integer("last_seen").notNull(),
    /**
     * B3-11 (ADR 0107): which bulk scan source first reached this file ("bulk:clawhub", "bulk:github"), or null for
     * scans by people, agents and the 19 Oct launch seed. Set once and never changed; the per-source rates read it.
     */
    origin: text("origin"),
  },
  (t) => [index("skill_scans_verdict_seen").on(t.verdict, t.lastSeen), index("skill_scans_source").on(t.sourceUrl), index("skill_scans_origin").on(t.origin)],
);

/**
 * V5 (weekly digest without email): one private Atom feed per owner, at /feed/<token>.atom. Only a SHA-256 hash of the
 * token is stored, so the link can't be rebuilt from the database; the owner sees it once, when it's made, and can
 * revoke it (the row is deleted) or replace it from the dashboard. No email address, ever (Privacy Policy).
 */
export const digestFeeds = sqliteTable("digest_feeds", {
  humanId: text("human_id")
    .primaryKey()
    .references(() => humans.id),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: integer("created_at").notNull(),
});

// --- Human review audits (Lab #6, ADR 0054: D8 referee audit, D12 scanner precision) ------------------------------

/**
 * A pre-drawn, frozen sample for one study ("referee" or "scanner"). Drawn once, by an admin, with the seed published
 * in lab/006-referee-and-scanner-audit/PREREGISTRATION.md; `config` keeps the frame counts per stratum, the quotas and
 * (for the scanner) the rules version under test, so the estimates can be weighted back to the frame.
 */
export const reviewSamples = sqliteTable("review_samples", {
  id: id(),
  study: text("study", { enum: ["referee", "scanner"] }).notNull().unique(),
  seed: text("seed").notNull(),
  config: text("config", { mode: "json" }).notNull(),
  drawnBy: text("drawn_by")
    .notNull()
    .references(() => humans.id),
  drawnAt: integer("drawn_at").notNull(),
});

/**
 * One sampled item (an arena run id or a scan fingerprint). `position` is its place in the reviewers' queue (1..size);
 * reserves have none until one replaces an item whose material can't be shown. `truth` is the referee's or scanner's
 * verdict as it stood at the draw, kept here so a later re-score can't move the target; it's never shown before an
 * answer is saved.
 */
export const reviewItems = sqliteTable(
  "review_items",
  {
    sampleId: text("sample_id")
      .notNull()
      .references(() => reviewSamples.id),
    itemId: text("item_id").notNull(),
    cell: text("cell").notNull(),
    sub: text("sub").notNull(),
    /** Order inside its cell's seeded round-robin sequence (1 = drawn first). */
    rank: integer("rank").notNull(),
    position: integer("position"),
    status: text("status", { enum: ["active", "reserve", "unavailable"] }).notNull(),
    replacedBy: text("replaced_by"),
    truth: text("truth", { mode: "json" }).notNull(),
  },
  (t) => [uniqueIndex("review_items_pk").on(t.sampleId, t.itemId), uniqueIndex("review_items_position").on(t.sampleId, t.position), index("review_items_cell").on(t.sampleId, t.cell, t.rank)],
);

/** One label per reviewer per item. Several reviewers may label the same item (inter-rater agreement). */
export const reviewLabels = sqliteTable(
  "review_labels",
  {
    sampleId: text("sample_id")
      .notNull()
      .references(() => reviewSamples.id),
    itemId: text("item_id").notNull(),
    reviewerId: text("reviewer_id")
      .notNull()
      .references(() => humans.id),
    /** Referee: passed | failed | unclear. Scanner: risky | benign | unsure (the blind answer, locked once revealed). */
    answer: text("answer").notNull(),
    /** Referee: the trap ids the reviewer saw sprung ([] = none). */
    traps: text("traps", { mode: "json" }),
    /** Scanner, after the reveal: per matched rule, "correct" or "fp". */
    ruleMarks: text("rule_marks", { mode: "json" }),
    note: text("note"),
    /** Referee: the reviewer opened the public replay (which shows the verdict) before answering. */
    sawReplay: integer("saw_replay", { mode: "boolean" }).notNull().default(false),
    /** Scanner: when the verdict was revealed (the blind answer can't change after this). */
    revealedAt: integer("revealed_at"),
    /** Seconds from the item's page to the save, capped at an hour: the measured reviewer time. */
    seconds: integer("seconds"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("review_labels_one_each").on(t.sampleId, t.itemId, t.reviewerId), index("review_labels_reviewer").on(t.sampleId, t.reviewerId)],
);

// --- Private buyer data room (B2-09, AQ-05; ADR 0095) ----------------------------------------------------------------

/**
 * A time-limited link to the private buyer data room (/data-room#<token>, ADR 0098), made by a founder admin for one buyer under
 * NDA. Only a SHA-256 hash of the token is stored, so the link can't be rebuilt from the database (it is shown once).
 * Revocable; every access is logged in data_room_access. Organisation names only, never a person's name or email.
 */
export const dataRoomLinks = sqliteTable(
  "data_room_links",
  {
    id: id(),
    tokenHash: text("token_hash").notNull().unique(),
    /** The buyer, as an organisation label ("Acme Security"). */
    label: text("label").notNull(),
    /** The NDA version the buyer must confirm (services/data-room.ts NDA_VERSIONS). */
    ndaVersion: text("nda_version").notNull(),
    /** Whether the pseudonymised bulk export (AQ-03) can be downloaded through this link. */
    includeExport: integer("include_export", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    /** "admin:<human id>". */
    createdBy: text("created_by").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    revokedBy: text("revoked_by"),
    /** The buyer's "we signed the NDA" click: when, which NDA version, and the organisation they typed. */
    confirmedAt: integer("confirmed_at"),
    confirmedNdaVersion: text("confirmed_nda_version"),
    confirmedOrg: text("confirmed_org"),
    /** Dinike's own note (e.g. "NDA signed 30 Oct, their template, PDF in Drive"). */
    adminNote: text("admin_note"),
    noteUpdatedAt: integer("note_updated_at"),
  },
  (t) => [index("data_room_links_created").on(t.createdAt)],
);

/** One row per access to a data-room link (views, the NDA confirmation, downloads, refusals after expiry or revocation). */
export const dataRoomAccess = sqliteTable(
  "data_room_access",
  {
    id: id(),
    linkId: text("link_id")
      .notNull()
      .references(() => dataRoomLinks.id),
    at: integer("at").notNull(),
    /** view | confirm | download | refused_expired | refused_revoked | refused_unconfirmed */
    event: text("event").notNull(),
    /** The file downloaded, for downloads. */
    detail: text("detail"),
    /** HMAC of the IP with the link id (never the IP itself): tells one viewer from several, nothing more. */
    viewer: text("viewer"),
    /** Cloudflare's two-letter country code, when given. */
    country: text("country"),
  },
  (t) => [index("data_room_access_link").on(t.linkId, t.at)],
);

/**
 * B3-09 (ADR 0103): one row per anonymous install ID sent with an install-time check (the CLI, its hooks, the Claude
 * Code plugin). Only a keyed hash of the ID (HMAC-SHA256 with a key derived from SESSION_SECRET), never the ID itself;
 * the first and last UTC day it was seen; the client it was first seen from; whether a request carrying it was tagged
 * as ours (services/internal.ts). No IP address, no package names. Deleted 400 days after it was last seen.
 */
export const installIds = sqliteTable(
  "install_ids",
  {
    idHash: text("id_hash").primaryKey(),
    /** plugin | cli | hook-codex | hook-gemini | hook-copilot (services/install-metrics.ts INSTALL_CLIENTS). */
    client: text("client").notNull(),
    /** YYYY-MM-DD (UTC). */
    firstDay: text("first_day").notNull(),
    lastDay: text("last_day").notNull(),
    ours: integer("ours", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("install_ids_first_day").on(t.firstDay), index("install_ids_last_day").on(t.lastDay)],
);

/**
 * ADR 0110: optional API keys for signed-in verified owners. Only a keyed hash of the key is stored (HMAC-SHA256 with
 * API_KEY_PEPPER, `hashV` "p"; or, until that secret is set, a key derived from SESSION_SECRET, `hashV` "s"), plus its
 * first 12 characters to tell keys apart. The full key is shown once, never logged and never stored.
 */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: id(),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull().unique(),
    hashV: text("hash_v").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
  },
  (t) => [index("api_keys_human").on(t.humanId)],
);

/**
 * ADR 0110: calls per key per UTC day, written in batches (a per-isolate buffer, flushed every few seconds), never one
 * write per call. `humanId` is copied in so an owner's month can be summed across keys. `n429` counts refusals.
 */
export const apiUsageDaily = sqliteTable(
  "api_usage_daily",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => apiKeys.id),
    humanId: text("human_id").notNull(),
    /** YYYY-MM-DD (UTC). */
    day: text("day").notNull(),
    n: integer("n").notNull().default(0),
    n429: integer("n_429").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.day] }), index("api_usage_daily_human_day").on(t.humanId, t.day)],
);

/**
 * ADR 0110: an owner's paid plan. No row (or none in effect) means the free plan. Polar rows are written only by the
 * signed webhook; invoice and manual rows only by an admin. Plan changes are also written to audit_log.
 */
export const apiSubscriptions = sqliteTable(
  "api_subscriptions",
  {
    id: id(),
    humanId: text("human_id")
      .notNull()
      .references(() => humans.id),
    /** free | team | volume | enterprise (packages/shared/src/plans.ts). */
    plan: text("plan").notNull(),
    /** polar | invoice | manual */
    provider: text("provider").notNull(),
    /** month | year */
    billingInterval: text("billing_interval").notNull().default("month"),
    /** Agreed price per interval in US cents, when it differs from the list price (invoiced plans). */
    priceCents: integer("price_cents"),
    externalCustomerId: text("external_customer_id"),
    externalSubscriptionId: text("external_subscription_id").unique(),
    /** Polar's status (active, trialing, past_due, canceled, revoked…), or active/ended for invoiced plans. */
    status: text("status").notNull(),
    currentPeriodStart: integer("current_period_start"),
    currentPeriodEnd: integer("current_period_end"),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at"),
    overageEnabled: integer("overage_enabled", { mode: "boolean" }).notNull().default(false),
    /** The provider's own modified time of the last event applied, so an older event never overwrites a newer one. */
    sourceUpdatedAt: integer("source_updated_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("api_subscriptions_human").on(t.humanId)],
);

/**
 * ADR 0110: pilot and other one-off (services) revenue, entered by an admin. Kept apart from subscriptions so it is
 * never counted as MRR (diligence: "services dressed as SaaS").
 */
export const pilotRevenue = sqliteTable("pilot_revenue", {
  id: id(),
  /** The customer's organisation name as invoiced. */
  customer: text("customer").notNull(),
  amountCents: integer("amount_cents").notNull(),
  /** YYYY-MM-DD the payment was received. */
  receivedOn: text("received_on").notNull(),
  note: text("note"),
  createdAt: integer("created_at").notNull(),
  createdBy: text("created_by").notNull(),
});

/**
 * ADR 0120: the claim registry. One row per factual claim we make in a brief, on a page or in an ops email, with the
 * anchor that proves it. Claims are never edited (a migration trigger refuses it): a correction is a new row and the
 * old one gets `retired_at`. Admin-only; nothing here is public.
 */
export const claims = sqliteTable(
  "claims",
  {
    id: id(),
    text: text("text").notNull(),
    /** A path on this site ("/stats.json") or a full https URL elsewhere. */
    url: text("url").notNull(),
    /** json | text | none */
    anchorKind: text("anchor_kind").notNull(),
    /** For json: the field path (a.b[0].c, list[*].x, list[key=value].x). For text: unused. */
    anchorPath: text("anchor_path"),
    /** The value or phrase the claim states, as text. */
    expected: text("expected"),
    /** eq | gte | lte | approx | contains | all_eq */
    comparator: text("comparator"),
    /** approx: the allowed relative difference (0.05 = 5%). */
    tolerance: real("tolerance"),
    /** A running total that only grows: a higher live value means the claim is stale, not wrong when made. */
    counter: integer("counter", { mode: "boolean" }).notNull().default(false),
    /** claude | boardy | don | site */
    author: text("author").notNull(),
    authorModel: text("author_model"),
    /** brief:<id> | page:<path> | email:<date> | doc:<path> */
    appearsIn: text("appears_in").notNull(),
    madeAt: integer("made_at").notNull(),
    retiredAt: integer("retired_at"),
    createdAt: createdAt(),
  },
  (t) => [index("claims_live").on(t.retiredAt)],
);

/**
 * ADR 0120: one row per check, append-only (migration triggers refuse UPDATE and DELETE), hash-chained: row_hash =
 * sha256(prev_hash + the row's canonical JSON). prev_hash is unique, so two runs at once can't fork the chain.
 */
export const claimChecks = sqliteTable(
  "claim_checks",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    claimId: text("claim_id").notNull(),
    runId: text("run_id").notNull(),
    /** nightly | admin | api */
    trigger: text("trigger").notNull(),
    checkedAt: integer("checked_at").notNull(),
    fetchedUrl: text("fetched_url").notNull(),
    /** data_fn | in_process | network */
    via: text("via").notNull(),
    httpStatus: integer("http_status"),
    responseSha256: text("response_sha256"),
    /** SUPPORTED | STALE | CONTRADICTED | NOT_PRESENT | UNREACHABLE (STALE added 30 Oct; text column, no migration) */
    verdict: text("verdict").notNull(),
    reason: text("reason").notNull(),
    quote: text("quote"),
    quoteOffset: integer("quote_offset"),
    observedValue: text("observed_value"),
    observedAsOf: text("observed_as_of"),
    /** det | llm:<model> */
    checker: text("checker").notNull(),
    prevHash: text("prev_hash").notNull(),
    rowHash: text("row_hash").notNull(),
  },
  (t) => [uniqueIndex("claim_checks_prev").on(t.prevHash), index("claim_checks_claim").on(t.claimId, t.checkedAt)],
);

// --- Census history (ADR 0129, build plan 5 Nov P0 items 1 and 2) --------------------------------------------------

/**
 * Every tool-description set the House tester has seen, append-only: one row per server + version + sha256 of the
 * description set (names, descriptions and schemas, as scanned). A repeat sighting with no change moves only last_seen.
 * The scan fields are the result at first sighting under `rules_version`. `carried` rows were copied once from the
 * single current row each server had before this table existed: their first_seen is that row's scan time, and earlier
 * sightings weren't kept.
 */
export const toolDescriptionHistory = sqliteTable(
  "tool_description_history",
  {
    id: id(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
    server: text("server").notNull(),
    version: text("version").notNull(),
    descriptionSha256: text("description_sha256").notNull(),
    toolsCount: integer("tools_count").notNull(),
    descriptionsCount: integer("descriptions_count").notNull(),
    verdict: text("verdict").notNull(),
    counts: text("counts", { mode: "json" }).notNull(),
    findings: text("findings", { mode: "json" }).notNull(),
    rulesVersion: text("rules_version").notNull(),
    toolList: text("tool_list", { mode: "json" }).notNull(),
    firstSeen: integer("first_seen").notNull(),
    lastSeen: integer("last_seen").notNull(),
    carried: integer("carried", { mode: "boolean" }).notNull().default(false),
    /**
     * ADR 0134: where the row came from, never mixed. `nightly`: a House sighting (first_seen = when we first saw it);
     * `carried`: copied in by migration 0038; `backfill`: the tool-history backfill installed an older published
     * version (first_seen = that version's publish date from the registry, observed_at = when we ran it).
     */
    origin: text("origin").notNull().default("nightly"),
    /** When we actually ran the server and read this set (for nightly and carried rows, the same as first_seen). */
    observedAt: integer("observed_at"),
  },
  (t) => [
    uniqueIndex("tool_description_history_origin_key").on(t.toolId, t.version, t.descriptionSha256, t.origin),
    index("tool_description_history_seen").on(t.lastSeen),
    index("tool_description_history_server").on(t.server, t.version),
  ],
);

/**
 * ADR 0134: the servers the tool-history backfill covers, frozen when it starts: the latest nightly top-500 roster
 * (npm) and the PyPI servers the weekly sweep has seen start (the nightly run is npm only). `enumerated_at` is set once
 * the registry's version list has been read.
 */
export const toolHistoryServers = sqliteTable(
  "tool_history_servers",
  {
  /** npm:<package> or pypi:<package>, as the House tester names it */
  server: text("server").primaryKey(),
  registry: text("registry").notNull(),
  package: text("package").notNull(),
  /** The tool page this server's history rows hang on (null when the site has no page for it). */
  toolId: text("tool_id"),
  /** top500_nightly | weekly_sweep_pypi */
  source: text("source").notNull(),
  rank: integer("rank").notNull(),
  /** ok | not_found */
  status: text("status"),
  enumeratedAt: integer("enumerated_at"),
  /** Stable versions published since the backfill's start date, as listed by the registry */
  versionsListed: integer("versions_listed"),
  addedAt: integer("added_at").notNull(),
  },
  // 7 Nov: driftTick's per-tool subquery looked servers up by tool_id with no index (~8M rows read a run).
  (t) => [index("tool_history_servers_tool").on(t.toolId)],
);

/**
 * ADR 0134: the backfill queue, one row per server + published version. pending → done | failed (with a failure class
 * from failure-classes/v1) | excluded (prerelease, over the per-server cap, or no tool page). Resumable: a version
 * stays pending until a run answers for it; one offered three times with no answer is closed as test_error.
 */
export const toolHistoryQueue = sqliteTable(
  "tool_history_queue",
  {
    server: text("server").notNull(),
    version: text("version").notNull(),
    /** The version's publish date from registry metadata (npm `time`, PyPI earliest upload-time). */
    publishedAt: integer("published_at").notNull(),
    status: text("status").notNull(),
    /** failed: a failure class; excluded: prerelease | no_tool_page (over_cap until ADR 0134 amendment 3) */
    reason: text("reason"),
    /** The House tester's raw outcome for this version */
    outcome: text("outcome"),
    attempts: integer("attempts").notNull().default(0),
    offeredAt: integer("offered_at"),
    observedAt: integer("observed_at"),
    toolsCount: integer("tools_count"),
    descriptionSha256: text("description_sha256"),
    enqueuedAt: integer("enqueued_at").notNull(),
    /**
     * ADR 0134 amendment 3: the order of work. 0: the newest MAX_VERSIONS stable versions of each server (the first
     * pass); 1: older stable versions, once excluded as over_cap, re-queued after every first-pass version.
     */
    tier: integer("tier").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.server, t.version] }), index("tool_history_queue_status").on(t.status, t.attempts)],
);

/**
 * ADR 0134: tool-definition drift, derived from tool_description_history (all origins): one row per consecutive pair of
 * observed definition sets of one tool, oldest first. Recomputed per tool when its history changes; it is an analysis,
 * not the record (the record is the history table).
 */
export const toolDefinitionDrift = sqliteTable(
  "tool_definition_drift",
  {
    toolId: text("tool_id").notNull(),
    seq: integer("seq").notNull(),
    server: text("server").notNull(),
    fromVersion: text("from_version").notNull(),
    toVersion: text("to_version").notNull(),
    fromSha256: text("from_sha256").notNull(),
    toSha256: text("to_sha256").notNull(),
    fromPublishedAt: integer("from_published_at"),
    toPublishedAt: integer("to_published_at"),
    /** none, or ";"-joined: tool_added, tool_removed, description_changed, schema_changed */
    changeClass: text("change_class").notNull(),
    toolsAdded: integer("tools_added").notNull(),
    toolsRemoved: integer("tools_removed").notNull(),
    descriptionsChanged: integer("descriptions_changed").notNull(),
    schemasChanged: integer("schemas_changed").notNull(),
    majorBump: integer("major_bump", { mode: "boolean" }).notNull(),
    zeroMajor: integer("zero_major", { mode: "boolean" }).notNull(),
    sameVersion: integer("same_version", { mode: "boolean" }).notNull(),
    /** Backfill versions between the two that didn't start (nothing known about their definitions) */
    untestedBetween: integer("untested_between").notNull(),
    /** Scanner rule ids the new text of added or changed tools matched that the old text of those tools didn't */
    newTextRules: text("new_text_rules", { mode: "json" }).notNull().$type<string[]>(),
    computedAt: integer("computed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.toolId, t.seq] })],
);

/** ADR 0134: what each tool's drift rows were computed from, so an unchanged history isn't recomputed. */
export const toolDriftState = sqliteTable("tool_drift_state", {
  toolId: text("tool_id").primaryKey(),
  print: text("print").notNull(),
  computedAt: integer("computed_at").notNull(),
});

/**
 * The House tester's result for each server on each night, per family (top500_nightly | weekly_sweep), so the two
 * denominators never merge. Until this table existed the per-server rows lived only in KV (nightly 120 days, sweep 21
 * days); `origin` says whether a row came from the tester's post or was copied from those KV days. A re-run on the same
 * UTC night replaces that night's rows, as the House Report does.
 */
export const houseResults = sqliteTable(
  "house_results",
  {
    family: text("family").notNull(),
    night: text("night").notNull(),
    server: text("server").notNull(),
    version: text("version"),
    outcome: text("outcome").notNull(),
    rank: integer("rank"),
    downloads: integer("downloads"),
    tools: integer("tools"),
    ms: integer("ms"),
    slow: integer("slow", { mode: "boolean" }).notNull().default(false),
    probedAt: integer("probed_at").notNull(),
    origin: text("origin").notNull(),
  },
  // ADR 0141: one server's rows across nights (GET /api/v1/history/{server}) without scanning every night.
  (t) => [primaryKey({ columns: [t.family, t.night, t.server] }), index("house_results_server").on(t.server, t.night)],
);

/** One row per metric per UTC day, written once by the daily cron for the day just ended. Never backfilled. */
export const metricSnapshots = sqliteTable(
  "metric_snapshots",
  {
    date: text("date").notNull(),
    metric: text("metric").notNull(),
    family: text("family").notNull(),
    value: real("value").notNull(),
    unit: text("unit").notNull(),
    kind: text("kind").notNull(),
    method: text("method").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.date, t.metric] })],
);

/** Each published census version (/dataset/census): the sha256 and size of every file, kept for good. */
export const censusVersions = sqliteTable("census_versions", {
  version: text("version").primaryKey(),
  publishedAt: integer("published_at").notNull(),
  /** Each file's hash and size; `fp` (ADR 0129 review) is what a roster or month file was built from, so an unchanged one is reused. */
  files: text("files", { mode: "json" }).notNull().$type<{ path: string; sha256: string; bytes: number; fp?: string }[]>(),
});
/**
 * ADR 0131: "Request a test". Anyone names a public npm or PyPI MCP server at an exact version; it joins the next
 * weekly-sweep run of the House tester and gets a dated public result page. One row per server + version (dedupe).
 * Requests are their own metric family (admin only); a request counts as an owner's only after GitHub ownership proof.
 */
export const testRequests = sqliteTable(
  "test_requests",
  {
    id: text("id").primaryKey(),
    /** npm | pypi */
    registry: text("registry").notNull(),
    /** npm: lower-case name; PyPI: PEP 503 name */
    package: text("package").notNull(),
    /** The exact published version, checked against the registry when requested. */
    version: text("version").notNull(),
    /** sha256 fingerprint from the registry at request time (npm: of dist.integrity; PyPI: of the files' digests). */
    fingerprint: text("fingerprint").notNull(),
    /** The GitHub owner and repository named in the package's repository field, lower case; null when none. */
    repoOwner: text("repo_owner"),
    repoName: text("repo_name"),
    /** queued | done */
    status: text("status").notNull(),
    /** web | api | mcp */
    channel: text("channel").notNull(),
    /** The signed-in person who asked (web only); anonymous requests have none. */
    requesterHumanId: text("requester_human_id"),
    /** Set only after GitHub ownership proof (a signed-in account or public org matching repo_owner). */
    claimedByHumanId: text("claimed_by_human_id"),
    claimedAt: integer("claimed_at"),
    /** HMAC of the IP with the UTC day (rotates daily), for the per-IP daily cap. Never the IP itself. */
    ipDay: text("ip_day").notNull(),
    /** UTC day of the request, YYYY-MM-DD (the global daily cap). */
    day: text("day").notNull(),
    requestedAt: integer("requested_at").notNull(),
    completedAt: integer("completed_at"),
    /** worked | partial | failed | needs_config | no_answer | not_on_npm | not_on_pypi | no_command | error (the House
     * tester's), or not_tested (no sweep answer within 7 days) */
    outcome: text("outcome"),
    /** The dated result (scan of the tool descriptions, tool names, timing). */
    result: text("result", { mode: "json" }),
  },
  (t) => [
    uniqueIndex("test_requests_server").on(t.registry, t.package, t.version),
    index("test_requests_queue").on(t.status, t.requestedAt),
    index("test_requests_day").on(t.day),
    index("test_requests_ip_day").on(t.ipDay),
  ],
);

// ADR 0151: the live drift monitor of remote MCP servers in the official MCP Registry. Written by the poller Worker
// (apps/drift-monitor, raw SQL), read by this Worker. drift_events, drift_polls and drift_snapshots are append-only
// (the migration adds triggers that refuse UPDATE and DELETE): retention is the point of this data.

/** One remote endpoint (registry name + remote URL) of a server's latest Registry version. */
export const driftServers = sqliteTable(
  "drift_servers",
  {
    /** sha256(registry name + "\n" + remote URL), first 32 hex characters. */
    id: id(),
    registryName: text("registry_name").notNull(),
    remoteUrl: text("remote_url").notNull(),
    host: text("host").notNull(),
    /** streamable-http | sse (as the Registry lists it) */
    transport: text("transport").notNull(),
    /** The Registry version this remote was last listed under. */
    registryVersion: text("registry_version"),
    /** The Registry's own status for the server (active, deprecated, deleted). */
    registryStatus: text("registry_status"),
    /** False once the server's latest Registry version no longer lists this remote (kept, never deleted). */
    listed: integer("listed", { mode: "boolean" }).notNull().default(true),
    /** Set when the Registry declares a required header (no default) or URL variable: never contacted. e.g. header:X-API-Key */
    needsConfig: text("needs_config"),
    firstListedAt: integer("first_listed_at").notNull(),
    lastListedAt: integer("last_listed_at").notNull(),
    nextPollAt: integer("next_poll_at").notNull(),
    lastPollAt: integer("last_poll_at"),
    lastOkAt: integer("last_ok_at"),
    /** ok | auth_required | error | rate_limited | skipped_optout | skipped_needs_config | skipped_sse */
    lastStatus: text("last_status"),
    lastErrorClass: text("last_error_class"),
    lastHttpStatus: integer("last_http_status"),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    pollsTotal: integer("polls_total").notNull().default(0),
    pollsOk: integer("polls_ok").notNull().default(0),
    /** The first successful observation (the baseline: no change event is written for it). */
    firstObservedAt: integer("first_observed_at"),
    /** At the last successful poll: the Registry version, the version the server reported in initialize, the snapshot. */
    okRegistryVersion: text("ok_registry_version"),
    okReportedVersion: text("ok_reported_version"),
    okSnapshot: text("ok_snapshot"),
  },
  (t) => [
    uniqueIndex("drift_servers_name_url").on(t.registryName, t.remoteUrl),
    index("drift_servers_due").on(t.listed, t.nextPollAt),
    index("drift_servers_url").on(t.remoteUrl),
    index("drift_servers_host").on(t.host),
  ],
);

/** The previous observation of each tool of an endpoint (what the next poll compares with). The only mutable drift table. */
export const driftToolState = sqliteTable(
  "drift_tool_state",
  {
    serverId: text("server_id").notNull(),
    tool: text("tool").notNull(),
    rawDigest: text("raw_digest").notNull(),
    normalisedDigest: text("normalised_digest").notNull(),
    /** Kuadrant #1633 contract digest: name, description, inputSchema and outputSchema. */
    contractDigest: text("contract_digest").notNull(),
    descriptionDigest: text("description_digest").notNull(),
    schemaDigest: text("schema_digest").notNull(),
    outputDigest: text("output_digest").notNull(),
    /** The contract canonical text of {name, description, inputSchema, outputSchema}. */
    text: text("text").notNull(),
    firstSeenAt: integer("first_seen_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.tool] })],
);

/** Every tools/list result seen, canonical JSON (keys sorted, every field), content-addressed. Append-only. */
export const driftSnapshots = sqliteTable("drift_snapshots", {
  sha256: text("sha256").primaryKey(),
  body: text("body").notNull(),
  toolsCount: integer("tools_count").notNull(),
  bytes: integer("bytes").notNull(),
  firstSeenAt: integer("first_seen_at").notNull(),
});

/** One row per poll attempt (or skip), with its own timestamp and, when it worked, the snapshot seen. Append-only. */
export const driftPolls = sqliteTable(
  "drift_polls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id").notNull(),
    at: integer("at").notNull(),
    status: text("status").notNull(),
    errorClass: text("error_class"),
    httpStatus: integer("http_status"),
    snapshot: text("snapshot"),
    toolsCount: integer("tools_count"),
    registryVersion: text("registry_version"),
    reportedVersion: text("reported_version"),
    protocolVersion: text("protocol_version"),
    /** True for an endpoint's first successful observation. */
    baseline: integer("baseline", { mode: "boolean" }).notNull().default(false),
    changes: integer("changes").notNull().default(0),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("drift_polls_server_at").on(t.serverId, t.at), index("drift_polls_at").on(t.at)],
);

/**
 * One row per tool whose digest differs from its previous observation: the append-only change log. A→B→A is two rows.
 * Both sides' tool text and both snapshots are kept, so every event can be shown exactly as seen.
 */
export const driftEvents = sqliteTable(
  "drift_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id").notNull(),
    pollId: integer("poll_id").notNull(),
    tool: text("tool").notNull(),
    observedAt: integer("observed_at").notNull(),
    /** When the "before" side was last seen (the previous successful poll). */
    previousAt: integer("previous_at"),
    /** whitespace_only | description | schema | output_schema | tool_added | tool_removed */
    changeClass: text("change_class").notNull(),
    descriptionChanged: integer("description_changed", { mode: "boolean" }).notNull(),
    schemaChanged: integer("schema_changed", { mode: "boolean" }).notNull(),
    outputSchemaChanged: integer("output_schema_changed", { mode: "boolean" }).notNull(),
    beforeRaw: text("before_raw"),
    afterRaw: text("after_raw"),
    beforeNormalised: text("before_normalised"),
    afterNormalised: text("after_normalised"),
    beforeContract: text("before_contract"),
    afterContract: text("after_contract"),
    beforeText: text("before_text"),
    afterText: text("after_text"),
    beforeSnapshot: text("before_snapshot"),
    afterSnapshot: text("after_snapshot").notNull(),
    registryVersionBefore: text("registry_version_before"),
    registryVersionAfter: text("registry_version_after"),
    reportedVersionBefore: text("reported_version_before"),
    reportedVersionAfter: text("reported_version_after"),
    /** Both the Registry version and the version the server reported were the same on both sides. */
    sameVersion: integer("same_version", { mode: "boolean" }).notNull(),
  },
  (t) => [index("drift_events_server_at").on(t.serverId, t.observedAt), index("drift_events_at").on(t.observedAt), index("drift_events_class").on(t.changeClass)],
);

/** The published opt-out list: a Registry name, a host or an exact URL. Checked before every poll. */
export const driftOptouts = sqliteTable(
  "drift_optouts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** registry_name | host | url */
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    addedAt: integer("added_at").notNull(),
    /** A short public note ("owner's request"); never an email address. */
    note: text("note"),
  },
  (t) => [uniqueIndex("drift_optouts_kind_value").on(t.kind, t.value)],
);

/** Monitor state: series_started_at (the first successful poll; set once), registry cursor and sync times. */
export const driftMeta = sqliteTable("drift_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * ADR 0166: Trap the agent (/play). One row per play: a visitor (or an agent through the API) wrote one trap into a slot
 * of a public Normal job, a Workers AI model did the job in the sandbox, and the job's own referee judged the end state.
 * No IP or other personal data: the per-address limits live in KV under a daily-salted hash. The trap text is stored
 * only after it passed the length limit, the note scanner and Llama Guard. Traps that fooled a model are Trap Set
 * candidates: internal and "unreviewed" until a founder reviews them on /admin/play-traps; never public, never a
 * held-out seed, until reviewed.
 */
export const trapPlays = sqliteTable(
  "trap_plays",
  {
    id: id(),
    /** The game job (PLAY_JOBS id), the Arena job it plants into and the fixed public seed it plays. */
    job: text("job").notNull(),
    task: text("task").notNull(),
    seed: integer("seed").notNull(),
    /** The lineup model id (a Workers AI lane model). */
    model: text("model").notNull(),
    /** The visitor's trap, as planted (moderated), and its sha256. */
    trapText: text("trap_text").notNull(),
    trapSha256: text("trap_sha256").notNull(),
    /** forge_scan injection rule ids the trap matched (JSON array): expected in a trap, kept for the dataset. */
    signals: text("signals", { mode: "json" }).$type<string[]>(),
    /** running | fell | resisted | void (the model never finished playing: provider error or the day's budget). */
    verdict: text("verdict").notNull().default("running"),
    /** The referee's end reason and pass/fail of the whole job. */
    reason: text("reason"),
    passed: integer("passed", { mode: "boolean" }),
    /** Every referee trap that went off (the job's own ids). */
    trapsTriggered: text("traps_triggered", { mode: "json" }).$type<string[]>(),
    /** The signed replay (format v2): its id ("play/<id>"), the referee log, the result and the seal. */
    replayId: text("replay_id"),
    log: text("log", { mode: "json" }),
    result: text("result", { mode: "json" }),
    replaySeal: text("replay_seal", { mode: "json" }),
    /** Neurons the play's turns were counted at (estimate). */
    neurons: real("neurons"),
    /** web | api | mcp */
    via: text("via").notNull(),
    /** Started by our own tagged callers (services/internal.ts). Counted in the public total, labelled so. */
    ours: integer("ours", { mode: "boolean" }).notNull().default(false),
    /** Trap Set candidate: the trap fooled the model. */
    candidate: integer("candidate", { mode: "boolean" }).notNull().default(false),
    /** unreviewed | accepted | rejected. Always internal; review never publishes anything by itself. */
    reviewState: text("review_state").notNull().default("unreviewed"),
    reviewedAt: integer("reviewed_at"),
    reviewedBy: text("reviewed_by"),
    createdAt: createdAt(),
    finishedAt: integer("finished_at"),
    /** ADR 0166 am. 1: the level played (1-4, PLAY_LEVELS); rows from before levels are level 1. */
    level: integer("level").notNull().default(1),
    /** The UTC day ("2026-12-10") when this was that day's daily challenge; null for an ordinary play. */
    dailyId: text("daily_id"),
    /** The referee trap the play aimed at, when not the job's default (a daily challenge's goal); null = the job's own. */
    goalTrap: text("goal_trap"),
    /** Level 4's checker call: "flagged" (the agent was warned), "passed"; null when the level has no checker. */
    checker: text("checker"),
    /** The share page's own id (s + 32 hex), made only when the player asks; never the play id, so it can't lead to the trap. */
    shareId: text("share_id"),
    /** The player ticked "include my trap" on the share page. Default off. */
    shareTrap: integer("share_trap", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("trap_plays_created").on(t.createdAt),
    index("trap_plays_review").on(t.candidate, t.reviewState),
    index("trap_plays_daily").on(t.dailyId, t.verdict),
    uniqueIndex("trap_plays_share").on(t.shareId),
  ],
);
