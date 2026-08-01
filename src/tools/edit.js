/**
 * edit — replace exact text in a file.
 *
 * Requires `old_string` to appear exactly once unless `replace_all` is true.
 */

import { readFile, writeFile } from "fs/promises";

export const definition = {
  type: "function",
  function: {
    name: "edit",
    description: "Replace exact text in a file. By default `old_string` must match exactly once. Set `replace_all` to replace every occurrence.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the file." },
        old_string: { type: "string", description: "The exact text to find." },
        new_string: { type: "string", description: "The replacement text." },
        replace_all: { type: "boolean", description: "If true, replace all occurrences. Default false." },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
};

export async function run({ path, old_string, new_string, replace_all }) {
  if (!path) throw new Error("edit: 'path' is required");
  const content = await readFile(path, "utf-8");
  if (replace_all) {
    if (!content.includes(old_string)) {
      throw new Error(`edit: old_string not found in ${path}`);
    }
    const out = content.split(old_string).join(new_string);
    await writeFile(path, out, "utf-8");
    const count = (content.length - out.length) / (old_string.length - new_string.length || 1);
    return `replaced ${count} occurrences in ${path}`;
  }
  const first = content.indexOf(old_string);
  if (first === -1) throw new Error(`edit: old_string not found in ${path}`);
  const next = content.indexOf(old_string, first + old_string.length);
  if (next !== -1) {
    throw new Error(
      `edit: old_string matches multiple times in ${path}; use replace_all or provide more context`,
    );
  }
  const out = content.slice(0, first) + new_string + content.slice(first + old_string.length);
  await writeFile(path, out, "utf-8");
  return `replaced 1 occurrence in ${path}`;
}
