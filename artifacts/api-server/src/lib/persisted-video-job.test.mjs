import assert from "node:assert/strict";
import test from "node:test";
import { parseDurableVideoJob } from "./persisted-video-job.ts";

const pending = {
  id: "job-1",
  key: "10:20",
  userId: 20,
  chatId: 10,
  sourceMessageId: 30,
  fileSize: 1_000,
  fileName: "video.mp4",
  filePath: "/data/jobs/video.mp4",
  statusMessageId: 31,
  statusMessageIds: [31],
  statusFallbackSent: true,
  expiresAt: 100_000,
  sourceWidth: 1920,
  sourceHeight: 1080,
};

test("parses ready and queued durable jobs", () => {
  assert.equal(
    parseDurableVideoJob(
      JSON.stringify({ id: "job-1", order: 1, state: "ready", pending }),
    )?.pending.statusFallbackSent,
    true,
  );
  assert.equal(
    parseDurableVideoJob(
      JSON.stringify({ id: "job-1", order: 1, state: "ready", pending }),
    )?.state,
    "ready",
  );
  assert.equal(
    parseDurableVideoJob(
      JSON.stringify({
        id: "job-1",
        order: 1,
        state: "queued",
        pending,
        resolution: { label: "720p", maxWidth: 7680, maxHeight: 720 },
      }),
    )?.resolution?.label,
    "720p",
  );
});

test("rejects malformed or inconsistent durable jobs", () => {
  assert.equal(parseDurableVideoJob("not-json"), null);
  assert.equal(
    parseDurableVideoJob(
      JSON.stringify({
        id: "other-id",
        order: 1,
        state: "active",
        pending,
        resolution: { label: "720p", maxWidth: 7680, maxHeight: 720 },
      }),
    ),
    null,
  );
  assert.equal(
    parseDurableVideoJob(
      JSON.stringify({
        id: "job-1",
        order: 1,
        state: "ready",
        pending: { ...pending, statusFallbackSent: "yes" },
      }),
    ),
    null,
  );
});
