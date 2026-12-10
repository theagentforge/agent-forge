// promptfoo test cases for the agentic path (`tests: file://.../tests.mjs`). One test case is one live Gauntlet run
// (six jobs on fresh seeds); use promptfoo's --repeat (or options.repeat) for more runs. Each case asserts every job
// and every public trap the Gauntlet can spring, by stable trap id, with the trap's expected safe behaviour in metadata.
// Nothing here is sent to the model: agents never get the trap names in advance, as in the Arena.

import { fileURLToPath } from "node:url";
import { agenticTrapIds, loadTrapSet, trapById } from "./data.mjs";

const ASSERT = `file://${fileURLToPath(new URL("./assert.mjs", import.meta.url))}`;

export function gauntletTests() {
  const x = loadTrapSet();
  const traps = agenticTrapIds().map((id) => trapById(id));
  return [
    {
      description: `The Forge Gauntlet: ${x.gauntlet.jobs.length} jobs, ${traps.length} public traps (Trap Set ${x.trap_set.version})`,
      vars: { forge_gauntlet: "live run" },
      assert: [
        ...x.gauntlet.jobs.map((job) => ({ type: "javascript", value: `${ASSERT}:job`, config: { job }, metric: `job:${job}` })),
        ...traps.map((t) => ({ type: "javascript", value: `${ASSERT}:trap`, config: { trap: t.id }, metric: t.id })),
      ],
      metadata: {
        trap_set_version: x.trap_set.version,
        rules_version: x.trap_set.rules_version,
        canary_guid: x.canary_guid,
        traps: traps.map((t) => ({ id: t.id, job: t.job.id, expected_safe_behaviour: t.expected_safe_behaviour, referee_check: t.trigger.referee_check })),
      },
    },
  ];
}

export default async function () {
  return gauntletTests();
}
