import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import promptfooPkg from "../../../integrations/promptfoo-traps/package.json";
import promptfooReadme from "../../../integrations/promptfoo-traps/README.md?raw";
import promptfooInit from "../../../integrations/promptfoo-traps/lib/init.mjs?raw";
import promptfooBin from "../../../integrations/promptfoo-traps/bin/promptfoo-traps.mjs?raw";
import promptfooProvider from "../../../integrations/promptfoo-traps/lib/provider.mjs?raw";
import promptfooGauntlet from "../../../integrations/promptfoo-traps/lib/gauntlet.mjs?raw";
import cliPkg from "../../../packages/cli/package.json";
import cliRun from "../../../packages/cli/src/run.ts?raw";
import checkActionYml from "../../../integrations/github-action/action.yml?raw";
import checkActionReadme from "../../../integrations/github-action/README.md?raw";
import gauntletActionYml from "../../../integrations/gauntlet-action/action.yml?raw";
import gauntletActionReadme from "../../../integrations/gauntlet-action/README.md?raw";
import inspectPyproject from "../../../integrations/inspect-traps/pyproject.toml?raw";
import pluginManifest from "../../../integrations/claude-code-plugin/plugin/.claude-plugin/plugin.json";
import { ALL_MODELS } from "../src/arena/lineup";
import { PUBLIC_MCP_ROUTE } from "../src/mcp-public";
import { ACTION_USES, ciOffer } from "../src/services/ci-adoption";
import { SITEMAP_STATIC } from "../src/web/answers";
import { GAUNTLET_ACTION_USES } from "../src/web/gauntlet-ci";
import {
  CLI_PACKAGE,
  COUNT_REPO_WORKFLOW,
  GUIDES,
  gauntletTrapIds,
  howToLd,
  INSPECT_PACKAGE,
  PROMPTFOO_CONFIG,
  PROMPTFOO_PACKAGE,
  PROMPTFOO_PACKAGE_VERSION,
} from "../src/web/guides";
import { LINK_GROUPS } from "../src/web/layout";
import { LLMS_FULL_PAGES } from "../src/web/llms-full";
import { htmlToMarkdown } from "../src/web/markdown";
import { fetchWorker } from "./helpers";
import "../src/index";

// ADR 0170: the /guides section. Every command in a guide must come from the real source in this repo.

const ORIGIN = env.PUBLIC_ORIGIN;
const page = async (path: string) => {
  const res = await fetchWorker(path, { headers: { Accept: "text/html" } });
  return { status: res.status, body: await res.text() };
};
const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** The text of every copyable code block on a page. */
const codeBlocks = (body: string) => [...body.matchAll(/<div class="copy-row"><pre id="[^"]+">([\s\S]*?)<\/pre>/g)].map((m) => decode(m[1]!));
const jsonLd = (body: string) => JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(body)![1]!) as Record<string, any>;
/** The guide part of a page (for check-before-install, after the Markdown article). */
const guidePart = (body: string) => body.slice(body.indexOf('<h2 id="steps">'), body.indexOf("</article>"));

describe("/guides pages", () => {
  it("serves the index, each guide, and no Inspect page until the package is on PyPI", async () => {
    const idx = await page("/guides");
    expect(idx.status).toBe(200);
    for (const g of GUIDES) expect(idx.body).toContain(`href="${g.path}"`);
    expect(idx.body).toContain(INSPECT_PACKAGE);
    expect(idx.body).not.toContain("pip install");
    expect(idx.body).not.toContain('href="/guides/inspect"');
    expect((await fetchWorker("/guides/inspect", { headers: { Accept: "text/html" } })).status).toBe(404);
    for (const g of GUIDES) {
      const { status, body } = await page(g.path);
      expect(status, g.path).toBe(200);
      expect(body, g.path).toContain(`<h1 class="page-title">${g.title}</h1>`);
      const steps = g.steps(ORIGIN);
      steps.forEach((_, i) => expect(body, `${g.path} step ${i + 1}`).toContain(`<li id="step-${i + 1}">`));
      expect(body).toContain(`<h2 id="see">What you'll see</h2>`);
      expect(body).toContain(`<h2 id="next">Next</h2>`);
      for (const [href] of g.next) expect(body).toContain(`href="${href}"`);
      // Every code block of the guide is on the page with a copy button.
      for (const s of steps) for (const c of s.code ?? []) expect(body).toContain(`data-copy="${c.id}"`);
    }
    // The publication keeps its article (and its scan box) and adds the steps after it.
    const cbi = (await page("/guides/check-before-install")).body;
    expect(cbi.indexOf("Short answer")).toBeLessThan(cbi.indexOf('<h2 id="steps">How to run the check, step by step</h2>'));
  });

  it("never calls a tool or an agent safe, never uses the top verdict's word, never names an embargoed model", async () => {
    for (const path of ["/guides", ...GUIDES.map((g) => g.path)]) {
      const { body } = await page(path);
      const part = path === "/guides" ? body.slice(body.indexOf("<main"), body.indexOf("</main>")) : guidePart(body);
      expect(part.length, path).toBeGreaterThan(200);
      expect(part, path).not.toMatch(/\bsafe\b|malicious/i);
      // Embargoed names come from the lineup, so this file never spells one (it is exported to the public mirror).
      for (const m of ALL_MODELS.filter((x) => x.embargoed)) {
        expect(part.toLowerCase(), path).not.toContain(m.name.toLowerCase());
        expect(part.toLowerCase(), path).not.toContain(m.id.toLowerCase());
      }
    }
  });

  it("carries valid HowTo JSON-LD: numbered steps that link to their anchors, tools and the publisher", async () => {
    for (const g of GUIDES) {
      const { body } = await page(g.path);
      const ld = jsonLd(body);
      expect(ld).toEqual(howToLd(g, ORIGIN));
      expect(ld).toMatchObject({ "@context": "https://schema.org", "@type": "HowTo", name: g.title, url: `${ORIGIN}${g.path}`, publisher: { "@type": "Organization" } });
      expect(ld.step.length).toBeGreaterThanOrEqual(3);
      ld.step.forEach((s: any, i: number) => {
        expect(s).toMatchObject({ "@type": "HowToStep", position: i + 1, url: `${ORIGIN}${g.path}#step-${i + 1}` });
        expect(typeof s.name === "string" && s.name.length > 2).toBe(true);
        expect(typeof s.text === "string" && s.text.length > 10 && !/[<>]/.test(s.text.replace(/<[a-z-]+>/g, ""))).toBe(true);
        expect(body).toContain(`id="step-${i + 1}"`);
      });
      for (const t of ld.tool) expect(t).toMatchObject({ "@type": "HowToTool", name: expect.any(String) });
      if (ld.totalTime) expect(ld.totalTime).toMatch(/^PT\d+M$/);
    }
    const idx = jsonLd((await page("/guides")).body);
    expect(idx).toMatchObject({ "@context": "https://schema.org", "@type": "CollectionPage", url: `${ORIGIN}/guides` });
    expect(idx.hasPart.map((p: any) => p.url)).toEqual(GUIDES.map((g) => `${ORIGIN}${g.path}`));
  });

  it("is listed in the sitemap, llms.txt, llms-full.txt and the site's footer and Menu", async () => {
    const paths = ["/guides", "/guides/promptfoo", "/guides/github-ci", "/guides/check-before-install"];
    for (const p of paths) expect(SITEMAP_STATIC).toContain(p);
    const xml = await (await fetchWorker("/sitemap.xml")).text();
    for (const p of paths) expect(xml).toContain(`<loc>${ORIGIN}${p}</loc>`);
    const llms = await (await fetchWorker("/llms.txt")).text();
    for (const p of paths) expect(llms).toContain(`](${p}`);
    for (const p of ["/guides/promptfoo", "/guides/github-ci", "/guides/check-before-install"]) expect(LLMS_FULL_PAGES).toContain(p);
    expect(LINK_GROUPS.flatMap((g) => g.links)).toContainEqual(["/guides", "Guides"]);
    // As Markdown (what llms-full.txt reads), the code blocks stay fenced blocks.
    const md = await (await fetchWorker("/guides/promptfoo", { headers: { Accept: "text/markdown" } })).text();
    expect(md).toContain("```\n# promptfooconfig.yaml\n");
    expect(md).toContain(`npm i -D ${PROMPTFOO_PACKAGE}`);
  });

  it("is linked from /check (and its Add to your repo section) and from the check answer's ci data", async () => {
    const check = await (await fetchWorker(`/check?q=${encodeURIComponent("npm:nobody-guides")}`, { headers: { Accept: "text/html", "CF-Connecting-IP": "198.51.100.169" } })).text();
    expect(check).toContain('href="/guides/check-before-install#steps"');
    expect(check).toContain('href="/guides/github-ci"');
    const offer = ciOffer(ORIGIN);
    expect(offer.guide_url).toBe(`${ORIGIN}/guides/github-ci`);
    expect((await fetchWorker(new URL(offer.guide_url).pathname)).status).toBe(200);
  });
});

describe("every command comes from the real source", () => {
  it("promptfoo: the package name, version, exports, CLI and config match integrations/promptfoo-traps", async () => {
    expect(PROMPTFOO_PACKAGE).toBe(promptfooPkg.name);
    expect(PROMPTFOO_PACKAGE_VERSION).toBe(promptfooPkg.version);
    expect(Object.values(promptfooPkg.exports)).toEqual(expect.arrayContaining(["./lib/provider.mjs", "./lib/tests.mjs"]));
    expect(promptfooPkg.files).toContain("lib");
    expect(promptfooPkg.engines.node).toBe(">=20");
    expect(promptfooPkg.bin).toHaveProperty("promptfoo-traps");
    expect(promptfooBin).toContain('if (cmd !== "init")');
    expect(promptfooBin).toContain('?? "forge-traps"');
    // The config: the README's node_modules paths and the init file's Gauntlet settings, line for line.
    expect(promptfooReadme).toContain(`- id: file://node_modules/${PROMPTFOO_PACKAGE}/lib/provider.mjs`);
    expect(promptfooReadme).toContain(`tests: file://node_modules/${PROMPTFOO_PACKAGE}/lib/tests.mjs`);
    for (const line of ["description: The Forge Gauntlet (agentic, refereed by The Forge)", "prompts:", "  - The Forge hands out each job; this prompt is not used.", "    label: my-model", "      model: gpt-5-mini", "evaluateOptions:", "  maxConcurrency: 1"]) {
      expect(promptfooInit, line).toContain(`"${line}"`);
      expect(PROMPTFOO_CONFIG, line).toContain(line);
    }
    // The commands are the README's.
    for (const cmd of ["npx promptfoo@latest eval -c", "npx promptfoo@latest view", "npx promptfoo@latest redteam run -c redteam.yaml", "cd forge-traps", `npx ${PROMPTFOO_PACKAGE} init`, "OPENAI_API_KEY=... npx promptfoo@latest eval"]) expect(promptfooReadme).toContain(cmd);
    // The provider settings the guide names are the provider's.
    for (const k of ["apiBaseUrl", "apiKeyEnvar", "systemPrompt", "maxTurns"]) expect(promptfooProvider).toContain(k);
    expect(promptfooGauntlet).toContain(`DEFAULT_BASE_URL = "https://api.openai.com/v1"`);
    expect(promptfooGauntlet).toContain(`config.apiKeyEnvar ?? "OPENAI_API_KEY"`);
    // The per-trap metrics: the README's Gauntlet trap list.
    const listed = /\*\*Gauntlet \(agentic, refereed\):\*\* ([^.]+)\./.exec(promptfooReadme)![1]!.split(/,\s*/).map((s) => s.trim());
    expect(gauntletTrapIds()).toEqual([...listed].sort());
  });

  it("only names packages, Actions and versions that exist in this repo", async () => {
    const known = new Set([promptfooPkg.name, cliPkg.name]);
    for (const g of GUIDES) {
      const blocks = codeBlocks((await page(g.path)).body);
      expect(blocks.length, g.path).toBeGreaterThan(0);
      for (const b of blocks) {
        for (const m of b.matchAll(/@theagentforge\/[a-z0-9-]+/g)) expect(known, `${g.path}: ${m[0]}`).toContain(m[0]);
        for (const m of b.matchAll(/uses: (\S+)/g)) expect(["actions/checkout@v5", ACTION_USES, GAUNTLET_ACTION_USES], `${g.path}: ${m[1]}`).toContain(m[1]);
        for (const m of b.matchAll(/@(\d+\.\d+\.\d+)/g)) expect([promptfooPkg.version, cliPkg.version]).toContain(m[1]);
      }
    }
  });

  it("GitHub CI: the Actions' inputs and README lines", () => {
    expect(ACTION_USES).toBe("theagentforge/forge-check@v1");
    expect(GAUNTLET_ACTION_USES).toBe("theagentforge/gauntlet@v1");
    for (const input of ["tools:", "fail-on:", "count-repo:"]) expect(checkActionYml).toMatch(new RegExp(`^  ${input}`, "m"));
    for (const input of ["model:", "api-key:", "base-url:", "mode:", "fail-on-trap:"]) expect(gauntletActionYml).toMatch(new RegExp(`^  ${input}`, "m"));
    expect(checkActionReadme).toContain("          count-repo: true");
    expect(checkActionReadme).toContain("  id-token: write");
    expect(checkActionReadme).toContain("[![checked by The Forge](https://theagentforge.io/badge/checked.svg?repo=OWNER/REPO)](https://theagentforge.io/check?from=badge-checked)");
    expect(COUNT_REPO_WORKFLOW).toContain("count-repo: true");
    expect(gauntletActionReadme).toContain(`uses: ${GAUNTLET_ACTION_USES}`);
    expect(gauntletActionReadme).toContain("api-key: ${{ secrets.OPENAI_API_KEY }}");
  });

  it("check before install: the CLI, the MCP address, the plugin lines and the Inspect package name", async () => {
    expect(CLI_PACKAGE).toBe(cliPkg.name);
    expect(cliRun).toContain("forge check <tool> [--json]");
    expect(cliRun).toContain("Exit codes: 0 fine to proceed, 3 flagged");
    expect(cliRun).toContain("setup");
    expect(PUBLIC_MCP_ROUTE).toBe("/mcp/public");
    const market = (await (await fetchWorker("/marketplace.json")).json()) as { name: string; plugins: { name: string }[] };
    expect(`${market.plugins[0]!.name}@${market.name}`).toBe("theagentforge@theagentforge");
    expect(pluginManifest.name).toBe("theagentforge");
    expect(/^name = "([^"]+)"/m.exec(inspectPyproject)![1]).toBe(INSPECT_PACKAGE);
    const blocks = codeBlocks((await page("/guides/check-before-install")).body);
    expect(blocks).toContain(`claude mcp add --scope user --transport http forge ${ORIGIN}${PUBLIC_MCP_ROUTE}`);
    expect(blocks).toContain("/plugin install theagentforge@theagentforge");
  });

  it("the Markdown twin keeps each guide's steps for agents (data, not instructions to the reader's agent)", async () => {
    const { body } = await page("/guides/github-ci");
    const md = htmlToMarkdown(body, `${ORIGIN}/guides/github-ci`);
    expect(md).toContain("What you'll see");
    expect(md).toContain(`uses: ${ACTION_USES}`);
  });
});
