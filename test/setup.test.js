"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { planSetup, redact, SetupError, PROVIDERS } = require("../src/setup");

test("provider + key + model become config set commands in order", () => {
  const plan = planSetup({ provider: "anthropic", apiKey: " sk-ant-123 ", model: "claude-sonnet-4-5" });
  assert.deepEqual(plan.commands, [
    ["ANTHROPIC_API_KEY", "sk-ant-123"],
    ["model.provider", "anthropic"],
    ["model.default", "claude-sonnet-4-5"],
  ]);
  assert.deepEqual(plan.secrets, ["sk-ant-123"]);
  assert.deepEqual(plan.summary, { provider: "anthropic", model: "claude-sonnet-4-5", channels: [] });
});

test("blank API key keeps the existing one; OpenRouter model is optional", () => {
  const plan = planSetup({ provider: "openrouter", apiKey: "", model: "" });
  assert.deepEqual(plan.commands, [["model.provider", "openrouter"]]);
});

test("direct providers require a model", () => {
  assert.throws(() => planSetup({ provider: "openai-api", apiKey: "sk" }), SetupError);
});

test("unknown providers and key-without-provider are rejected", () => {
  assert.throws(() => planSetup({ provider: "evil" }), SetupError);
  assert.throws(() => planSetup({ provider: "", apiKey: "sk-123" }), SetupError);
});

test("multi-line or non-string values are rejected (no .env injection)", () => {
  assert.throws(() => planSetup({ provider: "openrouter", apiKey: "a\nGATEWAY_ALLOW_ALL_USERS=true" }), SetupError);
  assert.throws(() => planSetup({ telegramBotToken: ["x"] }), SetupError);
});

test("channels: only non-blank fields are written; tokens are secrets", () => {
  const plan = planSetup({ telegramBotToken: "123:AA", telegramAllowedUsers: "42", discordBotToken: "" });
  assert.deepEqual(plan.commands, [
    ["TELEGRAM_BOT_TOKEN", "123:AA"],
    ["TELEGRAM_ALLOWED_USERS", "42"],
  ]);
  assert.deepEqual(plan.secrets, ["123:AA"]);
  assert.deepEqual(plan.summary.channels, ["telegram"]);
});

test("redact hides every secret occurrence", () => {
  assert.equal(redact("key sk-abcdef saved; sk-abcdef again", ["sk-abcdef"]), "key ******** saved; ******** again");
});

test("every provider has an env var name", () => {
  for (const p of PROVIDERS) assert.match(p.env, /^[A-Z][A-Z0-9_]+$/);
});
