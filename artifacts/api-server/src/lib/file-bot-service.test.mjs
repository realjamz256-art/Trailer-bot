import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FileBotService,
  formatUptime,
  MAX_SAVED_VIDEO_RESULTS,
  SAVED_VIDEO_RESULT_TTL_MS,
  selectRetainedVideoResults,
} from "./file-bot-service.ts";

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

async function createService(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "file-bot-service-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, "bot-state.json");
  const service = new FileBotService(stateFile);
  await service.connect();
  return { directory, service, stateFile };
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

test("persists polling offsets, results, jobs, and submission limits", async (t) => {
  const { service, stateFile } = await createService(t);
  const saved = await service.saveVideoResult({
    chatId: 10,
    userId: 20,
    fileId: "telegram-result",
    fileName: "result.mp4",
    fileSize: 100,
    sourceFingerprint: "source-fingerprint",
    createdAt: Date.now(),
  });
  await service.setPollingOffset(42);
  const job = await service.saveDurableVideoJob({
    id: "job-1",
    state: "queued",
    pending: {
      id: "job-1",
      key: "10:20",
      userId: 20,
      chatId: 10,
      sourceMessageId: 30,
      fileSize: 100,
      fileName: "input.mp4",
      filePath: "/data/jobs/input.mp4",
      statusMessageId: 31,
      statusMessageIds: [31],
      expiresAt: Date.now() + 60_000,
      sourceWidth: 1280,
      sourceHeight: 720,
    },
    resolution: { label: "720p", maxWidth: 1280, maxHeight: 720 },
  });
  assert.equal(job.order, 1);

  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(await service.recordVideoSubmission(20), {
      allowed: true,
      retryAfterMs: 0,
    });
  }
  assert.equal((await service.recordVideoSubmission(20)).limit, "hour");
  await service.disconnect();

  const restarted = new FileBotService(stateFile);
  await restarted.connect();
  t.after(() => restarted.disconnect());
  assert.equal(await restarted.getPollingOffset(), 42);
  assert.deepEqual(await restarted.listVideoResults(10, 20), [saved]);
  assert.deepEqual(await restarted.listDurableVideoJobs(), [job]);
  assert.equal((await restarted.recordVideoSubmission(20)).limit, "hour");
});

test("deduplicates reservations and persists completed duplicate results", async (t) => {
  const { service, stateFile } = await createService(t);
  assert.deepEqual(await service.reserveDuplicate(10, 20, "fingerprint"), {
    reserved: true,
  });
  const processingReservation = await service.reserveDuplicate(
    10,
    20,
    "fingerprint",
  );
  assert.equal(processingReservation.reserved, false);
  if (!processingReservation.reserved) {
    assert.equal(processingReservation.entry?.state, "processing");
  }
  const saved = await service.saveVideoResult({
    chatId: 10,
    userId: 20,
    fileId: "telegram-result",
    fileName: "result.mp4",
    fileSize: 100,
    sourceFingerprint: "fingerprint",
    createdAt: Date.now(),
  });
  await service.completeDuplicate(saved);
  await service.disconnect();

  const restarted = new FileBotService(stateFile);
  await restarted.connect();
  t.after(() => restarted.disconnect());
  const reservation = await restarted.reserveDuplicate(10, 20, "fingerprint");
  assert.equal(reservation.reserved, false);
  if (!reservation.reserved) {
    assert.equal(reservation.entry?.state, "completed");
    if (reservation.entry?.state === "completed") {
      assert.deepEqual(reservation.entry.result, saved);
    }
  }
});

test("uses a volume-backed lease to prevent a second poller", async (t) => {
  const { directory, service: first } = await createService(t);
  const second = new FileBotService(path.join(directory, "bot-state.json"));
  await second.connect();
  t.after(() => second.disconnect());

  assert.equal(await first.acquireWorkerLease("first"), true);
  assert.equal(await second.acquireWorkerLease("second"), false);
  await second.releaseWorkerLease("second");
  assert.equal(await second.acquireWorkerLease("second"), false);
  await first.releaseWorkerLease("first");
  assert.equal(await second.acquireWorkerLease("second"), true);
  await second.releaseWorkerLease("second");
});

test("reclaims a worker lease left by a crashed process", async (t) => {
  const { directory, service } = await createService(t);
  await writeFile(
    path.join(directory, "worker-lease.json"),
    JSON.stringify({ ownerId: "stale", expiresAt: Date.now() - 1 }),
  );

  assert.equal(await service.acquireWorkerLease("recovered"), true);
  await service.releaseWorkerLease("recovered");
});

test("formats uptime without showing empty higher-order units", () => {
  assert.equal(formatUptime(59), "59s");
  assert.equal(formatUptime(3_661), "1h 1m 1s");
  assert.equal(formatUptime(90_061), "1d 1h 1m 1s");
});
