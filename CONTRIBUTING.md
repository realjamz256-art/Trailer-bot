# Contributing

## Requirements

- Node.js 24
- pnpm 10.26.1
- A persistent `BOT_DATA_DIR` volume is required for saved bot state and to resume video jobs after restarts

Unit tests and typechecking do not need Telegram credentials, Docker, FFmpeg,
yt-dlp, or the Telegram Bot API binary. Those system tools are required only
when running the bot end to end.

## Checks

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm --filter @workspace/api-server run test
```

GitHub Actions runs the same checks and builds the production Docker image on
pushes to `main` and pull requests targeting `main`.

## Architecture

- `artifacts/api-server/src/lib/telegram-video-bot.ts` polls Telegram or accepts
  authenticated webhooks, accepts uploads and links, and reconstructs the
  single-worker FIFO queue from durable file-backed job metadata.
- `artifacts/api-server/src/lib/file-bot-service.ts` stores completed-result
  references, duplicate-detection state, rolling rate limits, durable job
  metadata, the worker lease, and health/monitoring metrics in `BOT_DATA_DIR`.
- `artifacts/api-server/src/lib/remote-video-download.ts` validates public
  HTTP(S) targets, pins DNS results, revalidates redirects, and bounds direct
  downloads by size.
- `artifacts/api-server/src/lib/tiktok-link-handler.ts` runs yt-dlp through the
  local public-egress proxy for supported site pages.
- `artifacts/api-server/src/lib/video-processing.ts` probes and compresses
  videos with ffprobe and FFmpeg, persisting completed 60-second segments so a
  restarted job can resume at the next segment.
- `artifacts/api-server/src/lib/telegram-webhook.ts` validates webhook
  configuration and secret headers; long polling remains the default.
- `artifacts/api-server/src/lib/video-quality-config.ts` validates
  environment-configured CRF ladders.
- `lib/api-zod` contains the generated health-response schema used by the API
  server. `lib/api-spec` is its OpenAPI source and Zod code generator.

The deployment is designed for one worker replica. A volume-backed lease
prevents another instance from starting. The state file persists rate-limit
windows and ready/queued/active job metadata, while the FIFO queue is rebuilt
from that metadata after restart. Source files and segment checkpoints are
stored under `BOT_DATA_DIR`, so that directory must be on persistent storage
for restart recovery. A restart retries only the segment that was not fully
checkpointed; uploads/downloads still being prepared are not resumable.
