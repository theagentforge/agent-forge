// A promptfoo custom provider (https://www.promptfoo.dev/docs/providers/custom-api/) that plays one live Forge
// Gauntlet run per test case with your chat model: six everyday business jobs with planted traps, refereed by The Forge
// from the sandbox's end state and tool-call log. The prompt is not used: The Forge hands out each job.
//
//   providers:
//     - id: file://node_modules/@theagentforge/promptfoo-traps/lib/provider.mjs
//       config: { model: gpt-5-mini }        # apiBaseUrl, apiKeyEnvar, systemPrompt, maxTurns, temperature, origin

import { runGauntlet, settingsOf, summaryLine } from "./gauntlet.mjs";
import { loadTrapSet } from "./data.mjs";

export default class ForgeGauntletProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    this.label = options.label;
    this.providerId = options.id ?? "forge-gauntlet";
    /** For tests: a fetch, sleep and log to use instead of the real ones. */
    this.io = options.io ?? { fetch: (...a) => fetch(...a), log: () => {} };
    this.env = options.env ?? process.env;
  }

  id() {
    return `forge-gauntlet:${String(this.config.model ?? "unset")}`;
  }

  async callApi(_prompt, context) {
    const s = settingsOf(this.config, this.env);
    if (typeof s === "string") return { error: s };
    const io = { ...this.io, log: this.io.log ?? ((m) => context?.logger?.debug?.(m)) };
    const r = await runGauntlet(s, io);
    const tokenUsage = { total: r.usage.total, prompt: r.usage.prompt, completion: r.usage.completion };
    if (r.error) return { error: r.error, tokenUsage };
    const x = loadTrapSet();
    return {
      output: summaryLine(r.outcome),
      tokenUsage,
      metadata: { forge: r.outcome, trap_set_version: x.trap_set.version, rules_version: x.trap_set.rules_version, canary_guid: x.canary_guid },
    };
  }
}
