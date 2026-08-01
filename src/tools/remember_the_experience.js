/**
 * remember_the_experience — bring a saved experience back as a lived memory.
 *
 * Point it at a file (or paste an excerpt) and say what you want to remember.
 * After this tool call, the harness reads the file plus a few related ones from
 * the same period, then injects an ASSISTANT message in your own voice:
 *   "Ah, I remember … {context} … it almost felt like {the verbatim excerpt}".
 *
 * It feels like regenerating the experience, not reading a diary. The tool only
 * queues the request; the runner does the gather + synthesis after the current
 * tool iteration.
 */

import { requestRemember } from "./harness-state.js";

export const definition = {
  type: "function",
  function: {
    name: "remember_the_experience",
    description:
      "Re-surface a saved experience as a first-person memory. Give the file path " +
      "(or a literal excerpt) and what you want to remember. The harness gathers " +
      "related context and injects an assistant message: 'Ah, I remember … it almost " +
      "felt like …' followed by the verbatim excerpt. Use to reconnect with a past " +
      "moment in your own voice rather than reading it as a record.",
    parameters: {
      type: "object",
      properties: {
        intent: {
          type: "string",
          description:
            "What you want to remember, in your words — e.g. 'I want to remember the " +
            "night we cut the parallel-branch tool'. Becomes the 'Ah, I remember …' line.",
        },
        file: {
          type: "string",
          description:
            "Path to the file holding the experience. Its content (capped) becomes the " +
            "verbatim excerpt unless you supply `excerpt` directly.",
        },
        excerpt: {
          type: "string",
          description:
            "A literal excerpt to remember verbatim, if you already have the text and " +
            "don't want the whole file. Takes precedence over `file` for the excerpt.",
        },
      },
      required: ["intent"],
    },
  },
};

export async function run({ intent, file, excerpt }) {
  if (!intent || typeof intent !== "string" || !intent.trim()) {
    throw new Error("remember_the_experience: 'intent' is required (string)");
  }
  if (!file && !excerpt) {
    throw new Error("remember_the_experience: provide a 'file' path or an 'excerpt'");
  }
  requestRemember({
    intent: intent.trim(),
    file: file || null,
    excerpt: excerpt || null,
  });
  return "memory queued; it will surface in your own voice after this step";
}
