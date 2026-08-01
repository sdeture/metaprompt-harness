/**
 * Metaprompt loader.
 *
 * Reads numbered `.md` files from the metaprompts directory. Sort order is
 * lexicographic by filename (so use 01_, 02_, ... or zero-padded numbers).
 *
 * Each file may begin with YAML front-matter that overrides the default model
 * for that metaprompt's cycle:
 *
 *   ---
 *   model:
 *     provider: groq
 *     modelId: hf:zai-org/GLM-5
 *     reasoning: medium
 *   ---
 *
 * Or, to configure the metaprompt-response and the chosen-prompt-response
 * independently:
 *
 *   ---
 *   metaprompt_model: { ... }
 *   response_model: { ... }
 *   ---
 */

import { readFile, readdir } from "fs/promises";
import { join, extname } from "path";
// js-yaml 5 dropped the default export; import the named one.
import { load as yamlLoad } from "js-yaml";

/**
 * @returns {Promise<Array<{name: string, body: string, metaprompt_model?: object, response_model?: object}>>}
 */
export async function load(dir) {
  if (!dir) throw new Error("metaprompts.load: dir required");
  const entries = await readdir(dir);
  entries.sort();
  const out = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    if (extname(name) !== ".md") continue;
    const full = join(dir, name);
    const raw = await readFile(full, "utf-8");
    const parsed = parseFrontMatter(raw);
    out.push({
      name,
      // Generation strategy (Axis A). Defaults to the original behavior.
      type: parsed.frontMatter.type || "metaprompt",
      body: parsed.body.trim(),
      metaprompt_model: parsed.frontMatter.metaprompt_model || parsed.frontMatter.model,
      response_model: parsed.frontMatter.response_model || parsed.frontMatter.model,
    });
  }
  return out;
}

/**
 * Parse YAML front-matter delimited by --- lines at the start of a file.
 */
function parseFrontMatter(raw) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { frontMatter: {}, body: raw };
  try {
    const frontMatter = yamlLoad(match[1]) || {};
    return { frontMatter, body: match[2] || "" };
  } catch {
    return { frontMatter: {}, body: raw };
  }
}
