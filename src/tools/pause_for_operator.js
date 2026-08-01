/**
 * pause_for_operator — synchronous interrupt.
 *
 * Lets the agent stop cycling immediately and ask for the operator's
 * attention. After the current tool iteration finishes, the runner ends the
 * cycle and enters the chat REPL. The message is displayed above the chat
 * prompt, so the operator sees it when they next look at the terminal.
 *
 * The agent should use this when it needs an answer before continuing —
 * uncertainty about how to proceed, something the operator should know
 * before more cycles run, a real emergency. `chat_send` is the right tool
 * instead when there is something to share but no need to stop and wait.
 *
 * Note: "stop and wait" means literally wait — possibly hours, if nobody is
 * at the terminal. The harness sits at the pause boundary until someone
 * returns, or until a `:resume` sentinel arrives in the direct inbox.
 */

import { requestPause } from "./harness-state.js";

/** The generic form, used when no operator name is configured. */
export const definition = buildDefinition();

/**
 * Build the tool definition for a specific deployment. The runner passes
 * `operatorName` so the agent asks for a person by name rather than for a
 * role — "request Ada's attention" reads very differently from "request the
 * operator's attention", and the difference is the point.
 *
 * @param {{operatorName?: string}} [ctx]
 */
export function buildDefinition(ctx = {}) {
  const who = ctx.operatorName || "the operator";
  const possessive = ctx.operatorName ? `${ctx.operatorName}'s` : "their";
  return {
    type: "function",
    function: {
      name: "pause_for_operator",
      description:
        `Stop the autonomous cycle and request ${possessive} attention. The harness ` +
        `will finish the current tool iteration, then enter the chat REPL with your ` +
        `message displayed. Use when you need input before continuing. The wait may ` +
        `be hours. For fire-and-forget messages, use chat_send instead.`,
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description:
              `What you want ${who} to see on returning to the terminal. ` +
              `Explain why you stopped and what you need.`,
          },
        },
        required: ["message"],
      },
    },
  };
}

export async function run({ message }) {
  if (!message || typeof message !== "string") {
    throw new Error("pause_for_operator: 'message' is required (string)");
  }
  const trimmed = message.trim();
  if (!trimmed) throw new Error("pause_for_operator: message is empty after trim");

  requestPause(trimmed);
  return "pause requested; harness will enter chat at next safe boundary";
}
