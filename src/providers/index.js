/**
 * Provider registry.
 *
 * Dispatches by provider name. All providers expose a single call() function
 * with the same signature.
 */

import * as openaiCompat from "./openai-compat.js";
import * as mistral from "./mistral.js";
import { sanitizeOutboundMessages } from "../message-safety.js";

/**
 * Default provider definitions. Override or extend any of these — and add
 * your own — via `providers` in the agent's config.json.
 *
 * Every entry here speaks the OpenAI chat-completions shape, which is what
 * makes one adapter enough for all of them. Base URLs were verified against
 * the live endpoints; if one starts returning 404 rather than 401, the
 * provider moved it and this table is stale.
 *
 * `optionalKey: true` means the endpoint does not authenticate — a local
 * server on your own machine. Everything else needs its env var set.
 */
export const DEFAULT_PROVIDERS = {
  openai: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    adapter: "openai-compat",
  },
  openrouter: {
    // One key, most models — including Anthropic, Google, and Meta models
    // that have no OpenAI-compatible endpoint of their own. Model ids are
    // namespaced: "anthropic/claude-opus-4.8", "google/gemini-3-pro".
    // The best starting point if you don't already have a provider.
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    adapter: "openai-compat",
  },
  "ollama-local": {
    // A local Ollama install. No API key, no bill, no network — the cheapest
    // way to watch the harness actually run before you spend anything.
    // `ollama serve` then `ollama pull llama3.2`, and set modelId to the tag
    // you pulled. Small local models will not use tools well; that is a
    // property of the model, not of the harness.
    baseUrl: "http://localhost:11434/v1",
    apiKeyEnv: null,
    optionalKey: true,
    adapter: "openai-compat",
  },
  ollama: {
    // Ollama Cloud. The native API is /api/chat, but ollama.com also exposes
    // an OpenAI-compatible shim at /v1/chat/completions that returns the
    // standard {choices:[{message}]} shape (plus a `reasoning` field, which
    // normalizeResponse already extracts) and accepts tools + reasoning_effort.
    // So no bespoke adapter is needed. Model ids look like "gpt-oss:120b".
    baseUrl: "https://ollama.com/v1",
    apiKeyEnv: "OLLAMA_API_KEY",
    adapter: "openai-compat",
  },
  deepseek: {
    // Returns reasoning in a `reasoning_content` field rather than in the
    // message body; see ./deepseek-compat.js, which the openai-compat
    // adapter already routes through.
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    adapter: "openai-compat",
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    adapter: "openai-compat",
  },
  together: {
    baseUrl: "https://api.together.xyz/v1",
    apiKeyEnv: "TOGETHER_API_KEY",
    adapter: "openai-compat",
  },
  mistral: {
    // Not quite OpenAI-shaped — it rejects some fields the others ignore,
    // so it gets its own adapter.
    baseUrl: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    adapter: "mistral",
  },
  zenmux: {
    baseUrl: "https://zenmux.ai/api/v1",
    apiKeyEnv: "ZENMUX_API_KEY",
    adapter: "openai-compat",
  },
  custom: {
    // Anything else that speaks OpenAI chat-completions: a self-hosted
    // vLLM or LM Studio server, a gateway, a provider not listed above.
    // Supply baseUrl and apiKeyEnv (or apiKey) in config.providers.custom.
    baseUrl: null,
    apiKeyEnv: null,
    adapter: "openai-compat",
  },
};

const ADAPTERS = {
  "openai-compat": openaiCompat,
  mistral,
};

/**
 * Resolve provider config: defaults merged with per-agent overrides.
 */
export function resolveProvider(name, configProviders = {}) {
  const override = configProviders[name];
  const builtin = DEFAULT_PROVIDERS[name];
  // Spreading undefined yields {}, so a plain truthiness check here can
  // never fire — an unknown name has to be detected before the merge, or
  // a typo'd provider reports a missing baseUrl the operator never had to
  // configure and sends them looking in the wrong place.
  if (!builtin && !override) {
    throw new Error(
      `Unknown provider: ${name}. Built in: ${Object.keys(DEFAULT_PROVIDERS).join(", ")}. ` +
        `Anything else needs a "providers.${name}" block in config.json.`,
    );
  }
  const merged = { ...builtin, ...(override || {}) };
  if (!merged.baseUrl) {
    throw new Error(
      `Provider ${name} requires a baseUrl — set "providers.${name}.baseUrl" in config.json.`,
    );
  }

  // Resolve API key from env var or direct value.
  let apiKey;
  if (merged.apiKey) {
    apiKey = merged.apiKey;
  } else if (merged.apiKeyEnv && process.env[merged.apiKeyEnv]) {
    apiKey = process.env[merged.apiKeyEnv];
  } else if (merged.optionalKey) {
    // A local server that ignores the Authorization header. Send a
    // placeholder rather than omitting the header, because some local
    // servers parse it before deciding they don't care.
    apiKey = "local";
  } else if (merged.apiKeyEnv) {
    throw new Error(
      `Provider ${name}: env var ${merged.apiKeyEnv} is not set. ` +
        `Export it, or put it in a .env file next to your agent directory.`
    );
  } else {
    throw new Error(
      `Provider ${name}: no apiKey or apiKeyEnv configured. ` +
        `Add one under "providers" in config.json.`
    );
  }

  return {
    name,
    baseUrl: merged.baseUrl,
    apiKey,
    adapter: merged.adapter || "openai-compat",
  };
}

/**
 * Call a provider with given args.
 *
 * @param {object} opts
 * @param {Array}  opts.messages
 * @param {Array}  [opts.tools]
 * @param {object} opts.modelConfig
 * @param {object} [opts.configProviders]
 * @param {object} [opts.retryConfig]       - { retries, baseMs } forwarded to fetchWithRetry
 */
export async function callProvider({ messages, tools, modelConfig, configProviders, retryConfig }) {
  const providerConfig = resolveProvider(modelConfig.provider, configProviders);
  // Thread retry config into providerConfig so adapters can pass it to fetchWithRetry.
  if (retryConfig) providerConfig.retryConfig = retryConfig;
  const adapter = ADAPTERS[providerConfig.adapter];
  if (!adapter) throw new Error(`Unknown adapter: ${providerConfig.adapter}`);
  return adapter.call({
    messages: sanitizeOutboundMessages(messages),
    tools,
    modelConfig,
    providerConfig,
  });
}
