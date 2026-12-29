import { timingSafeEqual } from "node:crypto";

export const TELEGRAM_WEBHOOK_PATH = "/telegram/webhook";

export type TelegramWebhookConfig = {
  url: string;
  secret: string;
};

export class InvalidTelegramWebhookUpdateError extends Error {
  constructor() {
    super("Telegram webhook update is malformed.");
  }
}

export function getTelegramWebhookConfig(
  env: NodeJS.ProcessEnv = process.env,
): TelegramWebhookConfig | null {
  const rawUrl = env["TELEGRAM_WEBHOOK_URL"]?.trim();
  const secret = env["TELEGRAM_WEBHOOK_SECRET"]?.trim();
  if (!rawUrl) {
    if (secret) {
      throw new Error("TELEGRAM_WEBHOOK_SECRET requires TELEGRAM_WEBHOOK_URL.");
    }
    return null;
  }
  if (!secret || secret.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(secret)) {
    throw new Error(
      "TELEGRAM_WEBHOOK_SECRET must be 1-256 letters, numbers, underscores, or hyphens.",
    );
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("TELEGRAM_WEBHOOK_URL must be a valid HTTPS URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== TELEGRAM_WEBHOOK_PATH
  ) {
    throw new Error(
      `TELEGRAM_WEBHOOK_URL must be an HTTPS URL ending in ${TELEGRAM_WEBHOOK_PATH}.`,
    );
  }
  return { url: url.toString(), secret };
}

export function isTelegramWebhookAuthorized(
  suppliedSecret: string | undefined,
  expectedSecret: string,
): boolean {
  if (!suppliedSecret || suppliedSecret.length > 256) return false;
  const supplied = Buffer.from(suppliedSecret);
  const expected = Buffer.from(expectedSecret);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}
