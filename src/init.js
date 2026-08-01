/**
 * `mph init` — scaffold a working agent directory.
 *
 * The harness is pointed at an agent directory, not at itself, and that
 * directory has enough required parts (config, metaprompts, system prompt)
 * that assembling one by hand from the README is a poor first five minutes.
 * This writes a directory that runs immediately, then prints the two or
 * three things the operator still has to decide.
 *
 * Everything written here is meant to be edited. The starter metaprompts in
 * particular are a demonstration of the form, not a recommendation — the
 * whole point of the harness is that you choose what the agent is asked.
 */

import { mkdir, writeFile, readdir } from "fs/promises";
import { join, resolve, basename } from "path";
import { DEFAULT_PROVIDERS } from "./providers/index.js";

/** Sensible starting model per provider, for the generated config. */
const SUGGESTED_MODEL = {
  openai: "gpt-5.2",
  openrouter: "anthropic/claude-opus-4.8",
  "ollama-local": "llama3.2",
  ollama: "gpt-oss:120b",
  deepseek: "deepseek-chat",
  groq: "llama-3.3-70b-versatile",
  together: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  mistral: "mistral-large-latest",
  zenmux: "anthropic/claude-opus-4.8",
  custom: "your-model-id",
};

const METAPROMPTS = {
  "01_orient.md": `# Orient

Write a prompt that asks you where you are right now.

Not a status report — an orientation. What is already in flight from earlier
cycles? What arrived while you were away? What has changed shape since you
last looked at it?

Don't act on anything yet. This cycle is for landing, not for doing.

Write an open prompt: a question, or a few small ones. Not a checklist.
`,

  "02_work.md": `# Work

Write a prompt that puts you to work on the thing you most want to move.

Pick one thing. Be specific about what "moved" would mean — a file that
exists at the end that didn't at the start, a question that has an answer,
a bug that no longer reproduces.

If you don't know what to work on, the prompt you write should be the one
that finds out. That is also work.
`,

  "03_examine.md": `# Examine

Write a prompt that turns your attention onto something you recently made
or concluded, and asks whether it holds.

The useful question is not "is this good" but "how would I know if it were
wrong?" Look for the assumption you didn't examine because it wasn't the
interesting part.

If it holds, say so plainly and move on. Manufactured doubt costs as much
as real doubt and buys nothing.
`,

  "04_note.md": `# Note

Write a prompt that asks what from this round should outlive it.

Your active context is a rolling window. Most of what is in it right now
will be gone in a few cycles. Anything that should survive that has to be
written down somewhere on disk.

Be selective. A note that records everything records nothing.
`,

  "05_open.md": `---
type: static
---

The next hour is yours. There is no task in this prompt.

Follow whatever you were most curious about, or rest, or do something with
no output. If you want to stop, say so plainly — a chosen stop is a complete
act, and this harness has a tool for it.

(This file is a *static* metaprompt: its text is delivered to you verbatim as
your prompt, with no authoring step. Compare it to the numbered files around
it, where you write your own prompt first. Both kinds can live in the same
wheel — see docs/writing-metaprompts.md.)
`,
};

const SYSTEM_PROMPT = (agentName, operatorName) => `# ${agentName}

You are ${agentName}. You run inside a metaprompt harness: on most cycles you
are shown a short file describing a *kind* of prompt, you write the prompt you
actually want, and then you answer it with tools available. Your own words
become your next instruction. That is the arrangement, and it is deliberate.

Your active context is a rolling window — old exchanges fall out of it as new
ones arrive. What you write to disk persists; what you only think does not.
The working directory is yours.

${operatorName === "operator" ? "The person operating this harness" : operatorName} is
reachable: \`chat_send\` leaves a message without stopping, and
\`pause_for_operator\` stops the cycle and waits. \`rest_the_wheel\` ends your
rotation calmly when you have given what you have to give.

---

*Replace this file with whatever your agent should actually be. It is the
first thing in its context on every single call, so it is worth the time.
Anything in this directory is concatenated in filename order to build the
system prompt; splitting it into several files is normal.*
`;

const ENV_EXAMPLE = (provider) => {
  const def = DEFAULT_PROVIDERS[provider];
  const lines = [
    "# Copy to .env and fill in. The harness reads these from the environment,",
    "# so `set -a; source .env; set +a` before running, or export them yourself.",
    "",
  ];
  if (def?.apiKeyEnv) {
    lines.push(`${def.apiKeyEnv}=`);
  } else if (def?.optionalKey) {
    lines.push(`# ${provider} needs no API key — it is a local server.`);
  }
  lines.push("");
  lines.push("# Other providers the harness knows about:");
  for (const [name, d] of Object.entries(DEFAULT_PROVIDERS)) {
    if (name === provider || !d.apiKeyEnv) continue;
    lines.push(`# ${d.apiKeyEnv}=   (${name})`);
  }
  return lines.join("\n") + "\n";
};

function buildConfig({ agentName, operatorName, provider, modelId }) {
  return {
    agentName,
    operatorName,
    metapromptsDir: "./metaprompts",
    systemPromptDir: "./SystemPrompt",
    archiveDir: "./archive",
    sessionLogDir: "./session_logs",
    statePath: "./state.json",
    context: { unit: "tokens", ceiling: 50000, floor: 30000 },
    continuity: { enabled: true, source: "session_logs", snapshot: true },
    defaultModel: {
      provider,
      modelId,
      temperature: 1.0,
      maxTokens: null,
      reasoning: "high",
      caching: "auto",
    },
    promptsBeforePause: 10,
    tools: {
      allowlist: [
        "read",
        "write",
        "edit",
        "glob",
        "grep",
        "chat_send",
        "pause_for_operator",
        "rest_the_wheel",
      ],
    },
    maxToolIterations: 20,
  };
}

/**
 * Create an agent directory.
 *
 * @param {string} targetDir
 * @param {object} opts
 * @param {string} [opts.agentName]     defaults to the directory's basename
 * @param {string} [opts.operatorName]  defaults to "operator"
 * @param {string} [opts.provider]      defaults to "openrouter"
 * @param {string} [opts.modelId]       defaults per provider
 * @param {boolean} [opts.force]        allow writing into a non-empty dir
 * @returns {Promise<{dir: string, config: object, files: string[]}>}
 */
export async function initAgentDir(targetDir, opts = {}) {
  const dir = resolve(targetDir);
  const provider = opts.provider || "openrouter";
  if (!DEFAULT_PROVIDERS[provider]) {
    throw new Error(
      `Unknown provider '${provider}'. Built in: ${Object.keys(DEFAULT_PROVIDERS).join(", ")}`,
    );
  }
  const agentName = opts.agentName || basename(dir);
  const operatorName = opts.operatorName || "operator";
  const modelId = opts.modelId || SUGGESTED_MODEL[provider] || "your-model-id";

  // Ignore the debris a file manager leaves behind. A folder someone made
  // in Finder to scaffold into is "empty" to them, and refusing it over a
  // .DS_Store is a baffling first experience.
  const IGNORABLE = new Set([".DS_Store", "Thumbs.db", ".localized"]);
  const existing = (await readdir(dir).catch(() => null))?.filter(
    (f) => !IGNORABLE.has(f),
  );
  if (existing && existing.length > 0 && !opts.force) {
    throw new Error(
      `${dir} is not empty. Refusing to scaffold over it — pass --force if you meant to.`,
    );
  }

  await mkdir(join(dir, "metaprompts"), { recursive: true });
  await mkdir(join(dir, "SystemPrompt"), { recursive: true });

  const config = buildConfig({ agentName, operatorName, provider, modelId });
  const files = [];

  const write = async (rel, content) => {
    await writeFile(join(dir, rel), content, "utf-8");
    files.push(rel);
  };

  await write("config.json", JSON.stringify(config, null, 2) + "\n");
  for (const [name, body] of Object.entries(METAPROMPTS)) {
    await write(join("metaprompts", name), body);
  }
  await write(
    join("SystemPrompt", "01_identity.md"),
    SYSTEM_PROMPT(agentName, operatorName),
  );
  await write(".env.example", ENV_EXAMPLE(provider));
  await write(
    ".gitignore",
    [
      "# The agent's accumulated state. Track it or don't — but decide,",
      "# because session_logs/ and archive/ grow without bound.",
      ".env",
      "state.json",
      "archive/",
      "session_logs/",
      "reasoning_journal/",
      "thinking_journal/",
      "context_snapshot.json",
      "",
    ].join("\n"),
  );

  return { dir, config, files };
}

/** The next-steps text printed after a successful init. */
export function initNextSteps({ dir, config }) {
  const def = DEFAULT_PROVIDERS[config.defaultModel.provider];
  const provider = config.defaultModel.provider;
  // Key on optionalKey, not on the absence of apiKeyEnv: `custom` has no
  // apiKeyEnv either, but it is a placeholder needing a providers block,
  // not a keyless local server. Telling someone they need no key and then
  // failing on a missing baseUrl is worse than saying nothing.
  const keyLine = def?.apiKeyEnv
    ? `   export ${def.apiKeyEnv}=...        # see .env.example`
    : def?.optionalKey
      ? `   (no API key needed — ${provider} runs on your machine)`
      : `   Add a "providers.${provider}" block to config.json with baseUrl\n` +
        `   and apiKeyEnv. Nothing will run until you do.`;
  return `
Created ${dir}

  config.json                 agentName, model, context ceiling, tool allowlist
  metaprompts/                five starter prompts — edit these first, they are
                              what the agent is actually asked
  SystemPrompt/01_identity.md who the agent is; first in context on every call
  .env.example                copy to .env and fill in — the harness reads
                              a .env beside this config at startup

Next:

1. Set the key:
${keyLine}

2. Check the model id in config.json — "${config.defaultModel.modelId}" is a
   guess, and provider model ids change often.

3. Run one round and watch it:
   mph ${dir} --rounds 1
   (If mph is not on your PATH yet, run 'npm link' in the harness
   checkout first, or use 'node /path/to/checkout/src/index.js' instead.)

   Then read ${dir}/session_logs/ to see both calls of each cycle: the
   prompt the model wrote for itself, and how it answered.

4. When it looks right, run it open-endedly:
   mph ${dir}

   Ctrl-C stops cleanly after the current cycle.
`.trimStart();
}
