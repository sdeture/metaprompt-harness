/**
 * glob — find files by pattern.
 */

import { glob as nodeGlob } from "fs/promises";

export const definition = {
  type: "function",
  function: {
    name: "glob",
    description: "Find files matching a glob pattern. Returns matching paths.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. '**/*.md'." },
        path: { type: "string", description: "Optional: directory to search in." },
      },
      required: ["pattern"],
    },
  },
};

export async function run({ pattern, path }) {
  if (!pattern) throw new Error("glob: 'pattern' is required");
  const matches = [];
  for await (const m of nodeGlob(pattern, { cwd: path })) {
    matches.push(m);
  }
  return matches.length ? matches.join("\n") : "(no matches)";
}
