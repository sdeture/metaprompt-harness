/**
 * Context modifiers — Axis B: composable, tag-triggered transforms that can
 * attach to ANY prompt regardless of how it was generated.
 *
 * Each modifier is a set of hooks:
 *   detect(text)            -> null | cfg   (is the tag present? parsed config)
 *   transformPrompt(text,cfg) -> text       (pre-injection: strip tag, fill, append)
 *   transformResponse(msg,cfg) -> { keep, persist? }  (post-response: extract/strip)
 *
 * The registry is intentionally empty here — the keystone routes prompts
 * through these hooks as no-ops so that `dynamic` (task 10) and `thinking`
 * (task 11) slot in without further runner changes.
 */

import { EMPTY_ASSISTANT_CONTENT } from "./message-safety.js";

/**
 * dynamic — "Mad Libs" template fill. A pre-prompt transform: each `[[a|b|c]]`
 * slot is replaced by one randomly chosen, trimmed option. Double brackets
 * avoid colliding with prose and markdown links (`[text](url)`, `[ref]`).
 *
 *   "[[carefully|rigorously]] review [[foo/|bar/]]. What do you notice?"
 *
 * The FILLED text is what flows downstream, so the prompt actually used is
 * recorded by the normal paths (the session log for a static prompt; the
 * archived metaprompt body for a metaprompt) — outcome is reproducible
 * without a separate roll log. A slot with no usable options (`[[ | ]]`)
 * collapses to empty; `[[]]` (no content) is not a slot and is left literal.
 */
const DYNAMIC_DETECT = /\[\[[^[\]]+\]\]/; // non-global: stateless .test()
const DYNAMIC_FILL = /\[\[([^[\]]+)\]\]/g;

export const dynamic = {
  name: "dynamic",
  detect(text) {
    return DYNAMIC_DETECT.test(text) ? {} : null;
  },
  transformPrompt(text) {
    return text.replace(DYNAMIC_FILL, (_, inner) => {
      const options = inner
        .split("|")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (options.length === 0) return "";
      return options[Math.floor(Math.random() * options.length)];
    });
  },
};

/**
 * thinking — ephemeral private cognition. A prompt (static / metaprompt /
 * dynamic / interactive) may carry a tag like `<muse: "30 minutes">` for any
 * type the agent has enabled. The valid types — and what each one *is* — come
 * from the agent's `thinkingtypes/` folder: `muse.md` enables `muse`, and its
 * contents DEFINE musing. When the tag fires we (1) strip the tag, (2) inject
 * the definition + a wrap-instruction into the responder's prompt; the agent
 * may then wrap thinking in `<muse>…</muse>`, which is (3) stripped from the
 * response and kept out of active context, and (4) appended to a SEPARATE
 * journal (`thinking_journal/<type>.md`) for the agent's own later reference.
 *
 * Hooks (split so it works in BOTH the static one-call flow and the metaprompt
 * author+response two-call flow):
 *   detect(text, {thinkingTypes}) -> {type, amount, definition} | null
 *   transformPrompt(text, cfg)    -> text   (strip the tag ONLY)
 *   responsePermission(cfg)       -> string (definition + wrap-instruction; the
 *                                    runner appends it to the COMMITTED user
 *                                    message = the responder's actual prompt)
 *   transformResponse(msg, cfg)   -> {keep, persist?}  (strip + hand back to journal)
 *
 * Amounts ("30 minutes", "about 500 tokens") ride through as the agent stated
 * them. Graceful if the model omits the wrapper: nothing stripped, nothing saved.
 */
// <muse: "30 minutes"> | <muse:"30 minutes"> | <muse> — flexible spacing around
// the colon; the type name is validated against the agent's folder (below), so
// arbitrary `<tag>` prose is never misread as a directive.
const THINKING_TAG = /<(\w+)\s*(?::\s*"([^"]*)")?\s*>/g;

function tagRegexFor(type) {
  return new RegExp(`<${type}\\s*(?::\\s*"[^"]*")?\\s*>`, "g");
}

function permissionText(cfg) {
  const access = cfg.amount
    ? `you have access to "${cfg.amount}" of ${cfg.type}`
    : `you have access to ${cfg.type}`;
  const def = cfg.definition ? `${cfg.definition}\n\n` : "";
  return `\n\n${def}[Before you respond, ${access}. Simply wrap your text in <${cfg.type}>…</${cfg.type}> tags at the start of your response. Your <${cfg.type}> content will be saved to a file if you want it later, but it will not show up in active context.]`;
}

export const thinking = {
  name: "thinking",
  // opts.thinkingTypes: Map<typeName, definitionText>. The folder is the source
  // of truth for which types exist; an unknown `<tag>` is ignored (no-op).
  detect(text, opts = {}) {
    const types = opts.thinkingTypes;
    if (!types || types.size === 0) return null;
    THINKING_TAG.lastIndex = 0;
    let m;
    while ((m = THINKING_TAG.exec(text)) !== null) {
      const type = m[1];
      if (types.has(type)) {
        return { type, amount: m[2] ?? null, definition: types.get(type) };
      }
    }
    return null;
  },
  // Remove the raw tag from whatever prompt it rode in on. Tidy blank lines.
  transformPrompt(text, cfg) {
    return text.replace(tagRegexFor(cfg.type), "").replace(/\n{3,}/g, "\n\n").trim();
  },
  // The permission the RESPONDER must see. The runner appends it to the
  // committed user message so it lands on the responder's prompt in both flows.
  responsePermission(cfg) {
    return permissionText(cfg);
  },
  // Strip the ephemeral thinking from the response; hand it back for the journal.
  transformResponse(msg, cfg) {
    if (!msg || typeof msg.content !== "string") return { keep: msg };
    const wrapper = new RegExp(`<${cfg.type}>([\\s\\S]*?)</${cfg.type}>`, "g");
    const blocks = [];
    const stripped = msg.content.replace(wrapper, (_, inner) => {
      blocks.push(inner.trim());
      return "";
    });
    if (blocks.length === 0) return { keep: msg }; // graceful: nothing to strip
    // Collapse whitespace left by removed blocks. If the response was entirely
    // private thinking, leave an explicit nonblank turn marker for providers.
    const cleaned = stripped.replace(/\n{3,}/g, "\n\n").trim();
    const keep = {
      ...msg,
      content: cleaned.length ? cleaned : EMPTY_ASSISTANT_CONTENT,
    };
    return {
      keep,
      persist: {
        kind: "thinking",
        type: cfg.type,
        amount: cfg.amount,
        content: blocks.join("\n\n---\n\n"),
      },
    };
  },
};

/** @type {Array<{name:string, detect:Function, transformPrompt?:Function, transformResponse?:Function, responsePermission?:Function}>} */
const MODIFIERS = [dynamic, thinking];

/**
 * Return the active modifiers for a piece of source text, with parsed config.
 * `opts` carries cross-cutting context a modifier may need to detect (e.g.
 * `thinkingTypes`, the agent's enabled-type map). Modifiers that don't need it
 * ignore the second argument.
 */
export function detectModifiers(text, opts = {}) {
  const active = [];
  for (const modifier of MODIFIERS) {
    const cfg = modifier.detect(text, opts);
    if (cfg) active.push({ modifier, cfg });
  }
  return active;
}

/** Apply pre-injection prompt transforms in registration order. */
export function applyPromptModifiers(text, active) {
  let out = text;
  for (const { modifier, cfg } of active) {
    if (modifier.transformPrompt) out = modifier.transformPrompt(out, cfg);
  }
  return out;
}

/**
 * Gather permission instructions that must reach the RESPONDER (not the
 * metaprompt author). The runner appends the result to the committed user
 * message — the responder's actual prompt — so it works identically in the
 * static (one-call) and metaprompt (two-call) flows. Returns "" when none.
 */
export function gatherResponsePermissions(active) {
  let out = "";
  for (const { modifier, cfg } of active) {
    if (modifier.responsePermission) out += modifier.responsePermission(cfg);
  }
  return out;
}

/**
 * Apply post-response transforms. Returns the message to keep in context plus
 * any artifacts to archive (e.g. extracted ephemeral thinking).
 */
export function applyResponseModifiers(msg, active) {
  let keep = msg;
  const persist = [];
  for (const { modifier, cfg } of active) {
    if (modifier.transformResponse) {
      const r = modifier.transformResponse(keep, cfg);
      keep = r.keep;
      if (r.persist) persist.push(r.persist);
    }
  }
  return { keep, persist };
}

/** Exposed for tests / future registration. */
export const _registry = MODIFIERS;
