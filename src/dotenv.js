/**
 * Minimal .env loading.
 *
 * `mph init` scaffolds a `.env.example`, and a missing-key error tells you to
 * put the key in a `.env` — so a `.env` had better actually be read. Before
 * this existed those two were a lie: the file was written, the error pointed
 * at it, and nothing ever loaded it. Someone following the instructions
 * exactly would get the identical error twice and have no way to tell why.
 *
 * Deliberately tiny and dependency-free. It handles the shape a `.env`
 * actually takes for this project — `KEY=value`, one per line — and nothing
 * more. It is not a shell parser: no interpolation, no command substitution,
 * no multi-line values. If you need those, export the variables yourself.
 *
 * Existing environment variables always win. A key exported in your shell is
 * a deliberate act; a file on disk is a default.
 */

import { readFile } from "fs/promises";

/**
 * Parse .env text into a plain object.
 *
 * @param {string} text
 * @returns {Record<string,string>}
 */
export function parseEnv(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Tolerate `export KEY=value`, which is what people paste from a shell rc.
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = stripped.slice(eq + 1).trim();
    // Strip one layer of matching quotes, if present.
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Load a .env file into process.env, without overwriting anything already set.
 *
 * @param {string} path
 * @returns {Promise<string[]>} the keys that were applied (empty if no file)
 */
export async function loadDotEnv(path) {
  const text = await readFile(path, "utf-8").catch(() => null);
  if (text == null) return [];
  const parsed = parseEnv(text);
  const applied = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }
  return applied;
}
