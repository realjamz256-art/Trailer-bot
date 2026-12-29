import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { handleTelegramWebhookUpdate } from "./lib/telegram-video-bot";
import {
  getTelegramWebhookConfig,
  InvalidTelegramWebhookUpdateError,
  isTelegramWebhookAuthorized,
  TELEGRAM_WEBHOOK_PATH,
} from "./lib/telegram-webhook";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.post(TELEGRAM_WEBHOOK_PATH, async (req, res) => {
  let config;
  try {
    config = getTelegramWebhookConfig();
  } catch (error) {
    logger.error(
      { code: error instanceof Error ? error.name : "unknown_error" },
      "Telegram webhook configuration is invalid",
    );
    res.sendStatus(503);
    return;
  }
  if (!config) {
    res.sendStatus(404);
    return;
  }
  if (
    !isTelegramWebhookAuthorized(
      req.get("x-telegram-bot-api-secret-token"),
      config.secret,
    )
  ) {
    res.sendStatus(401);
    return;
  }

  try {
    await handleTelegramWebhookUpdate(req.body);
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof InvalidTelegramWebhookUpdateError) {
      res.sendStatus(400);
      return;
    }
    logger.warn(
      { code: error instanceof Error ? error.name : "unknown_error" },
      "Could not process Telegram webhook update",
    );
    res.sendStatus(500);
  }
});

app.use("/api", router);

export default app;
