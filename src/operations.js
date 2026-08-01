/**
 * Context operations — Axis A: how a source file becomes a turn.
 *
 * Every operation has the same shape:
 *   run(opCtx) -> { commit: CommitDelta, archive?: ArchiveEntry[], respond?: boolean }
 *
 * The runner is the only thing that mutates the live ContextBuffer (via
 * `commit`). Operations read a snapshot and/or fork for ephemeral compute,
 * and return a delta. `respond: true` means the runner runs the standard
 * respond-with-tools loop after committing (prompt-producing ops); exchange
 * ops compute their own response on a fork and set `respond: false`.
 *
 * OpContext (provided by the runner):
 *   text          source body AFTER pre-prompt modifiers
 *   source        loaded source { name, type, body, metaprompt_model, response_model }
 *   snapshot()    read-only copy of current live messages
 *   fork()        detached ContextBuffer for ephemeral compute
 *   baseMessages(ctx?)  system prompt + context messages (defaults to live)
 *   callProvider(args)  provider call (configProviders already bound)
 *   defaultModel  the resolved default model config
 *
 * Archive entries are returned WITHOUT cycle coordinates; the runner enriches
 * them with cycleIndex/metapromptIndex before recording.
 */

import { mergeModelConfig } from "./config.js";
import { stripNativeToolCalls, hasNativeToolCalls } from "./glm-toolcall.js";
import {
  EMPTY_ASSISTANT_CONTENT,
  EMPTY_MESSAGE_CONTENT,
  nonWhitespaceText,
} from "./message-safety.js";

/** Pick the operation for a source by its declared type (default metaprompt). */
export function resolveOperation(source) {
  const type = source.type || "metaprompt";
  const op = OPERATIONS[type];
  if (!op) {
    throw new Error(
      `operations: unknown type '${type}' for source '${source.name}'`,
    );
  }
  return op;
}

/**
 * static — identity. Inject the (already modifier-filled) text directly as a
 * user prompt; the standard response loop follows. No metaprompt call.
 */
export const staticOperation = {
  name: "static",
  async run({ text }) {
    return {
      commit: {
        add: [
          {
            role: "user",
            content: nonWhitespaceText(text, EMPTY_MESSAGE_CONTENT),
          },
        ],
      },
      archive: [],
      respond: true,
    };
  },
};

/**
 * metaprompt — the original behavior. An ephemeral, tool-less call authors the
 * next prompt from full working memory + the metaprompt as the final user
 * message. The authored "chosen prompt" is committed as a USER turn (the
 * self-prompting move) and the metaprompt+chosen pair is archived (it never
 * enters active context). The standard response loop follows.
 */
export const metapromptOperation = {
  name: "metaprompt",
  async run({ text, source, baseMessages, callProvider, defaultModel }) {
    const metapromptModel = mergeModelConfig(defaultModel, source.metaprompt_model);
    const messages = [...baseMessages(), { role: "user", content: text }];
    const resp = await callProvider({
      messages,
      tools: [], // no tools for prompt-writing
      modelConfig: metapromptModel,
    });
    // GLM-family authors sometimes emit native <tool_call> text instead of a
    // clean prompt (they have no structured tool channel here — tools:[]).
    // Strip it so the responder never receives tool-call syntax as its prompt.
    const rawAuthored = resp.content || "";
    const contaminated = hasNativeToolCalls(rawAuthored);
    const cleaned = contaminated ? stripNativeToolCalls(rawAuthored) : rawAuthored;
    const chosenPrompt = nonWhitespaceText(cleaned, "(empty chosen prompt)");
    return {
      commit: { add: [{ role: "user", content: chosenPrompt }] },
      archive: [
        {
          kind: "metaprompt",
          metapromptName: source.name,
          metapromptBody: text,
          chosenPrompt,
          // Preserve the pre-sanitized author output for forensics when GLM
          // contaminated the prompt with native tool-call text.
          ...(contaminated ? { chosenPromptRaw: rawAuthored, sanitized: "glm-native-toolcall" } : {}),
          metapromptModel: metapromptModel.modelId,
          metapromptReasoning: resp.reasoning,
          usage: resp.usage,
        },
      ],
      respond: true,
    };
  },
};

/**
 * summary — proactive consolidation. Tag-triggered (NOT a front-matter type),
 * so it composes with EITHER generation strategy: a prompt or metaprompt that
 * includes `<summary_type: N>`. The agent's response to the prompt (or to the
 * prompt the metaprompt authors) REPLACES the most recent N message pairs, and
 * the prompt itself does not remain in active context.
 *
 * Mechanics:
 *   - static-typed source: the body (tag stripped) IS the summary instruction.
 *   - metaprompt-typed source: author the operative prompt first, then respond.
 *   - the response is computed tool-less against the LIVE context (so the agent
 *     sees the N pairs it is consolidating), and committed as a single ASSISTANT
 *     message (pinned: consolidation in the agent's own voice).
 *   - commit = { removeRecentPairs: N, add: [assistant summary] }; respond:false.
 *   - flush-but-archive: the replaced pairs are returned in the archive entry;
 *     the runner records the archive BEFORE committing the removal.
 *
 * N is clamped to the number of pairs actually present, so an over-large N
 * never tries to drop more than exists.
 */
// <summary_type: 5> | <summary_type:5> | <summary_type: "5"> — flexible spacing,
// optional quotes, integer payload.
const SUMMARY_TAG = /<summary_type\s*:\s*"?(\d+)"?\s*>/;
const SUMMARY_TAG_G = /<summary_type\s*:\s*"?\d+"?\s*>/g;

/** Detect the proactive-summary tag. Returns { n } or null. */
export function detectSummary(text) {
  const m = SUMMARY_TAG.exec(text);
  if (!m) return null;
  return { n: parseInt(m[1], 10) };
}

/** Remove the summary tag from a body; tidy the blank lines it leaves. */
export function stripSummaryTag(text) {
  return text.replace(SUMMARY_TAG_G, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Tell the agent the exact mechanical scope, so its consolidation matches the N
 * pairs that will actually be replaced (the cut is exact; the prompt should be
 * too). Appended to the operative prompt the responder sees.
 */
function countInstruction(n) {
  const ex = n === 1 ? "exchange" : "exchanges";
  return `\n\n[You are consolidating the ${n} most recent ${ex} into a single summary that will REPLACE them in your active context. Summarize exactly those ${n} ${ex} — no more, no less.]`;
}

export const summaryOperation = {
  name: "summary",
  async run({
    text,
    source,
    summary,
    snapshot,
    baseMessages,
    callProvider,
    defaultModel,
    responsePermission = "",
  }) {
    const n = summary?.n ?? 0;
    const snap = snapshot();
    const effectiveN = Math.min(n, countPairs(snap));
    const replacedPairs = lastNPairs(snap, effectiveN);

    // metaprompt-typed: author the operative summary-prompt first (tool-less).
    let operativePrompt = text;
    let metapromptBody;
    const sourceType = source.type || "metaprompt";
    if (sourceType === "metaprompt") {
      const metaModel = mergeModelConfig(defaultModel, source.metaprompt_model);
      const authored = await callProvider({
        messages: [...baseMessages(), { role: "user", content: text }],
        tools: [],
        modelConfig: metaModel,
      });
      // Same GLM native-tool-call sanitation as metapromptOperation.
      const rawAuthored = authored.content || "";
      operativePrompt = nonWhitespaceText(
        hasNativeToolCalls(rawAuthored)
          ? stripNativeToolCalls(rawAuthored)
          : rawAuthored,
        "(empty chosen prompt)",
      );
      metapromptBody = text;
    }

    // Prompt-level modifiers such as ephemeral thinking must reach this
    // operation's responder too, even though the prompt itself is never
    // committed to active context.
    if (responsePermission) operativePrompt += responsePermission;

    // Make the agent's scope match the exact mechanical cut.
    if (effectiveN > 0) operativePrompt += countInstruction(effectiveN);

    // The consolidation: the agent's response to the operative prompt, computed
    // tool-less against the live context (it sees the N pairs being replaced).
    const respModel = mergeModelConfig(defaultModel, source.response_model);
    const resp = await callProvider({
      messages: [...baseMessages(), { role: "user", content: operativePrompt }],
      tools: [],
      modelConfig: respModel,
    });
    const summaryText = nonWhitespaceText(resp.content, EMPTY_ASSISTANT_CONTENT);

    return {
      commit: {
        removeRecentPairs: effectiveN,
        add: [{ role: "assistant", content: summaryText }],
      },
      archive: [
        {
          kind: "summary",
          n: effectiveN,
          requestedN: n,
          operativePrompt,
          metapromptBody,
          summary: summaryText,
          replacedPairs,
          usage: resp.usage,
        },
      ],
      respond: false,
    };
  },
};

const OPERATIONS = {
  static: staticOperation,
  metaprompt: metapromptOperation,
};

/** Count user-anchored pairs in a message list. */
function countPairs(messages) {
  let count = 0;
  for (const m of messages) if (m.role === "user") count++;
  return count;
}

/** Return the slice covering the last `n` user-anchored pairs (whole chains). */
function lastNPairs(messages, n) {
  if (n <= 0) return [];
  const userIdx = [];
  messages.forEach((m, i) => {
    if (m.role === "user") userIdx.push(i);
  });
  if (userIdx.length === 0) return [];
  const take = Math.min(n, userIdx.length);
  const start = userIdx[userIdx.length - take];
  return messages.slice(start);
}
