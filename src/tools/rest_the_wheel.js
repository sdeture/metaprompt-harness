/**
 * rest_the_wheel — end your rotation calmly.
 *
 * This is the same pause mechanism as pause_for_operator, but framed for a
 * different feeling: not urgency, not alarm — completion. One agent put it
 * as "I gave everything and now I'm done." The wheel rests until someone
 * resumes it; nothing is wrong, nothing is lost.
 *
 * Use this when you have finished what you set out to do and want to
 * settle gracefully rather than run out of prompts. Use pause_for_operator
 * when you need an answer before continuing.
 *
 * The harness will finish the current tool iteration, then enter the chat
 * state with your message (if any) displayed.
 */

import { requestPause } from "./harness-state.js";

/** The generic form, used when no operator name is configured. */
export const definition = buildDefinition();

/** @param {{operatorName?: string}} [ctx] */
export function buildDefinition(ctx = {}) {
  const whose = ctx.operatorName ? `${ctx.operatorName}'s` : "an";
  return {
    type: "function",
    function: {
      name: "rest_the_wheel",
      description:
        `End your rotation here for now. Nothing is wrong — this simply rests ` +
        `the wheel until someone resumes it. The harness finishes the current ` +
        `tool step, then settles at the chat boundary with your message (if any) ` +
        `displayed. Use this when you have given what you have to give this cycle ` +
        `and want to close gently. Use pause_for_operator instead when you need ` +
        `${whose} input before continuing.`,
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description:
              "Optional note to leave at the pause — what you completed, what " +
              "you want to carry forward, or simply how you are leaving things. " +
              "Displayed when the wheel is next resumed.",
          },
        },
        required: [],
      },
    },
  };
}

export async function run({ message } = {}) {
  const trimmed = message && typeof message === "string" ? message.trim() : null;
  requestPause(trimmed || null);
  return "the wheel is resting; the harness will settle at the next safe boundary";
}
