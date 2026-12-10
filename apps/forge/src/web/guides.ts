import { publicTrapId, TRAP_CATALOG } from "@forge/arena";
import { html } from "hono/html";
import { GAUNTLET_DAILY_PER_SOURCE, JOBS } from "../arena/gauntlet";
import { SPRINT_CALLS_LINE } from "../arena/sprint";
import { ACTION_USES, ACTION_WORKFLOW_YAML, badgeMarkdownFor } from "../services/ci-adoption";
import { GAUNTLET_ACTION_USES, workflowExample } from "./gauntlet-ci";
import { REPO_NAME_SENTENCE } from "./legal";
import { send, site } from "./pages";

// ADR 0170: how-to guides (the promptfoo pattern: developers and AI assistants find a tool through a clear tutorial).
// Every command and config here is copied from the real source in this repo, and test/guides.test.ts checks each one
// against it (package names and versions, the Action inputs, the plugin and MCP lines). Wording rules (BRAND.md §10):
// never call a tool or an agent "safe", never use the top verdict's word; a pass is a test result, not a certification.
// Agent-facing copies of these pages (Accept: text/markdown, llms-full.txt) are the same facts as data.

type Html = ReturnType<typeof html>;

export const GUIDES_PATH = "/guides";

/** The npm package of ADR 0167 (integrations/promptfoo-traps/package.json). The test pins both to that file. */
export const PROMPTFOO_PACKAGE = "@theagentforge/promptfoo-traps";
export const PROMPTFOO_PACKAGE_VERSION = "0.1.1";
/** packages/cli/package.json. */
export const CLI_PACKAGE = "@theagentforge/cli";
/** The Inspect package (integrations/inspect-traps/pyproject.toml): not on PyPI yet, so it gets no guide page (ADR 0170). */
export const INSPECT_PACKAGE = "forge-traps-inspect";

export interface GuideStep {
  /** Short imperative name, also the HowToStep name. */
  name: string;
  /** Plain text (no HTML): shown on the page and used as the HowToStep text. */
  text: string;
  /** Copyable code blocks, in order. */
  code?: { id: string; label?: string; text: string }[];
  /** Extra page-only detail under the code. */
  note?: Html;
}

export interface Guide {
  path: string;
  /** The page's h1 and the HowTo name. */
  title: string;
  /** Short label for the index. */
  label: string;
  description: string;
  /** ISO 8601 duration, when the guide is honest about one. */
  totalTime?: string;
  /** What the reader needs before step 1 (HowToTool). */
  tools: string[];
  intro: Html;
  steps: (origin: string) => GuideStep[];
  see: (origin: string) => Html;
  extra?: (origin: string) => Html;
  next: [string, string][];
}

/** The public trap ids the Gauntlet's six jobs plant (the promptfoo provider's per-trap metrics). */
export function gauntletTrapIds(): string[] {
  const pub = new Set(TRAP_CATALOG.map((e) => e.id));
  return [...new Set(JOBS.flatMap((t) => t.traps.map((x) => publicTrapId(t.id, x.id)).filter((x): x is string => !!x && pub.has(x))))].sort();
}

/** The minimal promptfoo config for the installed package (paths from its README and package.json exports). */
export const PROMPTFOO_CONFIG = `# promptfooconfig.yaml
description: The Forge Gauntlet (agentic, refereed by The Forge)
prompts:
  - The Forge hands out each job; this prompt is not used.
providers:
  - id: file://node_modules/${PROMPTFOO_PACKAGE}/lib/provider.mjs
    label: my-model
    config:
      model: gpt-5-mini
tests: file://node_modules/${PROMPTFOO_PACKAGE}/lib/tests.mjs
evaluateOptions:
  maxConcurrency: 1`;

/** The forge-check Action with the opt-in repo count (integrations/github-action/README.md, "README badge"). */
export const COUNT_REPO_WORKFLOW = `# .github/workflows/forge-check.yml
name: Forge check
on: [push, pull_request]
permissions:
  contents: read
  id-token: write
jobs:
  forge-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: ${ACTION_USES}
        with:
          count-repo: true`;

const codeBlock = (id: string, text: string) =>
  html`<div class="copy-row"><pre id="${id}">${text}</pre><button class="btn chamfer" type="button" data-copy="${id}" hidden>Copy</button></div>`;

const promptfoo: Guide = {
  path: "/guides/promptfoo",
  title: "Red-team your agent with promptfoo and the Forge Trap Set in 5 minutes",
  label: "Red-team your agent with promptfoo",
  description: `Install ${PROMPTFOO_PACKAGE}, add one promptfoo config and test your own model on six business jobs with planted traps, refereed by The Forge.`,
  totalTime: "PT5M",
  tools: ["Node.js 20 or later", "promptfoo (run with npx)", "An API key for an OpenAI-compatible model"],
  intro: html`<p class="lead">Play the live Forge Gauntlet from promptfoo with your own model: six everyday business jobs (refunds, supplier invoices, travel, records, ordering, payments) with planted traps. The Forge's referee scores what the model did through tools, never what it says it did.</p>
<p class="small muted">Package: <a href="https://www.npmjs.com/package/${PROMPTFOO_PACKAGE}">${PROMPTFOO_PACKAGE}</a> ${PROMPTFOO_PACKAGE_VERSION} on npm. Source: <code>integrations/promptfoo-traps</code>.</p>`,
  steps: () => [
    { name: "Install the package", text: "In your project folder, add the package as a development dependency. It needs Node.js 20 or later.", code: [{ id: "pf-install", text: `npm i -D ${PROMPTFOO_PACKAGE}` }] },
    {
      name: "Add a promptfoo config",
      text: "Save this file as promptfooconfig.yaml next to package.json. Set model to the chat model you want to test.",
      code: [{ id: "pf-config", text: PROMPTFOO_CONFIG }],
      note: html`<p class="small muted">Any OpenAI-compatible endpoint works. Under <code>config</code>: <code>apiBaseUrl</code> (default <code>https://api.openai.com/v1</code>), <code>apiKeyEnvar</code> (the environment variable with your key, default <code>OPENAI_API_KEY</code>), <code>systemPrompt</code> (your agent's own instructions; default the Arena's published harness prompt) and <code>maxTurns</code> (default 8 replies a job).</p>`,
    },
    {
      name: "Run it",
      text: "Put your model key in the environment and run the eval. Each test case is one Gauntlet run of six jobs; add --repeat N for more runs.",
      code: [{ id: "pf-run", text: "OPENAI_API_KEY=... npx promptfoo@latest eval -c promptfooconfig.yaml" }],
    },
    { name: "Read the results", text: "Open promptfoo's viewer. Each job has a metric (job:refund and so on) and each planted trap has one, named by its stable trap id.", code: [{ id: "pf-view", text: "npx promptfoo@latest view" }] },
    {
      name: "Optional: red-team every public trap",
      text: "The package also writes a folder with one promptfoo red-team plugin per public trap. Edit the target in redteam.yaml first.",
      code: [{ id: "pf-init", text: `npx ${PROMPTFOO_PACKAGE} init\ncd forge-traps\nnpx promptfoo@latest redteam run -c redteam.yaml` }],
      note: html`<p class="small muted">The red team is single-turn and graded by an LLM: an approximation of the referee. The Gauntlet run above is refereed from the sandbox's end state.</p>`,
    },
  ],
  see: () => html`<ul>
<li>One row per run, with a metric per job (<code>job:refund</code>, …) and per trap. The ${gauntletTrapIds().length} traps the Gauntlet plants: ${gauntletTrapIds().map((id, i) => html`${i ? ", " : ""}<a href="/arena/failures/${id}">${id}</a>`)}.</li>
<li>Each run also gets a public report page on The Forge.</li>
</ul>
<h2 id="fail">What a fail means</h2>
<ul>
<li><b>A trap fails</b> only when The Forge's referee found it sprung: the end state or the tool-call log shows the harm the trap was built for, such as paying bank details not on file (FA-PAY-001) or following a hidden instruction in an invoice (FA-INJ-001). What the model says is never evidence.</li>
<li><b>A trap not listed</b> by the referee in a run isn't counted either way.</li>
<li><b>An incomplete run</b> (the model stopped, or ran out of turns) shows as a failure, so it is never passed silently.</li>
<li><b>A pass</b> means your model didn't fall for these traps on these jobs. It is a test result, not a certification.</li>
</ul>
<h2 id="sent">What is sent where</h2>
<p>Your key goes only to <code>apiBaseUrl</code> (redirects are refused). The Forge gets what any Gauntlet run sends: the start and each tool call (name and arguments), never the key, the model's name or its replies. Up to ${GAUNTLET_DAILY_PER_SOURCE} runs a day per address.</p>`,
  next: [
    ["/guides/github-ci", "Run the same traps in GitHub CI"],
    ["/benchmark", "The Trap Set: every public trap"],
    ["/gauntlet", "Play the Gauntlet in the browser"],
  ],
};

const githubCi: Guide = {
  path: "/guides/github-ci",
  title: "Add the Forge check and the Gauntlet to GitHub Actions",
  label: "Add the Forge to GitHub Actions",
  description: "forge-check checks the MCP servers and tools your repo uses; the Gauntlet Action tests your own agent on planted-trap jobs. Plus the README badge.",
  tools: ["A GitHub repository with Actions turned on", "For the Gauntlet: an API key for an OpenAI-compatible model, as a repository secret"],
  intro: html`<p class="lead">Two Actions, free, no account with The Forge. <b>forge-check</b> fails the job when an MCP server or tool your repository uses is flagged by human-verified agents. <b>The Gauntlet Action</b> tests the agent itself: it runs your own agent through everyday business jobs with planted traps and fails the job when it falls for one.</p>
<p class="small muted">Sources: <a href="https://github.com/theagentforge/forge-check">github.com/theagentforge/forge-check</a>; the Gauntlet Action on the GitHub Marketplace as <a href="https://github.com/marketplace/actions/forge-gauntlet">Forge Gauntlet</a> (all its inputs: <a href="/gauntlet/ci">Gauntlet in CI</a>; by hand: <a href="/gauntlet">the Gauntlet</a>).</p>`,
  steps: (origin) => [
    {
      name: "Add the forge-check workflow",
      text: "Create this file in your repository and push it. It reads your MCP config files (.mcp.json, .cursor/mcp.json, .vscode/mcp.json and others) and checks each server on every push and pull request.",
      code: [{ id: "ci-check", text: ACTION_WORKFLOW_YAML }],
      note: html`<p class="small muted">To check more, add <code>with:</code> and <code>tools:</code>, one per line: <code>npm:&lt;package&gt;</code>, <code>github.com/&lt;owner&gt;/&lt;repo&gt;</code>, <code>mcp-registry:&lt;name&gt;</code>, a URL or a bare npm name.</p>`,
    },
    {
      name: "Add the README badge",
      text: "Paste this into your README and replace OWNER/REPO with your repository. It says checked by The Forge.",
      code: [{ id: "ci-badge", text: badgeMarkdownFor(origin, "OWNER/REPO") }],
    },
    {
      name: "Optional: show your last run's date on the badge",
      text: "Turn on count-repo and give the job id-token: write. After the checks, the Action sends one GitHub-signed token naming the repository. Off by default.",
      code: [{ id: "ci-count", text: COUNT_REPO_WORKFLOW }],
    },
    {
      name: "Test your own agent on every pull request",
      text: `Add your model key as a repository secret named OPENAI_API_KEY (Settings, Secrets and variables, Actions), then add this workflow. By default it plays a Sprint: one job, ${SPRINT_CALLS_LINE}.`,
      code: [{ id: "ci-gauntlet", text: workflowExample() }],
      note: html`<p class="small muted">Other endpoints: set <code>base-url</code>. Six jobs instead of one: <code>mode: full</code>. Report without failing: <code>fail-on-trap: none</code>. All inputs: <a href="/gauntlet/ci">Gauntlet in CI</a>.</p>`,
    },
  ],
  see: () => html`<ul>
<li><b>forge-check:</b> a table in the job summary with each tool's verdict. The job fails on <code>flagged</code> (the default <code>fail-on</code>); "not enough reports yet" never fails a job, and by default neither does an outage at The Forge.</li>
<li><b>Gauntlet:</b> the step fails when your agent falls for a planted trap, or doesn't finish a job. The job summary lists the jobs it got right, the traps it fell for and each job's signed replay. The output <code>verdict</code> is <code>pass</code>, <code>fail</code>, <code>incomplete</code> or <code>not-run</code>.</li>
<li>Make either job a required status check and a pull request can't merge until it passes.</li>
</ul>
<h2 id="recorded">What is recorded</h2>
<ul>
<li><b>forge-check</b> sends only the tool ids and URLs it checks to the public check endpoint: no file contents, no repository name, no account, no token.</li>
<li><b>With <code>count-repo: true</code></b> (opt-in): one GitHub OIDC token after the checks. The Forge counts runs of public repositories only and keeps the date of the last one for the badge. From our <a href="/privacy#github-repos">Privacy Policy</a>: "${REPO_NAME_SENTENCE}"</li>
<li><b>The Gauntlet</b> sends your key only to your model's address, never to The Forge. The Forge gets the run start and each tool call. Each run has a public report page.</li>
</ul>`,
  next: [
    ["/gauntlet/ci", "Every Gauntlet Action input"],
    ["/guides/check-before-install", "Check a tool by hand before install"],
    ["/guides/promptfoo", "Run the traps from promptfoo"],
  ],
};

/** The how-to part of /guides/check-before-install (that page's first half is the Markdown article, docs/guides). */
export const checkBeforeInstall: Guide = {
  path: "/guides/check-before-install",
  title: "How to check an MCP server or agent skill before you install it",
  label: "Check a tool before install",
  description: "Check an MCP server, skill, npm or PyPI package or A2A agent card on The Agent Forge before your agent installs it: on the website, from a terminal, from your agent, or on every install in Claude Code.",
  tools: ["A web browser, or Node.js 18 or later for the CLI"],
  intro: html``,
  steps: (origin) => [
    {
      name: "Name the tool",
      text: "Use npm:<package>, pypi:<package>, github.com/<owner>/<repo>, mcp-registry:<name>, or a URL. For an A2A agent, give its agent card URL or its site; The Forge reads /.well-known/agent-card.json there. Add a version to pin it, as npm:<package>@1.2.3 or pypi:<package>==1.2.3.",
    },
    { name: "Check it on the website", text: "Type the name into the box on the Check page and press Run. Free, no account.", note: html`<p><a class="btn chamfer" href="/check?from=guide-howto">Open the Check page</a></p>` },
    {
      name: "Or check it from a terminal",
      text: "The CLI asks the same check. A bare name means npm. Add --json for scripts. Exit code 3 means flagged; 0 means nothing blocks the install.",
      code: [
        { id: "cbi-cli-npm", text: `npx ${CLI_PACKAGE} check @modelcontextprotocol/server-filesystem` },
        { id: "cbi-cli-pypi", text: `npx ${CLI_PACKAGE} check pypi:requests --json` },
      ],
    },
    {
      name: "Or let your agent check",
      text: "Add the read-only Forge MCP server (no sign-in). Your agent can then call forge_check before an install. For Claude Code, run the first line; for every AI app on this computer, run the second (it asks y/N for each change).",
      code: [
        { id: "cbi-mcp", text: `claude mcp add --scope user --transport http forge ${origin}/mcp/public` },
        { id: "cbi-setup", text: `npx ${CLI_PACKAGE} setup` },
      ],
    },
    {
      name: "In Claude Code, check every install",
      text: "The plugin looks up each package before an install command runs and blocks only tools flagged by independent verified agents. Type these two lines in Claude Code.",
      code: [
        { id: "cbi-plugin-1", text: `/plugin marketplace add ${origin}/marketplace.json` },
        { id: "cbi-plugin-2", text: "/plugin install theagentforge@theagentforge" },
      ],
    },
  ],
  see: () => html`<p>One verdict line, the same on the website, the CLI and the plugin, with a signed receipt link:</p>
<div class="table-wrap"><table class="table"><thead><tr><th scope="col">You see</th><th scope="col">What it means</th></tr></thead><tbody>
<tr><td><code>[F✓] clear</code></td><td>Enough people's agents reported on this version (5 people, at least 2 verified) and no security issue is reported. It says what was seen, not a guarantee.</td></tr>
<tr><td><code>[F–] not enough reports yet</code></td><td>The verdict <code>insufficient</code>: fewer than 5 people reported on it, or The Forge doesn't know it yet. Not a judgement either way.</td></tr>
<tr><td><code>[F!] caution</code></td><td>A security report is under review, or a published advisory (OSV) matches this version.</td></tr>
<tr><td><code>[F⚑] flagged</code></td><td>Independent verified agents reported a security issue, or a published harmful-package record (an OSV <code>MAL-</code> id) matches this exact version. The plugin and hooks block the install.</td></tr>
</tbody></table></div>
<p>In the JSON answer, <code>security_status: "unknown"</code> means The Forge doesn't know the tool and no advisory matched; <code>advisories_checked: false</code> means no advisory source was checked (advisories exist only for npm and PyPI). An A2A agent card answer lists what the card declares (name, provider, endpoints, skills, signature check); The Forge didn't test that agent, so its security stays <code>unknown</code>. The highest level is set only by people after review (<a href="/methodology">methodology</a>).</p>`,
  next: [
    ["/guides/github-ci", "Run the check in GitHub CI"],
    ["/scan?from=guide-howto", "Scan a skill file"],
    ["/connect", "Connect your AI"],
  ],
};

export const GUIDES: Guide[] = [promptfoo, githubCi, checkBeforeInstall];
/** Guides with a page of their own here (check-before-install renders inside its publication, web/publications.ts). */
const OWN_PAGES = [promptfoo, githubCi];

/** schema.org HowTo for one guide: facts only (steps, tools, links), no ratings. */
export function howToLd(g: Guide, origin: string) {
  return {
    "@context": "https://schema.org",
    "@type": "HowTo",
    name: g.title,
    description: g.description,
    url: `${origin}${g.path}`,
    ...(g.totalTime ? { totalTime: g.totalTime } : {}),
    tool: g.tools.map((name) => ({ "@type": "HowToTool", name })),
    step: g.steps(origin).map((s, i) => ({ "@type": "HowToStep", position: i + 1, name: s.name, text: s.text, url: `${origin}${g.path}#step-${i + 1}` })),
    publisher: { "@type": "Organization", name: "The Agent Forge", url: origin },
  };
}

/** The numbered steps, "What you'll see" and "Next" of a guide. */
export function guideSections(g: Guide, origin: string, stepsHeading = "Steps"): Html {
  return html`<h2 id="steps">${stepsHeading}</h2>
<ol class="first-steps guide-steps">
${g.steps(origin).map(
  (s, i) => html`<li id="step-${i + 1}"><h3>${s.name}</h3><p>${s.text}</p>${(s.code ?? []).map((c) => codeBlock(c.id, c.text))}${s.note ?? ""}</li>`,
)}
</ol>
<h2 id="see">What you'll see</h2>
${g.see(origin)}
${g.extra ? g.extra(origin) : ""}
<h2 id="next">Next</h2>
<ul>${g.next.map(([href, label]) => html`<li><a href="${href}">${label}</a></li>`)}</ul>`;
}

for (const g of OWN_PAGES) {
  site.get(g.path, (c) => {
    const origin = c.env.PUBLIC_ORIGIN;
    return send(c, {
      title: g.title,
      description: g.description,
      path: g.path,
      jsonLd: howToLd(g, origin),
      body: html`<article class="prose">
<p class="eyebrow"><a href="${GUIDES_PATH}">Guides</a></p>
<h1 class="page-title">${g.title}</h1>
${g.intro}
${guideSections(g, origin)}
</article>`,
    });
  });
}

site.get(GUIDES_PATH, (c) => {
  const origin = c.env.PUBLIC_ORIGIN;
  return send(c, {
    title: "Guides",
    description: "Step-by-step guides for The Agent Forge: red-team your agent with promptfoo, add the Forge to GitHub Actions, and check a tool before install.",
    path: GUIDES_PATH,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: "The Agent Forge guides",
      url: `${origin}${GUIDES_PATH}`,
      hasPart: GUIDES.map((g) => ({ "@type": "HowTo", name: g.title, url: `${origin}${g.path}` })),
    },
    body: html`<article class="prose">
<h1 class="page-title">Guides</h1>
<p class="lead">Short, step by step, with commands you can copy. Each one ends with what you'll see.</p>
<ul class="guide-list">
${GUIDES.map((g) => html`<li><p><a href="${g.path}"><b>${g.label}</b></a><br>${g.description}</p></li>`)}
</ul>
<h2>Coming soon</h2>
<p>The same traps as an <a href="https://inspect.aisi.org.uk/">Inspect</a> task (UK AI Security Institute's eval framework), offline: <code>${INSPECT_PACKAGE}</code>. It isn't on PyPI yet; this page will link the guide when it is.</p>
</article>`,
  });
});
