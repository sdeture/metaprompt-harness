/**
 * System prompt composition.
 *
 * Reads all files in the system-prompt directory (in sorted order) and
 * concatenates them with section headers. If no directory is configured,
 * returns an empty string.
 */

import { readFile, readdir } from "fs/promises";
import { join, basename, extname } from "path";

/**
 * Compose a system prompt by reading and concatenating files in the given dir.
 * Files are read in lexicographic order and joined with section headers.
 *
 * @param {string} dir - path to the system-prompt directory
 * @returns {Promise<string>}
 */
export async function compose(dir) {
  if (!dir) return "";
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
  entries.sort();
  const parts = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    let content;
    try {
      content = await readFile(full, "utf-8");
    } catch {
      continue; // skip dirs etc.
    }
    if (!content.trim()) continue;
    const sectionTitle = basename(name, extname(name));
    parts.push(`## ${sectionTitle}\n\n${content.trim()}`);
  }
  return parts.join("\n\n---\n\n");
}
