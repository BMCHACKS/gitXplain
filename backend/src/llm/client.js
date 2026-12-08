import { RepositoryError } from "../git/errors.js";

const DEFAULT_TIMEOUT_MS = 30_000;

function parseApiKeys(overrides = {}) {
  if (Array.isArray(overrides.apiKeys)) {
    return [...new Set(overrides.apiKeys.map((k) => String(k || "").trim()).filter(Boolean))];
  }
  if (typeof overrides.apiKey === "string") {
    return [...new Set(overrides.apiKey.split(",").map((k) => k.trim()).filter(Boolean))];
  }

  const keys = [];
  const addFromValue = (value) => {
    if (typeof value !== "string") return;
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (trimmed) keys.push(trimmed);
    }
  };

  addFromValue(process.env.LLM_API_KEY);
  addFromValue(process.env.LLM_API_KEYS);

  const numbered = Object.keys(process.env)
    .map((name) => {
      const match = name.match(/^LLM_API_KEY_(\d+)$/);
      return match ? { index: Number(match[1]), name } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);

  for (const entry of numbered) {
    addFromValue(process.env[entry.name]);
  }

  return [...new Set(keys)];
}

export function getLlmConfig(overrides = {}) {
  const baseUrl = (overrides.baseUrl ?? process.env.LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const apiKeys = parseApiKeys(overrides);
  const model = (overrides.model ?? process.env.LLM_MODEL ?? "").trim();
  return {
    baseUrl,
    apiKey: apiKeys[0] || "",
    apiKeys,
    model,
    configured: Boolean(baseUrl && apiKeys.length > 0 && model),
  };
}

export function isLlmConfigured(overrides = {}) {
  return getLlmConfig(overrides).configured;
}

async function requestCompletion({ baseUrl, apiKey, model, messages, temperature, maxTokens, timeoutMs, fetchImpl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new RepositoryError("LLM_TIMEOUT", "The AI provider timed out. Please try again.", 504);
    }
    throw new RepositoryError("LLM_UNREACHABLE", "Could not reach the AI provider. Check your connection and try again.", 502);
  } finally {
    clearTimeout(timer);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new RepositoryError("LLM_INVALID_RESPONSE", "The AI provider returned an unreadable response.", 502);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new RepositoryError("LLM_AUTH_ERROR", "AI provider authentication failed. Check LLM_API_KEY.", 502);
    }
    if (response.status === 429) {
      throw new RepositoryError("LLM_RATE_LIMITED", "AI provider rate limit reached. Please wait a moment and try again.", 429);
    }
    throw new RepositoryError("LLM_UPSTREAM_ERROR", "The AI provider could not complete the request.", 502);
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new RepositoryError("LLM_INVALID_RESPONSE", "The AI provider returned an empty response.", 502);
  }

  return {
    content: content.trim(),
    model: payload.model || model,
    usage: payload.usage || null,
  };
}

/**
 * Calls an OpenAI-compatible chat completions endpoint (e.g. Groq).
 * Accepts an optional `model` override to support future model routing,
 * and falls back across configured API keys on rate-limit or auth errors.
 */
export async function callLlm({
  messages,
  model,
  temperature = 0.2,
  maxTokens = 1400,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  config: configOverrides,
}) {
  const config = getLlmConfig({ ...configOverrides, ...(model ? { model } : {}) });
  if (!config.configured) {
    throw new RepositoryError(
      "LLM_NOT_CONFIGURED",
      "AI chat is not configured. Set LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL in .env.",
      503,
    );
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new RepositoryError("INVALID_CHAT_REQUEST", "Chat messages cannot be empty.", 400);
  }

  let lastError;
  for (const apiKey of config.apiKeys) {
    try {
      return await requestCompletion({
        baseUrl: config.baseUrl,
        apiKey,
        model: config.model,
        messages,
        temperature,
        maxTokens,
        timeoutMs,
        fetchImpl,
      });
    } catch (error) {
      lastError = error;
      const shouldFallback = error instanceof RepositoryError
        && (error.code === "LLM_RATE_LIMITED" || error.code === "LLM_AUTH_ERROR");
      if (!shouldFallback) throw error;
    }
  }

  throw lastError;
}
