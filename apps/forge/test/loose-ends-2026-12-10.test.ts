import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TRAP_SET_HF_URL } from "../src/arena/benchmark";
import { findingsEditionPath } from "../src/arena/findings-report";
import { SPRINT_CALLS_LINE, SPRINT_MCP_CALLS_MAX, SPRINT_TOOL_CALLS } from "../src/arena/sprint";
import { GAUNTLET_INSTRUCTIONS, GAUNTLET_TOOLS } from "../src/mcp-public";
import gauntletMd from "../public/gauntlet.md";
import { fetchWorker } from "./helpers";
import "../src/index";

// 10 Dec 2026 loose ends (Dinike, 18:15 Colombo: "ok go ahead with all that is remaining"):
// (1) the Trap Set's Hugging Face dataset (ADR 0168) is linked wherever the Trap Set's downloads are listed, and as
// structured fields in the agent-facing JSON; (3) one wording for the Sprint's call budget everywhere.

const ldOf = (html: string) => {
  const m = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  return m ? (JSON.parse(m[1]!) as Record<string, unknown>) : null;
};
const text = async (path: string, accept?: string) => (await fetchWorker(path, accept ? { headers: { Accept: accept } } : undefined)).text();
const json = async (path: string) => (await fetchWorker(path, { headers: { Accept: "application/json" } })).json() as Promise<Record<string, any>>;

describe("the Trap Set on Hugging Face is linked where the Trap Set is described", () => {
  it("is the dataset ADR 0168 publishes", () => {
    expect(TRAP_SET_HF_URL).toBe("https://huggingface.co/datasets/theagentforge/forge-trap-set");
  });

  it("on /benchmark, /dataset, /dataset/datasheet, /arena/methodology and the findings report, in plain words", async () => {
    for (const path of ["/benchmark", "/dataset", "/dataset/datasheet", "/arena/methodology", findingsEditionPath("2026-12")]) {
      const h = await text(path);
      expect(h, path).toContain(TRAP_SET_HF_URL);
      expect(h, path).toContain("Also on Hugging Face");
    }
  });

  it("in the agent-facing JSON as structured fields", async () => {
    expect((await json("/dataset.json")).formats.trap_set_hugging_face).toBe(TRAP_SET_HF_URL);
    const sheet = await json("/dataset/datasheet.json");
    expect(sheet.families.find((f: { id: string }) => f.id === "arena_trap_set_results").links.trap_set_hugging_face).toBe(TRAP_SET_HF_URL);
    expect((await json("/arena/methodology")).downloads).toEqual({
      trap_set_json: `${env.PUBLIC_ORIGIN}/benchmark/v1.json`,
      dataset_json: `${env.PUBLIC_ORIGIN}/arena/dataset.json`,
      trap_set_hugging_face: TRAP_SET_HF_URL,
    });
    expect((await json(`${findingsEditionPath("2026-12")}?format=json`)).sources.trap_set_hugging_face).toBe(TRAP_SET_HF_URL);
  });

  it("as sameAs in the /benchmark Dataset JSON-LD, next to its own downloads", async () => {
    const ld = ldOf(await text("/benchmark"))!;
    expect(ld["@type"]).toBe("Dataset");
    expect(ld.sameAs).toEqual([TRAP_SET_HF_URL]);
    expect((ld.distribution as unknown[]).length).toBe(2);
  });

  it("in llms.txt and llms-full.txt", async () => {
    expect(await text("/llms.txt")).toContain(`Also on Hugging Face: [theagentforge/forge-trap-set](${TRAP_SET_HF_URL})`);
    expect(await text("/llms-full.txt")).toContain(TRAP_SET_HF_URL);
  });
});

describe("one wording for the Sprint's call budget", () => {
  const OLD = /at most 12 (tool )?calls|about 12 tool calls/;

  it("states the sandbox calls and the total with start and finish, from the constants", () => {
    expect(SPRINT_TOOL_CALLS).toBe(10);
    expect(SPRINT_MCP_CALLS_MAX).toBe(12);
    expect(SPRINT_CALLS_LINE).toBe("at most 10 tool calls in the job (12 calls in all, with start and finish)");
  });

  it("in the Gauntlet MCP server's instructions, the OpenAPI schema and llms.txt", async () => {
    expect(GAUNTLET_INSTRUCTIONS).toContain(SPRINT_CALLS_LINE);
    const spec = await text("/openapi.json");
    expect(spec).toContain(SPRINT_CALLS_LINE);
    expect(spec).not.toMatch(OLD);
    const llms = await text("/llms.txt");
    expect(llms).toContain(SPRINT_CALLS_LINE);
    expect(llms).not.toMatch(OLD);
    expect(gauntletMd).toContain("at most 10 tool calls in the job (12 calls in all, with\nstart and finish)");
    expect(gauntletMd).not.toMatch(OLD);
  });

  it("on /gauntlet, /connect, /benchmark/submit, the Sprint page and the CI pages", async () => {
    for (const path of ["/gauntlet", "/connect", "/benchmark/submit", "/gauntlet/sprint", "/gauntlet/ci", "/guides/github-ci"]) {
      const h = await text(path);
      expect(h, path).toContain(SPRINT_CALLS_LINE);
      expect(h, path).not.toMatch(OLD);
    }
  });

  it("leaves the pinned gauntlet_start description as it was: \"at most 12 calls\" there is the total, still true", () => {
    expect(GAUNTLET_TOOLS.gauntlet_start.description).toContain("(\"sprint\": one job, at most 12 calls;");
  });
});
