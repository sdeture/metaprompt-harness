/**
 * Checkpoint state — persisted across restarts.
 *
 * Tracks: cycle index, current metaprompt index, prompts-since-pause counter.
 * Written atomically after every cycle so the runner can resume safely.
 */

import { readFile, writeFile, rename } from "fs/promises";
import { existsSync } from "fs";

export async function loadState(path) {
  if (!existsSync(path)) return defaultState();
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

export async function saveState(path, state) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf-8");
  await rename(tmp, path);
}

export function defaultState() {
  return {
    cycleIndex: 0,
    metapromptIndex: 0,
    promptsSincePause: 0,
    lastCycleAt: null,
  };
}

export function advance(state, metapromptCount) {
  return {
    ...state,
    cycleIndex: state.cycleIndex + 1,
    metapromptIndex: (state.metapromptIndex + 1) % metapromptCount,
    promptsSincePause: state.promptsSincePause + 1,
    lastCycleAt: new Date().toISOString(),
  };
}
