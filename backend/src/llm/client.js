import { RepositoryError } from "../git/errors.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export function getLlmConfig(overrides = {}) {
  const baseUrl = (overrides.baseUrl ?? process.env.LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const apiKey = (overrides.apiKey ?? process.env.LLM_API_KEY ?? "").trim();
  const model = (overrides.model ?? process.env.LLM_MODEL ?? "").trim();
  return {
    baseUrl,
    apiKey,
    model,
    configured: Boolean(baseUrl && apiKey && model),
  };
}

export function isLlmConfigured(overrides = {}) {
  return getLlmConfig(overrides).configured;
}

/**
 * Calls an OpenAI-compatible chat completions endpoint (e.g. Groq).
 * Accepts an optional `model` override to support future model routing.
 */
export async function callLlm({
  messages,
  model,
  temperature = 0.2,
  maxTokens = 1024,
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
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
    model: payload.model || config.model,
    usage: payload.usage || null,
  };
}
