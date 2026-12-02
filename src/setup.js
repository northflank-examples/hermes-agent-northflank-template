"use strict";

// Maps /setup fields onto `hermes config set` (UPPER_SNAKE keys go to .env,
// dotted keys to config.yaml). Provider ids and env vars match Hermes's
// provider registry; anything else is configured in the dashboard.
const PROVIDERS = [
  { id: "openrouter", label: "OpenRouter", env: "OPENROUTER_API_KEY", model: "anthropic/claude-sonnet-4.5", modelOptional: true },
  { id: "anthropic", label: "Anthropic", env: "ANTHROPIC_API_KEY", model: "claude-sonnet-4-5" },
  { id: "openai-api", label: "OpenAI", env: "OPENAI_API_KEY", model: "gpt-5" },
  { id: "gemini", label: "Google AI Studio (Gemini)", env: "GEMINI_API_KEY", model: "gemini-2.5-pro" },
  { id: "deepseek", label: "DeepSeek", env: "DEEPSEEK_API_KEY", model: "deepseek-chat" },
  { id: "xai", label: "xAI (Grok)", env: "XAI_API_KEY", model: "grok-4" },
  { id: "zai", label: "Z.AI / GLM", env: "GLM_API_KEY", model: "glm-4.6" },
  { id: "kimi-coding", label: "Kimi / Moonshot", env: "KIMI_API_KEY", model: "kimi-k2" },
  { id: "nvidia", label: "NVIDIA NIM", env: "NVIDIA_API_KEY", model: "" },
  { id: "ai-gateway", label: "Vercel AI Gateway", env: "AI_GATEWAY_API_KEY", model: "" },
];

// Blank means "keep the current value".
const CHANNEL_FIELDS = [
  { field: "telegramBotToken", env: "TELEGRAM_BOT_TOKEN", secret: true },
  { field: "telegramAllowedUsers", env: "TELEGRAM_ALLOWED_USERS" },
  { field: "discordBotToken", env: "DISCORD_BOT_TOKEN", secret: true },
  { field: "discordAllowedUsers", env: "DISCORD_ALLOWED_USERS" },
  { field: "slackBotToken", env: "SLACK_BOT_TOKEN", secret: true },
  { field: "slackAppToken", env: "SLACK_APP_TOKEN", secret: true },
  { field: "slackAllowedUsers", env: "SLACK_ALLOWED_USERS" },
];

const MAX_LEN = 4096;

class SetupError extends Error {}

function clean(value, name) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new SetupError(`${name} must be a string`);
  const v = value.trim();
  if (v.length > MAX_LEN) throw new SetupError(`${name} is too long`);
  if (/[\r\n\u0000]/.test(v)) throw new SetupError(`${name} must be a single line`);
  return v;
}

// Returns the config-set commands to run, secrets to redact, and a non-secret summary.
function planSetup(body) {
  if (!body || typeof body !== "object") throw new SetupError("invalid request body");

  const providerId = clean(body.provider, "provider");
  const apiKey = clean(body.apiKey, "API key");
  const model = clean(body.model, "model");

  const commands = [];
  const secrets = [];
  const summary = { provider: null, model: null, channels: [] };

  if (providerId) {
    const provider = PROVIDERS.find((p) => p.id === providerId);
    if (!provider) throw new SetupError(`unknown provider: ${providerId}`);
    if (!model && !provider.modelOptional) throw new SetupError(`a model is required for ${provider.label}`);
    if (apiKey) {
      commands.push([provider.env, apiKey]);
      secrets.push(apiKey);
    }
    // Hermes clears a stale model.base_url when model.provider changes.
    commands.push(["model.provider", provider.id]);
    if (model) commands.push(["model.default", model]);
    summary.provider = provider.id;
    summary.model = model || null;
  } else if (apiKey || model) {
    throw new SetupError("choose a provider for this API key / model");
  }

  for (const { field, env, secret } of CHANNEL_FIELDS) {
    const v = clean(body[field], field);
    if (!v) continue;
    commands.push([env, v]);
    if (!secret) continue;
    secrets.push(v);
    const channel = env.split("_")[0].toLowerCase();
    if (!summary.channels.includes(channel)) summary.channels.push(channel);
  }

  return { commands, secrets, summary };
}

function redact(text, secrets) {
  let out = String(text || "");
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("********");
  }
  return out;
}

module.exports = { PROVIDERS, CHANNEL_FIELDS, SetupError, planSetup, redact };
