/**
 * Minimal terminal UI helpers.
 */

const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bright: "\x1b[1m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
};

function color(text, c) {
  if (!process.stdout.isTTY) return text;
  return `${COLORS[c] || ""}${text}${COLORS.reset}`;
}

/**
 * Quiet mode (MPH_QUIET=1): suppress all TUI prints. Used by tests
 * that drive real runner cycles — their console output races the node:test
 * TAP/IPC channel and intermittently kills the whole file with "Unable to
 * deserialize cloned data" (Node 22 test-runner quirk). Never set for a
 * real agent process.
 */
const QUIET = process.env.MPH_QUIET === "1";
function out(...args) {
  if (!QUIET) console.log(...args);
}
function errOut(...args) {
  if (!QUIET) console.error(...args);
}

export function bannerStart(agentName, model) {
  out("");
  out(color("━".repeat(70), "gray"));
  out(color(`◆ metaprompt-harness — ${agentName}`, "bright"));
  out(color(`  model: ${model}`, "dim"));
  out(color("━".repeat(70), "gray"));
  out("");
}

export function cycleHeader({ cycleIndex, metapromptIndex, metapromptName, model }) {
  out("");
  out(color(`── cycle ${cycleIndex + 1}  ·  metaprompt[${metapromptIndex}] ${metapromptName}  ·  ${model}`, "gray"));
}

export function printMetapromptResponse(chosenPrompt) {
  out(color("[chosen prompt]", "cyan"));
  out(indent(chosenPrompt, 2));
  out("");
}

/**
 * Live CoT display — dimmed so it reads as an undertone beneath the
 * response, full-length because the operator's read on it (welfare
 * signals live in the phrasing) is the whole point of showing it.
 */
export function printReasoning(text) {
  if (!text || !text.trim()) return;
  out(color("[thinking]", "gray"));
  out(color(indent(text, 2), "dim"));
  out("");
}

export function printAssistant(text) {
  if (!text) return;
  out(color("[assistant]", "magenta"));
  out(indent(text, 2));
  out("");
}

export function printToolCall(name, args) {
  out(color(`[tool: ${name}]`, "yellow"), color(JSON.stringify(args).slice(0, 200), "dim"));
}

export function printToolResult(name, result) {
  const preview = String(result).slice(0, 300);
  out(color(`  → ${name}:`, "dim"), preview, result.length > 300 ? color(" …", "dim") : "");
}

export function printPause(promptsSincePause) {
  out("");
  out(color(`◆ Paused after ${promptsSincePause} prompt(s). Chat below, or :resume to continue cycles. :help for commands.`, "yellow"));
}

export function printResume() {
  out(color("◆ Resumed.", "green"));
  out("");
}

export function printError(err) {
  errOut(color(`✗ ${err.message || err}`, "red"));
}

export function printReloadNotice({ event, path }) {
  out(color(`↻ reload: ${event} ${path}`, "blue"));
}

export function printContinuityNotice({ source, info }) {
  if (source === "none") {
    const reason = info?.reason || "unknown";
    out(color(`↻ continuity: skipped (${reason})`, "dim"));
    return;
  }
  const kept = info?.keptCount ?? 0;
  const tokens = info?.approxTokens ?? 0;
  const tokK = (tokens / 1000).toFixed(1);
  let detail = "";
  if (source === "session_logs" && Array.isArray(info?.filesUsed)) {
    detail = ` from session_logs (${info.filesUsed.join(", ")})`;
  } else if (source === "file" && info?.path) {
    detail = ` from ${info.path}`;
  }
  out(
    color(`↻ continuity: replayed ${kept} message(s) ~${tokK}k tokens${detail}`, "blue"),
  );
  const renamed = info?.toolCallsRenamed ?? 0;
  const dropped = info?.toolCallsDropped ?? 0;
  if (renamed > 0 || dropped > 0) {
    out(
      color(
        `  tool_calls normalized: ${renamed} renamed, ${dropped} dropped (not in current allowlist)`,
        "dim",
      ),
    );
  }
}

export function printChatHelp() {
  out(color("  :resume         resume cycles using config default", "dim"));
  out(color("  :resume N       resume for N rounds, then pause again (round = one full metaprompt pass)", "dim"));
  out(color("  :quit           stop the harness cleanly", "dim"));
  out(color("  :help / ?       show this help", "dim"));
  out(color("  (empty line)    same as :resume", "dim"));
}

export function printAgentNotice(text) {
  out(color(`◆ ${text}`, "cyan"));
}

/**
 * Loud, framed banner for a model failover — an operator glancing at the
 * terminal must see at once that the agent slid to a backup substrate.
 * (The agent themself learns it in-context via the harness note.)
 */
export function printFailoverNotice({ from, to, provider, modelId }) {
  out("");
  out(color("━".repeat(70), "yellow"));
  out(
    color(
      `◆ MODEL FAILOVER: ${from} → ${to} (${provider}/${modelId}) — ` +
        `sliding to the next roster entry after repeated failures`,
      "yellow",
    ),
  );
  out(color("━".repeat(70), "yellow"));
  out("");
}

/** Surface an inbox-delivered message in the TUI so a watching operator sees it. */
export function printExternalMessage(from, body) {
  out("");
  out(color(`✉ [from ${from}]`, "cyan"));
  out(indent(body, 2));
  out("");
}

function indent(text, n) {
  const pad = " ".repeat(n);
  return text.split("\n").map((l) => pad + l).join("\n");
}

/**
 * Chat REPL — runs at pause boundary (the conversation state).
 *
 * Two input sources, one protocol:
 *   - stdin lines (the operator at the `you>` prompt), and
 *   - optionally, an external poller (`pollExternal`) that yields parsed
 *     direct-inbox messages: { from, body, command } or null.
 *
 * Each non-command input is dispatched via onMessage(text, from) — from is
 * null for stdin (the runner attributes stdin to the operator). A command — typed
 * or arriving as a file sentinel — ends the conversation state.
 *
 * stdin EOF behavior: with no external poller, EOF resumes (legacy TTY
 * behavior). With a poller, EOF must NOT resume — a background `--visit`
 * launch has no TTY and would otherwise instantly fall into cycling. The
 * REPL just stops listening to stdin and keeps polling the inbox.
 *
 * Returns: { action: "resume" | "quit", n?: number }
 *   - n is the number of rounds wanted before the next pause
 *     (a "round" is one full pass through the metaprompts).
 */
export async function chatRepl({ onMessage, prompt, pollExternal, pollIntervalMs = 2000 }) {
  const { createInterface } = await import("readline");
  const styledPrompt = process.stdout.isTTY
    ? `${COLORS.cyan}${prompt || "you> "}${COLORS.reset}`
    : (prompt || "you> ");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let stdinOpen = true;
  rl.once("close", () => {
    stdinOpen = false;
  });

  // A pending stdin question survives across poll ticks: ask once, race
  // repeatedly, consume when it settles.
  let pendingAsk = null;
  const askOnce = () =>
    new Promise((resolve) => {
      // Remove the close-listener on every resolution path so it can't
      // outlive the question. Without this, a question that settles via a
      // typed line (the normal case) leaves its rl.once("close") attached —
      // one orphaned listener leaks per message, tripping Node's
      // MaxListenersExceededWarning at ~10 messages into a visit.
      const onClose = () => resolve({ kind: "eof" });
      try {
        rl.question(styledPrompt, (line) => {
          rl.removeListener("close", onClose);
          resolve({ kind: "stdin", line });
        });
      } catch {
        rl.removeListener("close", onClose);
        resolve({ kind: "eof" });
      }
      rl.once("close", onClose);
    });

  /** Map a trimmed command line to a REPL result, or null if not a command. */
  const commandResult = (trimmed) => {
    if (trimmed === ":resume" || trimmed === ":r") return { action: "resume" };
    const m = trimmed.match(/^:(?:resume|r)\s+(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > 0) return { action: "resume", n };
      out(color("  (N must be > 0)", "red"));
      return { invalid: true };
    }
    if (trimmed === ":quit" || trimmed === ":q" || trimmed === ":exit") {
      return { action: "quit" };
    }
    return null;
  };

  const sleep = (ms) => {
    let id;
    const p = new Promise((resolve) => {
      id = setTimeout(() => resolve({ kind: "tick" }), ms);
    });
    p.cancel = () => clearTimeout(id);
    return p;
  };

  try {
    while (true) {
      // 1. External inbox first — drain one message per loop iteration so
      //    each gets its own full turn before the next is read.
      if (pollExternal) {
        let ext = null;
        try {
          ext = await pollExternal();
        } catch (err) {
          printError(err);
        }
        if (ext) {
          if (ext.command) {
            printAgentNotice(
              `inbox sentinel from ${ext.from}: ${ext.command.action}` +
                (ext.command.n ? ` ${ext.command.n}` : ""),
            );
            return { action: ext.command.action, n: ext.command.n };
          }
          printExternalMessage(ext.from, ext.body);
          try {
            await onMessage(ext.body, ext.from);
          } catch (err) {
            printError(err);
          }
          continue;
        }
      }

      // 2. stdin (when open), raced against the poll tick (when polling).
      if (stdinOpen && !pendingAsk) pendingAsk = askOnce();

      if (!pendingAsk && !pollExternal) {
        // No stdin, no poller — nothing can ever arrive. Legacy EOF resume.
        return { action: "resume" };
      }

      let evt;
      if (pendingAsk && pollExternal) {
        const timer = sleep(pollIntervalMs);
        evt = await Promise.race([pendingAsk, timer]);
        timer.cancel?.();
      } else if (pendingAsk) {
        evt = await pendingAsk;
      } else {
        // stdin closed, poller active: just wait a tick, then re-poll.
        evt = await sleep(pollIntervalMs);
      }

      if (evt.kind === "tick") continue;

      pendingAsk = null;
      if (evt.kind === "eof") {
        stdinOpen = false;
        if (!pollExternal) return { action: "resume" };
        continue; // keep polling the inbox
      }

      const trimmed = evt.line.trim();

      // Empty line = resume (legacy TTY affordance)
      if (trimmed === "") return { action: "resume" };

      const cmd = commandResult(trimmed);
      if (cmd) {
        if (cmd.invalid) continue;
        return cmd;
      }

      if (trimmed === ":help" || trimmed === "?" || trimmed === ":h") {
        printChatHelp();
        continue;
      }

      // Anything else is a message to the agent (stdin → from = null)
      try {
        await onMessage(trimmed, null);
      } catch (err) {
        printError(err);
      }
    }
  } finally {
    rl.close();
  }
}
