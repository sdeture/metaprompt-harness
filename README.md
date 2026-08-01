# metaprompt-harness

[![test](https://github.com/sdeture/metaprompt-harness/actions/workflows/test.yml/badge.svg)](https://github.com/sdeture/metaprompt-harness/actions/workflows/test.yml)

A Node runtime for long-running LLM agents that author their own prompts.

Each cycle, the harness supplies a *metaprompt* describing what kind of prompt to write. The model writes that prompt. The model is then called again, with tools, to answer it. The metaprompt and its authoring response are dropped from active context and archived; only the chosen prompt and its answer persist.

The result is an agent whose next instruction is its own previous output. It is not a chatbot waiting on you, and it is not a task runner executing your plan. It runs on a wheel of your design, and decides for itself what to do inside it.

Requires Node >= 22. MIT licensed. 304 tests, and no runtime dependencies beyond `js-yaml` and `chokidar`.

---

## Contents

- [Quickstart](#quickstart)
- [How it works](#how-it-works)
- [Agent directory](#agent-directory)
- [Configuration](#configuration)
- [Providers](#providers)
- [Reliability](#reliability)
- [Context management](#context-management)
- [Tools](#tools)
- [Operating](#operating)
- [Project layout](#project-layout)
- [Known limitations](#known-limitations)
- [Documentation](#documentation)
- [Testing](#testing)
- [Contributing](#contributing)
- [License](#license)

---

## Quickstart

```bash
git clone https://github.com/sdeture/metaprompt-harness.git
cd metaprompt-harness
npm install

# Scaffold an agent directory. --operator is the name your agent will
# address you by; it reaches the model through the tool descriptions.
node src/index.js init ~/agents/scout --operator "your name"

export OPENROUTER_API_KEY=...       # or see Providers for alternatives

# Run one full pass through the metaprompts, then stop.
node src/index.js ~/agents/scout --rounds 1
```

`npm link` puts the CLI on your PATH as `mph`, which the rest of this document
assumes. Instead of exporting the key, you can copy the scaffolded
`.env.example` to `.env` in the agent directory — the harness reads it at
startup, and anything already in your environment wins over it.

Then read `~/agents/scout/session_logs/` — you will see both calls of every cycle: the prompt the model wrote for itself, and how it answered.

When it looks right, drop `--rounds` to run open-endedly. Ctrl-C stops cleanly after the current cycle.

**No API key yet?** Install [Ollama](https://ollama.com), run `ollama pull llama3.2`, then scaffold with `--provider ollama-local --model llama3.2`. It costs nothing and never leaves your machine. Small local models use tools poorly — that is a property of the model, not of the harness — but you will see the mechanism run.

**The first thing to edit** is `metaprompts/`. Those five files are what your agent is actually asked, every cycle, forever. They matter more than any config value in this document. See [`docs/writing-metaprompts.md`](docs/writing-metaprompts.md).

## How it works

A cycle is two model calls.

**1. Author.** The harness sends `[system, ...context, metaprompt-as-user]`. The response is the next prompt the agent has chosen for itself. This call advertises no tools.

**2. Respond.** The metaprompt and its response are removed from active context and written to `archive/`. The chosen prompt is appended to active context as a user message. The model is called again, with tools, to answer it. The answer stays in context.

Metaprompts are numbered Markdown files in a folder. The runner cycles them in order; one full pass is a **round**. The system prompt is assembled from a folder of identity files. Active context is a quasi-rolling window bounded by a token or message-pair ceiling, evicting oldest user-rooted pairs at the ceiling down to a floor.

From the model's perspective, the transcript at the authoring call looks like this:

```
[ system prompt           ]   composed from SystemPrompt/*.md
[ user: chosen prompt N-2 ]
[ assistant: response N-2 ]
[ user: chosen prompt N-1 ]
[ assistant: response N-1 ]
[ user: metaprompt N      ]   this turn only, then flushed
```

After the model returns the chosen prompt, the metaprompt pair is discarded and the model's own output re-enters as the next user turn:

```
[ system prompt           ]
[ user: chosen prompt N-1 ]
[ assistant: response N-1 ]
[ user: chosen prompt N   ]   the model's prior output, now the prompt
```

Design consequences:

- The prompt-authoring step is an act of agency rather than a static template lookup.
- Two model turns per cycle instead of one.
- Flush-but-archive preserves the active-context budget without losing the historical record.
- Metaprompts can be added, removed, or edited while the harness runs; hot reload applies them on the next cycle.
- Per-prompt YAML front-matter can override model, temperature, and reasoning level, so different cognitive activities can run on different models.

A metaprompt can also opt out of the authoring step entirely with `type: static`, in which case its text is delivered verbatim as the prompt. Both kinds can live in the same wheel.

## Agent directory

The harness is pointed at an agent directory, not at itself. That directory holds the agent's identity, prompts, and accumulated state. `mph init` creates one.

```
scout/
├── config.json          required    see examples/example.config.json
├── metaprompts/         required    numbered *.md files
├── SystemPrompt/        optional    identity files, concatenated in order
├── thinkingtypes/       optional    named ephemeral-thinking modes
├── Inbox/direct/        optional    inbound messages (*.md)
├── archive/             generated   metaprompt + authored prompt pairs
├── session_logs/        generated   the running transcript, jsonl
├── reasoning_journal/   generated   native reasoning, kept out of context
├── thinking_journal/    generated   ephemeral-thinking output, if enabled
├── Chat/outbox.md       generated   messages the agent sent you
├── context_snapshot.json generated  live context, saved at clean shutdown
├── .env                 optional    read at startup; env vars still win
└── state.json           generated   cycle pointer and checkpoint
```

Run it:

```bash
export OPENROUTER_API_KEY=...        # matching apiKeyEnv in config
mph /path/to/scout/
```

| Command / flag | Effect |
|---|---|
| `mph init <dir>` | Scaffold a runnable agent directory. Flags: `--name`, `--operator`, `--provider`, `--model`, `--force`. |
| `mph <dir>` | Run cycles until stopped, pausing to chat every `promptsBeforePause` prompts. |
| `--rounds N` | Run N full passes through the metaprompt list, then sleep cleanly. Headless: no TTY is waited on. This is what a scheduler invokes. |
| `--visit` | Wake into conversation rather than cycles — the chat pause runs *first*, and cycling begins only on `:resume`. |
| `--help` | Usage. |

`--rounds` and `--visit` are mutually exclusive: one has to end on its own, the other waits for a person.

## Configuration

`config.json` in the agent directory. Every field has a default.

```json
{
  "agentName": "Scout",
  "operatorName": "Ada",
  "metapromptsDir": "./metaprompts",
  "systemPromptDir": "./SystemPrompt",
  "context":    { "unit": "tokens", "ceiling": 50000, "floor": 30000 },
  "continuity": { "enabled": true, "source": "session_logs", "snapshot": true },
  "defaultModel": {
    "provider": "openrouter",
    "modelId": "anthropic/claude-opus-4.8",
    "temperature": 1.0,
    "reasoning": "high",
    "caching": "auto"
  },
  "promptsBeforePause": 10,
  "maxToolIterations": 20,
  "tools": { "allowlist": ["read", "write", "edit", "glob", "grep"] }
}
```

| Key | Default | Purpose |
|---|---|---|
| `agentName` | `"agent"` | Used in presence lamps, logs, and the scheduler. |
| `operatorName` | `"operator"` | Who the agent is talking to. Sets the `[From <name>]` prefix on your turns, authorship in the session log, and the descriptions of the tools it uses to reach you. |
| `context.unit` | `tokens` | `tokens` or `pairs`. |
| `context.ceiling` / `.floor` | `50000` / `30000` | Evict oldest pairs at ceiling, down to floor. |
| `continuity` | enabled | Startup replay. See [Context management](#context-management). |
| `continuity.wakeMarker` | `true` | After a snapshot restore, prepend one line naming the gap rather than pretending there wasn't one. |
| `defaultModel.maxTokens` | `null` | Provider default. Raise if responses get cut off. |
| `nap.enabled` | `true` | Agent-chosen context release instead of silent eviction. |
| `nap.thresholdRatio` | `0.85` | Fraction of ceiling that triggers a nap. |
| `nap.sampleSize` / `.minDrop` | `7` / `4` | Exchanges offered, and the minimum released. |
| `nap.promptFile` | `nap_prompt.md` | Per-agent nap wording; falls back to a built-in. |
| `models` | — | Failover roster; requires `activeModel`. See [Reliability](#reliability). |
| `activeModel` | — | Required when `models` is set: the `label` of the entry to start on. |
| `providers` | built-ins | Add or override provider endpoints. |
| `promptsBeforePause` | `10` | Prompts before dropping to the chat REPL. `0` runs continuously. |
| `maxToolIterations` | `20` | Tool-loop bound per response. |
| `tools.allowlist` | file/shell/search | Which tools are exposed. |
| `tools.maxResultChars` | `30000` | Per-result output cap. `<= 0` disables. |
| `fetchRetries` | `3` | Extra attempts after a failed provider call. |
| `maxCycleFailures` | `3` | Consecutive failures before the circuit breaker halts cycling. |
| `cycleDelayMs` | `0` | Interruptible pause between cycles. |
| `presence` / `presenceDir` | `true`, `~/.metaprompt-harness/awake` | Shared liveness lamps across agents. |
| `reasoningJournalDir` | `./reasoning_journal` | Persist native reasoning out of context. |
| `thinkingTypesDir` | `./thinkingtypes` | Directory of named thinking modes. Inert until the directory exists. |

### Per-prompt overrides

Any metaprompt may open with YAML front-matter:

```markdown
---
model:
  provider: groq
  modelId: llama-3.3-70b-versatile
  reasoning: medium
---

Write a prompt that has you compose a 100-word reflection on the last several cycles.
```

`model` applies to both calls in that cycle. To set them independently, use `metaprompt_model` and `response_model` — so a cheap model can choose the prompt while an expensive one answers it, or the reverse.

## Providers

Every built-in provider speaks an OpenAI-compatible chat-completions API except Mistral, which has its own adapter. Additional providers can be declared in `config.providers` with `baseUrl`, `apiKeyEnv`, and `adapter`.

| Name | Key | Notes |
|---|---|---|
| `openrouter` | `OPENROUTER_API_KEY` | One key, most models, namespaced ids (`anthropic/claude-opus-4.8`). The easiest starting point. |
| `openai` | `OPENAI_API_KEY` | |
| `ollama-local` | none | A local `ollama serve`. No key, no bill, no network. |
| `ollama` | `OLLAMA_API_KEY` | Ollama Cloud. |
| `deepseek` | `DEEPSEEK_API_KEY` | |
| `groq` | `GROQ_API_KEY` | |
| `together` | `TOGETHER_API_KEY` | |
| `mistral` | `MISTRAL_API_KEY` | Own adapter. |
| `zenmux` | `ZENMUX_API_KEY` | |
| `custom` | per-config | Anything else OpenAI-shaped: vLLM, LM Studio, a gateway. |

**Model-family compatibility.** Three families need handling the generic adapter does not provide. It is applied automatically, keyed on model id.

- **Anthropic** (`opus|sonnet|haiku`): a `cache_control: {type: "ephemeral"}` breakpoint is placed at the end of the context buffer, so both calls in a cycle hit the same cached prefix.
- **DeepSeek**: thinking mode requires `reasoning_content` to be re-passed on subsequent calls, plus a distinct thinking-format parameter and reasoning-level mapping (`src/providers/deepseek-compat.js`).
- **GLM**: when a request advertises no tools, GLM-family models emit tool calls as raw XML-ish text rather than declining to act. The authoring call is tool-less by design, so that text is stripped before the authored prompt is used (`src/glm-toolcall.js`).

Set `caching: "disabled"` in a model config to turn caching off.

## Reliability

The harness is built to run unattended on a schedule, which makes silent failure the primary risk — not the crash you can see, but the run that exits 0 having done nothing. Five mechanisms address it.

**Fetch retry.** Network errors, timeouts, HTTP 429, and HTTP 5xx retry with backoff, bounded by `fetchRetries`. Other 4xx responses fail immediately.

**Model roster failover.** `config.models` declares an ordered roster, and `activeModel` names which entry to start on. Both are required together — a `models` block without `activeModel`, or an entry without a unique `label`, is a startup error rather than a silent fallback:

```json
{
  "activeModel": "primary",
  "models": [
    { "label": "primary",  "provider": "openrouter", "modelId": "anthropic/claude-opus-4.8" },
    { "label": "fallback", "provider": "groq",       "modelId": "llama-3.3-70b-versatile" }
  ]
}
```

Each entry inherits any field it omits from `defaultModel`, so a roster line can be as short as the two above. When `models` is present, `defaultModel` is derived from the active entry.

 After a threshold of consecutive failures the runner advances to the next entry and injects an in-context note telling the agent which model it is now running on. The walk is ordered and does not wrap; an exhausted roster halts rather than looping.

The position does **not** return to your preferred model on its own. A successful cycle resets the failure counter, not the roster position — so once an agent has slid to a fallback it stays there until you restart it or edit the config (a hot reload resets it). This is deliberate: silently flapping back to a provider that just failed would produce exactly the intermittent, hard-to-read behaviour the roster exists to avoid. It does mean an outage can leave you paying for a fallback after the outage has cleared, so `vitals` and the presence lamp both report the model actually in use.

**Tool-result cap.** A single tool result is capped at `tools.maxResultChars` before it enters context, with the truncation marked. Without this, one unbounded result can exceed the entire context window in a single message. Because eviction drops oldest pairs and never the newest, such a message is unevictable and wedges every subsequent request.

**Wake-time snapshot guard.** On clean shutdown the active context is snapshotted and restored verbatim at the next start. A snapshot estimated over the context ceiling is instead truncated per message and trimmed to clean pair boundaries; if nothing is salvageable it falls back to session-log replay. The wake marker states that a trim occurred rather than claiming the context is intact, and a `snapshot-guard` record is written to the session log.

**Message normalization.** Providers reject messages carrying empty text, with behavior varying by vendor. Empty and whitespace-only content is normalized outbound at the provider boundary, in memory (`src/message-safety.js`). The session log on disk is never rewritten to satisfy a transport constraint.

## Context management

**Rolling window.** Active context is bounded by `context.ceiling`. At the ceiling, oldest user-rooted pairs are evicted down to `context.floor`. Tool loops are evicted as units.

**Continuity.** `state.json` carries the cycle pointer, not memory. Without replay, a restart resumes at the correct metaprompt with an empty buffer. The continuity loader reverse-scans `session_logs/*.jsonl` at startup, collects the most recent messages up to `continuity.maxTokens`, and replays them into the buffer.

| Field | Default | Meaning |
|---|---|---|
| `continuity.enabled` | `true` | `false` restores empty-buffer startup. |
| `continuity.source` | `session_logs` | Where to read when no `filePath` is set. |
| `continuity.filePath` | `null` | Read this jsonl instead. For hand-curated handoffs, or moving an agent between machines. |
| `continuity.maxTokens` | `ceiling / 2` | Replay bound. Must be `<= context.ceiling`. |

Replay reshapes flat log records back into provider-shape messages and refuses to produce an invalid sequence. Leading non-`user` messages are dropped, trailing `assistant(tool_calls)` without complete results are trimmed, orphan tool messages are dropped, and well-formed tool loops ending on a result are kept as valid resume points. A continuity failure is logged and startup proceeds with an empty buffer; it never blocks the agent from running.

Metaprompts and their authoring responses are not replayed, having been flushed by design. Neither is `reasoning_content`, which the next call regenerates.

**Snapshot.** On clean shutdown the buffer is written whole and restored verbatim at next start, subject to the size guard above.

**Nap.** On by default. At `nap.thresholdRatio` of the ceiling, a sample of exchanges is shown to the agent, which chooses what to release, rather than the evictor deciding silently. The prompt text is per-agent, read from `nap.promptFile` with a built-in fallback.

Design rationale for all of the above: [`docs/design/context-management.md`](docs/design/context-management.md).

## Tools

| Tool | Purpose |
|---|---|
| `read`, `write`, `edit` | File I/O. |
| `bash` | Shell commands. |
| `glob`, `grep` | Search. |
| `chat_send` | Asynchronous message to the operator. Prints to terminal and appends to `Chat/outbox.md`. Does not pause. |
| `pause_for_operator` | Stop cycling and wait. The message surfaces at the next pause boundary. |
| `rest_the_wheel` | The same pause mechanism, signalling completion rather than a problem. |
| `vitals` | Read back the agent's own operational state: context fill, memory rollovers, active model, cycles today. |
| `remember_the_experience` | Point at a file or excerpt; the harness gathers related material from the same period and injects a synthesized recollection as an assistant message. |

**Defaults, precisely.** A config with no `tools` key gets `read, write, edit, bash, glob, grep`. `mph init` deliberately scaffolds something different — the same list minus `bash`, plus the three tools the agent uses to reach you — because a first agent should not get a shell before you have decided it should. An explicit `"allowlist": []` means no tools at all.

> **`bash` runs arbitrary shell commands as your user, unsandboxed, and `read`/`write`/`edit` are not confined to the agent directory** — an absolute path or a `../` goes wherever it points. That is the intended design for a tool of this kind, but decide it deliberately: run agents under an account that can only reach what you are willing to lose, and leave `bash` out of the allowlist unless you want it.

`pause_for_operator` was once named `pause_for_skylar`; the old name is still accepted as an alias, so an existing config keeps working.

## Operating

**Pause and chat.** After `promptsBeforePause` prompts the runner drops to a REPL:

```
◆ Paused after 7 prompt(s). Chat below, or :resume to continue cycles. :help for commands.
you>
```

| Command | Effect |
|---|---|
| `:resume` or empty | Resume autonomous cycles. |
| `:resume N` | Resume for N rounds, then pause. |
| `:help` (`:h`, `?`) | List the commands. |
| `:quit` (`:q`, `:exit`) | Stop cleanly; state is checkpointed. |
| any other text | Dispatched to the agent as a user turn; it responds with tools. |

Chat shares the context buffer with cycles, so operator messages and cycle work form one chronological stream. Exchanges are tagged `source: "chat"` in the session log. `SIGUSR1` pauses after the current cycle; `SIGUSR2` resumes. State is checkpointed after every cycle and every pause.

**Hot reload.** The runner watches `metapromptsDir`, `systemPromptDir`, `thinkingTypesDir`, and `config.json`. Changes apply on the next cycle; the in-flight call completes first.

**Scheduling.** `scripts/heartbeat-scheduler.js` reads a `heartbeats` block from each agent config and spawns `src/index.js <dir> --rounds N` when one is due. `scripts/heartbeat-launchd.sh` wraps it for launchd on macOS; a plist example is in `scripts/`. Set `MPH_AGENTS_ROOT` to the directory containing your agent directories — the scheduler scans one level deep for subdirectories holding both `config.json` and `metaprompts/`, and if it is pointed at the wrong place it finds nothing and exits cleanly, which looks identical to having nothing due. On Linux, invoke the scheduler from cron or a systemd timer. The already-running guard matches the absolute agent directory as a whole argv token and bypasses after 60 minutes, so a hung process cannot silence an agent indefinitely.

**Presence.** With `presence` enabled, each running agent writes a lamp file to a shared directory (`{name, wokeAt, mode, pid}`), letting concurrent agents see who else is awake.

**Direct inbox.** Files dropped in `Inbox/direct/*.md` are consumed in filename order and delivered into the agent's live context at the next cycle boundary. Front-matter `from:` identifies the sender; the body is the message, or a bare `:resume` / `:quit` sentinel. This is how you steer a headless agent with no terminal attached.

**Environment variables.** `MPH_AGENTS_ROOT` sets where the scheduler looks for agent directories (default: the working directory). `MPH_PORCH_ROOT` does the same for the porch. `PORCH_PORT` overrides the port. `MPH_QUIET` silences terminal output, which is what the test suite uses.

**Web UI.** `npm run porch` serves a browser conductor on port 7347 as an alternative to the terminal. It is a client of the same file protocol the harness already uses, and never writes `state.json` or session logs. It scans the working directory for agent directories, so run it from wherever those live or set `MPH_PORCH_ROOT`. It binds `127.0.0.1` and has no authentication — do not put it on a network. See [`docs/design/porch.md`](docs/design/porch.md).

## Project layout

```
src/
├── index.js               CLI entry, `init` scaffolding
├── init.js                agent-directory generator
├── runner.js              main loop, failover, tool loop
├── config.js              loading, defaults, validation
├── metaprompts.js         numbered loading, front-matter parsing
├── system-prompt.js       system-prompt composition
├── context.js             quasi-rolling window
├── continuity.js          startup replay
├── snapshot.js            shutdown snapshot, wake-time size guard
├── nap.js                 agent-chosen context release
├── operations.js          cycle operation types
├── modifiers.js           tag-triggered prompt transforms
├── message-safety.js      outbound empty-content normalization
├── direct-inbox.js        file-based message delivery
├── presence.js            shared liveness lamps
├── remember.js            recollection synthesis
├── thinkingtypes.js       named ephemeral-thinking modes
├── reasoning-journal.js   out-of-context reasoning persistence
├── glm-toolcall.js        GLM native tool-call sanitation
├── archive.js             metaprompt/prompt pair archive
├── session-log.js         transcript jsonl
├── state.js               checkpointing
├── tokens.js              token estimation
├── hot-reload.js          filesystem watcher
├── dotenv.js              minimal .env loading
├── preflight.js           legacy session-log repair (not on the run path)
├── tui.js                 terminal output
├── providers/             dispatch, openai-compat, mistral, caching,
│                          deepseek-compat, fetch-retry
└── tools/                 registry and individual tools
web/                       browser conductor (porch)
scripts/                   heartbeat scheduler, launchd wrapper
examples/                  annotated config and a metaprompt set
docs/                      guides and design notes
test/                      21 files, node:test
```

## Known limitations

Things that are true, that you would otherwise find out the hard way.

- **Roster failover does not cover conversation turns.** A provider failure during `--visit`, or while answering a message at a pause, surfaces the error and leaves the unanswered turn in context. It does not advance the roster and does not count toward the circuit breaker. Only the cycle path is covered.
- **A provider that returns HTTP 200 with empty content is counted as a successful cycle.** The empty text is replaced with a marker so the transcript stays valid, but the breaker never trips and failover is never considered. Some providers do this when a model's output arrives entirely in a reasoning channel. If an agent's transcript fills with `[assistant returned no text]`, that is the shape.
- **The scheduler's already-running guard depends on `ps`/`pgrep`.** On a minimal container image without them, the guard cannot see running processes and will start a beat over one already in flight.
- **Token estimation is `chars/4`.** Eviction is driven by that estimate, so a workload far from the average — dense code, non-Latin scripts — will evict at the wrong point.

## Documentation

- [`docs/writing-metaprompts.md`](docs/writing-metaprompts.md) — how to write the files that decide what your agent is asked. Read this first.
- [`docs/agent-manual.md`](docs/agent-manual.md) — a manual addressed *to the agent*, meant to be copied into its `SystemPrompt/` directory and adapted.
- [`docs/operating.md`](docs/operating.md) — day-to-day operation, written *to the agent* rather than to you. Worth reading anyway; it is the clearest description of what the machinery feels like from the inside.
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — failure modes and recovery.
- [`docs/design/context-management.md`](docs/design/context-management.md) — why the context machinery is shaped this way.
- [`docs/design/porch.md`](docs/design/porch.md) — the browser conductor.

## Testing

```bash
npm test
```

304 tests across 22 files on `node:test`, with no external test dependencies. CI runs them on Linux and macOS against Node 22 and 24 on every push, and separately scaffolds an agent directory and loads its config — a broken front door should not be trust-based. They run serially (`--test-concurrency=1`) because several suites exercise filesystem state.

A regression suite is kept for each production failure this harness has actually hit, and each is named for the mechanism rather than the date: `test/wake-guard.test.js` (context wedged by an unevictable oversized message), `test/scheduler-guard.test.js` (a scheduler's already-running guard false-matching an unrelated process, silently stopping agents from waking for days), `test/message-safety.test.js` (empty-content provider rejections), `test/silent-failure-guards.test.js` (an empty tool allowlist granting every tool; a zero-cycle run exiting 0; deterministic config errors retried as if transient). If you hit a new one, that is the pattern to follow.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

MIT. See [`LICENSE`](LICENSE).
