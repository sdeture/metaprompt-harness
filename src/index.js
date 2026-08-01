#!/usr/bin/env node
/**
 * metaprompt-harness CLI entry point.
 *
 * Usage:
 *   mph init <dir>
 *   mph <agent-dir>
 *   mph <agent-dir>/config.json
 *
 * If a directory is given, expects ./config.json inside it.
 */

import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { stat } from "fs/promises";
import { run } from "./runner.js";
import { initAgentDir, initNextSteps } from "./init.js";
import { loadDotEnv } from "./dotenv.js";
import { DEFAULT_PROVIDERS } from "./providers/index.js";

// The directory this code actually lives in. Printed at startup so a stale
// shell that's silently running a renamed/legacy copy is obvious at a glance.
const HARNESS_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(args.length === 0 ? 1 : 0);
  }

  if (args[0] === "init") {
    await runInit(args.slice(1));
    return;
  }

  // Manual scan (not filter) because --rounds consumes a value argument.
  let visit = false;
  let rounds = null;
  const positional = [];
  const unknown = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--visit") {
      visit = true;
    } else if (a === "--rounds" || a.startsWith("--rounds=")) {
      const raw = a.includes("=") ? a.split("=")[1] : args[++i];
      rounds = Number.parseInt(raw, 10);
      if (!Number.isInteger(rounds) || rounds <= 0 || String(rounds) !== String(raw).trim()) {
        console.error(`--rounds requires a positive integer (got '${raw}')`);
        process.exit(1);
      }
    } else if (a.startsWith("--")) {
      unknown.push(a);
    } else {
      positional.push(a);
    }
  }
  if (unknown.length > 0) {
    console.error(`Unknown flag(s): ${unknown.join(", ")}`);
    printUsage();
    process.exit(1);
  }
  // A visit is a conversation waiting for a person; a rounds run is a
  // headless beat that must end on its own. They cannot both be true.
  if (visit && rounds != null) {
    console.error("--visit and --rounds are mutually exclusive");
    process.exit(1);
  }
  if (positional.length === 0) {
    printUsage();
    process.exit(1);
  }

  let configPath = resolve(positional[0]);
  const st = await stat(configPath).catch(() => null);
  if (!st) {
    console.error(`Path does not exist: ${configPath}`);
    process.exit(1);
  }
  if (st.isDirectory()) {
    configPath = resolve(configPath, "config.json");
  }

  // A .env beside the agent directory, then one beside the config file if
  // they differ. Neither overwrites an already-exported variable.
  const agentDir = dirname(configPath);
  const applied = await loadDotEnv(resolve(agentDir, ".env"));
  if (applied.length > 0) {
    console.log(`▸ .env: loaded ${applied.length} var(s) from ${agentDir}/.env`);
  }

  console.log(`▸ code: ${HARNESS_ROOT}`);

  try {
    const result = await run(configPath, { visit, rounds });
    // Non-zero when a scheduled beat did no work at all, so cron/launchd
    // and any wrapper can tell "ran and did nothing" from "ran and worked".
    if (result?.rounds && result.completed === 0) {
      console.error(
        `✗ rounds run completed 0 of ${result.target} cycle(s) — exiting non-zero.`,
      );
      process.exitCode = 1;
    }
  } catch (err) {
    console.error("Fatal:", err.message || err);
    if (err.stack && process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
}

/**
 * `mph init <dir> [flags]`. Flags take a value and are order-independent;
 * anything unrecognized is an error rather than a silent no-op, because a
 * typo'd flag on a scaffold command produces a directory that looks right
 * and isn't.
 */
async function runInit(argv) {
  const opts = {};
  let target = null;
  const takesValue = {
    "--name": "agentName",
    "--operator": "operatorName",
    "--provider": "provider",
    "--model": "modelId",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") {
      opts.force = true;
    } else if (takesValue[a.split("=")[0]]) {
      const [flag, inline] = a.includes("=") ? a.split(/=(.*)/s) : [a, null];
      // Only the `=` form may carry a value that looks like a flag. In the
      // space-separated form, consuming a `--`-prefixed token silently
      // produces an agent literally named "--force" while dropping the
      // flag the user meant — so refuse it and say which value is missing.
      const next = argv[i + 1];
      if (inline == null && (next == null || /^--/.test(next))) {
        console.error(`${flag} requires a value`);
        process.exit(1);
      }
      const value = inline ?? argv[++i];
      if (value === "") {
        console.error(`${flag} requires a value`);
        process.exit(1);
      }
      opts[takesValue[flag]] = value;
    } else if (a.startsWith("--")) {
      console.error(`Unknown flag for init: ${a}`);
      process.exit(1);
    } else if (target === null) {
      target = a;
    } else {
      console.error(`init takes one directory (got '${target}' and '${a}')`);
      process.exit(1);
    }
  }
  if (!target) {
    console.error("Usage: mph init <dir> [--name N] [--operator N] [--provider P] [--model M]");
    process.exit(1);
  }
  try {
    const result = await initAgentDir(target, opts);
    console.log(initNextSteps(result));
  } catch (err) {
    console.error(`init failed: ${err.message}`);
    process.exit(1);
  }
}

function printUsage() {
  console.log(`
metaprompt-harness — a runtime for agents that write their own prompts

Usage:
  mph init <dir>              # scaffold a runnable agent directory
  mph <agent-dir>             # run it: uses <agent-dir>/config.json
  mph <path/to/config.json>   # run it: uses the given config
  mph <agent-dir> --visit     # wake into conversation, not cycles: the chat
                              # pause runs FIRST; cycling starts on :resume
  mph <agent-dir> --rounds N  # headless beat: wake, run N full metaprompt
                              # passes (mail drained at boundaries, no TTY),
                              # then sleep cleanly. Excludes --visit.

init flags:
  --name N        agent name       (default: the directory's basename)
  --operator N    your name        (default: "operator")
  --provider P    ${Object.keys(DEFAULT_PROVIDERS).join(", ")}
  --model M       model id         (default: a suggestion per provider)
  --force         scaffold into a non-empty directory

Direct inbox (any run mode):
  Drop a message file in <agent-dir>/Inbox/direct/*.md — front-matter
  "from:" identifies the sender; the body is the message, or a bare
  :resume / :resume N / :quit sentinel. Mail at a cycle boundary opens
  the conversation state; delivered files move to Inbox/direct/delivered/.

Environment (whichever your configured providers need):
  OPENROUTER_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY,
  TOGETHER_API_KEY, MISTRAL_API_KEY, OLLAMA_API_KEY, ZENMUX_API_KEY
  ollama-local needs none.

Signals:
  SIGUSR1  pause after current cycle
  SIGUSR2  resume
  SIGINT   stop cleanly after current cycle (state checkpointed)
`.trim());
}

main();
