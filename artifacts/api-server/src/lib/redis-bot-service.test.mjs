import assert from "node:assert/strict";
import test from "node:test";
import {
  formatUptime,
  MAX_SAVED_VIDEO_RESULTS,
  SAVED_VIDEO_RESULT_TTL_MS,
  selectRetainedVideoResults,
} from "./redis-bot-service.ts";

function result(id, createdAt) {
  return {
    id,
    chatId: 10,
    userId: 20,
    fileId: `telegram-${id}`,
    fileName: `${id}.mp4`,
    fileSize: 100,
    sourceFingerprint: `source-${id}`,
    createdAt,
  };
}

test("keeps only the ten newest unexpired Telegram result references", () => {
  const now = 10 * SAVED_VIDEO_RESULT_TTL_MS;
  const existing = Array.from({ length: MAX_SAVED_VIDEO_RESULTS }, (_, index) =>
    result(`old-${index}`, now - index - 1),
  );

  const selected = selectRetainedVideoResults(
    existing,
    result("new", now),
    now,
  );

  assert.equal(selected.retained.length, MAX_SAVED_VIDEO_RESULTS);
  assert.equal(selected.retained[0]?.id, "new");
  assert.equal(selected.evicted.length, 1);
  assert.equal(selected.evicted[0]?.id, "old-9");
});

test("drops results older than the seven-day retention period", () => {
  const now = 20 * SAVED_VIDEO_RESULT_TTL_MS;
  const old = result("expired", now - SAVED_VIDEO_RESULT_TTL_MS);
  const fresh = result("fresh", now - 1);

  const selected = selectRetainedVideoResults([old], fresh, now);

  assert.deepEqual(selected.retained, [fresh]);
  assert.deepEqual(selected.evicted, [old]);
});

test("formats uptime without showing empty higher-order units", () => {
  assert.equal(formatUptime(59), "59s");
  assert.equal(formatUptime(3_661), "1h 1m 1s");
  assert.equal(formatUptime(90_061), "1d 1h 1m 1s");
});
