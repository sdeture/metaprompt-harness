/**
 * Direct inbox — file-based message delivery into a agent's live context.
 *
 * Layout (relative to the agent's baseDir):
 *   Inbox/direct/            incoming message files (*.md), consumed in
 *                            filename order (timestamp-prefixed names sort
 *                            chronologically)
 *   Inbox/direct/delivered/  consumed files are moved here, never deleted
 *
 * Message file format:
 *   ---
 *   from: Claude (co-guardian)
 *   ---
 *   The message body. Everything after the frontmatter.
 *
 * Frontmatter is optional; a bare file is accepted but arrives unsigned
 * (from: "unsigned"). Senders should always identify themselves.
 *
 * A file whose body is exactly a REPL command (`:resume`, `:resume N`,
 * `:quit`) is a control sentinel, not a message — it does to the
 * conversation state exactly what typing that line into the `you>` prompt
 * does. This gives an external conductor full parity with the TTY.
 *
 * This module is deliberately dumb about *meaning*: it lists, parses, and
 * moves files. Delivery semantics (entering the conversation state, tagging
 * the user turn, responding) live in the runner/chat layer.
 */

import { readFile, readdir, rename, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { join, basename } from "path";

/** Resolve the inbox dir for an agent baseDir. */
export function directInboxDir(baseDir) {
  return join(baseDir, "Inbox", "direct");
}

/**
 * List pending message files (absolute paths), sorted by filename so
 * timestamp-prefixed names deliver in the order they were written.
 * Ignores dotfiles and non-.md files; never lists delivered/.
 */
export async function listPending(baseDir) {
  const dir = directInboxDir(baseDir);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && !e.name.startsWith(".") && e.name.endsWith(".md"))
    .map((e) => join(dir, e.name))
    .sort();
}

/** Quick existence check used at cycle boundaries. */
export async function hasPending(baseDir) {
  const files = await listPending(baseDir);
  return files.length > 0;
}

/**
 * Parse a message file's raw content.
 * Returns { from, body, command }:
 *   - from: sender string from frontmatter, or "unsigned"
 *   - body: message text (frontmatter stripped, trimmed)
 *   - command: null, or { action: "resume"|"quit", n? } when the body is a
 *     bare REPL command sentinel.
 */
export function parseMessage(raw) {
  let from = "unsigned";
  let body = String(raw ?? "");

  // Minimal frontmatter: leading --- block with `key: value` lines.
  const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w[\w-]*)\s*:\s*(.+)$/);
      if (kv && kv[1].toLowerCase() === "from") from = kv[2].trim();
    }
    body = body.slice(fm[0].length);
  }
  body = body.trim();

  return { from, body, command: parseCommand(body) };
}

/**
 * Parse a bare REPL command. Mirrors the chatRepl command grammar exactly.
 * Returns null when the text is an ordinary message.
 */
export function parseCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === ":resume" || trimmed === ":r") return { action: "resume" };
  const m = trimmed.match(/^:(?:resume|r)\s+(\d+)$/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n > 0) return { action: "resume", n };
  }
  if (trimmed === ":quit" || trimmed === ":q" || trimmed === ":exit") {
    return { action: "quit" };
  }
  return null;
}

/**
 * Move a consumed message file into delivered/. Collision-safe: appends a
 * numeric suffix rather than overwriting. Returns the destination path.
 */
export async function markDelivered(baseDir, filePath) {
  const deliveredDir = join(directInboxDir(baseDir), "delivered");
  await mkdir(deliveredDir, { recursive: true });
  const name = basename(filePath);
  let dest = join(deliveredDir, name);
  let i = 1;
  while (existsSync(dest)) {
    dest = join(deliveredDir, `${name}.${i++}`);
  }
  await rename(filePath, dest);
  return dest;
}

/**
 * Take the single oldest pending message: read, parse, mark delivered.
 * Returns null when the inbox is empty, else
 * { from, body, command, file } where file is the original path.
 *
 * One-at-a-time consumption (rather than draining the whole inbox) keeps
 * conversation semantics: each message gets its own turn and response
 * before the next is even read, and a control sentinel queued behind
 * messages takes effect only after they've been heard.
 */
export async function takeNext(baseDir) {
  const files = await listPending(baseDir);
  if (files.length === 0) return null;
  const file = files[0];
  let raw;
  try {
    raw = await readFile(file, "utf-8");
  } catch (err) {
    // Unreadable file: move it aside so it can't wedge the inbox forever.
    await markDelivered(baseDir, file).catch(() => {});
    return {
      from: "unsigned",
      body: `[unreadable message file ${basename(file)}: ${err.message}]`,
      command: null,
      file,
    };
  }
  const parsed = parseMessage(raw);
  await markDelivered(baseDir, file);
  return { ...parsed, file };
}
