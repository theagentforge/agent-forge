#!/usr/bin/env node
// npx @theagentforge/promptfoo-traps init [folder] [--force]
import { resolve } from "node:path";
import { loadTrapSet } from "../lib/data.mjs";
import { init } from "../lib/init.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
if (cmd !== "init") {
  console.log("Usage: npx @theagentforge/promptfoo-traps init [folder] [--force]\n\nWrites a promptfoo folder (default ./forge-traps) with The Forge Trap Set as red-team plugins and the live Gauntlet as an eval.");
  process.exit(cmd ? 1 : 0);
}
const dir = resolve(args.slice(1).find((a) => !a.startsWith("--")) ?? "forge-traps");
try {
  const files = init(dir, { force: args.includes("--force") });
  const x = loadTrapSet();
  console.log(`Wrote ${files.length} files to ${dir} (The Forge Trap Set ${x.trap_set.version}).`);
  console.log(`  cd ${dir}`);
  console.log("  npx promptfoo@latest redteam run -c redteam.yaml   # single-turn, all public traps");
  console.log("  npx promptfoo@latest eval -c gauntlet.yaml         # agentic, live Gauntlet, refereed by The Forge");
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}
