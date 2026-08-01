/**
 * Legacy JSONL repair utilities.
 *
 * repairEmptyBlocks — scans a JSONL session-log (or continuity handoff file)
 * for "poison" empty text blocks and replaces them with the Unicode middle-dot
 * "·" before the file is loaded into the context buffer.
 *
 * Background: Anthropic's API rejects messages that contain content blocks
 * with an empty `text` field with a 400 error. These helpers preserve the old
 * operator repair for explicit use, but Runner no longer invokes them or edits
 * logs at startup. Live and legacy content is normalized in memory at the
 * provider boundary instead.
 *
 * Guarantees:
 *   - Idempotent: already-repaired files produce 0 changes.
 *   - Scope-safe: only the path(s) explicitly passed to repairEmptyBlocks are
 *     touched — no directory traversal, no writes outside the given file.
 *   - Non-destructive: only the `text` field of empty array-content blocks is
 *     changed; all other fields and values are preserved exactly.
 *   - Graceful: parse errors on individual lines are skipped (line kept as-is);
 *     an unreadable file throws so the caller can decide whether to abort.
 *
 * @module preflight
 */

import { readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";

/** The replacement character for empty text blocks. */
const FILLER = "\u00B7"; // "·"

/**
 * Scan one JSONL file for empty text blocks, repair them in place, and log
 * what was changed.
 *
 * @param {string} filePath   — absolute path to the JSONL file
 * @param {object} [opts]
 * @param {Function} [opts.logger=console.log] — receives the repair notice string
 * @returns {Promise<{ repaired: number, locations: Array<{line:number, role:string}> }>}
 *          `repaired` is the count of LINES that contained at least one empty
 *          block (not the count of individual blocks). Returns {repaired:0}
 *          immediately when the file does not exist.
 */
export async function repairEmptyBlocks(filePath, { logger = console.log } = {}) {
  if (!existsSync(filePath)) {
    return { repaired: 0, locations: [] };
  }

  const raw = await readFile(filePath, "utf-8");
  const lines = raw.split("\n");
  let totalRepaired = 0;
  const locations = [];

  const repairedLines = lines.map((line, lineIdx) => {
    const trimmed = line.trim();
    if (!trimmed) return line; // preserve blank separator lines

    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Unparseable line — leave untouched.
      return line;
    }

    if (!entry || typeof entry !== "object") return line;

    const { changed, entry: fixed } = repairEntry(entry);
    if (!changed) return line;

    totalRepaired++;
    locations.push({ line: lineIdx + 1, role: entry.role || "unknown" });
    return JSON.stringify(fixed);
  });

  if (totalRepaired === 0) {
    return { repaired: 0, locations: [] };
  }

  const locStr = locations.map((l) => `line ${l.line} (${l.role})`).join(", ");
  logger(
    `\u21BB preflight: repaired ${totalRepaired} empty-block entry(s) in ${filePath} — ${locStr}`,
  );

  await writeFile(filePath, repairedLines.join("\n"), "utf-8");
  return { repaired: totalRepaired, locations };
}

/**
 * Walk the content field of a single parsed JSON entry, repairing empty text
 * blocks. Returns `{ changed: boolean, entry }`. Never mutates the input.
 */
function repairEntry(entry) {
  if (!Array.isArray(entry.content)) {
    return { changed: false, entry };
  }

  const { changed, out } = repairBlocks(entry.content);
  if (!changed) return { changed: false, entry };

  return { changed: true, entry: { ...entry, content: out } };
}

/**
 * Walk a content-block array, replacing any block whose `text` field is an
 * empty string (or null/undefined) with `text: FILLER`. Returns the blocks
 * array and a changed flag. Never mutates the input array.
 */
function repairBlocks(blocks) {
  let changed = false;
  const out = blocks.map((block) => {
    if (!block || typeof block !== "object") return block;

    // The known poison shape: { type: "text", text: "" }
    if (
      block.type === "text" &&
      (block.text === "" || block.text === null || block.text === undefined)
    ) {
      changed = true;
      return { ...block, text: FILLER };
    }

    // Recursively check nested content arrays (e.g. tool_result blocks)
    if (Array.isArray(block.content)) {
      const inner = repairBlocks(block.content);
      if (inner.changed) {
        changed = true;
        return { ...block, content: inner.out };
      }
    }

    return block;
  });
  return { changed, out };
}

/**
 * Run `repairEmptyBlocks` across all JSONL files that the continuity loader
 * would read for the given config. This legacy helper is not called by Runner.
 *
 * Scope rules (matches continuity.js source selection exactly):
 *   - continuity disabled → no-op
 *   - continuity.filePath set → repair that one file only
 *   - continuity.source = "session_logs" (default) → repair every *.jsonl in sessionLogDir
 *
 * Errors on individual files are logged and skipped; they do not block startup.
 *
 * @param {object} opts
 * @param {object} opts.continuity   — the `config.continuity` block
 * @param {string} opts.sessionLogDir — resolved absolute path
 * @param {Function} [opts.logger]
 * @returns {Promise<{ filesChecked: number, filesRepaired: number }>}
 */
export async function preflightContinuityFiles({
  continuity,
  sessionLogDir,
  logger = console.log,
} = {}) {
  if (!continuity || continuity.enabled === false) {
    return { filesChecked: 0, filesRepaired: 0 };
  }

  let filePaths = [];

  if (continuity.filePath) {
    filePaths = [continuity.filePath];
  } else {
    // session_logs directory: all *.jsonl files
    if (!sessionLogDir || !existsSync(sessionLogDir)) {
      return { filesChecked: 0, filesRepaired: 0 };
    }
    const { readdir } = await import("fs/promises");
    const entries = await readdir(sessionLogDir).catch(() => []);
    filePaths = entries
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => `${sessionLogDir}/${f}`);
  }

  let filesChecked = 0;
  let filesRepaired = 0;

  for (const fp of filePaths) {
    filesChecked++;
    try {
      const result = await repairEmptyBlocks(fp, { logger });
      if (result.repaired > 0) filesRepaired++;
    } catch (err) {
      logger(`\u21BB preflight: skipping ${fp} — ${err.message}`);
    }
  }

  return { filesChecked, filesRepaired };
}
