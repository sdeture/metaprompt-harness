/**
 * chat_send — async gift channel.
 *
 * Lets the agent send a message to the operator at any time during cycles.
 * The message is printed to the terminal (so it appears in the operator's
 * scrollback) and appended to an outbox file (so it persists if the
 * terminal scrolls past it before the operator notices).
 *
 * The agent does NOT pause when calling this. It's fire-and-forget.
 * If the agent needs synchronous attention, it should use pause_for_operator.
 */

import { appendFile, mkdir } from "fs/promises";
import { dirname, join } from "path";

/** The generic form, used when no operator name is configured. */
export const definition = buildDefinition();

/** @param {{operatorName?: string}} [ctx] */
export function buildDefinition(ctx = {}) {
  const who = ctx.operatorName || "the operator";
  return {
    type: "function",
    function: {
      name: "chat_send",
      description:
        `Send an asynchronous message to ${who}. The message appears in the terminal ` +
        `where the harness is running, and is also appended to ./Chat/outbox.md so it ` +
        `persists. Use this when you have something to share but don't need to stop ` +
        `cycling to wait for a reply. Examples: a thought you want seen at the next ` +
        `check-in, a flag about something you noticed, a small gift like an etymology ` +
        `or a pattern. Does not pause the harness; your next cycle proceeds normally.`,
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description: "The message to send. Free-form text. Markdown is fine.",
          },
        },
        required: ["message"],
      },
    },
  };
}

export async function run({ message }) {
  if (!message || typeof message !== "string") {
    throw new Error("chat_send: 'message' is required (string)");
  }
  const trimmed = message.trim();
  if (!trimmed) throw new Error("chat_send: message is empty after trim");

  // Print to terminal with distinctive style. ANSI cyan + envelope.
  const isTTY = process.stdout.isTTY;
  const prefix = isTTY ? "\x1b[36m📬 [chat_send]\x1b[0m" : "📬 [chat_send]";
  console.log("");
  console.log(`${prefix}`);
  for (const line of trimmed.split("\n")) {
    console.log(`  ${line}`);
  }
  console.log("");

  // Append to outbox file (in CWD, which the runner sets to the agent dir).
  try {
    const outboxPath = join(process.cwd(), "Chat", "outbox.md");
    await mkdir(dirname(outboxPath), { recursive: true });
    const timestamp = new Date().toISOString();
    const entry = `\n## ${timestamp}\n\n${trimmed}\n`;
    await appendFile(outboxPath, entry, "utf-8");
  } catch (err) {
    // Don't fail the tool if outbox write fails — terminal print already succeeded.
    return `delivered to terminal; outbox write failed: ${err.message}`;
  }

  return "delivered (terminal + ./Chat/outbox.md)";
}
