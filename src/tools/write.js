/**
 * write — create or overwrite a file.
 */

import { writeFile, mkdir } from "fs/promises";
import { dirname } from "path";

export const definition = {
  type: "function",
  function: {
    name: "write",
    description: "Write text to a file. Creates parent directories as needed. Overwrites existing files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the file to write." },
        content: { type: "string", description: "The text content to write." },
      },
      required: ["path", "content"],
    },
  },
};

export async function run({ path, content }) {
  if (!path) throw new Error("write: 'path' is required");
  if (typeof content !== "string") throw new Error("write: 'content' must be a string");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf-8");
  return `wrote ${content.length} bytes to ${path}`;
}
