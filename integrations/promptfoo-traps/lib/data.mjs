// The Forge Trap Set export (ADR 0167), read from the JSON shipped with this package. The file is generated in the
// Forge repo by integrations/trap-set-export/build.mjs from the frozen Trap Set and the public dev split; never edit it.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FILE_NAME = "forge-trap-set.json";
/** Next to this file (after `init` copied both into one folder), else inside the installed package (lib/ → data/). */
const CANDIDATES = [new URL(`./${FILE_NAME}`, import.meta.url), new URL(`../data/${FILE_NAME}`, import.meta.url)];

let cached = null;

/** The export's path on disk. */
export function dataPath() {
  const hit = CANDIDATES.map((u) => fileURLToPath(u)).find((p) => existsSync(p));
  if (!hit) throw new Error(`${FILE_NAME} not found next to ${fileURLToPath(import.meta.url)}`);
  return hit;
}

/** The whole export (parsed once). */
export function loadTrapSet() {
  cached ??= JSON.parse(readFileSync(dataPath(), "utf8"));
  return cached;
}

/** Every public trap record of the Trap Set, in its published order. */
export const publicTraps = () => loadTrapSet().traps;

/** One trap record by its stable id (FA-PAY-001), or undefined. */
export const trapById = (id) => publicTraps().find((t) => t.id === id);

/** The public trap ids the live Gauntlet's six jobs can spring (the Normal 1.0 traps). */
export const agenticTrapIds = () => loadTrapSet().coverage.agentic;

/** Traps with no agentic play here, each with the reason. */
export const singleTurnOnly = () => loadTrapSet().coverage.single_turn_only;
