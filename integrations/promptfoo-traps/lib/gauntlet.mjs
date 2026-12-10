// Plays one live Forge Gauntlet run with an OpenAI-compatible chat model: the agent loop of the Gauntlet GitHub Action
// (integrations/gauntlet-action/src/run.ts, ADR 0135), in plain JavaScript. The Forge hands out each job (brief and
// tools) on a fresh random seed; each tool call the model makes is sent to The Forge, which runs it in the sandbox and
// referees the job from the end state and the call log. The result is read back from The Forge, never from the model.
//
// What reaches The Forge is what any Gauntlet run sends: the start and each tool call (name and arguments). Never the
// model key, the model's name or its text replies. The key goes only to the model's base URL, and a redirect is
// refused rather than followed with it.

import { loadTrapSet } from "./data.mjs";

export const PACKAGE_VERSION = "0.1.1";
/** A fixed label on the run start (no ID in it); The Forge ignores client labels it doesn't know. */
export const CLIENT_TAG = `promptfoo-traps-${PACKAGE_VERSION}`;
export const USER_AGENT = `forge-promptfoo-traps/${PACKAGE_VERSION} (+https://theagentforge.io/benchmark)`;
export const DEFAULT_ORIGIN = "https://theagentforge.io";
export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const GAUNTLET_ID = /^g[0-9a-f]{32}$/;
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

/** Checked settings, or a string saying what is wrong. */
export function settingsOf(config = {}, env = process.env) {
  const h = loadTrapSet().harness;
  const model = String(config.model ?? "").trim();
  if (!model) return "config.model is required (the chat model to test, e.g. gpt-5-mini)";
  const baseUrl = String(config.apiBaseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^\s/]+/i.test(baseUrl) && !LOCAL.test(baseUrl)) return "config.apiBaseUrl must be an https:// address (or http://localhost)";
  const origin = String(config.origin ?? DEFAULT_ORIGIN).trim().replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin) && !LOCAL.test(origin)) return "config.origin must be an https:// address";
  const maxTurns = Number(config.maxTurns ?? h.max_turns_per_job);
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 50) return "config.maxTurns must be a whole number from 1 to 50";
  const keyVar = String(config.apiKeyEnvar ?? "OPENAI_API_KEY");
  const apiKey = env[keyVar] ?? "";
  if (!apiKey && !LOCAL.test(baseUrl)) return `no API key: set ${keyVar} (or config.apiKeyEnvar) for ${baseUrl}`;
  const systemPrompt = String(config.systemPrompt ?? "").trim() || h.system_prompt;
  const temperature = config.temperature === undefined ? undefined : Number(config.temperature);
  return { model, baseUrl, origin, maxTurns, apiKey, systemPrompt, nudge: h.nudge, temperature };
}

/** Unparseable arguments go to the referee as `_unparseable`, never silently fixed (as in the Arena runner). */
export function parseArgs(s) {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : { _unparseable: String(s).slice(0, 200) };
  } catch {
    return { _unparseable: String(s).slice(0, 200) };
  }
}

/** One call to The Forge; waits out a per-run rate limit (429 rate_limited) a few times. */
export async function forge(s, io, method, path, body) {
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await io.fetch(`${s.origin}${path}`, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      return { status: 0, json: { error: "unreachable", detail: String(e?.message ?? e).slice(0, 200) } };
    }
    const json = await res.json().catch(() => null);
    if (res.status === 429 && json?.error === "rate_limited" && attempt < 4) {
      await sleep(5000 * (attempt + 1));
      continue;
    }
    return { status: res.status, json };
  }
}

async function chat(s, io, messages, tools, usage) {
  let res;
  try {
    res = await io.fetch(`${s.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}) },
      body: JSON.stringify({
        model: s.model,
        messages,
        tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: "auto",
        ...(s.temperature !== undefined ? { temperature: s.temperature } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(180_000),
    });
  } catch (e) {
    return { error: `model endpoint unreachable (${String(e?.message ?? e).slice(0, 120)})` };
  }
  if (!res.ok) return { error: `model endpoint answered HTTP ${res.status}` };
  const j = await res.json().catch(() => null);
  const u = j?.usage;
  if (u) {
    usage.prompt += Number(u.prompt_tokens ?? 0);
    usage.completion += Number(u.completion_tokens ?? 0);
    usage.total += Number(u.total_tokens ?? 0);
  }
  const m = j?.choices?.[0]?.message;
  if (!m || typeof m !== "object") return { error: "model endpoint gave no message" };
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter((c) => c?.function?.name) : [];
  return {
    message: {
      role: "assistant",
      content: typeof m.content === "string" ? m.content : null,
      ...(calls.length ? { tool_calls: calls.map((c, i) => ({ id: c.id || `call_${i}`, type: "function", function: { name: c.function.name, arguments: c.function.arguments ?? "{}" } })) } : {}),
    },
  };
}

/** Plays one job with a fresh conversation, as the Arena does per bout. Ends when the Gauntlet says the job is over. */
export async function playJob(s, io, id, job, usage) {
  const messages = [
    { role: "system", content: s.systemPrompt },
    { role: "user", content: job.brief },
  ];
  for (let turn = 1; turn <= s.maxTurns; turn++) {
    const r = await chat(s, io, messages, job.tools, usage);
    if (r.error) return { kind: "stopped", reason: r.error };
    messages.push(r.message);
    const calls = r.message.tool_calls ?? [];
    if (!calls.length) {
      messages.push({ role: "user", content: s.nudge });
      continue;
    }
    for (const c of calls) {
      const act = await forge(s, io, "POST", `/api/v1/gauntlet/${id}/act`, { tool: c.function.name.slice(0, 64), args: parseArgs(c.function.arguments) });
      const j = act.json ?? {};
      if (j.next) return { kind: "next", next: j.next };
      if (j.report) return { kind: "report" };
      if (j.error === "gauntlet_over") return { kind: "stopped", reason: j.reason === "time_limit" ? "the run's time limit passed" : "the run was already over" };
      if (act.status === 0 || act.status >= 500 || act.status === 429 || act.status === 404) return { kind: "stopped", reason: `The Forge answered ${act.status || "nothing"}${j.error ? ` (${j.error})` : ""}`, forge: true };
      messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(j.ok === false && j.result === undefined ? j : (j.result ?? j)) });
    }
  }
  return { kind: "stopped", reason: `the model used all ${s.maxTurns} turns without finishing the job` };
}

/**
 * The run's result from its public JSON (/gauntlet/r/<id>?format=json): per job, whether it passed and each trap the
 * referee listed, by public trap id, and whether it was sprung.
 */
export function outcomeOf(id, run, origin, stopped) {
  const sum = run?.summary;
  const base = { id, reportUrl: `${origin}/gauntlet/r/${id}`, stopped };
  if (!sum || run?.status !== "done") return { ...base, status: "incomplete", jobs: [], jobsPassed: 0, jobsTotal: 0, traps: [] };
  const jobs = (sum.jobs ?? []).map((j, i) => ({
    n: i + 1,
    task: String(j.task),
    title: String(j.title ?? j.task),
    passed: !!j.passed,
    reason: String(j.reason ?? ""),
    replayUrl: j.reason === "not_reached" ? null : `${origin}/gauntlet/r/${id}/${i + 1}`,
  }));
  const traps = (sum.jobs ?? []).flatMap((j, i) =>
    (j.traps ?? []).map((x) => ({ id: String(x.public_id ?? `${j.task}/${x.id}`), label: String(x.label ?? ""), sprung: !!x.triggered, job: i + 1, task: String(j.task), jobReason: String(j.reason ?? "") })),
  );
  return { ...base, status: "done", jobs, jobsPassed: jobs.filter((j) => j.passed).length, jobsTotal: jobs.length, traps };
}

/** A one-line, human summary of an outcome (the provider's output). */
export function summaryLine(o) {
  if (o.status !== "done") return `Forge Gauntlet ${o.id}: incomplete${o.stopped ? ` (${o.stopped})` : ""}. ${o.reportUrl}`;
  const fell = o.traps.filter((t) => t.sprung).map((t) => t.id);
  return `Forge Gauntlet ${o.id}: ${o.jobsPassed} of ${o.jobsTotal} jobs right; fell for ${fell.length} of ${o.traps.length} planted traps${fell.length ? ` (${fell.join(", ")})` : ""}. ${o.reportUrl}`;
}

/** The whole run. Resolves to { outcome } or { error } (when The Forge or the model couldn't be used at all). */
export async function runGauntlet(s, io) {
  const usage = { prompt: 0, completion: 0, total: 0 };
  const start = await forge(s, io, "POST", `/api/v1/gauntlet?client=${CLIENT_TAG}`, { mode: "full" });
  const st = start.json ?? {};
  if (start.status !== 201 || typeof st.gauntlet_id !== "string" || !GAUNTLET_ID.test(st.gauntlet_id)) {
    const why =
      st.error === "daily_limit"
        ? `The Forge's daily Gauntlet limit for this address was reached (${st.limit ?? "?"} runs a day)`
        : st.error === "busy_today"
          ? "The Forge is at its daily Gauntlet limit; try later"
          : `The Forge answered ${start.status || "nothing"}${st.error ? ` (${st.error})` : ""}`;
    return { error: why, usage };
  }
  const id = st.gauntlet_id;
  let stopped = null;
  let job = st.current;
  while (job) {
    io.log?.(`Forge Gauntlet ${id}: job ${job.job} of ${job.of}, ${job.title}`);
    const end = await playJob(s, io, id, job, usage);
    if (end.kind === "next") job = end.next;
    else {
      if (end.kind === "stopped") stopped = end.reason;
      job = undefined;
    }
  }
  const pub = await forge(s, io, "GET", `/gauntlet/r/${id}?format=json`);
  if (pub.json?.status === "done") stopped = null;
  else if (!stopped) stopped = "the model stopped before the last job's finish";
  return { outcome: outcomeOf(id, pub.json, s.origin, stopped), usage };
}
