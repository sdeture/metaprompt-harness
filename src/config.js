/**
 * Configuration loading + validation + defaults.
 */

import { readFile } from "fs/promises";
import { resolve, dirname, isAbsolute, join } from "path";
import { homedir } from "os";

/**
 * Load a config file from disk and resolve relative paths against the config's directory.
 *
 * @param {string} configPath - path to agent's config.json
 * @returns {Promise<object>}
 */
export async function loadConfig(configPath) {
  const absPath = resolve(configPath);
  const baseDir = dirname(absPath);
  const raw = await readFile(absPath, "utf-8");
  const parsed = JSON.parse(raw);

  // Resolve directory paths relative to the config file
  const resolveDir = (p, fallback) => {
    if (!p) return fallback ? resolve(baseDir, fallback) : null;
    return isAbsolute(p) ? p : resolve(baseDir, p);
  };

  const config = {
    agentName: parsed.agentName || "agent",
    // Who the person on the other side is. Drives the `[From <name>]` prefix
    // on operator-authored turns, authorship in the session log, and the
    // descriptions of the tools the agent uses to reach you. Cosmetic to the
    // harness; it exists so the agent addresses a person, not a role.
    operatorName: parsed.operatorName || "operator",
    baseDir,
    // MPH_METAPROMPTS_DIR lets the scheduler override the metaprompts
    // directory for a single spawn — e.g. a shorter wheel for a short beat.
    // Set only by scripts/heartbeat-scheduler.js on a --rounds child.
    metapromptsDir: process.env.MPH_METAPROMPTS_DIR
      ? resolve(process.env.MPH_METAPROMPTS_DIR)
      : resolveDir(parsed.metapromptsDir, "metaprompts"),
    systemPromptDir: resolveDir(parsed.systemPromptDir, "SystemPrompt"),
    archiveDir: resolveDir(parsed.archiveDir, "archive"),
    sessionLogDir: resolveDir(parsed.sessionLogDir, "session_logs"),
    // Ephemeral thinking: read-only type definitions in, produced thinking out.
    thinkingTypesDir: resolveDir(parsed.thinkingTypesDir, "thinkingtypes"),
    thinkingJournalDir: resolveDir(parsed.thinkingJournalDir, "thinking_journal"),
    // Native CoT persistence: provider reasoning is journaled here (per-day
    // markdown, agent-readable, never replayed) and printed live in the TUI.
    // See src/reasoning-journal.js for the design rationale.
    reasoningJournalDir: resolveDir(parsed.reasoningJournalDir, "reasoning_journal"),
    statePath: resolveDir(parsed.statePath, "state.json"),
    context: {
      unit: parsed.context?.unit || "tokens",
      ceiling: parsed.context?.ceiling ?? 50000,
      floor: parsed.context?.floor ?? 30000,
    },
    continuity: {
      enabled: parsed.continuity?.enabled ?? true,
      source: parsed.continuity?.source || "session_logs",
      filePath: resolveDir(parsed.continuity?.filePath, null),
      // Default: half the ceiling, so a replay leaves room for new turns
      // before the rolling window starts evicting.
      maxTokens:
        parsed.continuity?.maxTokens ??
        Math.floor((parsed.context?.ceiling ?? 50000) / 2),
      // Exact context snapshot on clean shutdown, restored verbatim at the
      // next wake (session-log replay stays the fallback). Default on.
      snapshot: parsed.continuity?.snapshot ?? true,
      // One orienting line prepended to the first prompt after a snapshot
      // restore — "seamless but acknowledged" (agents consistently asked
      // for the gap to be named, independently). Default on.
      wakeMarker: parsed.continuity?.wakeMarker ?? true,
    },
    // Context nap: when the live context nears its ceiling, the agent
    // chooses which exchanges to release instead of the harness silently
    // evicting the oldest.
    // promptFile is per-agent voice (resolved against baseDir at use);
    // the built-in default text is the fallback.
    nap: {
      enabled: parsed.nap?.enabled ?? true,
      thresholdRatio: parsed.nap?.thresholdRatio ?? 0.85,
      sampleSize: parsed.nap?.sampleSize ?? 7,
      minDrop: parsed.nap?.minDrop ?? 4,
      promptFile: parsed.nap?.promptFile ?? "nap_prompt.md",
    },
    defaultModel: {
      provider: parsed.defaultModel?.provider || "openrouter",
      modelId: parsed.defaultModel?.modelId || "anthropic/claude-opus-4.8",
      temperature: parsed.defaultModel?.temperature ?? 1.0,
      maxTokens: parsed.defaultModel?.maxTokens ?? null,
      reasoning: parsed.defaultModel?.reasoning ?? "high",
      caching: parsed.defaultModel?.caching || "auto",
    },
    providers: parsed.providers || {},
    promptsBeforePause: parsed.promptsBeforePause ?? 10,
    tools: {
      // `??`, not `||`: an explicit [] means "this agent gets no tools",
      // and must not fall through to the default. Getting this wrong is
      // how a config that reads as locked-down hands over a shell.
      allowlist:
        parsed.tools?.allowlist ?? ["read", "write", "edit", "bash", "glob", "grep"],
      // Per-result size cap (chars) applied in tools/execute(); <= 0 disables.
      // Guards against one uncapped result outgrowing the whole context
      // window — see the note in src/tools/index.js for why this exists.
      maxResultChars: parsed.tools?.maxResultChars ?? 30000,
    },
    maxToolIterations: parsed.maxToolIterations ?? 20,
    // Fetch retry: how many extra attempts after the first failure (0 = no retry).
    // Applies to all provider HTTP calls. 4xx other than 429 are never retried.
    fetchRetries: parsed.fetchRetries ?? 3,
    // Cycle pacing: milliseconds to wait after each cycle/lap completes.
    // Default 0 = no delay (identical to previous behavior).
    cycleDelayMs: parsed.cycleDelayMs ?? 0,
    // Presence — "lights in the windows". A per-agent lamp file in a shared
    // awake/ dir: written when the agent wakes, removed at clean sleep. One
    // file per agent means no merge races when several run at once.
    // presenceDir is overridable; the default is a dot-dir under $HOME so a
    // fresh install writes somewhere predictable and out of the way.
    presence: parsed.presence ?? true,
    presenceDir: parsed.presenceDir
      ? resolveDir(parsed.presenceDir, null)
      : join(homedir(), ".metaprompt-harness", "awake"),
    // Circuit breaker: consecutive _oneCycle failures before the runner stops
    // cycling and opens the conversation state (chat pause) instead of
    // looping. Bounds the failure mode where a persistent provider error
    // re-authors the same prompt indefinitely, filling the session log with
    // identical user turns. 0 disables (retry forever with a 1s cooldown).
    // The pause is cheap and recoverable: inbox sentinels (:resume / :quit)
    // work even with no TTY attached.
    maxCycleFailures: parsed.maxCycleFailures ?? 3,
  };

  // Model roster + activeModel: automatic failover across providers. Keep a
  // roster to same-or-similar models, so an automatic slide never lands the
  // agent somewhere you would not have chosen. When `models` is present,
  // defaultModel is DERIVED from the active entry — the roster becomes the
  // single source of truth and the operator's toggle is one field
  // (activeModel), hot-reloadable. When absent, nothing changes.
  // Each entry fills unset fields from the defaultModel block above, so a
  // roster line can be as short as { label, provider, modelId }.
  if (parsed.models !== undefined) {
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) {
      throw new Error("config: models must be a non-empty array when present");
    }
    config.models = parsed.models.map((m) => ({
      label: m.label,
      provider: m.provider ?? config.defaultModel.provider,
      modelId: m.modelId ?? config.defaultModel.modelId,
      temperature: m.temperature ?? config.defaultModel.temperature,
      maxTokens: m.maxTokens ?? config.defaultModel.maxTokens,
      reasoning: m.reasoning ?? config.defaultModel.reasoning,
      caching: m.caching ?? config.defaultModel.caching,
    }));
    config.activeModel = parsed.activeModel;
    validateRoster(config);
    // Derive the working model from the active roster entry. The label
    // rides along so vitals/TUI can name the substrate the agent is on.
    const active = config.models.find((m) => m.label === config.activeModel);
    config.defaultModel = { ...active };
  }

  validateConfig(config);
  return config;
}

function validateRoster(c) {
  const labels = new Set();
  for (const m of c.models) {
    if (typeof m.label !== "string" || !m.label.trim()) {
      throw new Error("config: every models[] entry needs a non-empty label");
    }
    if (labels.has(m.label)) {
      throw new Error(`config: models[] labels must be unique (duplicate '${m.label}')`);
    }
    labels.add(m.label);
  }
  if (
    typeof c.activeModel !== "string" ||
    !c.models.some((m) => m.label === c.activeModel)
  ) {
    throw new Error(
      `config: activeModel must name a models[] label (got '${c.activeModel}')`,
    );
  }
}

function validateConfig(c) {
  if (c.context.floor >= c.context.ceiling) {
    throw new Error("config.context.floor must be < context.ceiling");
  }
  if (!c.metapromptsDir) throw new Error("config: metapromptsDir is required");
  if (!c.defaultModel.provider) throw new Error("config: defaultModel.provider is required");
  if (!c.defaultModel.modelId) throw new Error("config: defaultModel.modelId is required");
  if (c.continuity.enabled) {
    const allowed = new Set(["session_logs", "file"]);
    // If filePath is set we route through the file branch regardless of
    // `source`; otherwise `source` must be a recognized value.
    if (!c.continuity.filePath && !allowed.has(c.continuity.source)) {
      throw new Error(
        `config: continuity.source must be one of ${[...allowed].join("|")} (got '${c.continuity.source}')`,
      );
    }
    if (typeof c.continuity.maxTokens !== "number" || c.continuity.maxTokens < 0) {
      throw new Error("config: continuity.maxTokens must be a non-negative number");
    }
    if (c.continuity.maxTokens > c.context.ceiling) {
      throw new Error(
        `config: continuity.maxTokens (${c.continuity.maxTokens}) must be <= context.ceiling (${c.context.ceiling})`,
      );
    }
  }
  if (c.nap.enabled) {
    if (
      typeof c.nap.thresholdRatio !== "number" ||
      c.nap.thresholdRatio <= 0 ||
      c.nap.thresholdRatio > 1
    ) {
      throw new Error("config: nap.thresholdRatio must be a number in (0, 1]");
    }
    if (!Number.isInteger(c.nap.sampleSize) || c.nap.sampleSize < 2) {
      throw new Error("config: nap.sampleSize must be an integer >= 2");
    }
    if (!Number.isInteger(c.nap.minDrop) || c.nap.minDrop < 1) {
      throw new Error("config: nap.minDrop must be an integer >= 1");
    }
  }
}

/**
 * Merge a per-metaprompt model override into the default.
 * Returns a fresh modelConfig object.
 */
export function mergeModelConfig(defaults, override) {
  if (!override) return { ...defaults };
  return { ...defaults, ...override };
}
