/**
 * Thinking types — the agent's own catalogue of ephemeral-thinking modes.
 *
 * `thinkingtypes/<type>.md` files DEFINE the modes (their filenames are the
 * valid type names; their contents describe what that kind of thinking is for
 * this agent). They are READ-ONLY inputs: when a `<type: "amount">` tag fires,
 * the definition is injected into the prompt. They are never written to.
 *
 * The agent's PRODUCED thinking (the `<type>…</type>` it wraps in a response)
 * is stripped from active context and appended to a SEPARATE journal at
 * `thinking_journal/<type>.md` — a running, per-mode record it can read back
 * later. Definition (in) and journal (out) are deliberately distinct files.
 */

import { readFile, readdir, appendFile, mkdir } from "fs/promises";
import { join, extname } from "path";

/**
 * Load the type definitions. Returns Map<typeName, definitionText>. Graceful:
 * a missing directory yields an empty map (the feature is simply inactive).
 * @returns {Promise<Map<string,string>>}
 */
export async function loadThinkingTypes(dir) {
  const map = new Map();
  if (!dir) return map;
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return map; // no thinkingtypes/ folder → no types enabled
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    if (extname(name) !== ".md") continue;
    const type = name.slice(0, -extname(name).length); // "muse.md" -> "muse"
    const content = (await readFile(join(dir, name), "utf-8")).trim();
    map.set(type, content);
  }
  return map;
}

/**
 * Append produced thinking to the per-type journal (the "saved to a file"
 * destination). Distinct from the read-only definition file.
 */
export async function appendThinkingJournal(dir, { type, amount, content, cycleIndex }) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${type}.md`);
  const ts = new Date().toISOString();
  const coords = [
    `### ${ts}`,
    cycleIndex != null ? `cycle ${cycleIndex}` : null,
    amount ? `"${amount}"` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  await appendFile(file, `\n\n---\n${coords}\n\n${content}\n`, "utf-8");
}
