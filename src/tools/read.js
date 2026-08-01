/**
 * read — read a file from disk.
 */

import { readFile } from "fs/promises";

export const definition = {
  type: "function",
  function: {
    name: "read",
    description: "Read a file from the local filesystem. Returns the file contents as text.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the file to read." },
        offset: { type: "integer", description: "Optional: starting line number (1-indexed)." },
        limit: { type: "integer", description: "Optional: max number of lines to return." },
      },
      required: ["path"],
    },
  },
};

export async function run({ path, offset, limit }) {
  if (!path) throw new Error("read: 'path' is required");
  const content = await readFile(path, "utf-8");
  if (offset == null && limit == null) return content;
  const lines = content.split("\n");
  const start = Math.max(0, (offset ?? 1) - 1);
  const end = limit ? start + limit : lines.length;
  return lines.slice(start, end).join("\n");
}
