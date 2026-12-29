import assert from "node:assert/strict";
import test from "node:test";
import {
  getTelegramWebhookConfig,
  isTelegramWebhookAuthorized,
} from "./telegram-webhook.ts";

test("requires a secret and exact HTTPS webhook endpoint", () => {
  assert.equal(getTelegramWebhookConfig({}), null);
  assert.throws(
    () =>
      getTelegramWebhookConfig({
        TELEGRAM_WEBHOOK_URL: "https://bot.example/telegram/webhook",
      }),
    /TELEGRAM_WEBHOOK_SECRET/u,
  );
  assert.deepEqual(
    getTelegramWebhookConfig({
      TELEGRAM_WEBHOOK_URL: "https://bot.example/telegram/webhook",
      TELEGRAM_WEBHOOK_SECRET: "a_secure-secret",
    }),
    {
      url: "https://bot.example/telegram/webhook",
      secret: "a_secure-secret",
    },
  );
  for (const url of [
    "http://bot.example/telegram/webhook",
    "https://bot.example/other",
    "https://user:pass@bot.example/telegram/webhook",
  ]) {
    assert.throws(
      () =>
        getTelegramWebhookConfig({
          TELEGRAM_WEBHOOK_URL: url,
          TELEGRAM_WEBHOOK_SECRET: "secret",
        }),
      /TELEGRAM_WEBHOOK_URL/u,
    );
  }
});

test("compares webhook secrets without accepting missing or mismatched values", () => {
  assert.equal(isTelegramWebhookAuthorized("correct", "correct"), true);
  assert.equal(isTelegramWebhookAuthorized("incorrect", "correct"), false);
  assert.equal(isTelegramWebhookAuthorized(undefined, "correct"), false);
});
