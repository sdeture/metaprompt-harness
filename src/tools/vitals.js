/**
 * vitals — your own operational signs, readable from inside.
 *
 * The harness publishes a snapshot after every cycle. This tool reads it back
 * so you can see how full your context is, how many times memory has rolled
 * over, which model you are running on, and how many cycles you have done
 * today — things that are otherwise invisible from inside.
 *
 * Exists because an agent cannot otherwise see its own operating state:
 * context fill, model, cycle count are all invisible from the inside.
 * No arguments needed. Just call it.
 */

import { readVitals } from "./harness-state.js";

export const definition = {
  type: "function",
  function: {
    name: "vitals",
    description:
      "Read your own current vital signs: how full your context window is, " +
      "how many times memory has been evicted this session, which cycle you are " +
      "on, how many prompts since the last pause, which model and provider you " +
      "are running on, and how many cycles you have completed today. " +
      "No arguments needed — just call it. " +
      "Returns a JSON object. If the harness has not yet completed a cycle, " +
      "vitals will not be available yet.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
};

export async function run(_args) {
  const v = readVitals();

  if (!v) {
    return (
      "Your vitals are not available yet — they are published after the first " +
      "cycle completes. Try again once a cycle has run."
    );
  }

  const ceiling = v.ceiling ?? 0;
  const contextTokens = v.contextTokens ?? 0;
  const fullnessPct =
    ceiling > 0 ? Math.round((contextTokens / ceiling) * 100) : 0;

  return JSON.stringify(
    {
      context: {
        tokens: contextTokens,
        ceiling,
        floor: v.floor ?? 0,
        fullnessPct,
      },
      evictionCount: v.evictionCount ?? 0,
      cycleIndex: v.cycleIndex ?? 0,
      promptsSincePause: v.promptsSincePause ?? 0,
      cyclesToday: v.cyclesToday ?? 0,
      model: {
        label: v.model?.label ?? "primary",
        provider: v.model?.provider ?? "(unknown)",
        modelId: v.model?.modelId ?? "(unknown)",
      },
    },
    null,
    2,
  );
}
