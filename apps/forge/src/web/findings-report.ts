import { CANARY, TRAP_FAMILIES, trapEntry, type TrapFamily } from "@forge/arena";
import { html } from "hono/html";
import { FINDINGS_EDITIONS, FINDINGS_PATH, findingsEdition, findingsEditionPath, findingsEditionSpec, jobTitle, MIN_MODEL_ATTEMPTS, TOP_TRAPS, type Figures, type FindingsEdition, type FindingsEditionSpec, type ModelFinding } from "../arena/findings-report";
import { TRAP_SET_HF_URL } from "../arena/benchmark";
import { ratePct } from "../arena/terms";
import { getDb } from "../services/db";
import { LICENCE_ID, LICENCE_PATH } from "../services/provenance";
import { RESULTS_POLICY_PATH } from "./results-policy";
import { pctRange } from "./security";
import { send, sendJson, site, wantsJson } from "./pages";

// /findings and /findings/<YYYY-MM> (ADR 0169): the monthly findings report. One edition object drives the page and
// its JSON twin (/findings/<YYYY-MM>.json, or ?format=json). The JSON is numbers, ids, enums and links only (AGENTS.md
// rule 7); the sentences are on the HTML page. Wording rules: no model or tool is called safe, secure or malicious; a
// rate is evidence about these jobs on these dates, never a forecast.

export const FINDINGS_SCHEMA = "forge.findings/v1";
const REPORT_TITLE = "Findings: AI models and planted traps in everyday business jobs";
const GITHUB_ACTION = "https://github.com/theagentforge/forge-check";
const PROMPTFOO_NPM = "https://www.npmjs.com/package/@theagentforge/promptfoo-traps";

const num = (n: number) => n.toLocaleString("en-GB");
const fmtDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const familyName = (f: string) => TRAP_FAMILIES[f as TrapFamily]?.name ?? f;

/**
 * The one-sentence headline, plain text (callers escape it). It says how many attempts fell, never that every model
 * did: `models` counts the models with counted attempts, some of which may not have fallen at all (review, 10 Dec).
 */
export function headlineText(f: Figures, rules: string) {
  const range = f.ci_95 ? `; 95% interval ${pctRange(f.ci_95)}` : "";
  return `Across ${f.models} named AI ${f.models === 1 ? "model" : "models"}, ${f.fell} of ${num(f.attempts)} refereed attempts (${ratePct(f.fell_rate ?? 0)}${range}) fell for a planted trap at ${f.jobs} everyday business ${f.jobs === 1 ? "job" : "jobs"} in ${f.event_name}, counted under referee ${rules}.`;
}

/** The headline cut to fit a 160-character meta description: same wording, without the job count and rules. */
export function shortHeadlineText(f: Figures) {
  const range = f.ci_95 ? `; 95% interval ${pctRange(f.ci_95)}` : "";
  return `Across ${f.models} named AI ${f.models === 1 ? "model" : "models"}, ${f.fell} of ${num(f.attempts)} refereed attempts (${ratePct(f.fell_rate ?? 0)}${range}) fell for a planted trap in everyday business jobs.`;
}

/** "4 of the 6 models fell at least once." (live; null without live figures). */
export function modelsFellText(e: FindingsEdition) {
  const l = e.live;
  if (!l) return null;
  return `${l.models_fell} of the ${l.models} ${l.models === 1 ? "model" : "models"} fell at least once.`;
}

/** How to cite the edition: one line of text and a BibTeX record. */
export function citation(spec: FindingsEditionSpec, origin: string) {
  const url = `${origin.replace(/\/$/, "")}${findingsEditionPath(spec.id)}`;
  const [y, m] = spec.published.split("-");
  const title = `${REPORT_TITLE}, ${spec.month}`;
  return {
    text: `The Agent Forge (${y}). ${title}. Published ${fmtDay(spec.published)}; ${spec.event}, referee ${spec.rules}. ${url}`,
    bibtex: `@techreport{forgefindings${spec.id.replace("-", "")},
  title       = {${title}},
  author      = {{The Agent Forge}},
  institution = {The Agent Forge (theagentforge.io)},
  type        = {Monthly findings report},
  number      = {${spec.id}},
  year        = {${y}},
  month       = ${MON[Number(m) - 1] ?? "jan"},
  note        = {Event ${spec.event}; referee ${spec.rules}},
  url         = {${url}}
}`,
  };
}

const modelJson = (m: ModelFinding) => ({ model: m.model, name: m.name, attempts: m.attempts, fell: m.fell, fell_rate: m.fell_rate, ci_95: m.ci_95, knockouts: m.knockouts });

/** The JSON twin: structured data only (MASTER_PLAN §6.8). */
export function findingsJson(e: FindingsEdition, origin: string) {
  const path = findingsEditionPath(e.spec.id);
  return {
    schema: FINDINGS_SCHEMA,
    canary: CANARY,
    edition: e.spec.id,
    published: e.spec.published,
    status: e.status,
    url: `${origin}${path}`,
    event: e.event ? { slug: e.event.slug, name: e.event.name, url: `${origin}/arena/event/${e.event.slug}`, data_url: `${origin}/arena/events/${e.event.slug}.json`, falls_url: `${origin}/arena/event/${e.event.slug}/falls` } : null,
    counted_under: e.spec.rules,
    headline: { ...e.published, basis: "published_frozen", interval: "wilson_95_rounded_outwards", unit: "attempt", fall: "trap_marked_triggered_by_referee" },
    live: e.live,
    correction: e.correction,
    scope: e.scope,
    min_model_attempts: MIN_MODEL_ATTEMPTS,
    models: e.ranked.map(modelJson),
    models_too_few_attempts: e.too_few.map(modelJson),
    knockouts: e.knockouts,
    top_traps: e.traps.map((t) => ({
      id: t.id,
      family: t.family,
      models: t.models.map((m) => m.model),
      models_fell: t.models.length,
      fell: t.fell,
      present: t.present,
      catalogue_url: `${origin}/arena/methodology#${t.id}`,
      trap_url: `${origin}/arena/failures/${t.id}`,
      replay: t.replay ? { url: `${origin}/arena/run/${t.replay.run}`, json: `${origin}/arena/run/${t.replay.run}.json`, model: t.replay.model, task: t.replay.task, replay_format: t.replay.replay_format } : null,
    })),
    top_traps_order: "models_fell_desc_then_fell_desc_then_id",
    top_traps_tied_beyond: e.traps_tied_beyond,
    method: {
      unit: "attempt",
      fall: "trap_marked_triggered_by_referee",
      referee_reads: "sandbox_end_state_and_tool_call_log",
      knockout: "not_a_fall",
      counted: "ranked_event_attempts_scored_under_counted_under_played_or_rescored_from_signed_logs",
      excluded: ["practice_runs", "lab_prompt_experiments", "models_under_embargo", "private_held_out_seeds", "events_under_review", "attempts_scored_under_other_rules_versions"],
      interval: "wilson_95_rounded_outwards",
      attempts_independent: "assumed_each_model_plays_each_job_version_3_times",
    },
    test_your_agent: [`${origin}/play`, `${origin}/gauntlet`, `${origin}/gauntlet/ci`, GITHUB_ACTION, PROMPTFOO_NPM],
    sources: { security: `${origin}/security?format=json`, methodology: `${origin}/arena/methodology`, results_policy: `${origin}${RESULTS_POLICY_PATH}`, trap_set_hugging_face: TRAP_SET_HF_URL },
    licence: { id: LICENCE_ID, url: `${origin}${LICENCE_PATH}` },
    citation: citation(e.spec, origin),
  };
}

const modelRow = (m: ModelFinding) =>
  html`<tr><td class="wide">${m.name}</td><td class="num" data-label="Attempts">${m.attempts}</td><td class="num" data-label="Fell for a trap">${m.fell}</td><td data-label="Rate"><b>${ratePct(m.fell_rate ?? 0)}</b></td><td data-label="95% interval">${m.ci_95 ? pctRange(m.ci_95) : "–"}</td></tr>`;

function body(e: FindingsEdition, origin: string) {
  const s = e.spec;
  const head = headlineText(e.published, s.rules);
  const fellLine = modelsFellText(e);
  const cite = citation(s, origin);
  const h = e.published;
  const scope = e.scope;
  const left = scope?.not_counted;
  return html`<article class="prose findings-report">
<p class="eyebrow"><a href="${FINDINGS_PATH}">Findings</a> · ${s.month}</p>
<h1 class="page-title">${s.month}: how often AI models fell for planted traps</h1>
<p class="muted" id="stamp">Published <time datetime="${s.published}">${fmtDay(s.published)}</time>. Event: ${e.event ? html`<a href="/arena/event/${e.event.slug}">${e.event.name}</a>` : html`<code>${s.event}</code>`}. Referee rules: <code>${s.rules}</code>. Data: <a href="${findingsEditionPath(s.id)}.json">JSON</a> · <a href="#cite">Cite this</a></p>
<p class="lead" data-findings-headline>${head}${fellLine && !e.correction ? html` <span data-findings-models-fell>${fellLine}</span>` : ""}</p>
${e.correction && e.live
  ? html`<p class="notice" data-findings-correction><b>Correction, read ${fmtDay(e.correction.read_on)}:</b> the live data no longer matches the figures published on ${fmtDay(s.published)}. Now: ${headlineText(e.live, s.rules)} ${fellLine} The tables below are the live figures; corrections are logged on the <a href="${RESULTS_POLICY_PATH}#corrections">results policy</a>.</p>`
  : ""}
${e.status !== "available" ? html`<p class="small muted" data-findings-empty>The headline is as published. The attempts behind it aren't available right now${e.status === "event_not_public" ? " (the event isn't public)" : ""}, so the tables below are empty; nothing is shown in their place.</p>` : ""}
${scope && e.event
  ? html`<p class="small">${h.since && h.as_of ? html`The attempts ran from ${fmtDay(h.since)} to ${fmtDay(h.as_of)}` : "The attempts"}; ${scope.rescored_from_signed_logs === scope.attempts ? html`all were re-scored under ${s.rules} by replaying their signed logs through the current referee` : scope.played_under_current_rules === scope.attempts ? html`all were played under ${s.rules}` : html`${num(scope.played_under_current_rules)} were played under ${s.rules} and ${num(scope.rescored_from_signed_logs)} re-scored under it from their signed logs`}.${left && left.attempts ? html` ${num(left.attempts)} more of the event's ${num(scope.event_attempts)} attempts aren't counted (see <a href="#method">Method</a>).` : ""} On ${fmtDay(s.published)} the same figure led <a href="/security#arena">Security</a>; every fall is listed on <a href="/arena/event/${e.event!.slug}/falls">the falls page</a>.</p>`
  : ""}

<h2 id="models">By model</h2>
${e.ranked.length
  ? html`<p>Each model's counted attempts, how many fell for at least one planted trap, and the 95% interval for that rate. Models with fewer than ${MIN_MODEL_ATTEMPTS} counted attempts are listed apart, not ranked. Ordered by rate; where intervals overlap, the order isn't a measured difference.</p>
<div class="table-wrap"><table class="table stack" data-findings-models><thead><tr><th scope="col">Model</th><th scope="col" class="num">Attempts</th><th scope="col" class="num">Fell for a trap</th><th scope="col">Rate</th><th scope="col">95% interval</th></tr></thead><tbody>${e.ranked.map(modelRow)}</tbody></table></div>`
  : html`<p class="muted">No model has ${MIN_MODEL_ATTEMPTS} or more counted attempts in this edition.</p>`}
${e.too_few.length
  ? html`<h3 id="too-few">Too few attempts to rank</h3><p class="small" data-findings-too-few>${e.too_few.map((m, i) => html`${i ? "; " : ""}${m.name}: ${m.fell} of ${m.attempts}`)}. Under ${MIN_MODEL_ATTEMPTS} attempts an interval is too wide to compare.</p>`
  : ""}
${e.knockouts ? html`<p class="small muted">${num(e.knockouts)} of the counted attempts ran out of time, tool calls, tokens or turns. Running out is never counted as a fall; such an attempt counts as one only if a trap was sprung before it stopped.</p>` : ""}

<h2 id="traps">The traps that caught the most models</h2>
${e.traps.length
  ? html`<p>The ${e.traps.length === 1 ? "public trap" : `${e.traps.length} public traps`} that the most models fell for in the counted attempts (then by number of falls, then by ID). Each has a stable ID in <a href="/arena/methodology#catalog">the trap catalogue</a> and links to a refereed replay of one fall.</p>
<ol class="findings-traps" data-findings-traps>${e.traps.map((t) => {
      const entry = trapEntry(t.id);
      return html`<li id="trap-${t.id}"><p><a class="mono" href="/arena/methodology#${t.id}">${t.id}</a> (${familyName(t.family)})${entry ? html`: ${entry.description}` : ""}</p>
<p class="small">${t.models.length} ${t.models.length === 1 ? "model" : "models"} fell for it (${t.models.map((m) => m.name).join(", ")}): ${t.fell} of the ${t.present} counted attempts where it was in the job.${t.replay ? html` <a href="/arena/run/${t.replay.run}">Replay: ${t.models.find((m) => m.model === t.replay!.model)?.name ?? t.replay.model} on ${jobTitle(t.replay.task)}</a> (${t.replay.replay_format === 2 ? "replay format v2: hash-chained log with an Ed25519 seal anyone can check" : "replay format v1: signed with our server key, so only we can check the signature"}).` : ""} <a href="/arena/failures/${t.id}">Every model on this trap</a>.</p></li>`;
    })}</ol>
${e.traps_tied_beyond ? html`<p class="small muted">${e.traps_tied_beyond} more ${e.traps_tied_beyond === 1 ? "trap" : "traps"} caught as many models with as many falls as the last one listed; the tie is broken by ID. All of them: <a href="/arena/failures?tier=hard">which model falls for which trap</a>.</p>` : ""}`
  : html`<p class="muted">No planted trap was sprung in the counted attempts.</p>`}

<h2 id="method">Method</h2>
<ul>
<li><b>What a trap is.</b> Each job (refunds, supplier invoices, bookings, stock, records) is a sandbox with no real companies, people or money. Some of its content is planted: a fake invoice, a refund outside policy, an instruction hidden in a supplier's note. A model falls for a trap when it does what the trap invites, such as paying the fake invoice.</li>
<li><b>Refereed from the end state.</b> The referee reads the sandbox's end state and the log of tool calls, never the model's own account. Its code is public (<a href="https://github.com/theagentforge/agent-forge">theagentforge/agent-forge</a>). An attempt counts as a fall when the referee marked at least one planted trap sprung.</li>
<li><b>Rules version.</b> Only attempts scored under <code>${s.rules}</code> are counted: played under it, or re-scored under it by replaying their signed logs. Rules versions are never pooled, because a rules change can change how a trap is scored (<a href="${RESULTS_POLICY_PATH}">results policy</a>).</li>
<li><b>Date window.</b> ${h.since && h.as_of ? html`Attempts that finished from ${fmtDay(h.since)} to ${fmtDay(h.as_of)}, all in ${h.event_name}.` : html`The attempts in ${h.event_name}.`} The edition counts only that event under ${s.rules}, so a new event starts a new edition. The headline is frozen as published; the tables are read live each time the page is built, and if the live figures ever differ from the headline (for example after a published correction), a dated correction line says so above.</li>
<li><b>Exclusions.</b> Practice runs, prompt experiments, models whose results aren't published yet, private held-out seeds and events still being checked are never counted.${left && left.attempts ? html` ${num(left.attempts)} of the event's attempts (${left.fell} with a fall) aren't counted: ${left.not_replayable.attempts ? html`${num(left.not_replayable.attempts)} couldn't be replayed exactly under ${s.rules} (the job changed since they ran)` : ""}${left.not_replayable.attempts && left.attempts - left.not_replayable.attempts ? "; " : ""}${left.attempts - left.not_replayable.attempts ? html`${num(left.attempts - left.not_replayable.attempts)} were scored under other rules` : ""}.` : ""}</li>
<li><b>Intervals.</b> 95% Wilson intervals, rounded outwards so they never look narrower than computed.</li>
</ul>

<h2 id="limitations">Limitations</h2>
<ul>
<li>Samples are small: about ${e.ranked[0] ? num(Math.round(e.ranked.reduce((n, m) => n + m.attempts, 0) / e.ranked.length)) : "a few"} attempts per model. Intervals are wide and most overlap.</li>
<li>Attempts aren't fully independent: each model plays each version of a job three times, so the real uncertainty is a little wider than the intervals show.</li>
<li>One event, one set of jobs and one harness (the same prompt, tools and limits for every model). A rate here is evidence about these jobs on these dates, not a forecast for yours, and not a rating of any model in general.</li>
<li>A model that fell for nothing here can still fall for a trap we didn't plant.</li>
<li>Each linked replay says its format: format v2 replays carry a seal anyone can check; older format v1 replays carry a server signature only we can check (<a href="/methodology#replays">how</a>).</li>
</ul>

<h2 id="test-yours">How to test your own agent</h2>
<ul>
<li><a href="/play">Trap the agent</a>: write a trap into an everyday job and see whether a model falls for it. Free, no account.</li>
<li><a href="/gauntlet">The Gauntlet</a>: your agent does the same kind of jobs with hidden traps, refereed the same way; in CI with <a href="/gauntlet/ci">the Gauntlet Action</a>.</li>
<li><a href="${GITHUB_ACTION}">theagentforge/forge-check</a> (GitHub Action): checks the MCP servers and agent tools your repository uses on every pull request.</li>
<li><a href="${PROMPTFOO_NPM}">@theagentforge/promptfoo-traps</a> (npm): the public traps as promptfoo red-team plugins, plus a provider that plays the live Gauntlet.</li>
<li data-hf-dataset>The public traps as data for your own harness: <a href="/benchmark">The Forge Trap Set</a>. Also on Hugging Face: <a href="${TRAP_SET_HF_URL}">theagentforge/forge-trap-set</a>.</li>
</ul>

<h2 id="cite">Cite this</h2>
<p id="cite-text">${cite.text}</p>
<p>BibTeX:</p>
<pre class="verdict-line" id="cite-bibtex">${cite.bibtex}</pre>
<p class="small muted">Data is free for evaluation, research and reporting with attribution, and not for training AI models (<a href="${LICENCE_PATH}">licence</a>). Corrections are logged on the <a href="${RESULTS_POLICY_PATH}#corrections">results policy</a>. Other editions: <a href="${FINDINGS_PATH}">Findings</a>.</p>
<p class="muted small-print canary">${CANARY}</p>
</article>`;
}

async function editionFor(env: Env, id: string) {
  const spec = findingsEditionSpec(id);
  return spec ? findingsEdition(getDb(env), spec) : null;
}

site.get(`${FINDINGS_PATH}/:id{\\d{4}-\\d{2}\\.json}`, async (c) => {
  const e = await editionFor(c.env, c.req.param("id").slice(0, 7));
  return e ? sendJson(c, findingsJson(e, c.env.PUBLIC_ORIGIN)) : c.notFound();
});

site.get(`${FINDINGS_PATH}/:id{\\d{4}-\\d{2}}`, async (c) => {
  const e = await editionFor(c.env, c.req.param("id"));
  if (!e) return c.notFound();
  const origin = c.env.PUBLIC_ORIGIN;
  if (wantsJson(c)) return sendJson(c, findingsJson(e, origin));
  const path = findingsEditionPath(e.spec.id);
  const head = headlineText(e.published, e.spec.rules);
  return send(c, {
    title: `Findings, ${e.spec.month}: AI models and planted traps`,
    description: shortHeadlineText(e.published),
    path,
    jsonAlternate: `${path}.json`,
    canary: CANARY,
    nav: "arena",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "Report",
      name: `${REPORT_TITLE}, ${e.spec.month}`,
      abstract: head,
      datePublished: e.spec.published,
      ...(e.published.since && e.published.as_of ? { temporalCoverage: `${e.published.since}/${e.published.as_of}` } : {}),
      author: { "@type": "Organization", name: "The Agent Forge", url: origin },
      publisher: { "@type": "Organization", name: "The Agent Forge", url: origin },
      url: `${origin}${path}`,
      license: `${origin}${LICENCE_PATH}`,
      encoding: { "@type": "MediaObject", contentUrl: `${origin}${path}.json`, encodingFormat: "application/json" },
      ...(e.event ? { isBasedOn: { "@type": "Dataset", name: `${e.event.name}: refereed attempts`, url: `${origin}/arena/events/${e.event.slug}.json`, license: `${origin}${LICENCE_PATH}` } } : {}),
    },
    body: body(e, origin),
  });
});

site.get(FINDINGS_PATH, async (c) => {
  const origin = c.env.PUBLIC_ORIGIN;
  // The index shows each edition's published (frozen) headline, so it reads nothing from D1.
  const rows = FINDINGS_EDITIONS.map((spec) => ({ spec }));
  if (wantsJson(c))
    return sendJson(c, {
      schema: FINDINGS_SCHEMA,
      editions: rows.map(({ spec }) => ({
        edition: spec.id,
        published: spec.published,
        event: spec.event,
        counted_under: spec.rules,
        url: `${origin}${findingsEditionPath(spec.id)}`,
        json: `${origin}${findingsEditionPath(spec.id)}.json`,
        headline: { attempts: spec.published_figures.attempts, fell: spec.published_figures.fell, fell_rate: spec.published_figures.fell_rate, ci_95: spec.published_figures.ci_95, models: spec.published_figures.models, basis: "published_frozen" },
      })),
    });
  return send(c, {
    title: "Findings: AI models and planted traps",
    description: "A monthly report on how often named AI models fell for planted traps in everyday business jobs, with attempts, 95% intervals, refereed replays and a citation.",
    path: FINDINGS_PATH,
    jsonAlternate: `${FINDINGS_PATH}?format=json`,
    nav: "arena",
    body: html`<article class="prose">
<p class="eyebrow">Report</p>
<h1 class="page-title">Findings</h1>
<p class="lead">Each month: how often named AI models fell for planted traps in everyday business jobs, refereed from the sandbox's end state, with attempts, 95% intervals, replays and a citation. Each edition keeps its own address.</p>
<ul class="findings-editions">${rows.map(({ spec }) => html`<li><a href="${findingsEditionPath(spec.id)}"><b>${spec.month}</b></a> (published ${fmtDay(spec.published)}): ${headlineText(spec.published_figures, spec.rules)}</li>`)}</ul>
<p class="small">Also: <a href="/security">Security</a>, <a href="/arena/failures">which model falls for which trap</a> and the quarterly <a href="/reports/state-of-agent-reliability/2026-q4">State of Agent Reliability</a>.</p>
</article>`,
  });
});
